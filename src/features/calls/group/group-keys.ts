import type { GroupKeyContent } from '@lib/e2ee/group-call-crypto';
import type { GroupCallKeyPayload } from '@lib/socket/socket-events';
import type { FrameKeySink } from './frame-crypto';
import { otherParticipants, type GroupCallServerState } from './group-call-state';
import { createSerialQueue, type SerialQueue } from './serial-queue';

export const KEY_ACTIVATE_DELAY_MS = 1_000;
export const KEY_DELIVERY_MARGIN_MS = 250;
export const MAX_KEY_ACTIVATE_DELAY_MS = 1_500;
export const KEY_RETRY_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000, 15_000];
export const MAX_BUFFERED_KEY_ENVELOPES = 64;

const KEY_INDEX_COUNT = 256;

export interface GroupKeysDeps {
  selfId: string;
  sink: FrameKeySink;
  send: (payload: { callId: string; epoch: number; envelopes: { to: string; envelope: string }[] }) => void;
  seal: (to: string, epoch: number, index: number, key: Uint8Array) => Promise<string | null>;
  open: (payload: GroupCallKeyPayload) => Promise<GroupKeyContent | null>;
  newKey: () => Promise<Uint8Array>;
  randomIndex: () => number;
  now: () => number;
  onUntrusted: (userId: string) => void;
}

interface SenderKeys {
  current: number;
  replaced: Set<number>;
}

interface CallKeys {
  callId: string;
  epoch: number;
  index: number;
  key: Uint8Array;
  startedAt: number;
  activated: boolean;
  activateBy: ReturnType<typeof setTimeout> | null;
  direct: boolean;
  others: Map<string, boolean>;
  pending: Set<string>;
  sealing: Set<string>;
  senders: Map<string, SenderKeys>;
  rejected: Set<string>;
}

type IsStale = () => boolean;

interface Detached {
  done: Promise<unknown>;
}

type FollowUp = Detached | undefined;

type QueueName = 'state' | 'incoming';

function createQueues(): Record<QueueName, SerialQueue> {
  return { state: createSerialQueue(), incoming: createSerialQueue() };
}

export class GroupKeyManager {
  private readonly deps: GroupKeysDeps;
  private call: CallKeys | null = null;
  private buffered: GroupCallKeyPayload[] = [];
  private queues = createQueues();
  private generation = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryAttempt = 0;

  constructor(deps: GroupKeysDeps) {
    this.deps = deps;
  }

  receive(payload: GroupCallKeyPayload): Promise<void> {
    return this.run('incoming', async (isStale) => {
      await this.accept(payload, isStale);
      return undefined;
    });
  }

  applyState(state: GroupCallServerState): Promise<void> {
    return this.run('state', (isStale) => this.update(state, isStale));
  }

  reset(): void {
    this.generation += 1;
    this.queues = createQueues();
    this.clearRetry();
    this.retryAttempt = 0;
    this.drop(this.call);
    this.call = null;
    this.buffered = [];
  }

  private async run(queue: QueueName, task: (isStale: IsStale) => Promise<FollowUp>): Promise<void> {
    const generation = this.generation;
    const isStale = () => generation !== this.generation;
    const detached: Detached[] = [];
    await this.queues[queue](async () => {
      if (!isStale()) {
        const followUp = await task(isStale);
        if (followUp) {
          detached.push(followUp);
        }
      }
    });
    await Promise.all(detached.map(({ done }) => done));
  }

  private drop(call: CallKeys | null): void {
    if (!call) {
      return;
    }
    this.clearActivation(call);
    call.key.fill(0);
    for (const userId of call.others.keys()) {
      this.deps.sink.forgetSender(userId);
    }
  }

  private async update(state: GroupCallServerState, isStale: IsStale): Promise<FollowUp> {
    const previous = this.call?.callId === state.callId ? this.call : null;
    if (previous && state.epoch < previous.epoch) {
      return undefined;
    }
    const others = new Map(otherParticipants(state, this.deps.selfId).map(({ userId, live }) => [userId, live]));
    const direct = state.topology === 'direct';
    let call: CallKeys;
    if (previous && state.epoch === previous.epoch) {
      this.forgetDeparted(previous, others);
      for (const [userId, live] of others) {
        if (live && previous.others.get(userId) === false) {
          previous.pending.add(userId);
        }
      }
      call = previous;
      call.others = others;
      call.direct = direct;
    } else {
      const index = previous ? (previous.index + 1) % KEY_INDEX_COUNT : this.deps.randomIndex();
      const key = await this.deps.newKey();
      if (isStale()) {
        return undefined;
      }
      if (previous) {
        this.forgetDeparted(previous, others);
        this.clearActivation(previous);
        previous.key.fill(0);
      } else {
        this.drop(this.call);
      }
      const created: CallKeys = {
        callId: state.callId,
        epoch: state.epoch,
        index,
        key,
        startedAt: this.deps.now(),
        activated: false,
        activateBy: null,
        direct,
        others,
        pending: new Set(others.keys()),
        sealing: new Set(),
        senders: new Map(),
        rejected: new Set(),
      };
      call = created;
      this.call = created;
      this.clearRetry();
      this.retryAttempt = 0;
      if (!previous) {
        this.activate(created, created.startedAt);
      } else if (!direct) {
        created.activateBy = setTimeout(() => this.activate(created, created.startedAt + MAX_KEY_ACTIVATE_DELAY_MS), MAX_KEY_ACTIVATE_DELAY_MS);
      }
    }
    if (direct) {
      this.activate(call, call.startedAt + KEY_ACTIVATE_DELAY_MS);
    }
    return { done: Promise.all([this.drain(isStale), direct ? undefined : this.distribute(call, isStale)]) };
  }

  private forgetDeparted(previous: CallKeys, others: ReadonlyMap<string, boolean>): void {
    for (const userId of previous.others.keys()) {
      if (!others.has(userId)) {
        previous.senders.delete(userId);
        previous.pending.delete(userId);
        this.deps.sink.forgetSender(userId);
      }
    }
  }

  private activate(call: CallKeys, at: number): void {
    if (call.activated || this.call !== call) {
      return;
    }
    call.activated = true;
    this.clearActivation(call);
    this.deps.sink.setSendKey(call.index, call.key.slice(), at);
  }

  private activateAfterSealing(call: CallKeys): void {
    const earliest = call.startedAt + KEY_ACTIVATE_DELAY_MS;
    const latest = call.startedAt + MAX_KEY_ACTIVATE_DELAY_MS;
    this.activate(call, Math.min(Math.max(earliest, this.deps.now() + KEY_DELIVERY_MARGIN_MS), latest));
  }

  private clearActivation(call: CallKeys): void {
    if (call.activateBy !== null) {
      clearTimeout(call.activateBy);
      call.activateBy = null;
    }
  }

  private async distribute(call: CallKeys, isStale: IsStale): Promise<void> {
    const current = () => !isStale() && this.call === call && !call.direct;
    const recipients = [...call.pending].filter((to) => !call.sealing.has(to));
    const key = call.key.slice();
    let unavailable = false;
    try {
      await Promise.all(
        recipients.map(async (to) => {
          call.sealing.add(to);
          try {
            const envelope = await this.deps.seal(to, call.epoch, call.index, key);
            if (!current() || !call.others.has(to)) {
              return;
            }
            call.pending.delete(to);
            if (envelope === null) {
              this.deps.onUntrusted(to);
            } else {
              this.deps.send({ callId: call.callId, epoch: call.epoch, envelopes: [{ to, envelope }] });
            }
          } catch {
            unavailable = true;
          } finally {
            call.sealing.delete(to);
          }
        }),
      );
    } finally {
      key.fill(0);
    }
    if (isStale()) {
      return;
    }
    if (call.sealing.size === 0) {
      this.activateAfterSealing(call);
    }
    if (unavailable && current()) {
      this.scheduleRetry();
    } else if (call.pending.size === 0 && this.buffered.length === 0) {
      this.retryAttempt = 0;
    }
  }

  private drain(isStale: IsStale): Promise<void> {
    const waiting = this.buffered;
    this.buffered = [];
    if (waiting.length === 0) {
      return Promise.resolve();
    }
    return this.queues.incoming(async () => {
      for (const payload of waiting) {
        if (isStale()) {
          return;
        }
        await this.accept(payload, isStale);
      }
    });
  }

  private buffer(payload: GroupCallKeyPayload): void {
    this.buffered = [...this.buffered, payload].slice(-MAX_BUFFERED_KEY_ENVELOPES);
  }

  private async accept(payload: GroupCallKeyPayload, isStale: IsStale): Promise<void> {
    const call = this.call;
    if (!call || payload.callId !== call.callId || payload.epoch > call.epoch) {
      this.buffer(payload);
      return;
    }
    if (payload.epoch < call.epoch) {
      return;
    }
    let content: GroupKeyContent | null;
    try {
      content = await this.deps.open(payload);
    } catch {
      if (!isStale() && this.call === call) {
        this.buffer(payload);
        this.scheduleRetry();
      }
      return;
    }
    if (isStale() || this.call !== call) {
      content?.key.fill(0);
      return;
    }
    if (content) {
      this.feed(call, payload.from, content);
    } else {
      this.reject(call, payload.from);
    }
  }

  private reject(call: CallKeys, senderId: string): void {
    if (!call.rejected.has(senderId)) {
      call.rejected.add(senderId);
      this.deps.onUntrusted(senderId);
    }
  }

  private giveUp(): void {
    const call = this.call;
    if (!call) {
      return;
    }
    for (const to of [...call.pending]) {
      if (!call.sealing.has(to)) {
        call.pending.delete(to);
        this.deps.onUntrusted(to);
      }
    }
    const unopened = this.buffered.filter((payload) => payload.callId === call.callId && payload.epoch === call.epoch);
    this.buffered = this.buffered.filter((payload) => !unopened.includes(payload));
    for (const { from } of unopened) {
      this.reject(call, from);
    }
    this.retryAttempt = 0;
  }

  private scheduleRetry(): void {
    if (this.retryTimer !== null) {
      return;
    }
    if (this.retryAttempt >= KEY_RETRY_MS.length) {
      this.giveUp();
      return;
    }
    const delay = KEY_RETRY_MS[this.retryAttempt]!;
    this.retryAttempt += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.retry().catch(() => undefined);
    }, delay);
  }

  private retry(): Promise<void> {
    return this.run('state', (isStale) => {
      const call = this.call;
      const redistribute = call && !call.direct && call.pending.size > 0 ? this.distribute(call, isStale) : undefined;
      return Promise.resolve({ done: Promise.all([this.drain(isStale), redistribute]) });
    });
  }

  private clearRetry(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private feed(call: CallKeys, senderId: string, { index, key }: GroupKeyContent): void {
    const sender = call.senders.get(senderId) ?? { current: index, replaced: new Set<number>() };
    if (sender.replaced.has(index)) {
      key.fill(0);
      return;
    }
    if (sender.current !== index) {
      sender.replaced.add(sender.current);
      sender.current = index;
    }
    call.senders.set(senderId, sender);
    this.deps.sink.addReceiveKey(senderId, index, key);
  }
}
