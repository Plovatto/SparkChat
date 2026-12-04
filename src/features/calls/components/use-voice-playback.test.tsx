import { act, render } from '@testing-library/react';
import { createRef, type RefObject } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type * as VoicePlayback from '../lib/voice-playback';
import { useVoicePlayback } from './use-voice-playback';

const boosts = vi.hoisted(() => ({ next: null as VoicePlayback.PlaybackBoost | null }));

vi.mock('../lib/voice-playback', async (importOriginal) => ({
  ...(await importOriginal<typeof VoicePlayback>()),
  createPlaybackBoost: () => boosts.next,
}));

function Player({ audioRef, stream, volume }: { audioRef: RefObject<HTMLAudioElement | null>; stream: MediaStream | null; volume: number }) {
  useVoicePlayback(audioRef, stream, volume);
  return <audio ref={audioRef} />;
}

function fakeBoost() {
  const boosted = { id: 'boosted' } as unknown as MediaStream;
  const state = { listener: null as ((healthy: boolean) => void) | null, unsubscribed: 0, stopped: 0 };
  const boost: VoicePlayback.PlaybackBoost = {
    stream: boosted,
    setGain: () => undefined,
    onHealthChange: (listener) => {
      state.listener = listener;
      return () => void (state.unsubscribed += 1);
    },
    stop: () => void (state.stopped += 1),
  };
  return { boost, boosted, state };
}

const remote = { id: 'remote' } as unknown as MediaStream;

describe('useVoicePlayback', () => {
  let play: MockInstance<() => Promise<void>>;

  beforeEach(() => {
    play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
    Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', { configurable: true, writable: true, value: null });
  });

  afterEach(() => {
    play.mockRestore();
    boosts.next = null;
  });

  it('plays the voice directly while the boost audio stalls and boosts it again once it runs', () => {
    const { boost, boosted, state } = fakeBoost();
    boosts.next = boost;
    const audioRef = createRef<HTMLAudioElement>();
    const view = render(<Player audioRef={audioRef} stream={remote} volume={1.6} />);
    expect(audioRef.current?.srcObject).toBe(boosted);

    act(() => state.listener?.(false));
    expect(audioRef.current?.srcObject).toBe(remote);
    expect(audioRef.current?.volume).toBe(1);

    act(() => state.listener?.(true));
    expect(audioRef.current?.srcObject).toBe(boosted);

    view.unmount();
    expect(state.unsubscribed).toBe(1);
    expect(state.stopped).toBe(1);
  });
});
