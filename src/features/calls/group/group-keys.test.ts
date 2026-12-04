import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GroupKeyContent } from '@lib/e2ee/group-call-crypto';
import type { GroupCallKeyPayload } from '@lib/socket/socket-events';
import type { FrameKeySink } from './frame-crypto';
import type { GroupCallServerState, GroupParticipant } from './group-call-state';
import { GroupKeyManager, KEY_ACTIVATE_DELAY_MS, KEY_RETRY_MS, MAX_BUFFERED_KEY_ENVELOPES, MAX_KEY_ACTIVATE_DELAY_MS, type GroupKeysDeps } from './group-keys';

const CALL_ID = 'call-one';
const OTHER = 'call-two';
const NOW = 50_000;
const START = 40;

const keyOf = (fill: number) => new Uint8Array(32).fill(fill);

function participant(userId: string, live = true): GroupParticipant {
  return { userId, joinedAt: '2026-12-01T00:00:00.000Z', live, media: null };
}

const me = participant('me');
const bob = participant('bob');
const carol = participant('carol');

function state(overrides: Partial<GroupCallServerState> = {}): GroupCallServerState {
  return {
    callId: CALL_ID,
    origin: 'room',
    roomId: 'room',
    kind: 'voice',
    topology: 'sfu',
    epoch: 1,
    createdAt: '2026-12-01T00:00:00.000Z',
    degrade: 'none',
    participants: [me, bob, carol],
    resumable: false,
    ...overrides,
  };
}

const payload = (overrides: Partial<GroupCallKeyPayload> = {}): GroupCallKeyPayload => ({
  callId: CALL_ID,
  epoch: 1,
  from: 'bob',
  envelope: '9',
  ...overrides,
});

class RecordingSink implements FrameKeySink {
  sendKeys: [number, Uint8Array, number][] = [];
  receiveKeys: [string, number, Uint8Array][] = [];
  forgotten: string[] = [];

  setSendKey(index: number, key: Uint8Array, activateAt: number): void {
    this.sendKeys.push([index, key.slice(), activateAt]);
    key.fill(0);
  }

  addReceiveKey(senderId: string, index: number, key: Uint8Array): void {
    this.receiveKeys.push([senderId, index, key.slice()]);
    key.fill(0);
  }

  forgetSender(senderId: string): void {
    this.forgotten.push(senderId);
  }
}

let sink: RecordingSink;
let sent: Parameters<GroupKeysDeps['send']>[0][];
let sealedKeys: Uint8Array[];
let untrusted: string[];
let unsealable: Set<string>;
let keys: GroupKeyManager;
let generated: number;

function open({ callId, epoch, from, envelope }: GroupCallKeyPayload): Promise<GroupKeyContent | null> {
  const index = Number(envelope);
  return Promise.resolve(Number.isNaN(index) ? null : { callId, epoch, from, to: 'me', index, key: keyOf(index) });
}

function build(extra: Partial<GroupKeysDeps> = {}): GroupKeyManager {
  return new GroupKeyManager({
    selfId: 'me',
    sink,
    send: (message) => void sent.push(message),
    seal: (to, epoch, _index, key) => {
      sealedKeys.push(key.slice());
      return Promise.resolve(unsealable.has(to) ? null : `sealed:${to}:${epoch}`);
    },
    open,
    newKey: () => Promise.resolve(keyOf(++generated)),
    randomIndex: () => START,
    now: () => NOW,
    onUntrusted: (userId) => void untrusted.push(userId),
    ...extra,
  });
}

beforeEach(() => {
  sink = new RecordingSink();
  sent = [];
  sealedKeys = [];
  untrusted = [];
  unsealable = new Set();
  generated = 0;
  keys = build();
});

afterEach(() => {
  keys.reset();
  vi.useRealTimers();
});

const envelope = (to: string, epoch: number) => ({ to, envelope: `sealed:${to}:${epoch}` });
const single = (to: string, epoch: number) => ({ callId: CALL_ID, epoch, envelopes: [envelope(to, epoch)] });

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('group key manager', () => {
  it('creates a key per epoch, sends one envelope per recipient and activates a new key 1 s after sending it', async () => {
    await keys.applyState(state({ epoch: 3 }));

    expect(sink.sendKeys).toEqual([[START, keyOf(1), NOW]]);
    expect(sent).toEqual([single('bob', 3), single('carol', 3)]);
    expect(sealedKeys).toEqual([keyOf(1), keyOf(1)]);

    await keys.applyState(state({ epoch: 4, participants: [me, bob] }));

    expect(sink.sendKeys[1]).toEqual([START + 1, keyOf(2), NOW + KEY_ACTIVATE_DELAY_MS]);
    expect(sent[2]).toEqual(single('bob', 4));
    expect(sink.forgotten).toEqual(['carol']);
  });

  it('sends each envelope as soon as it is sealed and switches keys only after the new one went out', async () => {
    const slow = deferred<string | null>();
    let rekeying = false;
    keys = build({ seal: (to, epoch) => (rekeying && to === 'carol' ? slow.promise : Promise.resolve(`sealed:${to}:${epoch}`)) });
    await keys.applyState(state());
    rekeying = true;
    sink.sendKeys.length = 0;
    sent.length = 0;

    const rekey = keys.applyState(state({ epoch: 2 }));
    await vi.waitFor(() => expect(sent).toEqual([single('bob', 2)]));
    expect(sink.sendKeys).toEqual([]);

    slow.resolve('sealed:carol:2');
    await rekey;

    expect(sent).toEqual([single('bob', 2), single('carol', 2)]);
    expect(sink.sendKeys).toEqual([[START + 1, keyOf(2), NOW + KEY_ACTIVATE_DELAY_MS]]);
  });

  it('switches keys anyway when a seal hangs, so a leaver is not kept on the old key', async () => {
    vi.useFakeTimers();
    const hanging = deferred<string | null>();
    let rekeying = false;
    keys = build({ seal: (to, epoch) => (rekeying && to === 'carol' ? hanging.promise : Promise.resolve(`sealed:${to}:${epoch}`)) });
    await keys.applyState(state());
    rekeying = true;
    sink.sendKeys.length = 0;

    const rekey = keys.applyState(state({ epoch: 2, participants: [me, carol] }));
    await vi.advanceTimersByTimeAsync(MAX_KEY_ACTIVATE_DELAY_MS - 1);
    expect(sink.sendKeys).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);

    expect(sink.sendKeys).toEqual([[START + 1, keyOf(2), NOW + MAX_KEY_ACTIVATE_DELAY_MS]]);
    hanging.resolve(null);
    await rekey;
    expect(sink.sendKeys).toHaveLength(1);
    expect(untrusted).toEqual(['carol']);
  });

  it('wraps the key index after 255', async () => {
    keys = build({ randomIndex: () => 255 });

    await keys.applyState(state({ epoch: 1 }));
    await keys.applyState(state({ epoch: 2 }));

    expect(sink.sendKeys.map(([index]) => index)).toEqual([255, 0]);
  });

  it('keeps the key within an epoch and ignores an older state', async () => {
    await keys.applyState(state({ epoch: 3 }));
    await keys.applyState(state({ epoch: 3 }));
    await keys.applyState(state({ epoch: 2, participants: [me] }));

    expect(sink.sendKeys).toHaveLength(1);
    expect(sent).toHaveLength(2);
    expect(sink.forgotten).toEqual([]);
  });

  it('starts over for another call', async () => {
    await keys.applyState(state({ epoch: 7 }));
    await keys.applyState(state({ callId: OTHER, epoch: 1, participants: [me, bob] }));

    expect(sink.forgotten).toEqual(['bob', 'carol']);
    expect(sink.sendKeys[1]).toEqual([START, keyOf(2), NOW]);
  });

  it('buffers keys that arrive before the state answer and applies them after', async () => {
    await keys.receive(payload({ epoch: 5 }));
    expect(sink.receiveKeys).toEqual([]);

    await keys.applyState(state({ epoch: 5 }));

    expect(sink.receiveKeys).toEqual([['bob', 9, keyOf(9)]]);
  });

  it('holds a key of a newer epoch until that state arrives', async () => {
    await keys.applyState(state({ epoch: 1 }));
    await keys.receive(payload({ epoch: 2 }));
    await keys.applyState(state({ epoch: 1 }));
    expect(sink.receiveKeys).toEqual([]);

    await keys.applyState(state({ epoch: 2 }));

    expect(sink.receiveKeys).toEqual([['bob', 9, keyOf(9)]]);
  });

  it('drops the oldest buffered key past the limit', async () => {
    for (let index = 0; index <= MAX_BUFFERED_KEY_ENVELOPES; index += 1) {
      await keys.receive(payload({ from: `user-${index}`, envelope: String(index) }));
    }

    await keys.applyState(state());

    expect(sink.receiveKeys).toHaveLength(MAX_BUFFERED_KEY_ENVELOPES);
    expect(sink.receiveKeys[0]?.[0]).toBe('user-1');
  });

  it('drops keys of an older epoch and holds back another call once the state is known', async () => {
    await keys.applyState(state({ epoch: 6 }));
    await keys.receive(payload({ epoch: 5 }));
    await keys.receive(payload({ callId: OTHER, epoch: 6 }));

    expect(sink.receiveKeys).toEqual([]);
  });

  it('never feeds again a key that a newer one from the same sender replaced', async () => {
    await keys.applyState(state());
    for (const index of ['9', '10', '9', '10']) {
      await keys.receive(payload({ envelope: index }));
    }
    await keys.receive(payload({ from: 'carol', envelope: '9' }));

    expect(sink.receiveKeys.map(([from, index]) => [from, index])).toEqual([
      ['bob', 9],
      ['bob', 10],
      ['bob', 10],
      ['carol', 9],
    ]);

    await keys.applyState(state({ epoch: 2 }));
    await keys.receive(payload({ epoch: 2, envelope: '9' }));

    expect(sink.receiveKeys.at(-1)?.slice(0, 2)).toEqual(['bob', 9]);
  });

  it('reports a payload that does not open once per epoch', async () => {
    await keys.applyState(state());
    await keys.receive(payload({ envelope: 'bad' }));
    await keys.receive(payload({ envelope: 'bad' }));
    expect(untrusted).toEqual(['bob']);

    await keys.applyState(state({ epoch: 2 }));
    await keys.receive(payload({ epoch: 2, envelope: 'bad' }));

    expect(untrusted).toEqual(['bob', 'bob']);
    expect(sink.receiveKeys).toEqual([]);
  });

  it('resends the current key only to a participant who came back live', async () => {
    await keys.applyState(state({ epoch: 2, participants: [me, participant('bob', false), carol] }));
    sent.length = 0;

    await keys.applyState(state({ epoch: 2 }));

    expect(sent).toEqual([{ callId: CALL_ID, epoch: 2, envelopes: [envelope('bob', 2)] }]);
    expect(sealedKeys.at(-1)).toEqual(keyOf(1));
  });

  it('holds keys in direct and sends them when the call moves to the sfu', async () => {
    await keys.applyState(state({ topology: 'direct', participants: [me, bob] }));
    expect(sent).toEqual([]);
    expect(sink.sendKeys).toHaveLength(1);

    await keys.applyState(state({ epoch: 2 }));

    expect(sent).toEqual([single('bob', 2), single('carol', 2)]);
  });

  it('sends a held key when the topology switches within the epoch', async () => {
    await keys.applyState(state({ topology: 'direct', participants: [me, bob] }));
    await keys.applyState(state({ topology: 'to-direct', participants: [me, bob] }));

    expect(sent).toEqual([{ callId: CALL_ID, epoch: 1, envelopes: [envelope('bob', 1)] }]);
  });

  it('sends the key again after direct when someone came back live meanwhile', async () => {
    await keys.applyState(state({ participants: [me, participant('bob', false)] }));
    await keys.applyState(state({ topology: 'direct', participants: [me, bob] }));
    await keys.applyState(state({ participants: [me, bob] }));

    expect(sent).toHaveLength(2);
  });

  it('skips and reports a recipient whose pinned key changed', async () => {
    unsealable.add('carol');

    await keys.applyState(state());

    expect(untrusted).toEqual(['carol']);
    expect(sent).toEqual([{ callId: CALL_ID, epoch: 1, envelopes: [envelope('bob', 1)] }]);
  });

  it('skips a recipient whose key is unavailable without calling it untrusted and sends it on the next state', async () => {
    let failing = true;
    keys = build({
      seal: (to, epoch) =>
        failing && to === 'carol' ? Promise.reject(new Error('lookup failed')) : Promise.resolve(`sealed:${to}:${epoch}`),
    });

    await keys.applyState(state());

    expect(untrusted).toEqual([]);
    expect(sent).toEqual([single('bob', 1)]);

    failing = false;
    await keys.applyState(state());

    expect(sent).toEqual([single('bob', 1), single('carol', 1)]);
  });

  it('retries an unavailable recipient on the backoff schedule until it gets the key', async () => {
    vi.useFakeTimers();
    let failures = KEY_RETRY_MS.length;
    const seal = vi.fn<GroupKeysDeps['seal']>((to, epoch) => {
      if (to === 'carol' && failures > 0) {
        failures -= 1;
        return Promise.reject(new Error('lookup timed out'));
      }
      return Promise.resolve(`sealed:${to}:${epoch}`);
    });
    keys = build({ seal });

    await keys.applyState(state());
    for (const delay of KEY_RETRY_MS) {
      expect(sent).toEqual([single('bob', 1)]);
      await vi.advanceTimersByTimeAsync(delay);
    }

    expect(sent).toEqual([single('bob', 1), single('carol', 1)]);
    expect(seal.mock.calls.filter(([to]) => to === 'carol')).toHaveLength(KEY_RETRY_MS.length + 1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toHaveLength(2);
    expect(untrusted).toEqual([]);
  });

  it('reports recipients and senders whose keys stay unavailable once the retries run out', async () => {
    vi.useFakeTimers();
    keys = build({
      seal: (to, epoch) => (to === 'carol' ? Promise.reject(new Error('lookup timed out')) : Promise.resolve(`sealed:${to}:${epoch}`)),
      open: () => Promise.reject(new Error('lookup timed out')),
    });
    await keys.applyState(state());
    await keys.receive(payload());

    await vi.advanceTimersByTimeAsync(KEY_RETRY_MS.reduce((total, delay) => total + delay, 0) - 1);
    expect(untrusted).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);

    expect(untrusted.sort()).toEqual(['bob', 'carol']);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(untrusted).toHaveLength(2);
  });

  it('starts a fresh retry schedule for a transient failure that happens after an earlier give up', async () => {
    vi.useFakeTimers();
    let available = false;
    keys = build({
      seal: (to, epoch) => (to === 'carol' ? Promise.reject(new Error('lookup timed out')) : Promise.resolve(`sealed:${to}:${epoch}`)),
      open: (incoming) => (available ? open(incoming) : Promise.reject(new Error('lookup timed out'))),
    });
    await keys.applyState(state());
    await vi.advanceTimersByTimeAsync(KEY_RETRY_MS.reduce((total, delay) => total + delay, 0));
    expect(untrusted).toEqual(['carol']);

    await keys.receive(payload());
    expect(untrusted).toEqual(['carol']);
    available = true;
    await vi.advanceTimersByTimeAsync(KEY_RETRY_MS[0]!);

    expect(untrusted).toEqual(['carol']);
    expect(sink.receiveKeys).toEqual([['bob', 9, keyOf(9)]]);
  });

  it('keeps a key payload whose sender is unavailable and opens it on the retry', async () => {
    vi.useFakeTimers();
    let available = false;
    keys = build({ open: (incoming) => (available ? open(incoming) : Promise.reject(new Error('lookup timed out'))) });
    await keys.applyState(state());

    await keys.receive(payload());
    expect(sink.receiveKeys).toEqual([]);
    expect(untrusted).toEqual([]);

    available = true;
    await vi.advanceTimersByTimeAsync(KEY_RETRY_MS[0]!);

    expect(sink.receiveKeys).toEqual([['bob', 9, keyOf(9)]]);
  });

  it('does not hold a state behind a key payload that is still opening', async () => {
    const opening = deferred<GroupKeyContent | null>();
    keys = build({ open: () => opening.promise });
    await keys.applyState(state());

    const received = keys.receive(payload());
    await keys.applyState(state({ epoch: 2 }));

    expect(sink.sendKeys).toHaveLength(2);
    opening.resolve({ callId: CALL_ID, epoch: 1, from: 'bob', to: 'me', index: 9, key: keyOf(9) });
    await received;
    expect(sink.receiveKeys).toEqual([]);
  });

  it('sends nothing when there is nobody to seal for', async () => {
    unsealable.add('bob');

    await keys.applyState(state({ participants: [me, bob] }));
    await keys.applyState(state({ epoch: 2, participants: [me] }));

    expect(sent).toEqual([]);
  });

  it('never interleaves a key payload with a state', async () => {
    const applied = keys.applyState(state());
    const received = keys.receive(payload());

    await Promise.all([applied, received]);

    expect(sent).toHaveLength(2);
    expect(sink.receiveKeys).toHaveLength(1);
  });

  it('keeps working after a step fails', async () => {
    let attempts = 0;
    keys = build({ newKey: () => (attempts++ === 0 ? Promise.reject(new Error('no entropy')) : Promise.resolve(keyOf(1))) });

    await expect(keys.applyState(state())).rejects.toThrow('no entropy');
    await keys.applyState(state());

    expect(sent).toHaveLength(2);
  });

  it('forgets everything on reset and abandons work in flight', async () => {
    await keys.applyState(state());
    await keys.receive(payload({ epoch: 2 }));
    sent.length = 0;
    const pending = keys.applyState(state({ epoch: 2 }));

    keys.reset();
    await pending;

    expect(sent).toEqual([]);
    expect(sink.forgotten).toEqual(['bob', 'carol']);
    expect(sink.receiveKeys).toEqual([]);

    await keys.applyState(state({ epoch: 2 }));

    expect(sink.receiveKeys).toEqual([]);
    expect(sink.sendKeys.at(-1)?.[2]).toBe(NOW);
  });
});
