import type { SfuRemoteTrackRef } from './group-sfu-route';

export const STALE_PULL_MS = 8_000;

interface Flow {
  packets: number;
  changedAt: number;
  live: boolean;
}

function receivedPackets(report: RTCStatsReport, tracks: readonly SfuRemoteTrackRef[]): Map<string, number> {
  const midOfTrack = new Map(tracks.map(({ mid, trackId }) => [trackId, mid]));
  const packets = new Map<string, number>();
  report.forEach((stat: Record<string, unknown>) => {
    if (stat.type !== 'inbound-rtp' || typeof stat.packetsReceived !== 'number') {
      return;
    }
    const mid = typeof stat.mid === 'string' ? stat.mid : typeof stat.trackIdentifier === 'string' ? midOfTrack.get(stat.trackIdentifier) : undefined;
    if (mid !== undefined) {
      packets.set(mid, (packets.get(mid) ?? 0) + stat.packetsReceived);
    }
  });
  return packets;
}

export class PullHealth {
  private flows = new Map<string, Flow>();

  read(report: RTCStatsReport, tracks: readonly SfuRemoteTrackRef[], now: number): string[] {
    const packets = receivedPackets(report, tracks);
    const next = new Map<string, Flow>();
    const stale: string[] = [];
    for (const mid of new Set(tracks.map((track) => track.mid))) {
      const count = packets.get(mid);
      const previous = this.flows.get(mid);
      if (count === undefined) {
        if (previous) {
          next.set(mid, previous);
        }
        continue;
      }
      if (!previous || count > previous.packets) {
        next.set(mid, { packets: count, changedAt: now, live: count > 0 });
        continue;
      }
      if (previous.live && now - previous.changedAt >= STALE_PULL_MS) {
        stale.push(mid);
        next.set(mid, { packets: count, changedAt: now, live: false });
        continue;
      }
      next.set(mid, previous);
    }
    this.flows = next;
    return stale;
  }

  reset(): void {
    this.flows.clear();
  }
}
