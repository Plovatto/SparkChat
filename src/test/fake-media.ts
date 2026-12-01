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

export type FakeTrack = MediaStreamTrack & { end: () => void };

export function fakeTrack(kind: 'audio' | 'video'): FakeTrack {
  const listeners = new Set<() => void>();
  const track = {
    kind,
    id: `track-${++ids}`,
    enabled: true,
    readyState: 'live',
    stop: vi.fn(() => {
      track.readyState = 'ended';
    }),
    addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
    end: () => {
      track.readyState = 'ended';
      listeners.forEach((listener) => listener());
    },
  };
  return track as unknown as FakeTrack;
}

export function fakeStream(...tracks: MediaStreamTrack[]): MediaStream {
  return new FakeMediaStream(tracks) as unknown as MediaStream;
}
