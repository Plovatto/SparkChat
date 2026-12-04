import { ApiError } from '@lib/api/api-error';
import { SFU_TRACK_KINDS, type SfuTrackKind } from '../api/sfu-api';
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
  onStale: (mid: string) => void;
}

export type SfuStreams = Record<SfuTrackKind, MediaStream | null>;

interface SfuRemote {
  userId: string;
  kind: SfuTrackKind;
  stream: MediaStream;
}

interface Refusal {
  track: MediaStreamTrack;
  code: string | null;
}

export interface SfuRemoteTrackRef {
  mid: string;
  trackId: string;
}

export const SFU_SLOW_RESTART_MS = 15_000;
export const SFU_RESTART_WATCHDOG_MS = 30_000;

const OPTIONAL_KINDS: ReadonlySet<SfuTrackKind> = new Set(['screenAudio']);

export class SfuRoute {
  readonly session: SfuSessionLike;
  status: LinkStatus = 'connecting';
  opened = false;
  private readonly hooks: SfuRouteHooks;
  private readonly sent = new Map<SfuTrackKind, MediaStreamTrack>();
  private readonly refused = new Map<SfuTrackKind, Refusal>();
  private readonly remotes = new Map<string, SfuRemote>();
  private readonly queue = createSerialQueue();
  private encodingKey: string | null = null;
  private restarting = false;
  private restartToken = 0;
  private attempt = 0;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private watchdog: ReturnType<typeof setTimeout> | null = null;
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
      for (const kind of SFU_TRACK_KINDS) {
        if (!this.closed) {
          await this.syncKind(kind);
        }
      }
    });
  }

  sends(kind: SfuTrackKind, track: MediaStreamTrack): boolean {
    return this.sent.get(kind) === track;
  }

  refusal(kind: SfuTrackKind, track: MediaStreamTrack): string | null {
    const refused = this.refused.get(kind);
    return refused?.track === track ? (refused.code ?? 'groupCall.sfuFailed') : null;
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
    if (this.closed || this.restarting || (!urgent && this.retry !== null)) {
      return;
    }
    this.clearRetry();
    this.restarting = true;
    this.opened = false;
    this.restartToken += 1;
    const token = this.restartToken;
    const settle = (ok: boolean) => {
      if (token !== this.restartToken || (!ok && !this.restarting)) {
        return;
      }
      this.clearWatchdog();
      if (ok) {
        this.clearRetry();
        this.restarted();
      } else {
        this.restartFailed(urgent);
      }
    };
    this.watchdog = setTimeout(() => settle(false), SFU_RESTART_WATCHDOG_MS);
    this.session.restart().then(
      () => settle(true),
      () => settle(false),
    );
  }

  remoteTracks(): SfuRemoteTrackRef[] {
    return [...this.remotes].flatMap(([mid, { stream }]) => stream.getTracks().map((track) => ({ mid, trackId: track.id })));
  }

  streams(userId: string): SfuStreams {
    const streamOf = (kind: SfuTrackKind) => [...this.remotes.values()].find((remote) => remote.userId === userId && remote.kind === kind)?.stream ?? null;
    return { audio: streamOf('audio'), camera: streamOf('camera'), screen: streamOf('screen'), screenAudio: streamOf('screenAudio') };
  }

  close(): void {
    this.closed = true;
    this.clearRetry();
    this.clearWatchdog();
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
    if (track === sent || (track && OPTIONAL_KINDS.has(kind) && this.refusal(kind, track) !== null)) {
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
        this.refused.delete(kind);
      } else if (kind === 'audio') {
        throw new Error('The SFU refused the microphone.');
      } else {
        this.refused.set(kind, { track, code: null });
      }
    } catch (error) {
      if (kind === 'audio') {
        throw error;
      }
      if (track && !sent) {
        this.refused.set(kind, { track, code: error instanceof ApiError ? (error.code ?? null) : null });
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
    this.refused.clear();
    if (this.status !== 'connected') {
      this.status = 'connecting';
    }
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
    this.retry = setTimeout(
      () => {
        this.retry = null;
        if (this.status === 'failed') {
          this.recover(false);
        }
      },
      exhausted ? SFU_SLOW_RESTART_MS : pullRetryDelay(this.attempt),
    );
    this.setStatus('failed');
  }

  private clearWatchdog(): void {
    if (this.watchdog !== null) {
      clearTimeout(this.watchdog);
      this.watchdog = null;
    }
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
    track.addEventListener?.(
      'ended',
      () => {
        if (!this.closed && this.remotes.get(mid)?.stream === stream) {
          this.hooks.onStale(mid);
        }
      },
      { once: true },
    );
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
