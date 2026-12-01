import type { CallKind } from '@lib/e2ee/call-crypto';
import type { SfuTrackKind } from '../api/sfu-api';
import type { HandedOverCall } from '../lib/call-controller';
import type { LocalMedia } from '../lib/media-devices';
import type { GroupMediaState } from '../lib/media-state';

export type GroupMediaFailure = 'sfu-failed' | 'media-denied';

export interface LocalMediaDeps {
  acquireMedia: (kind: CallKind) => Promise<LocalMedia>;
  acquireCamera: () => Promise<MediaStreamTrack | null>;
  acquireScreen: () => Promise<MediaStream | null>;
  applyShareConstraints: (stream: MediaStream, movie: boolean) => Promise<void>;
  stopMedia: (stream: MediaStream | null) => void;
}

export interface TakenMedia {
  stream: MediaStream | null;
  screen: MediaStream | null;
  failure: GroupMediaFailure | null;
}

function adoptTracks(source: MediaStream | null): MediaStream | null {
  if (!source) {
    return null;
  }
  const tracks = source.getTracks();
  for (const track of tracks) {
    source.removeTrack(track);
  }
  return new MediaStream(tracks);
}

export class GroupLocalMedia {
  stream: MediaStream | null = null;
  screen: MediaStream | null = null;
  muted = false;
  cameraOn = false;
  movieMode = false;
  private readonly deps: LocalMediaDeps;
  private readonly onScreenEnded: () => void;

  constructor(deps: LocalMediaDeps, onScreenEnded: () => void) {
    this.deps = deps;
    this.onScreenEnded = onScreenEnded;
  }

  async take(kind: CallKind, handover: HandedOverCall | null): Promise<TakenMedia> {
    if (handover) {
      return { stream: adoptTracks(handover.media?.stream ?? null), screen: adoptTracks(handover.screen), failure: null };
    }
    try {
      const { stream } = await this.deps.acquireMedia(kind);
      return { stream, screen: null, failure: null };
    } catch {
      return { stream: null, screen: null, failure: 'media-denied' };
    }
  }

  discard({ stream, screen }: TakenMedia): void {
    this.deps.stopMedia(stream);
    this.deps.stopMedia(screen);
  }

  adopt({ stream, screen }: TakenMedia): void {
    const audio = stream?.getAudioTracks() ?? [];
    this.stream = stream;
    this.muted = audio.length > 0 && audio.every((track) => !track.enabled);
    this.cameraOn = stream?.getVideoTracks().some((track) => track.readyState === 'live') ?? false;
    if (screen) {
      this.adoptScreen(screen);
    }
  }

  track(kind: SfuTrackKind): MediaStreamTrack | null {
    if (kind === 'audio') {
      return this.stream?.getAudioTracks()[0] ?? null;
    }
    if (kind === 'camera') {
      return this.cameraOn ? (this.stream?.getVideoTracks()[0] ?? null) : null;
    }
    return this.screen?.getVideoTracks()[0] ?? null;
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    for (const track of this.stream?.getAudioTracks() ?? []) {
      track.enabled = !muted;
    }
  }

  removeCamera(): void {
    for (const track of this.stream?.getVideoTracks() ?? []) {
      track.stop();
      this.stream?.removeTrack(track);
    }
    this.cameraOn = false;
  }

  acquireCamera(): Promise<MediaStreamTrack | null> {
    return this.deps.acquireCamera().catch(() => null);
  }

  addCamera(track: MediaStreamTrack): void {
    this.stream?.addTrack(track);
    this.cameraOn = true;
  }

  async acquireScreen(movie: boolean): Promise<MediaStream | null> {
    const stream = await this.deps.acquireScreen().catch(() => null);
    if (!stream || stream.getVideoTracks().length === 0) {
      this.deps.stopMedia(stream);
      return null;
    }
    await this.deps.applyShareConstraints(stream, movie).catch(() => undefined);
    return stream;
  }

  adoptScreen(stream: MediaStream): void {
    this.screen = stream;
    stream.getVideoTracks()[0]?.addEventListener(
      'ended',
      () => {
        if (this.screen === stream) {
          this.onScreenEnded();
        }
      },
      { once: true },
    );
  }

  dropScreen(): boolean {
    const stream = this.screen;
    this.screen = null;
    this.deps.stopMedia(stream);
    return stream !== null;
  }

  applyMovie(movie: boolean): Promise<void> {
    return this.screen ? this.deps.applyShareConstraints(this.screen, movie).catch(() => undefined) : Promise.resolve();
  }

  state(): GroupMediaState {
    return { muted: this.muted, camera: this.cameraOn, screen: this.screen !== null };
  }

  reset(): void {
    this.deps.stopMedia(this.stream);
    this.deps.stopMedia(this.screen);
    this.stream = null;
    this.screen = null;
    this.muted = false;
    this.cameraOn = false;
    this.movieMode = false;
  }
}
