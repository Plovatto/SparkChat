import { onPageResume, type ResumeSource } from './page-resume';

export interface ResumableContext {
  state?: string;
  resume?: () => Promise<void>;
  addEventListener?: (type: 'statechange', listener: () => void) => void;
  removeEventListener?: (type: 'statechange', listener: () => void) => void;
}

const tracked = new Map<ResumableContext, () => void>();
let stopListening: (() => void) | null = null;

function isHalted(context: ResumableContext): boolean {
  return context.state === 'suspended' || context.state === 'interrupted';
}

function revive(context: ResumableContext): void {
  if (!isHalted(context)) {
    return;
  }
  try {
    void context.resume?.()?.catch(() => undefined);
  } catch {
    return;
  }
}

export function resumeTrackedContexts(): void {
  for (const context of Array.from(tracked.keys())) {
    revive(context);
  }
}

export function keepAudioContextRunning(context: ResumableContext, source?: ResumeSource | null): () => void {
  if (tracked.has(context)) {
    return tracked.get(context) ?? (() => undefined);
  }
  const onChange = () => revive(context);
  context.addEventListener?.('statechange', onChange);
  const release = () => {
    context.removeEventListener?.('statechange', onChange);
    tracked.delete(context);
    if (tracked.size === 0) {
      stopListening?.();
      stopListening = null;
    }
  };
  tracked.set(context, release);
  if (!stopListening) {
    stopListening = source === undefined ? onPageResume(resumeTrackedContexts) : onPageResume(resumeTrackedContexts, source);
  }
  revive(context);
  return release;
}

export function trackedContextCount(): number {
  return tracked.size;
}

export const CONTEXT_WATCH_MS = 250;
export const CONTEXT_CLOCK_MIN_RATIO = 0.5;
export const CONTEXT_CLOCK_WARMUP_MS = 3_000;
export const CONTEXT_RECOVER_MAX_MS = 60_000;
export const CONTEXT_BACKOFF_RESET_MS = 120_000;

export interface ClockedContext extends ResumableContext {
  currentTime?: number;
}

type IntervalHandle = ReturnType<typeof setInterval>;

export interface ContextHealthTimers {
  now: () => number;
  setInterval: (handler: () => void, ms: number) => IntervalHandle;
  clearInterval: (timer: IntervalHandle) => void;
}

export interface ContextHealthOptions extends Partial<ContextHealthTimers> {
  stallMs: number;
  recoverMs: number;
  onChange: (healthy: boolean) => void;
}

const defaultTimers: ContextHealthTimers = {
  now: () => Date.now(),
  setInterval: (handler, ms) => setInterval(handler, ms),
  clearInterval: (timer) => clearInterval(timer),
};

function clockAdvanced(before: number | undefined, after: number | undefined, elapsedMs: number): boolean {
  if (typeof before !== 'number' || typeof after !== 'number' || elapsedMs <= 0) {
    return true;
  }
  return (after - before) * 1000 >= elapsedMs * CONTEXT_CLOCK_MIN_RATIO;
}

export function watchContextHealth(context: ClockedContext, options: ContextHealthOptions): () => void {
  const { stallMs, recoverMs, onChange } = options;
  const timers = { ...defaultTimers, ...options };
  let healthy = true;
  let stalls = 0;
  let stalledSince: number | null = null;
  let runningSince: number | null = null;
  const startedAt = timers.now();
  let healthySince = startedAt;
  let lastAt = startedAt;
  let lastClock = context.currentTime;
  const timer = timers.setInterval(() => {
    const now = timers.now();
    const clock = context.currentTime;
    const clockStarted = (typeof lastClock === 'number' && lastClock > 0) || now - startedAt >= CONTEXT_CLOCK_WARMUP_MS;
    const advanced = !clockStarted || clockAdvanced(lastClock, clock, now - lastAt);
    const previousAt = lastAt;
    lastAt = now;
    lastClock = clock;
    if (context.state === 'running' && advanced) {
      stalledSince = null;
      runningSince ??= now;
      if (!healthy && now - runningSince >= Math.min(recoverMs * 2 ** Math.max(0, stalls - 1), CONTEXT_RECOVER_MAX_MS)) {
        healthy = true;
        healthySince = now;
        onChange(true);
      } else if (healthy && now - healthySince >= CONTEXT_BACKOFF_RESET_MS) {
        stalls = 0;
      }
      return;
    }
    revive(context);
    runningSince = null;
    healthySince = now;
    stalledSince ??= previousAt;
    if (healthy && now - stalledSince >= stallMs) {
      healthy = false;
      stalls += 1;
      onChange(false);
    }
  }, CONTEXT_WATCH_MS);
  let stopped = false;
  return () => {
    if (stopped) {
      return;
    }
    stopped = true;
    timers.clearInterval(timer);
  };
}
