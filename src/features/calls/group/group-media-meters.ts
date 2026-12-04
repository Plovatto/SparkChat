import type { monitorSpeaking } from '../lib/audio-level';
import {
  nextInstability,
  nextRelay,
  readQuality,
  RELAY_UNKNOWN,
  selectedPairRelayed,
  settledRelay,
  STABLE,
  type InstabilityState,
  type QualityBars,
  type QualitySample,
  type RelayState,
} from '../lib/call-stats';

export const DECRYPT_FAILURE_MS = 3_000;

export class SpeakingMeters {
  private readonly monitor: typeof monitorSpeaking;
  private readonly onChange: () => void;
  private readonly stops = new Map<string, () => void>();
  private readonly speaking = new Set<string>();

  constructor(monitor: typeof monitorSpeaking, onChange: () => void) {
    this.monitor = monitor;
    this.onChange = onChange;
  }

  watch(stream: MediaStream | null): void {
    if (!stream || this.stops.has(stream.id) || stream.getAudioTracks().length === 0) {
      return;
    }
    const { id } = stream;
    this.stops.set(
      id,
      this.monitor(stream, (speaking) => {
        if (!this.stops.has(id) || speaking === this.speaking.has(id)) {
          return;
        }
        if (speaking) {
          this.speaking.add(id);
        } else {
          this.speaking.delete(id);
        }
        this.onChange();
      }),
    );
  }

  unwatch(stream: MediaStream | null): void {
    if (!stream) {
      return;
    }
    this.stops.get(stream.id)?.();
    this.stops.delete(stream.id);
    this.speaking.delete(stream.id);
  }

  isSpeaking(stream: MediaStream | null): boolean {
    return stream !== null && this.speaking.has(stream.id);
  }

  stop(): void {
    for (const stop of this.stops.values()) {
      stop();
    }
    this.stops.clear();
    this.speaking.clear();
  }
}

interface FailingSender {
  since: number;
  timer: ReturnType<typeof setTimeout>;
}

export class DecryptWatch {
  private readonly now: () => number;
  private readonly onChange: () => void;
  private readonly onStuck: (senderId: string) => void;
  private readonly failing = new Map<string, FailingSender>();
  private readonly blocked = new Set<string>();

  constructor(now: () => number, onChange: () => void, onStuck: (senderId: string) => void) {
    this.now = now;
    this.onChange = onChange;
    this.onStuck = onStuck;
  }

  failed(senderId: string): void {
    const now = this.now();
    const entry = this.failing.get(senderId);
    if (entry) {
      clearTimeout(entry.timer);
    }
    const since = entry?.since ?? now;
    this.failing.set(senderId, { since, timer: setTimeout(() => this.forget(senderId), DECRYPT_FAILURE_MS) });
    if (now - since < DECRYPT_FAILURE_MS) {
      return;
    }
    if (!this.blocked.has(senderId)) {
      this.blocked.add(senderId);
      this.onChange();
    }
    this.onStuck(senderId);
  }

  decrypting(senderId: string): boolean {
    return !this.blocked.has(senderId);
  }

  forget(senderId: string): void {
    const entry = this.failing.get(senderId);
    if (entry) {
      clearTimeout(entry.timer);
      this.failing.delete(senderId);
    }
    if (this.blocked.delete(senderId)) {
      this.onChange();
    }
  }

  stop(): void {
    for (const { timer } of this.failing.values()) {
      clearTimeout(timer);
    }
    this.failing.clear();
    this.blocked.clear();
  }
}

export interface LinkReading {
  quality: QualityBars;
  unstable: boolean;
  downlinkUnstable: boolean;
  uplinkUnstable: boolean;
}

export class LinkMeter {
  private sample: QualitySample | null = null;
  private downlink: InstabilityState = STABLE;
  private uplink: InstabilityState = STABLE;
  private relay: RelayState = RELAY_UNKNOWN;

  get downlinkUnstable(): boolean {
    return this.downlink.unstable;
  }

  get uplinkUnstable(): boolean {
    return this.uplink.unstable;
  }

  get unstable(): boolean {
    return this.downlink.unstable || this.uplink.unstable;
  }

  get relayed(): boolean | null {
    return settledRelay(this.relay);
  }

  read(report: RTCStatsReport, hidden: boolean, now: number): LinkReading {
    const reading = readQuality(report, this.sample);
    this.sample = reading.sample;
    this.relay = nextRelay(this.relay, selectedPairRelayed(report));
    if (!hidden) {
      this.downlink = nextInstability(this.downlink, reading.lossRatio, now);
      this.uplink = nextInstability(this.uplink, reading.outboundLoss, now);
    }
    return { quality: reading.bars, unstable: this.unstable, downlinkUnstable: this.downlinkUnstable, uplinkUnstable: this.uplinkUnstable };
  }

  reset(): void {
    this.sample = null;
    this.downlink = STABLE;
    this.uplink = STABLE;
    this.relay = RELAY_UNKNOWN;
  }
}
