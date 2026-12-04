import { vi } from 'vitest';

let ids = 0;

export class FakeMediaStream {
  readonly id = `stream-${++ids}`;
  private readonly tracks: MediaStreamTrack[];

  constructor(tracks: MediaStreamTrack[] = []) {
    this.tracks = [...tracks];
  }

  getTracks(): MediaStreamTrack[] {
    return [...this.tracks];
  }

  getAudioTracks(): MediaStreamTrack[] {
    return this.tracks.filter((track) => track.kind === 'audio');
  }

  getVideoTracks(): MediaStreamTrack[] {
    return this.tracks.filter((track) => track.kind === 'video');
  }

  addTrack(track: MediaStreamTrack): void {
    if (!this.tracks.includes(track)) {
      this.tracks.push(track);
    }
  }

  removeTrack(track: MediaStreamTrack): void {
    const index = this.tracks.indexOf(track);
    if (index >= 0) {
      this.tracks.splice(index, 1);
    }
  }
}

export type FakeTrack = MediaStreamTrack & { end: () => void; setMuted: (muted: boolean) => void };

export function fakeTrack(kind: 'audio' | 'video'): FakeTrack {
  const listeners = new Map<string, Set<() => void>>();
  const emit = (type: string) => listeners.get(type)?.forEach((listener) => listener());
  const track = {
    kind,
    id: `track-${++ids}`,
    enabled: true,
    muted: false,
    readyState: 'live',
    stop: vi.fn(() => {
      track.readyState = 'ended';
    }),
    addEventListener: (type: string, listener: () => void) => listeners.set(type, (listeners.get(type) ?? new Set()).add(listener)),
    removeEventListener: (type: string, listener: () => void) => listeners.get(type)?.delete(listener),
    end: () => {
      track.readyState = 'ended';
      emit('ended');
    },
    setMuted: (muted: boolean) => {
      track.muted = muted;
      emit(muted ? 'mute' : 'unmute');
    },
  };
  return track as unknown as FakeTrack;
}

export function fakeStream(...tracks: MediaStreamTrack[]): MediaStream {
  return new FakeMediaStream(tracks) as unknown as MediaStream;
}
