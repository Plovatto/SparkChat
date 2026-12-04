export type QualityBars = 1 | 2 | 3;

export const STATS_INTERVAL_MS = 2_000;

export interface QualitySample {
  packetsReceived: number;
  packetsLost: number;
  pairId?: string;
  rttTotal?: number;
  rttResponses?: number;
  receiverReports?: Record<string, ReceiverReportMark>;
}

export interface ReceiverReportMark {
  lost: number | null;
  measurements: number | null;
  sent: number | null;
}

export interface QualityReading {
  bars: QualityBars;
  sample: QualitySample;
  lossRatio: number;
  rttMs: number | null;
  jitterMs: number | null;
  outboundLoss: number;
  audioPackets: number | null;
}

export const UNSTABLE_LOSS_RATIO = 0.05;
export const UNSTABLE_AFTER_MS = 4_000;
export const UNSTABLE_CALM_MS = 20_000;
export const UNSTABLE_MAX_CALM_MS = 120_000;
export const UNSTABLE_CALM_RESET_MS = 5 * 60_000;

export interface InstabilityState {
  unstable: boolean;
  highSince: number | null;
  lowSince: number | null;
  calmMs: number;
  calmSince: number | null;
}

export const STABLE: InstabilityState = { unstable: false, highSince: null, lowSince: null, calmMs: UNSTABLE_CALM_MS, calmSince: null };

function enteredCalm(state: InstabilityState, now: number): number {
  const reentered = state.calmSince !== null && now - state.calmSince < UNSTABLE_CALM_RESET_MS;
  return reentered ? Math.min(state.calmMs * 2, UNSTABLE_MAX_CALM_MS) : UNSTABLE_CALM_MS;
}

export function nextInstability(state: InstabilityState, lossRatio: number, now: number): InstabilityState {
  const windowStart = now - STATS_INTERVAL_MS;
  if (lossRatio > UNSTABLE_LOSS_RATIO) {
    const highSince = state.highSince ?? windowStart;
    if (state.unstable || now - highSince < UNSTABLE_AFTER_MS) {
      return { ...state, highSince, lowSince: null };
    }
    return { ...state, unstable: true, highSince, lowSince: null, calmMs: enteredCalm(state, now) };
  }
  if (!state.unstable) {
    return state.highSince === null && state.lowSince === null ? state : { ...state, highSince: null, lowSince: null };
  }
  const lowSince = state.lowSince ?? windowStart;
  if (now - lowSince >= state.calmMs) {
    return { ...state, unstable: false, highSince: null, lowSince: null, calmSince: now };
  }
  return { ...state, highSince: null, lowSince };
}

export const STALL_TICKS = 2;
export const STALL_ROUTE_TICKS = 3;
export const STALL_RETRY_TICKS = 15;

export interface StallState {
  packets: number | null;
  flowing: boolean;
  quietTicks: number;
  route: PairReceipt | null;
  routeQuietTicks: number;
  recoveredTick: number | null;
}

export interface StallReading {
  state: StallState;
  stalled: boolean;
  recover: boolean;
}

export const NO_STALL: StallState = { packets: null, flowing: false, quietTicks: 0, route: null, routeQuietTicks: 0, recoveredTick: null };

function routeQuietTicks(state: StallState, route: PairReceipt | null): number {
  const previous = state.route;
  const silent = previous !== null && route !== null && previous.pairId === route.pairId && route.bytesReceived <= previous.bytesReceived;
  return silent ? state.routeQuietTicks + 1 : 0;
}

export function nextStall(state: StallState, packets: number | null, route: PairReceipt | null, watching: boolean): StallReading {
  const routeQuiet = routeQuietTicks(state, route);
  const calm: StallReading = { state: { ...state, quietTicks: 0, route, routeQuietTicks: routeQuiet, recoveredTick: null }, stalled: false, recover: false };
  if (packets === null) {
    return calm;
  }
  const previous = state.packets;
  const arrived = previous === null || packets < previous ? packets > 0 : packets > previous;
  if (arrived || !watching || !state.flowing) {
    return { ...calm, state: { ...calm.state, packets, flowing: state.flowing || arrived } };
  }
  const quietTicks = state.quietTicks + 1;
  const stalled = quietTicks >= STALL_TICKS;
  const due = state.recoveredTick === null || quietTicks - state.recoveredTick >= STALL_RETRY_TICKS;
  const recover = stalled && due && routeQuiet >= STALL_ROUTE_TICKS;
  return { state: { packets, flowing: true, quietTicks, route, routeQuietTicks: routeQuiet, recoveredTick: recover ? quietTicks : state.recoveredTick }, stalled, recover };
}

function barsFor(value: number | null, good: number, fair: number): QualityBars {
  if (value === null || value < good) {
    return 3;
  }
  return value <= fair ? 2 : 1;
}

export function qualityBars(lossRatio: number, rttMs: number | null, jitterMs: number | null): QualityBars {
  const loss = barsFor(lossRatio * 100, 2, 5);
  const latency = barsFor(rttMs, 150, 300);
  const jitter = barsFor(jitterMs, 30, 50);
  return Math.min(loss, latency, jitter) as QualityBars;
}

function selectedPair(report: RTCStatsReport): Record<string, unknown> | undefined {
  let pair: Record<string, unknown> | undefined;
  report.forEach((entry: Record<string, unknown>) => {
    if (!pair && entry.type === 'transport' && typeof entry.selectedCandidatePairId === 'string') {
      pair = report.get(entry.selectedCandidatePairId) as Record<string, unknown> | undefined;
    }
  });
  if (!pair) {
    report.forEach((entry: Record<string, unknown>) => {
      if (entry.type === 'candidate-pair' && entry.nominated === true && entry.state === 'succeeded' && (!pair || entry.selected === true)) {
        pair = entry;
      }
    });
  }
  return pair;
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function pairRoundTrip(pair: Record<string, unknown> | undefined, previous: QualitySample | null): { rttMs: number | null; sample: Pick<QualitySample, 'pairId' | 'rttTotal' | 'rttResponses'> } {
  if (!pair) {
    return { rttMs: null, sample: {} };
  }
  const pairId = typeof pair.id === 'string' ? pair.id : undefined;
  const total = finite(pair.totalRoundTripTime);
  const responses = finite(pair.responsesReceived);
  const current = finite(pair.currentRoundTripTime);
  const sample: Pick<QualitySample, 'pairId' | 'rttTotal' | 'rttResponses'> = {};
  if (pairId !== undefined) {
    sample.pairId = pairId;
  }
  if (total !== null && responses !== null) {
    sample.rttTotal = total;
    sample.rttResponses = responses;
  }
  const samePair = previous !== null && pairId !== undefined && previous.pairId === pairId;
  const newResponses = samePair && responses !== null && previous.rttResponses !== undefined ? responses - previous.rttResponses : 0;
  if (samePair && total !== null && previous.rttTotal !== undefined && newResponses > 0 && total >= previous.rttTotal) {
    return { rttMs: ((total - previous.rttTotal) / newResponses) * 1000, sample };
  }
  return { rttMs: current === null ? null : current * 1000, sample };
}

function receiverReportMark(report: RTCStatsReport, entry: Record<string, unknown>): ReceiverReportMark {
  const local = typeof entry.localId === 'string' ? (report.get(entry.localId) as Record<string, unknown> | undefined) : undefined;
  return { lost: finite(entry.packetsLost), measurements: finite(entry.roundTripTimeMeasurements), sent: finite(local?.packetsSent) };
}

function isFreshReceiverReport(mark: ReceiverReportMark, previous: ReceiverReportMark | undefined): boolean {
  if (!previous) {
    return true;
  }
  if (mark.sent !== null && previous.sent !== null && mark.sent === previous.sent) {
    return false;
  }
  const comparable = (mark.lost !== null && previous.lost !== null) || (mark.measurements !== null && previous.measurements !== null);
  return !comparable || mark.lost !== previous.lost || mark.measurements !== previous.measurements;
}

export function readQuality(report: RTCStatsReport, previous: QualitySample | null): QualityReading {
  let packetsReceived = 0;
  let packetsLost = 0;
  let jitterMs: number | null = null;
  let outboundLoss = 0;
  let audioPackets: number | null = null;
  const receiverReports: Record<string, ReceiverReportMark> = {};

  report.forEach((entry: Record<string, unknown>) => {
    if (entry.type === 'inbound-rtp' && (entry.kind === 'audio' || entry.kind === 'video')) {
      const received = typeof entry.packetsReceived === 'number' ? entry.packetsReceived : 0;
      packetsReceived += received;
      packetsLost += typeof entry.packetsLost === 'number' ? Math.max(0, entry.packetsLost) : 0;
      if (entry.kind === 'audio') {
        audioPackets = (audioPackets ?? 0) + received;
      }
      if (entry.kind === 'audio' && typeof entry.jitter === 'number') {
        jitterMs = Math.max(jitterMs ?? 0, entry.jitter * 1000);
      }
    }
    if (entry.type === 'remote-inbound-rtp' && typeof entry.fractionLost === 'number' && Number.isFinite(entry.fractionLost)) {
      const mark = receiverReportMark(report, entry);
      if (typeof entry.id === 'string') {
        receiverReports[entry.id] = mark;
      }
      if (isFreshReceiverReport(mark, typeof entry.id === 'string' ? previous?.receiverReports?.[entry.id] : undefined)) {
        outboundLoss = Math.max(outboundLoss, Math.min(1, Math.max(0, entry.fractionLost)));
      }
    }
  });

  const roundTrip = pairRoundTrip(selectedPair(report), previous);
  const rttMs = roundTrip.rttMs;
  const sample: QualitySample = { packetsReceived, packetsLost, ...roundTrip.sample, receiverReports };
  const receivedDelta = previous ? Math.max(0, packetsReceived - previous.packetsReceived) : packetsReceived;
  const lostDelta = previous ? Math.max(0, packetsLost - previous.packetsLost) : packetsLost;
  const total = receivedDelta + lostDelta;
  const lossRatio = total > 0 ? lostDelta / total : 0;
  return { bars: qualityBars(Math.max(lossRatio, outboundLoss), rttMs, jitterMs), sample, lossRatio, rttMs, jitterMs, outboundLoss, audioPackets };
}

export function selectedPairRelayed(report: RTCStatsReport): boolean | null {
  const pair = selectedPair(report);
  if (!pair) {
    return null;
  }
  const local = report.get(String(pair.localCandidateId)) as Record<string, unknown> | undefined;
  const remote = report.get(String(pair.remoteCandidateId)) as Record<string, unknown> | undefined;
  if (!local && !remote) {
    return null;
  }
  return local?.candidateType === 'relay' || remote?.candidateType === 'relay';
}

export interface PairReceipt {
  pairId: unknown;
  bytesReceived: number;
}

export function selectedPairReceipt(report: RTCStatsReport): PairReceipt | null {
  const pair = selectedPair(report);
  const bytesReceived = finite(pair?.bytesReceived);
  return pair && bytesReceived !== null ? { pairId: pair.id, bytesReceived } : null;
}

export interface RelayState {
  relayed: boolean | null;
  pending: boolean | null;
}

export const RELAY_UNKNOWN: RelayState = { relayed: null, pending: null };

export function settledRelay({ relayed, pending }: RelayState): boolean | null {
  return pending === null ? relayed : null;
}

export function nextRelay(state: RelayState, reading: boolean | null): RelayState {
  if (reading === null) {
    return state;
  }
  if (state.relayed === null) {
    return { relayed: reading, pending: null };
  }
  if (reading === state.relayed) {
    return state.pending === null ? state : { relayed: state.relayed, pending: null };
  }
  if (state.pending === reading) {
    return { relayed: reading, pending: null };
  }
  return { relayed: state.relayed, pending: reading };
}

export type QualityTone = 'good' | 'fair' | 'poor';

export function qualityTone(bars: QualityBars): QualityTone {
  if (bars === 1) {
    return 'poor';
  }
  return bars === 2 ? 'fair' : 'good';
}
