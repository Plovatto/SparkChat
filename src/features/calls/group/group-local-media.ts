import type { CallKind } from '@lib/e2ee/call-crypto';
import type { SfuTrackKind } from '../api/sfu-api';
import { toScreenInfo, type HandedOverCall } from '../lib/call-controller';
import type { LocalMedia } from '../lib/media-devices';
import type { GroupMediaState } from '../lib/media-state';
import type { ScreenInfo } from '../lib/peer-session';
import { shareAudioTrack } from '../lib/share-monitor';

export type GroupMediaFailure = 'sfu-failed' | 'media-denied';

export type DeviceKind = 'audio' | 'camera';

export interface LocalMediaDeps {
  acquireMedia: (kind: CallKind) => Promise<LocalMedia>;
  acquireCamera: () => Promise<MediaStreamTrack | null>;
  acquireMicrophone: () => Promise<MediaStreamTrack | null>;
  acquireScreen: () => Promise<MediaStream | null>;
  applyShareConstraints: (stream: MediaStream, movie: boolean) => Promise<void>;
  stopMedia: (stream: MediaStream | null) => void;
}

export interface TakenMedia {
  stream: MediaStream | null;
  screen: MediaStream | null;
  failure: GroupMediaFailure | null;
}

export interface LocalMediaEvents {
  onScreenEnded: () => void;
  onScreenPaused: () => void;
  onDeviceEnded: (kind: DeviceKind) => void;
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
  screenPaused = false;
  private readonly deps: LocalMediaDeps;
  private readonly events: LocalMediaEvents;

  constructor(deps: LocalMediaDeps, events: LocalMediaEvents) {
    this.deps = deps;
    this.events = events;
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
    for (const track of audio) {
      this.watchDevice(track, 'audio');
    }
    for (const track of stream?.getVideoTracks() ?? []) {
      this.watchDevice(track, 'camera');
    }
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
    if (kind === 'screenAudio') {
      return shareAudioTrack(this.screen);
    }
    return this.screen?.getVideoTracks()[0] ?? null;
  }

  screenInfo(): ScreenInfo | null {
    const screen = this.screen;
    if (!screen) {
      return null;
    }
    const { surface, label } = toScreenInfo(screen) ?? { surface: 'unknown' as const, label: null };
    return { surface, label, audio: shareAudioTrack(screen) !== null, movie: this.movieMode, paused: this.screenPaused };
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
    this.watchDevice(track, 'camera');
  }

  acquireMicrophone(): Promise<MediaStreamTrack | null> {
    return this.deps.acquireMicrophone().catch(() => null);
  }

  replaceMicrophone(track: MediaStreamTrack): void {
    track.enabled = !this.muted;
    this.swapTracks(this.stream?.getAudioTracks() ?? [], track);
    this.watchDevice(track, 'audio');
  }

  replaceCamera(track: MediaStreamTrack): void {
    this.swapTracks(this.stream?.getVideoTracks() ?? [], track);
    this.watchDevice(track, 'camera');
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
    const video = stream.getVideoTracks()[0];
    this.screenPaused = video?.muted === true;
    video?.addEventListener(
      'ended',
      () => {
        if (this.screen === stream) {
          this.events.onScreenEnded();
        }
      },
      { once: true },
    );
    video?.addEventListener('mute', () => this.pauseScreen(stream, true));
    video?.addEventListener('unmute', () => this.pauseScreen(stream, false));
  }

  replaceScreen(stream: MediaStream): void {
    const previous = this.screen;
    this.adoptScreen(stream);
    this.deps.stopMedia(previous);
  }

  dropScreen(): boolean {
    const stream = this.screen;
    this.screen = null;
    this.screenPaused = false;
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
    this.screenPaused = false;
  }

  private pauseScreen(stream: MediaStream, paused: boolean): void {
    if (this.screen === stream && this.screenPaused !== paused) {
      this.screenPaused = paused;
      this.events.onScreenPaused();
    }
  }

  private swapTracks(previous: MediaStreamTrack[], track: MediaStreamTrack): void {
    for (const old of previous) {
      this.stream?.removeTrack(old);
      old.stop();
    }
    this.stream?.addTrack(track);
  }

  private watchDevice(track: MediaStreamTrack, kind: DeviceKind): void {
    track.addEventListener(
      'ended',
      () => {
        if (this.track(kind) === track) {
          this.events.onDeviceEnded(kind);
        }
      },
      { once: true },
    );
  }
}
