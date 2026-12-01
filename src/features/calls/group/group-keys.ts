import type { GroupKeyContent } from '@lib/e2ee/group-call-crypto';
import type { GroupCallKeyPayload } from '@lib/socket/socket-events';
import type { FrameKeySink } from './frame-crypto';
import { otherParticipants, type GroupCallServerState } from './group-call-state';
import { createSerialQueue } from './serial-queue';

export const KEY_ACTIVATE_DELAY_MS = 1_000;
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
  distributed: boolean;
  direct: boolean;
  others: Map<string, boolean>;
  senders: Map<string, SenderKeys>;
  rejected: Set<string>;
}

type IsStale = () => boolean;

export class GroupKeyManager {
  private readonly deps: GroupKeysDeps;
  private call: CallKeys | null = null;
  private buffered: GroupCallKeyPayload[] = [];
  private queue = createSerialQueue();
  private generation = 0;

  constructor(deps: GroupKeysDeps) {
    this.deps = deps;
  }

  receive(payload: GroupCallKeyPayload): Promise<void> {
    return this.run((isStale) => this.accept(payload, isStale));
  }

  applyState(state: GroupCallServerState): Promise<void> {
    return this.run((isStale) => this.update(state, isStale));
  }

  resendCurrent(): Promise<void> {
    return this.run(async (isStale) => {
      const call = this.call;
      if (call && !call.direct) {
        await this.distribute(call, [...call.others.keys()], isStale);
      }
    });
  }

  reset(): void {
    this.generation += 1;
    this.queue = createSerialQueue();
    this.drop(this.call);
    this.call = null;
    this.buffered = [];
  }

  private run(task: (isStale: IsStale) => Promise<void>): Promise<void> {
    const generation = this.generation;
    const isStale = () => generation !== this.generation;
    return this.queue(async () => {
      if (!isStale()) {
        await task(isStale);
      }
    });
  }

  private drop(call: CallKeys | null): void {
    if (!call) {
      return;
    }
    call.key.fill(0);
    for (const userId of call.others.keys()) {
      this.deps.sink.forgetSender(userId);
    }
  }

  private async update(state: GroupCallServerState, isStale: IsStale): Promise<void> {
    const previous = this.call?.callId === state.callId ? this.call : null;
    if (previous && state.epoch < previous.epoch) {
      return;
    }
    const others = new Map(otherParticipants(state, this.deps.selfId).map(({ userId, live }) => [userId, live]));
    const direct = state.topology === 'direct';
    let call: CallKeys;
    let returned: string[] = [];
    if (previous && state.epoch === previous.epoch) {
      this.forgetDeparted(previous, others);
      returned = [...others].filter(([userId, live]) => live && previous.others.get(userId) === false).map(([userId]) => userId);
      call = previous;
      call.others = others;
      call.direct = direct;
    } else {
      const index = previous ? (previous.index + 1) % KEY_INDEX_COUNT : this.deps.randomIndex();
      const key = await this.deps.newKey();
      if (isStale()) {
        return;
      }
      if (previous) {
        this.forgetDeparted(previous, others);
        previous.key.fill(0);
      } else {
        this.drop(this.call);
      }
      this.deps.sink.setSendKey(index, key.slice(), this.deps.now() + (previous ? KEY_ACTIVATE_DELAY_MS : 0));
      call = {
        callId: state.callId,
        epoch: state.epoch,
        index,
        key,
        distributed: false,
        direct,
        others,
        senders: new Map(),
        rejected: new Set(),
      };
      this.call = call;
    }
    await this.drain(isStale);
    if (isStale()) {
      return;
    }
    if (direct) {
      call.distributed &&= returned.length === 0;
    } else {
      await this.distribute(call, call.distributed ? returned : [...others.keys()], isStale);
    }
  }

  private forgetDeparted(previous: CallKeys, others: ReadonlyMap<string, boolean>): void {
    for (const userId of previous.others.keys()) {
      if (!others.has(userId)) {
        previous.senders.delete(userId);
        this.deps.sink.forgetSender(userId);
      }
    }
  }

  private async distribute(call: CallKeys, recipients: string[], isStale: IsStale): Promise<void> {
    const outcomes = await Promise.allSettled(
      recipients.map(async (to) => ({ to, envelope: await this.deps.seal(to, call.epoch, call.index, call.key) })),
    );
    if (isStale()) {
      return;
    }
    const envelopes: { to: string; envelope: string }[] = [];
    for (const outcome of outcomes) {
      if (outcome.status === 'rejected') {
        continue;
      }
      const { to, envelope } = outcome.value;
      if (envelope === null) {
        this.deps.onUntrusted(to);
      } else {
        envelopes.push({ to, envelope });
      }
    }
    if (envelopes.length > 0) {
      this.deps.send({ callId: call.callId, epoch: call.epoch, envelopes });
    }
    call.distributed ||= outcomes.every(({ status }) => status === 'fulfilled');
  }

  private async drain(isStale: IsStale): Promise<void> {
    const waiting = this.buffered;
    this.buffered = [];
    for (const payload of waiting) {
      if (isStale()) {
        return;
      }
      await this.accept(payload, isStale);
    }
  }

  private async accept(payload: GroupCallKeyPayload, isStale: IsStale): Promise<void> {
    const call = this.call;
    if (!call || payload.callId !== call.callId || payload.epoch > call.epoch) {
      this.buffered = [...this.buffered, payload].slice(-MAX_BUFFERED_KEY_ENVELOPES);
      return;
    }
    if (payload.epoch < call.epoch) {
      return;
    }
    const content = await this.deps.open(payload);
    if (isStale()) {
      return;
    }
    if (content) {
      this.feed(call, payload.from, content);
    } else if (!call.rejected.has(payload.from)) {
      call.rejected.add(payload.from);
      this.deps.onUntrusted(payload.from);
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
