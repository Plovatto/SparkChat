import type { SfuTrackKind } from '../api/sfu-api';
import type { SpeakingMeters } from './group-media-meters';
import { PULL_RETRY_MS, pullRetryDelay } from './pull-planner';
import { createSerialQueue } from './serial-queue';
import type { CameraEncoding } from './simulcast-layers';
import type { SfuRemoteTrack, SfuSession, SfuSessionOptions } from './sfu-session';
import type { LinkStatus } from './topology-switch';

export type SfuSessionLike = Pick<
  SfuSession,
  'start' | 'publish' | 'replaceTrack' | 'unpublish' | 'pull' | 'closePulls' | 'setLayers' | 'setCameraEncodings' | 'openPulls' | 'restart' | 'getStats' | 'close'
>;

export type SfuSessionEvents = Pick<SfuSessionOptions, 'onRemoteTrack' | 'onRemoteTrackClosed' | 'onStatus'>;

export interface EncodingPlan {
  key: string;
  encodings: CameraEncoding[];
}

export interface SfuRouteHooks {
  speaking: SpeakingMeters;
  localTrack: (kind: SfuTrackKind) => MediaStreamTrack | null;
  encodings: () => EncodingPlan;
  onStatus: () => void;
  onOpened: () => void;
  onRestarted: () => void;
  onFailure: () => void;
  onChange: () => void;
}

export interface SfuStreams {
  audio: MediaStream | null;
  camera: MediaStream | null;
  screen: MediaStream | null;
}

interface SfuRemote {
  userId: string;
  kind: SfuTrackKind;
  stream: MediaStream;
}

const PUBLISH_ORDER: readonly SfuTrackKind[] = ['audio', 'camera', 'screen'];

export class SfuRoute {
  readonly session: SfuSessionLike;
  status: LinkStatus = 'connecting';
  opened = false;
  private readonly hooks: SfuRouteHooks;
  private readonly sent = new Map<SfuTrackKind, MediaStreamTrack>();
  private readonly remotes = new Map<string, SfuRemote>();
  private readonly queue = createSerialQueue();
  private encodingKey: string | null = null;
  private restarting = false;
  private attempt = 0;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(create: (events: SfuSessionEvents) => SfuSessionLike, hooks: SfuRouteHooks) {
    this.hooks = hooks;
    this.session = create({
      onRemoteTrack: (track) => this.addTrack(track),
      onRemoteTrackClosed: (mid) => this.dropTrack(mid),
      onStatus: (status) => this.setStatus(status),
    });
  }

  start(): void {
    void this.session
      .start()
      .then(() => this.openMedia())
      .catch(() => this.setStatus('failed'));
  }

  sync(): Promise<void> {
    return this.queue(async () => {
      for (const kind of PUBLISH_ORDER) {
        if (!this.closed) {
          await this.syncKind(kind);
        }
      }
    });
  }

  sends(kind: SfuTrackKind, track: MediaStreamTrack): boolean {
    return this.sent.get(kind) === track;
  }

  applyEncodings(): void {
    if (!this.opened) {
      return;
    }
    const { key, encodings } = this.hooks.encodings();
    if (key !== this.encodingKey) {
      this.encodingKey = key;
      void this.session.setCameraEncodings(encodings).catch(() => undefined);
    }
  }

  recover(urgent: boolean): void {
    if (this.closed || this.restarting || (!urgent && (this.retry !== null || this.attempt > PULL_RETRY_MS.length))) {
      return;
    }
    this.clearRetry();
    this.restarting = true;
    this.opened = false;
    this.session.restart().then(
      () => this.restarted(),
      () => this.restartFailed(urgent),
    );
  }

  streams(userId: string): SfuStreams {
    const streamOf = (kind: SfuTrackKind) => [...this.remotes.values()].find((remote) => remote.userId === userId && remote.kind === kind)?.stream ?? null;
    return { audio: streamOf('audio'), camera: streamOf('camera'), screen: streamOf('screen') };
  }

  close(): void {
    this.closed = true;
    this.clearRetry();
    this.session.close();
    for (const remote of this.remotes.values()) {
      this.hooks.speaking.unwatch(remote.stream);
    }
    this.remotes.clear();
  }

  private async openMedia(): Promise<void> {
    await this.sync();
    if (!this.closed) {
      this.opened = true;
      this.applyEncodings();
      this.hooks.onOpened();
    }
  }

  private setStatus(status: LinkStatus): void {
    if (this.closed || this.status === status) {
      return;
    }
    this.status = status;
    this.hooks.onStatus();
  }

  private async syncKind(kind: SfuTrackKind): Promise<void> {
    const track = this.hooks.localTrack(kind);
    const sent = this.sent.get(kind) ?? null;
    if (track === sent) {
      return;
    }
    try {
      if (!track) {
        await this.session.unpublish(kind);
        this.sent.delete(kind);
      } else if (sent) {
        await this.session.replaceTrack(kind, track);
        this.sent.set(kind, track);
      } else if (await this.session.publish(kind, track, kind === 'camera' ? this.currentEncodings() : undefined)) {
        this.sent.set(kind, track);
      } else if (kind === 'audio') {
        throw new Error('The SFU refused the microphone.');
      }
    } catch (error) {
      if (kind === 'audio') {
        throw error;
      }
    }
  }

  private currentEncodings(): CameraEncoding[] {
    const { key, encodings } = this.hooks.encodings();
    this.encodingKey = key;
    return encodings;
  }

  private restarted(): void {
    this.restarting = false;
    if (this.closed) {
      return;
    }
    this.attempt = 0;
    this.status = 'connecting';
    this.encodingKey = null;
    this.hooks.onRestarted();
    void this.openMedia().catch(() => this.setStatus('failed'));
  }

  private restartFailed(urgent: boolean): void {
    this.restarting = false;
    if (this.closed) {
      return;
    }
    this.attempt += 1;
    const exhausted = this.attempt > PULL_RETRY_MS.length;
    if (urgent || exhausted) {
      this.hooks.onFailure();
    }
    if (!exhausted) {
      this.retry = setTimeout(() => {
        this.retry = null;
        if (this.status === 'failed') {
          this.recover(false);
        }
      }, pullRetryDelay(this.attempt));
    }
    this.setStatus('failed');
  }

  private clearRetry(): void {
    if (this.retry !== null) {
      clearTimeout(this.retry);
      this.retry = null;
    }
  }

  private addTrack({ userId, kind, mid, track }: SfuRemoteTrack): void {
    if (this.closed) {
      return;
    }
    const stream = new MediaStream([track]);
    this.remotes.set(mid, { userId, kind, stream });
    if (kind === 'audio') {
      this.hooks.speaking.watch(stream);
    }
    this.hooks.onChange();
  }

  private dropTrack(mid: string): void {
    const remote = this.remotes.get(mid);
    if (this.closed || !remote) {
      return;
    }
    this.remotes.delete(mid);
    this.hooks.speaking.unwatch(remote.stream);
    this.hooks.onChange();
  }
}
