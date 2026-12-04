import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONTEXT_WATCH_MS, keepAudioContextRunning, trackedContextCount, watchContextHealth, type ClockedContext, type ResumableContext } from './audio-keepalive';
import type { ResumeSource } from './page-resume';

class Target extends EventTarget {
  visibilityState: 'visible' | 'hidden' = 'visible';
}

class FakeContext extends EventTarget implements ResumableContext {
  state = 'running';
  resume = vi.fn(() => {
    this.state = 'running';
    return Promise.resolve();
  });
}

const releases: Array<() => void> = [];

function track(context: ResumableContext, source: ResumeSource) {
  const release = keepAudioContextRunning(context, source);
  releases.push(release);
  return release;
}

afterEach(() => {
  for (const release of releases.splice(0)) {
    release();
  }
});

describe('keepAudioContextRunning', () => {
  it('resumes a context that is already suspended when tracking starts', () => {
    const doc = new Target();
    const context = new FakeContext();
    context.state = 'suspended';
    track(context, { document: doc, window: new Target() });
    expect(context.resume).toHaveBeenCalledTimes(1);
  });

  it('never suspends a running context when the page goes hidden', () => {
    const doc = new Target();
    const context = new FakeContext();
    track(context, { document: doc, window: new Target() });

    doc.visibilityState = 'hidden';
    doc.dispatchEvent(new Event('visibilitychange'));

    expect(context.resume).not.toHaveBeenCalled();
    expect(context.state).toBe('running');
  });

  it('resumes a suspended context when the page becomes visible again', () => {
    const doc = new Target();
    const context = new FakeContext();
    track(context, { document: doc, window: new Target() });

    context.state = 'suspended';
    doc.visibilityState = 'visible';
    doc.dispatchEvent(new Event('visibilitychange'));

    expect(context.resume).toHaveBeenCalledTimes(1);
    expect(context.state).toBe('running');
  });

  it('resumes an interrupted context after pageshow and when it suspends itself', () => {
    const win = new Target();
    const context = new FakeContext();
    track(context, { document: new Target(), window: win });

    context.state = 'interrupted';
    win.dispatchEvent(new Event('pageshow'));
    expect(context.resume).toHaveBeenCalledTimes(1);

    context.state = 'suspended';
    context.dispatchEvent(new Event('statechange'));
    expect(context.resume).toHaveBeenCalledTimes(2);
  });

  it('survives a resume that rejects and stops tracking on release', async () => {
    const doc = new Target();
    const context = new FakeContext();
    context.resume = vi.fn(() => Promise.reject(new Error('blocked')));
    const release = track(context, { document: doc, window: new Target() });
    context.state = 'suspended';
    doc.dispatchEvent(new Event('visibilitychange'));
    await Promise.resolve();
    expect(trackedContextCount()).toBe(1);

    release();
    expect(trackedContextCount()).toBe(0);
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(context.resume).toHaveBeenCalledTimes(1);
  });
});

describe('watchContextHealth', () => {
  function clocked(state: string) {
    const context = { state, currentTime: 0, resume: vi.fn(() => Promise.resolve()) } satisfies ClockedContext;
    let now = 0;
    let tick: () => void = () => undefined;
    let cleared = 0;
    const changes: boolean[] = [];
    const stop = watchContextHealth(context, {
      stallMs: 1_500,
      recoverMs: 3_000,
      onChange: (healthy) => void changes.push(healthy),
      now: () => now,
      setInterval: (handler) => {
        tick = handler;
        return 0 as unknown as ReturnType<typeof setInterval>;
      },
      clearInterval: () => void (cleared += 1),
    });
    const advance = (ms: number, clockRate = 1) => {
      for (let elapsed = 0; elapsed < ms; elapsed += CONTEXT_WATCH_MS) {
        now += CONTEXT_WATCH_MS;
        context.currentTime += (CONTEXT_WATCH_MS / 1000) * clockRate;
        tick();
      }
    };
    return { context, changes, advance, stop, cleared: () => cleared };
  }

  it('reports a suspended context once it stays halted past the stall time and keeps retrying to resume it', () => {
    const watch = clocked('suspended');
    watch.advance(1_250);
    expect(watch.changes).toEqual([]);
    watch.advance(250);
    expect(watch.changes).toEqual([false]);
    expect(watch.context.resume).toHaveBeenCalledTimes(6);
    watch.advance(1_000);
    expect(watch.changes).toEqual([false]);
  });

  it('treats a running context whose clock stopped as stalled', () => {
    const watch = clocked('running');
    watch.advance(1_000);
    watch.advance(1_500, 0);
    expect(watch.changes).toEqual([false]);
    expect(watch.context.resume).not.toHaveBeenCalled();
  });

  it('reports the recovery only after the context runs steadily for the recovery time', () => {
    const watch = clocked('suspended');
    watch.advance(1_500);
    watch.context.state = 'running';
    watch.advance(2_000);
    watch.context.state = 'suspended';
    watch.advance(250);
    watch.context.state = 'running';
    watch.advance(3_000);
    expect(watch.changes).toEqual([false]);
    watch.advance(250);
    expect(watch.changes).toEqual([false, true]);
  });

  it('waits for the audio clock to start before judging it', () => {
    const watch = clocked('running');
    watch.advance(2_000, 0);
    expect(watch.changes).toEqual([]);
    watch.advance(2_500, 0);
    expect(watch.changes).toEqual([false]);
  });

  it('doubles the recovery time after each stall and resets it after a long healthy stretch', () => {
    const watch = clocked('suspended');
    const halt = () => {
      watch.context.state = 'suspended';
      watch.advance(1_500);
    };
    const run = (ms: number) => {
      watch.context.state = 'running';
      watch.advance(ms);
    };
    halt();
    run(3_250);
    expect(watch.changes).toEqual([false, true]);
    halt();
    run(6_000);
    expect(watch.changes).toEqual([false, true, false]);
    run(250);
    expect(watch.changes).toEqual([false, true, false, true]);
    run(120_000);
    halt();
    run(3_250);
    expect(watch.changes).toEqual([false, true, false, true, false, true]);
  });

  it('ignores short hiccups and stops on release', () => {
    const watch = clocked('running');
    watch.context.state = 'interrupted';
    watch.advance(1_000);
    watch.context.state = 'running';
    watch.advance(500);
    watch.stop();
    watch.stop();
    expect(watch.changes).toEqual([]);
    expect(watch.cleared()).toBe(1);
  });
});
