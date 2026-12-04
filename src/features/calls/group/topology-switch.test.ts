import { describe, expect, it } from 'vitest';
import { DIRECT_LINGER_MS, SFU_CUTOVER_TIMEOUT_MS, planTopology, type TopologyInputs } from './topology-switch';

function at(overrides: Partial<TopologyInputs> = {}): TopologyInputs {
  return {
    topology: 'sfu',
    others: ['bob', 'carol'],
    liveOthers: ['bob', 'carol'],
    sfu: 'none',
    sfuMediaFrom: new Set(),
    direct: 'none',
    directPeer: null,
    route: null,
    readySent: null,
    cutoverExpired: false,
    directLingerExpired: false,
    ...overrides,
  };
}

const alone = (overrides: Partial<TopologyInputs> = {}) => at({ others: [], liveOthers: [], ...overrides });
const pair = (overrides: Partial<TopologyInputs> = {}) => at({ others: ['bob'], liveOthers: ['bob'], ...overrides });

describe('planTopology with a direct topology', () => {
  it('opens the direct link to the only other participant', () => {
    expect(planTopology(pair({ topology: 'direct' }))).toEqual([{ type: 'open-direct', peerId: 'bob' }]);
  });

  it('reopens a failed direct link', () => {
    expect(planTopology(pair({ topology: 'direct', direct: 'failed', directPeer: 'bob' }))).toEqual([{ type: 'open-direct', peerId: 'bob' }]);
  });

  it('waits while the direct link connects and routes once connected', () => {
    expect(planTopology(pair({ topology: 'direct', direct: 'connecting', directPeer: 'bob' }))).toEqual([]);
    expect(planTopology(pair({ topology: 'direct', direct: 'connected', directPeer: 'bob' }))).toEqual([{ type: 'route', route: 'direct' }]);
    expect(planTopology(pair({ topology: 'direct', direct: 'connected', directPeer: 'bob', route: 'direct' }))).toEqual([]);
  });

  it('closes the sfu once direct is final', () => {
    expect(planTopology(pair({ topology: 'direct', direct: 'connected', directPeer: 'bob', sfu: 'connected', route: 'direct' })))
      .toEqual([{ type: 'close-sfu' }]);
    expect(planTopology(pair({ topology: 'direct', direct: 'connected', directPeer: 'bob', sfu: 'failed', route: 'sfu' })))
      .toEqual([{ type: 'route', route: 'direct' }, { type: 'close-sfu' }]);
  });

  it('replaces a link to somebody who is no longer the other participant', () => {
    expect(planTopology(pair({ topology: 'direct', direct: 'connected', directPeer: 'carol', route: 'direct' })))
      .toEqual([{ type: 'close-direct' }, { type: 'route', route: null }, { type: 'open-direct', peerId: 'bob' }]);
    expect(planTopology(pair({ topology: 'direct', direct: 'connecting', directPeer: 'carol' })))
      .toEqual([{ type: 'close-direct' }, { type: 'open-direct', peerId: 'bob' }]);
    expect(planTopology(pair({ topology: 'direct', direct: 'connected', directPeer: 'carol', sfu: 'connected', route: 'sfu' })))
      .toEqual([{ type: 'close-direct' }, { type: 'open-direct', peerId: 'bob' }, { type: 'close-sfu' }]);
  });

  it('opens a direct link only to a live peer and keeps an existing one', () => {
    expect(planTopology(pair({ topology: 'direct', liveOthers: [] }))).toEqual([]);
    expect(planTopology(pair({ topology: 'direct', liveOthers: [], direct: 'failed', directPeer: 'bob' }))).toEqual([]);
    expect(planTopology(pair({ topology: 'direct', liveOthers: [], direct: 'connected', directPeer: 'bob', route: 'direct' }))).toEqual([]);
    expect(planTopology(pair({ topology: 'direct', liveOthers: [], direct: 'connected', directPeer: 'carol', route: 'direct' })))
      .toEqual([{ type: 'close-direct' }, { type: 'route', route: null }]);
  });

  it('closes both links and clears the route when nobody else is there', () => {
    expect(planTopology(alone({ topology: 'direct', direct: 'connected', directPeer: 'bob', sfu: 'connected', route: 'direct' })))
      .toEqual([{ type: 'route', route: null }, { type: 'close-direct' }, { type: 'close-sfu' }]);
    expect(planTopology(alone({ topology: 'direct' }))).toEqual([]);
  });
});

describe('planTopology with an sfu topology', () => {
  const upgrading = (overrides: Partial<TopologyInputs> = {}) => at({ direct: 'connected', directPeer: 'bob', route: 'direct', ...overrides });

  it('keeps the direct link until SFU media from the old peer decrypts (2 to 3)', () => {
    expect(planTopology(upgrading({ sfu: 'none' }))).toEqual([{ type: 'open-sfu' }]);
    expect(planTopology(upgrading({ sfu: 'connected' }))).toEqual([{ type: 'arm-cutover' }]);
    expect(planTopology(upgrading({ sfu: 'connected', sfuMediaFrom: new Set(['bob']) })))
      .toEqual([{ type: 'route', route: 'sfu' }, { type: 'linger-direct' }, { type: 'ready', topology: 'sfu' }]);
  });

  it('keeps the direct link for a moment after moving to the sfu so the peer can follow', () => {
    const moved = upgrading({ sfu: 'connected', route: 'sfu', readySent: 'sfu', sfuMediaFrom: new Set(['bob']) });
    expect(planTopology(moved)).toEqual([{ type: 'linger-direct' }]);
    expect(planTopology({ ...moved, directLingerExpired: true })).toEqual([{ type: 'close-direct' }]);
    expect(planTopology({ ...moved, direct: 'failed' })).toEqual([{ type: 'close-direct' }]);
    expect(planTopology({ ...moved, others: ['carol', 'dave'], liveOthers: ['carol', 'dave'] })).toEqual([{ type: 'close-direct' }]);
    expect(DIRECT_LINGER_MS).toBe(3_000);
  });

  it('does not cut over on media from somebody other than the direct peer', () => {
    expect(planTopology(upgrading({ sfu: 'connected', sfuMediaFrom: new Set(['carol']) }))).toEqual([{ type: 'arm-cutover' }]);
  });

  it('waits for the sfu to connect before arming the cutover', () => {
    expect(planTopology(upgrading({ sfu: 'connecting' }))).toEqual([]);
  });

  it('routes the direct link if it connects while the sfu is still coming up', () => {
    expect(planTopology(upgrading({ sfu: 'connecting', route: null }))).toEqual([{ type: 'route', route: 'direct' }]);
  });

  it('cuts over after the timeout even without SFU media', () => {
    expect(planTopology(upgrading({ sfu: 'connected', cutoverExpired: true })))
      .toEqual([{ type: 'route', route: 'sfu' }, { type: 'linger-direct' }, { type: 'ready', topology: 'sfu' }]);
    expect(SFU_CUTOVER_TIMEOUT_MS).toBe(10_000);
  });

  it('does not report ready twice during a cutover', () => {
    expect(planTopology(upgrading({ sfu: 'connected', cutoverExpired: true, readySent: 'sfu' })))
      .toEqual([{ type: 'route', route: 'sfu' }, { type: 'linger-direct' }]);
  });

  it('routes the sfu and reports ready once when there is no direct link', () => {
    expect(planTopology(at({ sfu: 'connecting' }))).toEqual([]);
    expect(planTopology(at({ sfu: 'connected' }))).toEqual([{ type: 'route', route: 'sfu' }, { type: 'ready', topology: 'sfu' }]);
    expect(planTopology(at({ sfu: 'connected', route: 'sfu', readySent: 'sfu' }))).toEqual([]);
  });

  it('asks to open a failed sfu link again', () => {
    expect(planTopology(at({ sfu: 'failed', route: 'sfu', readySent: 'sfu' }))).toEqual([{ type: 'open-sfu' }]);
  });

  it('does not cut over to an sfu that is no longer connected', () => {
    expect(planTopology(upgrading({ sfu: 'failed', cutoverExpired: true }))).toEqual([{ type: 'open-sfu' }]);
  });

  it('drops the direct attempt when the server returns to sfu', () => {
    expect(planTopology(pair({ direct: 'connecting', directPeer: 'bob', sfu: 'connected', route: 'sfu' })))
      .toEqual([{ type: 'close-direct' }, { type: 'ready', topology: 'sfu' }]);
  });

  it('drops a failed direct link left over from an upgrade', () => {
    expect(planTopology(at({ direct: 'failed', directPeer: 'bob', sfu: 'connecting', route: 'direct' })))
      .toEqual([{ type: 'close-direct' }]);
  });
});

describe('planTopology while moving back to direct', () => {
  const downgrading = (overrides: Partial<TopologyInputs> = {}) => pair({ topology: 'to-direct', sfu: 'connected', route: 'sfu', ...overrides });

  it('builds direct, reports ready once and keeps the SFU', () => {
    expect(planTopology(downgrading({ direct: 'none' }))).toEqual([{ type: 'open-direct', peerId: 'bob' }]);
    expect(planTopology(downgrading({ direct: 'connecting', directPeer: 'bob' }))).toEqual([]);
    expect(planTopology(downgrading({ direct: 'connected', directPeer: 'bob' })))
      .toEqual([{ type: 'route', route: 'direct' }, { type: 'ready', topology: 'direct' }]);
    expect(planTopology(downgrading({ direct: 'connected', directPeer: 'bob', route: 'direct', readySent: 'direct' }))).toEqual([]);
  });

  it('reports ready direct even after having reported ready sfu', () => {
    expect(planTopology(downgrading({ direct: 'connected', directPeer: 'bob', route: 'direct', readySent: 'sfu' })))
      .toEqual([{ type: 'ready', topology: 'direct' }]);
  });

  it('falls back to the SFU route when the direct attempt fails', () => {
    expect(planTopology(downgrading({ direct: 'failed', directPeer: 'bob', route: 'direct' })))
      .toEqual([{ type: 'route', route: 'sfu' }]);
  });

  it('opens the SFU as a fallback after a reload while still trying direct', () => {
    for (const sfu of ['none', 'failed'] as const) {
      expect(planTopology(downgrading({ sfu, route: null }))).toEqual([{ type: 'open-sfu' }, { type: 'open-direct', peerId: 'bob' }]);
      expect(planTopology(downgrading({ sfu, route: null, direct: 'connecting', directPeer: 'bob' }))).toEqual([{ type: 'open-sfu' }]);
    }
  });

  it('replaces a link to somebody who is no longer the other participant', () => {
    expect(planTopology(downgrading({ direct: 'connected', directPeer: 'carol', route: 'direct' }))).toEqual([
      { type: 'close-direct' },
      { type: 'route', route: null },
      { type: 'route', route: 'sfu' },
      { type: 'open-direct', peerId: 'bob' },
    ]);
    expect(planTopology(downgrading({ direct: 'connected', directPeer: 'carol' })))
      .toEqual([{ type: 'close-direct' }, { type: 'open-direct', peerId: 'bob' }]);
  });

  it('opens a direct link only to a live peer and keeps an existing one', () => {
    expect(planTopology(downgrading({ liveOthers: [] }))).toEqual([]);
    expect(planTopology(downgrading({ liveOthers: [], direct: 'connected', directPeer: 'bob' })))
      .toEqual([{ type: 'route', route: 'direct' }, { type: 'ready', topology: 'direct' }]);
  });

  it('does not open a direct link without exactly one other participant', () => {
    expect(planTopology(at({ topology: 'to-direct', sfu: 'connected', route: 'sfu' }))).toEqual([]);
    expect(planTopology(alone({ topology: 'to-direct', sfu: 'connected', route: 'sfu' }))).toEqual([]);
  });
});
