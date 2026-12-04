import { keyOf, NOT_LIVE_GRACE_MS, planPulls, pullRetryDelay, retiredPulls, type PullInputs, type PullKey, type PullPlan } from './pull-planner';
import type { SfuSession } from './sfu-session';

export type PullSession = Pick<SfuSession, 'pull' | 'closePulls' | 'setLayers' | 'openPulls'>;
export type PullContext = Omit<PullInputs, 'open' | 'inFlight' | 'graced' | 'stale'>;
export type PullTarget = { session: PullSession; context: PullContext } | null;

type PullResult = Awaited<ReturnType<PullSession['pull']>>;

interface Backoff {
  attempt: number;
  timer: ReturnType<typeof setTimeout> | null;
}

function hasWork({ add, close, layers }: PullPlan): boolean {
  return add.length > 0 || close.length > 0 || layers.length > 0;
}

function rosterOf({ selfId, participants }: PullContext): string {
  return participants
    .map(({ userId }) => userId)
    .filter((userId) => userId !== selfId)
    .sort()
    .join('\n');
}

export class GroupPulls {
  private readonly target: () => PullTarget;
  private readonly inFlight = new Map<string, PullKey>();
  private readonly backoff = new Map<string, Backoff>();
  private readonly offline = new Map<string, ReturnType<typeof setTimeout> | null>();
  private readonly stale = new Set<string>();
  private roster: string | null = null;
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
    const target = this.target();
    if (target) {
      this.observe(target);
    }
    if (this.running) {
      this.dirty = true;
      return;
    }
    if (!target) {
      return;
    }
    const plan = planPulls({
      ...target.context,
      open: target.session.openPulls(),
      inFlight: [...this.inFlight.values()],
      graced: this.graced(),
      stale: this.stale,
    });
    plan.add = this.waiting ? [] : plan.add.filter((item) => !this.backoff.get(keyOf(item))?.timer);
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

  markStale(mids: readonly string[]): void {
    if (mids.length === 0) {
      return;
    }
    for (const mid of mids) {
      this.stale.add(mid);
    }
    this.replan();
  }

  reset(): void {
    this.generation += 1;
    this.clearRetry();
    this.clearBackoff();
    for (const timer of this.offline.values()) {
      if (timer !== null) {
        clearTimeout(timer);
      }
    }
    this.offline.clear();
    this.stale.clear();
    this.inFlight.clear();
    this.roster = null;
    this.running = false;
    this.dirty = false;
    this.waiting = false;
    this.attempt = 0;
  }

  private observe({ session, context }: NonNullable<PullTarget>): void {
    const roster = rosterOf(context);
    if (this.roster !== null && roster !== this.roster) {
      this.clearBackoff();
    }
    this.roster = roster;
    this.trackOffline(context);
    const open = session.openPulls();
    const openMids = new Set(open.map(({ mid }) => mid));
    for (const mid of this.stale) {
      if (!openMids.has(mid)) {
        this.stale.delete(mid);
      }
    }
    for (const mid of retiredPulls({ ...context, graced: this.graced() }, open)) {
      this.stale.add(mid);
    }
  }

  private trackOffline({ selfId, participants }: PullContext): void {
    const listed = new Set<string>();
    for (const { userId, live } of participants) {
      if (userId === selfId) {
        continue;
      }
      listed.add(userId);
      if (live) {
        this.forgetOffline(userId);
      } else if (!this.offline.has(userId)) {
        const generation = this.generation;
        this.offline.set(
          userId,
          setTimeout(() => {
            if (generation === this.generation && this.offline.has(userId)) {
              this.offline.set(userId, null);
              this.replan();
            }
          }, NOT_LIVE_GRACE_MS),
        );
      }
    }
    for (const userId of [...this.offline.keys()]) {
      if (!listed.has(userId)) {
        this.forgetOffline(userId);
      }
    }
  }

  private forgetOffline(userId: string): void {
    const timer = this.offline.get(userId);
    if (timer) {
      clearTimeout(timer);
    }
    this.offline.delete(userId);
  }

  private graced(): Set<string> {
    return new Set([...this.offline].filter(([, timer]) => timer !== null).map(([userId]) => userId));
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
    } catch {
      if (generation === this.generation) {
        this.retryLater();
      }
      return;
    }
    if (generation === this.generation) {
      this.attempt = 0;
    }
    if (plan.add.length === 0) {
      return;
    }
    try {
      const result = await this.holding(plan.add, () => session.pull(plan.add));
      if (generation === this.generation) {
        this.settle(plan.add, result);
      }
    } catch {
      if (generation === this.generation) {
        this.backOff(plan.add);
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

  private settle(requested: PullKey[], { opened, missing, coverageFull }: PullResult): void {
    if (coverageFull) {
      this.waiting = true;
    }
    for (const key of opened) {
      this.forgetBackoff(keyOf(key));
    }
    const failed = new Set(missing.map(keyOf));
    this.backOff(requested.filter((key) => failed.has(keyOf(key))));
  }

  private backOff(keys: PullKey[]): void {
    for (const key of keys) {
      const id = keyOf(key);
      const entry = this.backoff.get(id) ?? { attempt: 0, timer: null };
      if (entry.timer !== null) {
        continue;
      }
      entry.attempt += 1;
      entry.timer = setTimeout(() => {
        entry.timer = null;
        this.replan();
      }, pullRetryDelay(entry.attempt));
      this.backoff.set(id, entry);
    }
  }

  private forgetBackoff(id: string): void {
    const entry = this.backoff.get(id);
    if (entry?.timer) {
      clearTimeout(entry.timer);
    }
    this.backoff.delete(id);
  }

  private clearBackoff(): void {
    for (const id of [...this.backoff.keys()]) {
      this.forgetBackoff(id);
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
