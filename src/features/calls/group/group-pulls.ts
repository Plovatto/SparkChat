import { keyOf, planPulls, pullRetryDelay, type PullInputs, type PullKey, type PullPlan } from './pull-planner';
import type { SfuSession } from './sfu-session';

export type PullSession = Pick<SfuSession, 'pull' | 'closePulls' | 'setLayers' | 'openPulls'>;
export type PullContext = Omit<PullInputs, 'open' | 'inFlight'>;
export type PullTarget = { session: PullSession; context: PullContext } | null;

type PullResult = Awaited<ReturnType<PullSession['pull']>>;

function hasWork({ add, close, layers }: PullPlan): boolean {
  return add.length > 0 || close.length > 0 || layers.length > 0;
}

export class GroupPulls {
  private readonly target: () => PullTarget;
  private readonly inFlight = new Map<string, PullKey>();
  private running = false;
  private dirty = false;
  private waiting = false;
  private attempt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private generation = 0;

  constructor(target: () => PullTarget) {
    this.target = target;
  }

  replan(): void {
    if (this.running) {
      this.dirty = true;
      return;
    }
    const target = this.target();
    if (!target) {
      return;
    }
    const plan = planPulls({ ...target.context, open: target.session.openPulls(), inFlight: [...this.inFlight.values()] });
    if (this.waiting || this.retryTimer !== null) {
      plan.add = [];
    }
    if (!hasWork(plan)) {
      return;
    }
    this.running = true;
    const generation = this.generation;
    void this.execute(target.session, plan, generation).finally(() => {
      if (generation !== this.generation) {
        return;
      }
      this.running = false;
      if (this.dirty) {
        this.dirty = false;
        this.replan();
      }
    });
  }

  refresh(): void {
    this.waiting = false;
    this.replan();
  }

  reset(): void {
    this.generation += 1;
    this.clearRetry();
    this.inFlight.clear();
    this.running = false;
    this.dirty = false;
    this.waiting = false;
    this.attempt = 0;
  }

  private async execute(session: PullSession, plan: PullPlan, generation: number): Promise<void> {
    try {
      if (plan.close.length > 0) {
        const closing = session.openPulls().filter(({ mid }) => plan.close.includes(mid));
        await this.holding(closing, () => session.closePulls(plan.close));
      }
      if (plan.layers.length > 0) {
        await session.setLayers(plan.layers);
      }
      if (plan.add.length > 0) {
        const result = await this.holding(plan.add, () => session.pull(plan.add));
        if (generation === this.generation) {
          this.settle(result);
        }
      }
    } catch {
      if (generation === this.generation) {
        this.retryLater();
      }
    }
  }

  private async holding<T>(keys: PullKey[], task: () => Promise<T>): Promise<T> {
    const generation = this.generation;
    const held = keys.map(({ userId, kind }) => ({ userId, kind }));
    for (const key of held) {
      this.inFlight.set(keyOf(key), key);
    }
    try {
      return await task();
    } finally {
      if (generation === this.generation) {
        for (const key of held) {
          this.inFlight.delete(keyOf(key));
        }
      }
    }
  }

  private settle({ missing, coverageFull }: PullResult): void {
    if (coverageFull) {
      this.waiting = true;
    }
    if (missing.length > 0) {
      this.retryLater();
    } else if (!coverageFull) {
      this.attempt = 0;
    }
  }

  private retryLater(): void {
    if (this.retryTimer !== null) {
      return;
    }
    this.attempt += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.replan();
    }, pullRetryDelay(this.attempt));
  }

  private clearRetry(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }
}
