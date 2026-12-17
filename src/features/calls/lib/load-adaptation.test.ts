import { describe, expect, it } from 'vitest';
import {
  cameraLoadCap,
  FREEZE_AFTER_MS,
  LOAD_CALM,
  LoadAdapter,
  LOAD_RECOVER_MS,
  nextFreeze,
  nextLoad,
  nextShareFit,
  nextStrain,
  PLAYOUT_GLITCH_COOL_RATIO,
  PLAYOUT_GLITCH_HOT_RATIO,
  readLoad,
  readShareFrames,
  readShareSend,
  SHARE_FIT_GRACE_MS,
  SHARE_FIT_IDLE,
  SHARE_FIT_RECOVER_MS,
  shareLoadCap,
  STRAIN_CALM,
  STRAIN_RECOVER_MS,
  type FreezeState,
  type LoadSample,
  type LoadState,
  type ShareFitState,
} from './load-adaptation';

function report(entries: Array<Record<string, unknown>>): RTCStatsReport {
  const map = new Map(entries.map((entry, index) => [typeof entry.id === 'string' ? entry.id : String(index), entry]));
  return map;
}

function outbound(mid: string, cpu: number, total: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: `out-${mid}`, type: 'outbound-rtp', kind: 'video', mid, qualityLimitationDurations: { cpu, bandwidth: 0, other: 0, none: total - cpu }, ...extra };
}

function playout(synthesized: number, total: number): Record<string, unknown> {
  return { id: 'playout', type: 'media-playout', kind: 'audio', synthesizedSamplesDuration: synthesized, totalSamplesDuration: total };
}

describe('readLoad', () => {
  it('reports the share of time video was limited by the cpu since the previous sample', () => {
    const first = readLoad(report([outbound('1', 0, 10)]), null);
    const second = readLoad(report([outbound('1', 1.5, 12)]), first.sample);
    expect(second.cpuRatio).toBeCloseTo(0.75);
  });

  it('takes the worst sender when camera and share both send', () => {
    const first = readLoad(report([outbound('1', 0, 10), outbound('2', 0, 10)]), null);
    const second = readLoad(report([outbound('1', 0.2, 12), outbound('2', 1.8, 12)]), first.sample);
    expect(second.cpuRatio).toBeCloseTo(0.9);
  });

  it('counts nothing on the first sample or without video', () => {
    expect(readLoad(report([outbound('1', 5, 10)]), null).cpuRatio).toBe(0);
    expect(readLoad(report([]), null).cpuRatio).toBe(0);
  });

  it('falls back to the current limitation reason when durations are missing', () => {
    const entry = { id: 'o', type: 'outbound-rtp', kind: 'video', mid: '1', qualityLimitationReason: 'cpu' };
    expect(readLoad(report([entry]), null).cpuRatio).toBe(1);
  });

  it('reports the share of audio playout that was synthesized since the previous sample, apart from the encoder', () => {
    const first = readLoad(report([playout(0, 10)]), null);
    expect(first.playoutRatio).toBe(0);
    const hot = readLoad(report([playout(2 * PLAYOUT_GLITCH_HOT_RATIO, 12)]), first.sample);
    expect(hot.playoutRatio).toBeCloseTo(PLAYOUT_GLITCH_HOT_RATIO);
    expect(hot.cpuRatio).toBe(0);
    expect(readLoad(report([playout(2 * PLAYOUT_GLITCH_HOT_RATIO, 14)]), hot.sample).playoutRatio).toBe(0);
  });

  it('ignores playout stats without durations', () => {
    const first = readLoad(report([{ id: 'playout', type: 'media-playout', kind: 'audio' }]), null);
    expect(readLoad(report([{ id: 'playout', type: 'media-playout', kind: 'audio' }]), first.sample).playoutRatio).toBe(0);
  });
});

describe('nextLoad', () => {
  const hot: LoadSample = { cpuRatio: 0.6, pressure: null };
  const cool: LoadSample = { cpuRatio: 0, pressure: null };

  it('steps down one level only after two hot samples in a row', () => {
    const once = nextLoad(LOAD_CALM, hot, 0);
    expect(once.level).toBe(0);
    const twice = nextLoad(once, hot, 2_000);
    expect(twice.level).toBe(1);
  });

  it('treats serious system pressure as hot even without video', () => {
    const sample: LoadSample = { cpuRatio: 0, pressure: 'serious' };
    expect(nextLoad(nextLoad(LOAD_CALM, sample, 0), sample, 2_000).level).toBe(1);
  });

  it('never goes past the lightest level', () => {
    let state = LOAD_CALM;
    for (let tick = 0; tick < 20; tick += 1) {
      state = nextLoad(state, hot, tick * 2_000);
    }
    expect(state.level).toBe(3);
  });

  it('recovers one level after a calm period and keeps recovering stepwise', () => {
    let state: LoadState = { ...LOAD_CALM, level: 2 };
    state = nextLoad(state, cool, 0);
    expect(state.level).toBe(2);
    state = nextLoad(state, cool, LOAD_RECOVER_MS - 1);
    expect(state.level).toBe(2);
    state = nextLoad(state, cool, LOAD_RECOVER_MS);
    expect(state.level).toBe(1);
    state = nextLoad(state, cool, LOAD_RECOVER_MS * 2);
    expect(state.level).toBe(0);
  });

  it('a hot sample resets the calm timer', () => {
    let state: LoadState = { ...LOAD_CALM, level: 1 };
    state = nextLoad(state, cool, 0);
    state = nextLoad(state, hot, LOAD_RECOVER_MS - 1_000);
    state = nextLoad(state, cool, LOAD_RECOVER_MS);
    expect(state.level).toBe(1);
  });

  it('recovers while the system only reports fair pressure', () => {
    const fair: LoadSample = { cpuRatio: 0, pressure: 'fair' };
    let state: LoadState = { ...LOAD_CALM, level: 1 };
    state = nextLoad(state, fair, 0);
    state = nextLoad(state, fair, LOAD_RECOVER_MS);
    expect(state.level).toBe(0);
  });

  it('never raises the level from samples taken while the page is hidden', () => {
    let state = LOAD_CALM;
    for (let tick = 0; tick < 10; tick += 1) {
      state = nextLoad(state, { ...hot, hidden: true }, tick * 2_000);
    }
    expect(state.level).toBe(0);
  });

  it('raises the level on glitching playout and recovers once glitches fall below the cool ratio', () => {
    const glitching: LoadSample = { cpuRatio: 0, playoutRatio: PLAYOUT_GLITCH_HOT_RATIO, pressure: null };
    let state = nextLoad(nextLoad(LOAD_CALM, glitching, 0), glitching, 2_000);
    expect(state.level).toBe(1);
    const mild: LoadSample = { cpuRatio: 0, playoutRatio: PLAYOUT_GLITCH_COOL_RATIO / 2, pressure: null };
    state = nextLoad(state, mild, 4_000);
    state = nextLoad(state, mild, 4_000 + LOAD_RECOVER_MS);
    expect(state.level).toBe(0);
  });

  it('holds the level while playout glitches stay between the cool and hot ratios', () => {
    const between: LoadSample = { cpuRatio: 0, playoutRatio: (PLAYOUT_GLITCH_COOL_RATIO + PLAYOUT_GLITCH_HOT_RATIO) / 2, pressure: null };
    let state: LoadState = { ...LOAD_CALM, level: 1 };
    state = nextLoad(state, between, 0);
    state = nextLoad(state, between, LOAD_RECOVER_MS * 3);
    expect(state).toMatchObject({ level: 1, hotTicks: 0 });
  });

  it('holds the level on a moderate sample', () => {
    const moderate: LoadSample = { cpuRatio: 0.15, pressure: 'fair' };
    let state: LoadState = { ...LOAD_CALM, level: 1 };
    state = nextLoad(state, moderate, 0);
    state = nextLoad(state, moderate, LOAD_RECOVER_MS * 3);
    expect(state.level).toBe(1);
  });
});

describe('shareLoadCap', () => {
  it('caps a calm screen share to 1080p at 15 fps keeping detail', () => {
    const cap = shareLoadCap(0, { width: 2560, height: 1440, unstable: false });
    expect(cap.maxFramerate).toBe(15);
    expect(cap.scaleResolutionDownBy).toBeCloseTo(1.333, 2);
    expect(cap.degradationPreference).toBe('maintain-resolution');
  });

  it('keeps native size when the screen already fits', () => {
    expect(shareLoadCap(0, { width: 1920, height: 1080, unstable: false }).scaleResolutionDownBy).toBe(1);
    expect(shareLoadCap(0, { width: null, height: null, unstable: false }).scaleResolutionDownBy).toBe(1);
  });

  it('shrinks the share to 720p and 540p for the fit steps, keeping the smaller of fit and load', () => {
    const size = { width: 1920, height: 1080, unstable: false };
    expect(shareLoadCap(0, { ...size, fit: 1 }).scaleResolutionDownBy).toBeCloseTo(1.5);
    expect(shareLoadCap(0, { ...size, fit: 2 }).scaleResolutionDownBy).toBe(2);
    expect(shareLoadCap(3, { ...size, fit: 2 }).scaleResolutionDownBy).toBe(2);
    expect(shareLoadCap(3, { ...size, fit: 0 }).scaleResolutionDownBy).toBeCloseTo(1.5);
    expect(shareLoadCap(0, { ...size, fit: 2 }).maxFramerate).toBe(15);
  });

  it('lowers frame rate first, then resolution, as load grows', () => {
    const size = { width: 1920, height: 1080, unstable: false };
    const levels = [0, 1, 2, 3].map((level) => shareLoadCap(level as 0 | 1 | 2 | 3, size));
    expect(levels.map((cap) => cap.maxFramerate)).toEqual([15, 8, 5, 3]);
    expect(levels[1]?.scaleResolutionDownBy).toBe(1);
    expect(levels[2]?.scaleResolutionDownBy).toBeCloseTo(1.5);
    for (let index = 1; index < levels.length; index += 1) {
      expect(levels[index]?.maxBitrate).toBeLessThan(levels[index - 1]?.maxBitrate ?? 0);
    }
  });

  it('balances frame rate and resolution on an unstable network so the share never stalls', () => {
    const cap = shareLoadCap(0, { width: 1920, height: 1080, unstable: true });
    expect(cap.degradationPreference).toBe('balanced');
    expect(cap.maxBitrate).toBeLessThanOrEqual(1_000_000);
  });
});

describe('cameraLoadCap', () => {
  it('keeps the camera untouched when calm', () => {
    expect(cameraLoadCap(0)).toEqual({ scaleResolutionDownBy: 1 });
  });

  it('shrinks resolution and frame rate as load grows', () => {
    expect(cameraLoadCap(1)).toEqual({ scaleResolutionDownBy: 1.5, maxFramerate: 24 });
    expect(cameraLoadCap(2)).toEqual({ scaleResolutionDownBy: 2, maxFramerate: 15 });
    expect(cameraLoadCap(3)).toEqual({ scaleResolutionDownBy: 3, maxFramerate: 12 });
  });
});

describe('nextStrain', () => {
  const strained = { pressure: 'serious' as const, level: 0 as const };
  const clean = { pressure: null, level: 0 as const };

  it('turns on light voice processing after two strained samples', () => {
    const once = nextStrain(STRAIN_CALM, strained, 0);
    expect(once.light).toBe(false);
    expect(nextStrain(once, strained, 2_000).light).toBe(true);
  });

  it('stays on full processing while the page is hidden', () => {
    const hidden = { ...strained, hidden: true };
    expect(nextStrain(nextStrain(STRAIN_CALM, hidden, 0), hidden, 2_000).light).toBe(false);
  });

  it('turns on immediately when the system reports critical pressure', () => {
    expect(nextStrain(STRAIN_CALM, { pressure: 'critical', level: 0 }, 0).light).toBe(true);
  });

  it('turns on when video already had to drop to its lightest levels', () => {
    const heavy = { pressure: null, level: 2 as const };
    expect(nextStrain(nextStrain(STRAIN_CALM, heavy, 0), heavy, 2_000).light).toBe(true);
  });

  it('restores full processing only after a long calm period', () => {
    let state = nextStrain(nextStrain(STRAIN_CALM, strained, 0), strained, 2_000);
    state = nextStrain(state, clean, 4_000);
    state = nextStrain(state, clean, 4_000 + STRAIN_RECOVER_MS - 1);
    expect(state.light).toBe(true);
    state = nextStrain(state, clean, 4_000 + STRAIN_RECOVER_MS);
    expect(state.light).toBe(false);
  });

  it('waits the same calm period to restore after relapsing', () => {
    let state = nextStrain(nextStrain(STRAIN_CALM, strained, 0), strained, 2_000);
    state = nextStrain(state, clean, 4_000);
    state = nextStrain(state, clean, 4_000 + STRAIN_RECOVER_MS);
    expect(state.light).toBe(false);
    const relapse = 4_000 + STRAIN_RECOVER_MS + 2_000;
    state = nextStrain(nextStrain(state, strained, relapse), strained, relapse + 2_000);
    expect(state.light).toBe(true);
    state = nextStrain(state, clean, relapse + 4_000);
    state = nextStrain(state, clean, relapse + 4_000 + STRAIN_RECOVER_MS - 1);
    expect(state.light).toBe(true);
    state = nextStrain(state, clean, relapse + 4_000 + STRAIN_RECOVER_MS);
    expect(state.light).toBe(false);
  });

});

describe('nextFreeze', () => {
  const idle: FreezeState = { frames: null, packets: null, progressAt: null, requestedAt: null };

  it('asks for a fresh frame when packets keep arriving but no frame decodes', () => {
    let state = nextFreeze(idle, { frames: 100, packets: 1_000 }, 0);
    state = nextFreeze(state, { frames: 100, packets: 1_100 }, 2_000);
    expect(state.request).toBe(false);
    state = nextFreeze(state, { frames: 100, packets: 1_200 }, FREEZE_AFTER_MS);
    expect(state.request).toBe(true);
  });

  it('does not repeat the request before the back-off passes', () => {
    let state = nextFreeze(idle, { frames: 100, packets: 1_000 }, 0);
    state = nextFreeze(state, { frames: 100, packets: 1_100 }, FREEZE_AFTER_MS);
    expect(state.request).toBe(true);
    state = nextFreeze(state, { frames: 100, packets: 1_200 }, FREEZE_AFTER_MS + 1_000);
    expect(state.request).toBe(false);
    state = nextFreeze(state, { frames: 100, packets: 1_300 }, FREEZE_AFTER_MS * 2 + 1);
    expect(state.request).toBe(true);
  });

  it('treats a static screen without packets as idle, not frozen', () => {
    let state = nextFreeze(idle, { frames: 100, packets: 1_000 }, 0);
    state = nextFreeze(state, { frames: 100, packets: 1_000 }, FREEZE_AFTER_MS * 2);
    expect(state.request).toBe(false);
  });

  it('clears once frames decode again', () => {
    let state = nextFreeze(idle, { frames: 100, packets: 1_000 }, 0);
    state = nextFreeze(state, { frames: 100, packets: 1_100 }, 2_000);
    state = nextFreeze(state, { frames: 130, packets: 1_200 }, 4_000);
    expect(state.progressAt).toBe(4_000);
    state = nextFreeze(state, { frames: 130, packets: 1_300 }, 5_000);
    expect(state.request).toBe(false);
  });

  it('resets when the share stops', () => {
    const state = nextFreeze({ frames: 10, packets: 10, progressAt: 0, requestedAt: null }, null, 9_000);
    expect(state).toEqual({ ...idle, request: false });
  });
});

describe('readShareFrames', () => {
  it('reads decoded frames and packets of the shared screen only', () => {
    const entries = [
      { id: 'cam', type: 'inbound-rtp', kind: 'video', trackIdentifier: 'camera', framesDecoded: 5, packetsReceived: 50 },
      { id: 'scr', type: 'inbound-rtp', kind: 'video', trackIdentifier: 'screen', framesDecoded: 9, packetsReceived: 90 },
    ];
    expect(readShareFrames(report(entries), 'screen')).toEqual({ frames: 9, packets: 90 });
    expect(readShareFrames(report(entries), null)).toBeNull();
    expect(readShareFrames(report(entries), 'gone')).toBeNull();
  });
});

describe('readShareSend', () => {
  it('reads the encoded bytes, time and target of the outbound stream fed by the shared track', () => {
    const entries = [
      { id: 'cam-src', type: 'media-source', kind: 'video', trackIdentifier: 'camera' },
      { id: 'scr-src', type: 'media-source', kind: 'video', trackIdentifier: 'screen' },
      { id: 'cam-out', type: 'outbound-rtp', kind: 'video', mediaSourceId: 'cam-src', bytesSent: 1, timestamp: 1, targetBitrate: 1 },
      { id: 'scr-out', type: 'outbound-rtp', kind: 'video', mediaSourceId: 'scr-src', bytesSent: 9_000, retransmittedBytesSent: 1_000, timestamp: 4_000, targetBitrate: 500_000 },
    ];
    expect(readShareSend(report(entries), 'screen')).toEqual({ trackId: 'screen', bytes: 8_000, timestamp: 4_000, targetBps: 500_000 });
    expect(readShareSend(report(entries), null)).toBeNull();
    expect(readShareSend(report(entries), 'gone')).toBeNull();
    expect(readShareSend(report([entries[1]!, { ...entries[3]!, targetBitrate: undefined }]), 'screen')).toBeNull();
  });
});

describe('nextShareFit', () => {
  function run(state: ShareFitState, kbps: number[], targetBps: number, start = 0): ShareFitState {
    let next = state;
    let bytes = next.last?.bytes ?? 0;
    let timestamp = next.last?.timestamp ?? start;
    if (!next.last) {
      next = nextShareFit(next, { trackId: 'screen', bytes, timestamp, targetBps }, timestamp);
    }
    for (const rate of kbps) {
      bytes += (rate * 1_000 * 2) / 8;
      timestamp += 2_000;
      next = nextShareFit(next, { trackId: 'screen', bytes, timestamp, targetBps }, timestamp);
    }
    return next;
  }

  const graceTicks = SHARE_FIT_GRACE_MS / 2_000;
  const warm = run(SHARE_FIT_IDLE, Array.from({ length: graceTicks }, () => 300), 300_000);

  it('ignores the overshoot while the bandwidth estimate is still ramping after the share starts', () => {
    expect(run(SHARE_FIT_IDLE, Array.from({ length: graceTicks - 1 }, () => 900), 300_000).step).toBe(0);
    expect(run(SHARE_FIT_IDLE, Array.from({ length: graceTicks + 2 }, () => 900), 300_000).step).toBe(1);
  });

  it('lowers the resolution one step after two ticks far above the target, down to the last step', () => {
    expect(run(warm, [900], 300_000).step).toBe(0);
    const first = run(warm, [900, 900], 300_000);
    expect(first.step).toBe(1);
    expect(run(first, [900, 900, 900, 900, 900, 900], 300_000).step).toBe(2);
  });

  it('ignores a single burst and a small excess over a low target', () => {
    expect(run(warm, [900, 300, 900, 300], 300_000).step).toBe(0);
    expect(run(warm, [200, 200, 200], 100_000).step).toBe(0);
  });

  it('goes back up only after a calm stretch with enough target for the larger size', () => {
    const lowered = run(warm, [900, 900], 300_000);
    const ticks = Array.from({ length: SHARE_FIT_RECOVER_MS / 2_000 + 1 }, () => 300);
    expect(run(lowered, ticks, 300_000).step).toBe(1);
    expect(run(lowered, ticks, 1_500_000).step).toBe(0);
  });

  it('forgets everything when the share stops and restarts its reading when the counter goes back', () => {
    const lowered = run(warm, [900, 900], 300_000);
    expect(nextShareFit(lowered, null, 0)).toEqual(SHARE_FIT_IDLE);
    const reset = nextShareFit({ ...lowered, hotTicks: 1 }, { trackId: 'screen', bytes: 0, timestamp: 99_000, targetBps: 300_000 }, 99_000);
    expect(reset).toMatchObject({ step: 1, hotTicks: 1, last: { bytes: 0, timestamp: 99_000 } });
  });

  it('starts over with a new grace when the shared track changes', () => {
    const lowered = run(warm, [900, 900], 300_000);
    const swapped = nextShareFit(lowered, { trackId: 'other', bytes: 999_999, timestamp: 30_000, targetBps: 300_000 }, 30_000);
    expect(swapped).toMatchObject({ step: 0, hotTicks: 0, trackId: 'other', since: 30_000 });
  });

  it('waits longer to raise the resolution again when it had to drop right after the last raise', () => {
    const lowered = run(warm, [900, 900], 300_000);
    const calm = (seconds: number) => Array.from({ length: seconds / 2 + 1 }, () => 300);
    const raised = run(lowered, calm(SHARE_FIT_RECOVER_MS / 1_000), 1_500_000);
    expect(raised.step).toBe(0);
    const dropped = run(raised, [900, 900], 300_000);
    expect(dropped).toMatchObject({ step: 1, recoverMs: SHARE_FIT_RECOVER_MS * 2 });
    expect(run(dropped, calm(SHARE_FIT_RECOVER_MS / 1_000), 1_500_000).step).toBe(1);
    expect(run(dropped, calm((SHARE_FIT_RECOVER_MS * 2) / 1_000), 1_500_000).step).toBe(0);
  });
});

describe('LoadAdapter', () => {
  function tick(cpu: number, total: number, frames: number, packets: number, voiceJitter = 0.005): RTCStatsReport {
    return report([
      outbound('1', cpu, total),
      { id: 'ra', type: 'remote-inbound-rtp', kind: 'audio', jitter: voiceJitter },
      { id: 'scr', type: 'inbound-rtp', kind: 'video', trackIdentifier: 'screen', framesDecoded: frames, packetsReceived: packets },
    ]);
  }

  it('lowers video, lightens voice processing and recovers a frozen share from one stats report per tick', () => {
    const adapter = new LoadAdapter();
    const context = { pressure: null, shareTrackId: 'screen' };
    expect(adapter.observe(tick(0, 10, 10, 100), context, 0)).toEqual({ level: 0, shareLevel: 0, shareFit: 0, light: false, keyFrame: false });
    expect(adapter.observe(tick(2, 12, 10, 150), context, 2_000).level).toBe(0);
    const third = adapter.observe(tick(4, 14, 10, 200), context, 4_000);
    expect(third.level).toBe(1);
    expect(third.keyFrame).toBe(true);
    adapter.observe(tick(6, 16, 20, 250), context, 6_000);
    const fifth = adapter.observe(tick(8, 18, 30, 300), context, 8_000);
    expect(fifth.level).toBe(2);
    expect(adapter.observe(tick(10, 20, 40, 350), context, 10_000).light).toBe(true);
  });

  it('lowers the share level only when the encoder itself is cpu limited, never for system pressure or playout glitches', () => {
    const adapter = new LoadAdapter();
    const pressured = { pressure: 'critical' as const, shareTrackId: null };
    let verdict = adapter.observe(report([playout(0, 10), outbound('2', 0, 10)]), pressured, 0);
    for (let index = 1; index <= 8; index += 1) {
      verdict = adapter.observe(report([playout(index * 0.2, 10 + index * 2), outbound('2', 0, 10 + index * 2)]), pressured, index * 2_000);
    }
    expect(verdict.level).toBe(3);
    expect(verdict.shareLevel).toBe(0);
    adapter.observe(report([playout(1.6, 28), outbound('2', 2, 28)]), pressured, 18_000);
    expect(adapter.observe(report([playout(1.6, 30), outbound('2', 4, 30)]), pressured, 20_000).shareLevel).toBe(1);
  });

  it('reports the share fit from the outbound stream of the shared track', () => {
    const adapter = new LoadAdapter();
    const context = { pressure: null, shareTrackId: null, sendTrackId: 'screen' };
    let fit = 0;
    for (let index = 0; index <= SHARE_FIT_GRACE_MS / 2_000 + 2; index += 1) {
      fit = adapter.observe(
        report([
          { id: 'src', type: 'media-source', kind: 'video', trackIdentifier: 'screen' },
          { id: 'out', type: 'outbound-rtp', kind: 'video', mediaSourceId: 'src', bytesSent: index * 250_000, timestamp: index * 2_000, targetBitrate: 300_000 },
        ]),
        context,
        index * 2_000,
      ).shareFit;
    }
    expect(fit).toBe(1);
    expect(adapter.observe(report([]), context, 40_000).shareFit).toBe(1);
    expect(adapter.observe(report([]), { ...context, sendTrackId: null }, 42_000).shareFit).toBe(0);
  });

  it('lightens voice processing on an audio-only call whose playout keeps glitching', () => {
    const adapter = new LoadAdapter();
    const context = { pressure: null, shareTrackId: null };
    let light = false;
    for (let index = 0; index < 6; index += 1) {
      light = adapter.observe(report([playout(index * 0.2, 10 + index * 2)]), context, index * 2_000).light;
    }
    expect(light).toBe(true);
  });

  it('ignores the encoder cpu limitation while the page is hidden', () => {
    const adapter = new LoadAdapter();
    const context = { pressure: null, shareTrackId: null, hidden: true };
    for (let index = 0; index < 8; index += 1) {
      expect(adapter.observe(tick(index * 2, 10 + index * 2, 0, 0), context, index * 2_000)).toMatchObject({ level: 0, light: false });
    }
  });

  it('keeps full voice processing when only the network jitters', () => {
    const adapter = new LoadAdapter();
    const context = { pressure: null, shareTrackId: null };
    for (let index = 0; index < 5; index += 1) {
      expect(adapter.observe(tick(0, 10 + index * 2, 0, 0, 0.2), context, index * 2_000).light).toBe(false);
    }
  });

  it('keeps full voice processing when jitter makes the incoming voice concealed without loss', () => {
    const adapter = new LoadAdapter();
    const context = { pressure: null, shareTrackId: null };
    for (let index = 0; index < 8; index += 1) {
      const voice = { id: 'iv', type: 'inbound-rtp', kind: 'audio', trackIdentifier: 'voice', concealedSamples: index * 9_600, totalSamplesReceived: index * 96_000, packetsReceived: index * 100, packetsLost: 0 };
      expect(adapter.observe(report([outbound('1', 0, 10 + index * 2), voice]), context, index * 2_000).light).toBe(false);
    }
  });
});
