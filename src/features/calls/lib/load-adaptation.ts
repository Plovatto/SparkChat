export type LoadLevel = 0 | 1 | 2 | 3;
export type PressureState = 'nominal' | 'fair' | 'serious' | 'critical';

export interface LoadStatsSample {
  durations: Record<string, { cpu: number; total: number }>;
}

export interface LoadReading {
  cpuRatio: number;
  playoutRatio: number;
  sample: LoadStatsSample;
}

export interface LoadSample {
  cpuRatio: number;
  playoutRatio?: number;
  pressure: PressureState | null;
  hidden?: boolean;
}

export interface LoadState {
  level: LoadLevel;
  hotTicks: number;
  calmSince: number | null;
}

export const LOAD_CALM: LoadState = { level: 0, hotTicks: 0, calmSince: null };
export const LOAD_HOT_RATIO = 0.3;
export const LOAD_COOL_RATIO = 0.05;
export const LOAD_HOT_TICKS = 2;
export const LOAD_RECOVER_MS = 20_000;
export const MAX_LOAD_LEVEL: LoadLevel = 3;
export const PLAYOUT_GLITCH_HOT_RATIO = 0.02;
export const PLAYOUT_GLITCH_COOL_RATIO = 0.01;

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function durationTotals(value: unknown): { cpu: number; total: number } | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  let total = 0;
  for (const amount of Object.values(value as Record<string, unknown>)) {
    total += finite(amount) ?? 0;
  }
  return { cpu: finite((value as Record<string, unknown>).cpu) ?? 0, total };
}

function playoutTotals(entry: Record<string, unknown>): { cpu: number; total: number } | null {
  const synthesized = finite(entry.synthesizedSamplesDuration);
  const total = finite(entry.totalSamplesDuration);
  return synthesized === null || total === null ? null : { cpu: synthesized, total };
}

function shareSince(before: { cpu: number; total: number } | undefined, totals: { cpu: number; total: number }): number {
  const elapsed = before ? totals.total - before.total : 0;
  return before && elapsed > 0 ? Math.min(1, Math.max(0, (totals.cpu - before.cpu) / elapsed)) : 0;
}

export function readLoad(report: RTCStatsReport, previous: LoadStatsSample | null): LoadReading {
  const durations: LoadStatsSample['durations'] = {};
  let cpuRatio = 0;
  let playoutRatio = 0;
  report.forEach((entry: Record<string, unknown>) => {
    if (entry.type === 'outbound-rtp' && entry.kind === 'video') {
      const key = typeof entry.mid === 'string' ? entry.mid : typeof entry.id === 'string' ? entry.id : '';
      const totals = durationTotals(entry.qualityLimitationDurations);
      if (!totals) {
        if (entry.qualityLimitationReason === 'cpu') {
          cpuRatio = 1;
        }
        return;
      }
      durations[key] = totals;
      cpuRatio = Math.max(cpuRatio, shareSince(previous?.durations[key], totals));
    } else if (entry.type === 'media-playout') {
      const totals = playoutTotals(entry);
      if (!totals) {
        return;
      }
      const key = `playout:${typeof entry.id === 'string' ? entry.id : ''}`;
      durations[key] = totals;
      playoutRatio = Math.max(playoutRatio, shareSince(previous?.durations[key], totals));
    }
  });
  return { cpuRatio, playoutRatio, sample: { durations } };
}

function isHot(sample: LoadSample): boolean {
  return sample.cpuRatio >= LOAD_HOT_RATIO || (sample.playoutRatio ?? 0) >= PLAYOUT_GLITCH_HOT_RATIO || sample.pressure === 'serious' || sample.pressure === 'critical';
}

function isCool(sample: LoadSample): boolean {
  return sample.cpuRatio < LOAD_COOL_RATIO && (sample.playoutRatio ?? 0) < PLAYOUT_GLITCH_COOL_RATIO && sample.pressure !== 'serious' && sample.pressure !== 'critical';
}

export function nextLoad(state: LoadState, sample: LoadSample, now: number): LoadState {
  if (isHot(sample) && !sample.hidden) {
    const hotTicks = state.hotTicks + 1;
    if (hotTicks >= LOAD_HOT_TICKS && state.level < MAX_LOAD_LEVEL) {
      return { level: (state.level + 1) as LoadLevel, hotTicks: 0, calmSince: null };
    }
    return { level: state.level, hotTicks, calmSince: null };
  }
  if (!isCool(sample)) {
    return { level: state.level, hotTicks: 0, calmSince: null };
  }
  const calmSince = state.calmSince ?? now;
  if (state.level > 0 && now - calmSince >= LOAD_RECOVER_MS) {
    return { level: (state.level - 1) as LoadLevel, hotTicks: 0, calmSince: now };
  }
  return { level: state.level, hotTicks: 0, calmSince };
}

export const SHARE_LOAD_FRAMERATE = [15, 8, 5, 3] as const;
export const SHARE_LOAD_BITRATE = [2_500_000, 1_800_000, 1_200_000, 800_000] as const;
export const SHARE_UNSTABLE_MAX_BITRATE = 1_000_000;
const SHARE_LOAD_BOX: ReadonlyArray<readonly [number, number]> = [
  [1920, 1080],
  [1920, 1080],
  [1280, 720],
  [1280, 720],
];

export type ShareFitStep = 0 | 1 | 2;
export const MAX_SHARE_FIT: ShareFitStep = 2;
export const SHARE_FIT_OVERSHOOT_RATIO = 1.5;
export const SHARE_FIT_MIN_EXCESS_BPS = 150_000;
export const SHARE_FIT_HOT_TICKS = 2;
export const SHARE_FIT_RECOVER_MS = 10_000;
export const SHARE_FIT_MAX_RECOVER_MS = 80_000;
export const SHARE_FIT_FLAP_MS = 30_000;
export const SHARE_FIT_GRACE_MS = 20_000;
export const SHARE_FIT_RECOVER_BPS = [0, 1_200_000, 700_000] as const;
const SHARE_FIT_BOX: ReadonlyArray<readonly [number, number]> = [
  [1920, 1080],
  [1280, 720],
  [960, 540],
];

export interface ShareSendSample {
  trackId: string;
  bytes: number;
  timestamp: number;
  targetBps: number;
}

export interface ShareFitState {
  step: ShareFitStep;
  hotTicks: number;
  calmSince: number | null;
  since: number | null;
  raisedAt: number | null;
  recoverMs: number;
  trackId: string | null;
  last: { bytes: number; timestamp: number } | null;
}

export const SHARE_FIT_IDLE: ShareFitState = { step: 0, hotTicks: 0, calmSince: null, since: null, raisedAt: null, recoverMs: SHARE_FIT_RECOVER_MS, trackId: null, last: null };

export function readShareSend(report: RTCStatsReport, trackId: string | null): ShareSendSample | null {
  if (!trackId) {
    return null;
  }
  let sourceId: string | null = null;
  report.forEach((entry: Record<string, unknown>) => {
    if (entry.type === 'media-source' && entry.kind === 'video' && entry.trackIdentifier === trackId && typeof entry.id === 'string') {
      sourceId = entry.id;
    }
  });
  if (sourceId === null) {
    return null;
  }
  let sample: ShareSendSample | null = null;
  report.forEach((entry: Record<string, unknown>) => {
    if (entry.type !== 'outbound-rtp' || entry.mediaSourceId !== sourceId) {
      return;
    }
    const bytes = finite(entry.bytesSent);
    const timestamp = finite(entry.timestamp);
    const targetBps = finite(entry.targetBitrate);
    if (bytes !== null && timestamp !== null && targetBps !== null && targetBps > 0) {
      sample = { trackId, bytes: bytes - (finite(entry.retransmittedBytesSent) ?? 0), timestamp, targetBps };
    }
  });
  return sample;
}

export function nextShareFit(state: ShareFitState, sample: ShareSendSample | null, now: number): ShareFitState {
  if (!sample) {
    return SHARE_FIT_IDLE;
  }
  const last = { bytes: sample.bytes, timestamp: sample.timestamp };
  if (state.trackId !== sample.trackId) {
    return { ...SHARE_FIT_IDLE, trackId: sample.trackId, since: now, last };
  }
  const since = state.since ?? now;
  const previous = state.last;
  const elapsed = previous ? sample.timestamp - previous.timestamp : 0;
  if (!previous || elapsed <= 0 || sample.bytes < previous.bytes || now - since < SHARE_FIT_GRACE_MS) {
    return { ...state, since, last };
  }
  const sentBps = ((sample.bytes - previous.bytes) * 8_000) / elapsed;
  const overshoot = sentBps > sample.targetBps * SHARE_FIT_OVERSHOOT_RATIO && sentBps - sample.targetBps > SHARE_FIT_MIN_EXCESS_BPS;
  if (overshoot) {
    const hotTicks = state.hotTicks + 1;
    if (hotTicks >= SHARE_FIT_HOT_TICKS && state.step < MAX_SHARE_FIT) {
      const flapped = state.raisedAt !== null && now - state.raisedAt < SHARE_FIT_FLAP_MS;
      const recoverMs = flapped ? Math.min(state.recoverMs * 2, SHARE_FIT_MAX_RECOVER_MS) : state.recoverMs;
      return { ...state, step: (state.step + 1) as ShareFitStep, hotTicks: 0, calmSince: null, since, recoverMs, last };
    }
    return { ...state, hotTicks, calmSince: null, since, last };
  }
  if (state.step === 0 || sample.targetBps < SHARE_FIT_RECOVER_BPS[state.step]) {
    return { ...state, hotTicks: 0, calmSince: null, since, last };
  }
  const calmSince = state.calmSince ?? now;
  if (now - calmSince >= state.recoverMs) {
    return { ...state, step: (state.step - 1) as ShareFitStep, hotTicks: 0, calmSince: now, since, raisedAt: now, last };
  }
  return { ...state, hotTicks: 0, calmSince, since, last };
}

export interface ShareLoadInput {
  width: number | null;
  height: number | null;
  unstable: boolean;
  fit?: ShareFitStep;
}

export interface ShareLoadCap {
  maxBitrate: number;
  scaleResolutionDownBy: number;
  maxFramerate: number;
  degradationPreference: 'maintain-resolution' | 'balanced';
}

export function fitInside(width: number | null, height: number | null, maxWidth: number, maxHeight: number): number {
  if (!width || !height || width <= 0 || height <= 0) {
    return 1;
  }
  const long = Math.max(width, height);
  const short = Math.min(width, height);
  const scale = Math.max(long / maxWidth, short / maxHeight, 1);
  return Math.round(scale * 1000) / 1000;
}

export function shareLoadCap(level: LoadLevel, { width, height, unstable, fit = 0 }: ShareLoadInput): ShareLoadCap {
  const [maxWidth, maxHeight] = SHARE_LOAD_BOX[level] ?? [1280, 720];
  const [fitWidth, fitHeight] = SHARE_FIT_BOX[fit] ?? [1920, 1080];
  const bitrate = SHARE_LOAD_BITRATE[level];
  return {
    maxBitrate: unstable ? Math.min(bitrate, SHARE_UNSTABLE_MAX_BITRATE) : bitrate,
    scaleResolutionDownBy: Math.max(fitInside(width, height, maxWidth, maxHeight), fitInside(width, height, fitWidth, fitHeight)),
    maxFramerate: SHARE_LOAD_FRAMERATE[level],
    degradationPreference: unstable ? 'balanced' : 'maintain-resolution',
  };
}

export interface CameraLoadCap {
  scaleResolutionDownBy: number;
  maxFramerate?: number;
}

const CAMERA_LOAD: ReadonlyArray<CameraLoadCap> = [{ scaleResolutionDownBy: 1 }, { scaleResolutionDownBy: 1.5, maxFramerate: 24 }, { scaleResolutionDownBy: 2, maxFramerate: 15 }, { scaleResolutionDownBy: 3, maxFramerate: 12 }];

export function cameraLoadCap(level: LoadLevel): CameraLoadCap {
  return { ...(CAMERA_LOAD[level] ?? CAMERA_LOAD[0] ?? { scaleResolutionDownBy: 1 }) };
}

export interface StrainSample {
  pressure: PressureState | null;
  level: LoadLevel;
  hidden?: boolean;
}

export interface StrainState {
  light: boolean;
  strainTicks: number;
  calmSince: number | null;
}

export const STRAIN_TICKS = 2;
export const STRAIN_RECOVER_MS = 60_000;
export const STRAIN_CALM: StrainState = { light: false, strainTicks: 0, calmSince: null };

function strained(sample: StrainSample): boolean {
  return sample.pressure === 'serious' || sample.level >= 2;
}

export function nextStrain(state: StrainState, sample: StrainSample, now: number): StrainState {
  if (sample.pressure === 'critical') {
    return { ...state, light: true, strainTicks: 0, calmSince: null };
  }
  if (strained(sample)) {
    if (state.light || sample.hidden) {
      return { ...state, strainTicks: 0, calmSince: null };
    }
    const strainTicks = state.strainTicks + 1;
    return strainTicks >= STRAIN_TICKS ? { ...state, light: true, strainTicks: 0, calmSince: null } : { ...state, strainTicks };
  }
  if (!state.light) {
    return { ...state, strainTicks: 0 };
  }
  const calmSince = state.calmSince ?? now;
  if (now - calmSince >= STRAIN_RECOVER_MS) {
    return STRAIN_CALM;
  }
  return { ...state, strainTicks: 0, calmSince };
}

export interface FreezeSample {
  frames: number;
  packets: number;
}

export interface FreezeState {
  frames: number | null;
  packets: number | null;
  progressAt: number | null;
  requestedAt: number | null;
}

export const FREEZE_AFTER_MS = 4_000;
export const FREEZE_IDLE: FreezeState = { frames: null, packets: null, progressAt: null, requestedAt: null };

export function nextFreeze(state: FreezeState, sample: FreezeSample | null, now: number): FreezeState & { request: boolean } {
  if (!sample) {
    return { ...FREEZE_IDLE, request: false };
  }
  const decoded = state.frames === null || sample.frames > state.frames;
  const flowing = state.packets !== null && sample.packets > state.packets;
  if (decoded || !flowing) {
    return { frames: sample.frames, packets: sample.packets, progressAt: now, requestedAt: decoded ? null : state.requestedAt, request: false };
  }
  const progressAt = state.progressAt ?? now;
  const request = now - progressAt >= FREEZE_AFTER_MS && (state.requestedAt === null || now - state.requestedAt > FREEZE_AFTER_MS);
  return { frames: sample.frames, packets: sample.packets, progressAt, requestedAt: request ? now : state.requestedAt, request };
}

export function readShareFrames(report: RTCStatsReport, trackId: string | null): FreezeSample | null {
  if (!trackId) {
    return null;
  }
  let sample: FreezeSample | null = null;
  report.forEach((entry: Record<string, unknown>) => {
    if (entry.type === 'inbound-rtp' && entry.kind === 'video' && entry.trackIdentifier === trackId) {
      sample = { frames: finite(entry.framesDecoded) ?? 0, packets: finite(entry.packetsReceived) ?? 0 };
    }
  });
  return sample;
}

export interface LoadContext {
  pressure: PressureState | null;
  shareTrackId: string | null;
  sendTrackId?: string | null;
  hidden?: boolean;
}

export interface LoadVerdict {
  level: LoadLevel;
  shareLevel: LoadLevel;
  shareFit: ShareFitStep;
  light: boolean;
  keyFrame: boolean;
}

export class LoadAdapter {
  private load: LoadState = LOAD_CALM;
  private encoder: LoadState = LOAD_CALM;
  private sample: LoadStatsSample | null = null;
  private strain: StrainState = STRAIN_CALM;
  private freeze: FreezeState = FREEZE_IDLE;
  private fit: ShareFitState = SHARE_FIT_IDLE;

  observe(report: RTCStatsReport, context: LoadContext, now: number): LoadVerdict {
    const reading = readLoad(report, this.sample);
    this.sample = reading.sample;
    const hidden = context.hidden ?? false;
    this.load = nextLoad(this.load, { cpuRatio: reading.cpuRatio, playoutRatio: reading.playoutRatio, pressure: context.pressure, hidden }, now);
    this.encoder = nextLoad(this.encoder, { cpuRatio: reading.cpuRatio, pressure: null, hidden }, now);
    this.strain = nextStrain(this.strain, { pressure: context.pressure, level: this.load.level, hidden }, now);
    const freeze = nextFreeze(this.freeze, readShareFrames(report, context.shareTrackId), now);
    this.freeze = { frames: freeze.frames, packets: freeze.packets, progressAt: freeze.progressAt, requestedAt: freeze.requestedAt };
    const sendTrackId = context.sendTrackId ?? null;
    const send = readShareSend(report, sendTrackId);
    this.fit = sendTrackId === null ? SHARE_FIT_IDLE : send ? nextShareFit(this.fit, send, now) : this.fit;
    return { level: this.load.level, shareLevel: this.encoder.level, shareFit: this.fit.step, light: this.strain.light, keyFrame: freeze.request };
  }
}
