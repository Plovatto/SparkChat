import { render } from '@testing-library/react';
import type * as ShareMonitor from '../lib/share-monitor';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeMediaStream, fakeStream } from '../../../test/fake-media';
import { NO_SHARE } from '../group/group-media-engine';
import type { GroupRemoteMedia } from '../group';

const startShareMonitor = vi.fn();
const stopShareMonitor = vi.fn();
const setMonitorVolume = vi.fn();

vi.mock('../lib/share-monitor', async (importOriginal) => ({
  ...(await importOriginal<typeof ShareMonitor>()),
  startShareMonitor: (...args: unknown[]) => {
    startShareMonitor(...args);
    return { stop: stopShareMonitor, setVolume: setMonitorVolume };
  },
}));

import { GroupCallAudio } from './GroupCallAudio';

let ids = 0;

function track(kind: 'audio' | 'video'): MediaStreamTrack {
  return { kind, id: `${kind}-${++ids}`, readyState: 'live', muted: false, getSettings: () => ({}) } as unknown as MediaStreamTrack;
}

function remote(userId: string, audio: MediaStream | null): GroupRemoteMedia {
  return { userId, audio, camera: null, screen: null, speaking: false, decrypting: true, ...NO_SHARE };
}

function voice(view: { container: HTMLElement }): HTMLAudioElement {
  return view.container.querySelector('audio[data-call-audio="group"]') as HTMLAudioElement;
}

describe('GroupCallAudio', () => {
  beforeEach(() => {
    vi.stubGlobal('MediaStream', FakeMediaStream);
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', { configurable: true, writable: true, value: null });
    startShareMonitor.mockClear();
    stopShareMonitor.mockClear();
    setMonitorVolume.mockClear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('plays only the audio of a peer whose stream also carries the camera video', () => {
    const microphone = track('audio');
    const camera = track('video');
    const mixed = fakeStream(microphone, camera);
    const view = render(<GroupCallAudio remotes={[remote('ana', mixed)]} shareAudio={null} shareVolume={1} monitorTrack={null} monitorVolume={1} />);
    const source = voice(view).srcObject as unknown as MediaStream;
    expect(source).not.toBe(mixed);
    expect(source.getVideoTracks()).toHaveLength(0);
    expect(source.getAudioTracks()).toEqual([microphone]);
  });

  it('switches to the new audio track when the peer microphone changes', () => {
    const first = track('audio');
    const second = track('audio');
    const camera = track('video');
    const mixed = fakeStream(first, camera);
    const view = render(<GroupCallAudio remotes={[remote('ana', mixed)]} shareAudio={null} shareVolume={1} monitorTrack={null} monitorVolume={1} />);
    expect((voice(view).srcObject as unknown as MediaStream).getAudioTracks()).toEqual([first]);
    mixed.removeTrack(first);
    mixed.addTrack(second);
    view.rerender(<GroupCallAudio remotes={[remote('ana', mixed)]} shareAudio={null} shareVolume={1} monitorTrack={null} monitorVolume={1} />);
    const source = voice(view).srcObject as unknown as MediaStream;
    expect(source.getAudioTracks()).toEqual([second]);
    expect(source.getVideoTracks()).toHaveLength(0);
  });

  it('keeps the same element source while the audio tracks stay the same', () => {
    const mixed = fakeStream(track('audio'), track('video'));
    const view = render(<GroupCallAudio remotes={[remote('ana', mixed)]} shareAudio={null} shareVolume={1} monitorTrack={null} monitorVolume={1} />);
    const before = voice(view).srcObject;
    view.rerender(<GroupCallAudio remotes={[remote('ana', mixed)]} shareAudio={null} shareVolume={0.4} monitorTrack={null} monitorVolume={1} />);
    expect(voice(view).srcObject).toBe(before);
  });

  it('plays the local share audio on the monitor element at the requested volume and stops with it', () => {
    const sound = track('audio');
    const view = render(<GroupCallAudio remotes={[]} shareAudio={null} shareVolume={1} monitorTrack={sound} monitorVolume={0.6} />);
    const monitor = view.container.querySelector('audio[data-call-audio="monitor"]');
    expect(startShareMonitor).toHaveBeenCalledTimes(1);
    expect(startShareMonitor.mock.calls[0]?.[0]).toBe(monitor);
    expect(startShareMonitor.mock.calls[0]?.[1]).toBe(sound);
    expect(startShareMonitor.mock.calls[0]?.[2]).toBe(0.6);
    view.rerender(<GroupCallAudio remotes={[]} shareAudio={null} shareVolume={1} monitorTrack={null} monitorVolume={0.6} />);
    expect(stopShareMonitor).toHaveBeenCalledTimes(1);
  });
});
