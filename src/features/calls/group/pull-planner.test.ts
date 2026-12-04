import { describe, expect, it } from 'vitest';
import type { SfuTrackKind, SimulcastLayer } from '../api/sfu-api';
import type { GroupParticipant } from './group-call-state';
import { MAX_PULLS_PER_REQUEST, PULL_RETRY_MS, planPulls, pullRetryDelay, retiredPulls, type OpenPull, type PullInputs } from './pull-planner';

interface PersonOptions {
  camera?: boolean;
  screen?: boolean;
  live?: boolean;
}

function person(userId: string, { camera = false, screen = false, live = true }: PersonOptions = {}): GroupParticipant {
  return { userId, joinedAt: '2026-12-01T00:00:00.000Z', live, media: { muted: false, camera, screen } };
}

const me = person('me', { camera: true });
const bob = (options?: PersonOptions) => person('bob', options);
const carol = (options?: PersonOptions) => person('carol', options);
const dave = (options?: PersonOptions) => person('dave', options);

function inputs(overrides: Partial<PullInputs> = {}): PullInputs {
  return { selfId: 'me', participants: [me, bob()], screenOwner: null, open: [], inFlight: [], preferred: new Map(), forceLow: false, graced: new Set(), stale: new Set(), ...overrides };
}

function pull(userId: string, kind: SfuTrackKind, mid: string, layer: SimulcastLayer | null = null, source: string | null = null): OpenPull {
  return { userId, kind, mid, layer, source };
}

const SEVEN_PEERS = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7'];

function eightWithCameras(overrides: Partial<PullInputs> = {}): PullInputs {
  return inputs({ participants: [me, ...SEVEN_PEERS.map((userId) => person(userId, { camera: true }))], ...overrides });
}

describe('planPulls', () => {
  it('pulls audio for every live peer, cameras only when on and never itself', () => {
    expect(planPulls(inputs({ participants: [me, bob({ camera: true }), carol({ camera: false }), dave({ live: false })] })).add)
      .toEqual([{ userId: 'bob', kind: 'audio' }, { userId: 'carol', kind: 'audio' }, { userId: 'bob', kind: 'camera', layer: 'high' }]);
  });

  it('pulls only audio from a peer that has not reported its media', () => {
    expect(planPulls(inputs({ participants: [me, { ...bob(), media: null }] })).add).toEqual([{ userId: 'bob', kind: 'audio' }]);
  });

  it('closes pulls of people who left or turned the camera off and re-layers on forceLow', () => {
    const plan = planPulls(inputs({ open: [pull('bob', 'camera', 'm1', 'high'), pull('eve', 'audio', 'm2')], participants: [me, bob({ camera: true })], forceLow: true }));
    expect(plan.close).toEqual(['m2']);
    expect(plan.layers).toEqual([{ mid: 'm1', layer: 'low' }]);
  });

  it('closes pulls of peers that went not live, turned the camera off or stopped sharing', () => {
    const plan = planPulls(inputs({
      participants: [me, bob(), carol({ live: false })],
      open: [pull('bob', 'audio', 'm1'), pull('bob', 'camera', 'm2', 'high'), pull('bob', 'screen', 'm3'), pull('carol', 'audio', 'm4')],
    }));
    expect(plan).toEqual({ add: [], close: ['m2', 'm3', 'm4'], layers: [] });
  });

  it('closes the old screen and pulls the new one when the owner changes', () => {
    const plan = planPulls(inputs({
      participants: [me, bob(), carol({ screen: true })],
      screenOwner: 'carol',
      open: [pull('bob', 'audio', 'm1'), pull('carol', 'audio', 'm2'), pull('bob', 'screen', 'm3')],
    }));
    expect(plan).toEqual({ add: [{ userId: 'carol', kind: 'screen' }], close: ['m3'], layers: [] });
  });

  it('adds nothing that is already open or in flight', () => {
    const plan = planPulls(inputs({
      participants: [me, bob({ camera: true }), carol()],
      open: [pull('bob', 'audio', 'm1')],
      inFlight: [{ userId: 'bob', kind: 'camera' }],
    }));
    expect(plan).toEqual({ add: [{ userId: 'carol', kind: 'audio' }], close: [], layers: [] });
  });

  it('uses the preferred camera layer unless low is forced', () => {
    const participants = [me, bob({ camera: true }), carol({ camera: true })];
    const preferred = new Map<string, SimulcastLayer>([['bob', 'low'], ['carol', 'low']]);
    const open = [pull('carol', 'camera', 'm1', 'high')];
    const plan = planPulls(inputs({ participants, preferred, open }));
    expect(plan.add).toContainEqual({ userId: 'bob', kind: 'camera', layer: 'low' });
    expect(plan.layers).toEqual([{ mid: 'm1', layer: 'low' }]);
    expect(planPulls(inputs({ participants, forceLow: true })).add).toContainEqual({ userId: 'carol', kind: 'camera', layer: 'low' });
  });

  it('leaves an open camera on its current layer alone', () => {
    const plan = planPulls(inputs({ participants: [me, bob({ camera: true })], open: [pull('bob', 'audio', 'm1'), pull('bob', 'camera', 'm2', 'high')] }));
    expect(plan).toEqual({ add: [], close: [], layers: [] });
  });

  it('pulls the screen of its owner and caps a request at 16 items', () => {
    expect(planPulls(inputs({ screenOwner: 'bob' })).add).toContainEqual({ userId: 'bob', kind: 'screen' });
    expect(planPulls(eightWithCameras()).add.length).toBeLessThanOrEqual(16);
  });

  it('pulls the screen audio of the owner only when the server lists that source', () => {
    const sharing = { ...bob({ screen: true }), sources: { screen: 's1', screenAudio: 'sa1' } };
    expect(planPulls(inputs({ participants: [me, sharing], screenOwner: 'bob' })).add).toEqual([
      { userId: 'bob', kind: 'audio' },
      { userId: 'bob', kind: 'screen', source: 's1' },
      { userId: 'bob', kind: 'screenAudio', source: 'sa1' },
    ]);
    expect(planPulls(inputs({ participants: [me, { ...bob({ screen: true }), sources: { screen: 's1' } }], screenOwner: 'bob' })).add).not.toContainEqual(expect.objectContaining({ kind: 'screenAudio' }));
  });

  it('closes the screen audio when the owner stops sharing', () => {
    const plan = planPulls(inputs({ open: [pull('bob', 'audio', 'm1'), pull('bob', 'screenAudio', 'm2', null, 'sa1')] }));
    expect(plan).toEqual({ add: [], close: ['m2'], layers: [] });
  });

  it('never pulls its own screen', () => {
    expect(planPulls(inputs({ screenOwner: 'me' })).add).toEqual([{ userId: 'bob', kind: 'audio' }]);
  });

  it('orders audio first, then the screen, then cameras within the request limit', () => {
    const { add } = planPulls(eightWithCameras({ screenOwner: 'p7' }));
    expect(add.map((item) => item.kind)).toEqual([...SEVEN_PEERS.map(() => 'audio'), 'screen', ...SEVEN_PEERS.map(() => 'camera')]);
    expect(add.length).toBeLessThanOrEqual(MAX_PULLS_PER_REQUEST);
  });

  it('keeps video pulls within one per peer plus one while a departed pull is still in flight', () => {
    const { add } = planPulls(inputs({
      participants: [me, bob({ camera: true }), carol({ camera: true, screen: true })],
      screenOwner: 'carol',
      inFlight: [{ userId: 'eve', kind: 'screen' }, { userId: 'eve', kind: 'audio' }],
    }));
    expect(add).toEqual([
      { userId: 'bob', kind: 'audio' },
      { userId: 'carol', kind: 'screen' },
      { userId: 'bob', kind: 'camera', layer: 'high' },
    ]);
  });

  it('does not add a wanted pull again while it is listed in flight for closing', () => {
    const plan = planPulls(inputs({ inFlight: [{ userId: 'bob', kind: 'audio' }] }));
    expect(plan).toEqual({ add: [], close: [], layers: [] });
  });

  it('keeps the pulls of a listed peer that went not live during the grace but pulls nothing new from it', () => {
    const plan = planPulls(inputs({
      participants: [me, bob({ live: false, camera: true }), carol({ live: false })],
      open: [pull('bob', 'audio', 'm1')],
      graced: new Set(['bob', 'carol']),
    }));
    expect(plan).toEqual({ add: [], close: [], layers: [] });
  });

  it('replaces a stale pull with a new one for the same track', () => {
    const plan = planPulls(inputs({ open: [pull('bob', 'audio', 'm1')], stale: new Set(['m1']) }));
    expect(plan).toEqual({ add: [{ userId: 'bob', kind: 'audio' }], close: ['m1'], layers: [] });
  });

  it('replaces a pull when the peer published its track again and carries the source on new pulls', () => {
    const republished = { ...bob({ camera: true }), sources: { audio: 'a2', camera: 'c1' } };
    const plan = planPulls(inputs({ participants: [me, republished], open: [pull('bob', 'audio', 'm1', null, 'a1'), pull('bob', 'camera', 'm2', 'high', 'c1')] }));
    expect(plan).toEqual({ add: [{ userId: 'bob', kind: 'audio', source: 'a2' }], close: ['m1'], layers: [] });
  });

  it('keeps a pull opened before the source was known', () => {
    const plan = planPulls(inputs({ participants: [me, { ...bob(), sources: { audio: 'a1' } }], open: [pull('bob', 'audio', 'm1')] }));
    expect(plan).toEqual({ add: [], close: [], layers: [] });
  });

  it('lists the open pulls that are no longer wanted', () => {
    const roster = inputs({ participants: [me, bob({ camera: false }), carol({ live: false })], graced: new Set(['carol']) });
    expect(retiredPulls(roster, [pull('bob', 'audio', 'm1'), pull('bob', 'camera', 'm2', 'high'), pull('carol', 'audio', 'm3'), pull('eve', 'audio', 'm4')])).toEqual(['m2', 'm4']);
  });

  it('counts a pull that is both open and in flight only once', () => {
    const { add } = planPulls(inputs({
      participants: [me, bob(), carol()],
      open: [pull('bob', 'audio', 'm1')],
      inFlight: [{ userId: 'bob', kind: 'audio' }],
    }));
    expect(add).toEqual([{ userId: 'carol', kind: 'audio' }]);
  });
});

describe('pullRetryDelay', () => {
  it('backs off and then stays at the longest delay', () => {
    expect(PULL_RETRY_MS).toEqual([500, 1_000, 2_000, 4_000, 8_000]);
    expect([1, 2, 3, 4, 5, 6, 50].map(pullRetryDelay)).toEqual([500, 1_000, 2_000, 4_000, 8_000, 8_000, 8_000]);
    expect(pullRetryDelay(0)).toBe(500);
  });
});
