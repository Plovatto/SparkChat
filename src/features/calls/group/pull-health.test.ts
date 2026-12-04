import { describe, expect, it } from 'vitest';
import { PullHealth, STALE_PULL_MS } from './pull-health';

function report(entries: Array<Record<string, unknown>>): RTCStatsReport {
  return new Map(entries.map((entry, index) => [String(index), entry]));
}

const inbound = (mid: string, packetsReceived: number) => ({ type: 'inbound-rtp', mid, packetsReceived });
const tracks = [
  { mid: '3', trackId: 'track-3' },
  { mid: '4', trackId: 'track-4' },
];

describe('PullHealth', () => {
  it('flags a pull that stopped receiving after it was live, once', () => {
    const health = new PullHealth();

    expect(health.read(report([inbound('3', 10), inbound('4', 10)]), tracks, 0)).toEqual([]);
    expect(health.read(report([inbound('3', 20), inbound('4', 10)]), tracks, 1_000)).toEqual([]);
    expect(health.read(report([inbound('3', 30), inbound('4', 10)]), tracks, STALE_PULL_MS - 1)).toEqual([]);
    expect(health.read(report([inbound('3', 40), inbound('4', 10)]), tracks, STALE_PULL_MS)).toEqual(['4']);
    expect(health.read(report([inbound('3', 50), inbound('4', 10)]), tracks, STALE_PULL_MS * 3)).toEqual([]);
  });

  it('never flags a pull that has not received anything yet', () => {
    const health = new PullHealth();

    health.read(report([inbound('3', 0)]), tracks, 0);

    expect(health.read(report([inbound('3', 0)]), tracks, STALE_PULL_MS * 2)).toEqual([]);
  });

  it('matches streams by track id when the stats carry no mid and forgets closed pulls', () => {
    const health = new PullHealth();
    const byTrack = (trackIdentifier: string, packetsReceived: number) => ({ type: 'inbound-rtp', trackIdentifier, packetsReceived });

    health.read(report([byTrack('track-3', 5)]), tracks, 0);
    expect(health.read(report([byTrack('track-3', 5)]), tracks, STALE_PULL_MS)).toEqual(['3']);

    health.read(report([byTrack('track-4', 5)]), [{ mid: '4', trackId: 'track-4' }], 0);
    expect(health.read(report([byTrack('track-4', 5)]), [], STALE_PULL_MS)).toEqual([]);
    expect(health.read(report([byTrack('track-4', 5)]), [{ mid: '4', trackId: 'track-4' }], STALE_PULL_MS * 2)).toEqual([]);
  });
});
