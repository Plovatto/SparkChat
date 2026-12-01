import { beforeEach, describe, expect, it } from 'vitest';
import { FrameKeyRing, KEY_RETAIN_MS, MAX_KEYS_PER_SENDER } from './frame-key-ring';

function fakeClock() {
  let time = 0;
  return {
    now: () => time,
    advance: (ms: number) => {
      time += ms;
    },
  };
}

let clock: ReturnType<typeof fakeClock>;
let ring: FrameKeyRing<string>;

beforeEach(() => {
  clock = fakeClock();
  ring = new FrameKeyRing<string>(clock.now);
});

describe('frame key ring', () => {
  it('keeps the previous receive key for 5 s after a newer one', () => {
    ring.addReceive('bob', 1, 'k1');
    ring.addReceive('bob', 2, 'k2');

    clock.advance(4_999);
    expect(ring.receiveKey('bob', 1)).toBe('k1');
    clock.advance(1);
    expect(ring.receiveKey('bob', 1)).toBeNull();
    expect(ring.receiveKey('bob', 2)).toBe('k2');
    expect(KEY_RETAIN_MS).toBe(5_000);
  });

  it('switches the send key only at activateAt and caps keys per sender', () => {
    ring.setSend(1, 'a', 0);
    ring.setSend(2, 'b', 1_000);

    expect(ring.sendKey()).toEqual({ index: 1, key: 'a' });
    clock.advance(1_000);
    expect(ring.sendKey()).toEqual({ index: 2, key: 'b' });
    for (const index of [3, 4, 5, 6]) ring.addReceive('bob', index, `k${index}`);
    expect(ring.receiveKey('bob', 3)).toBeNull();
    expect(ring.receiveKey('bob', 4)).toBe('k4');
    expect(MAX_KEYS_PER_SENDER).toBe(3);
  });

  it('has no send key before the first one activates', () => {
    expect(ring.sendKey()).toBeNull();
    ring.setSend(1, 'a', 100);
    expect(ring.sendKey()).toBeNull();
  });

  it('jumps to the newest activated send key', () => {
    ring.setSend(1, 'a', 0);
    ring.setSend(2, 'b', 100);
    ring.setSend(3, 'c', 200);

    clock.advance(200);
    expect(ring.sendKey()).toEqual({ index: 3, key: 'c' });
  });

  it('replaces the key of a repeated index', () => {
    ring.addReceive('bob', 1, 'k1');
    ring.addReceive('bob', 1, 'k1b');

    clock.advance(KEY_RETAIN_MS);
    expect(ring.receiveKey('bob', 1)).toBe('k1b');
  });

  it('does not revive an expired key when another one arrives', () => {
    ring.addReceive('bob', 1, 'k1');
    ring.addReceive('bob', 2, 'k2');
    clock.advance(KEY_RETAIN_MS);
    ring.addReceive('bob', 3, 'k3');

    expect(ring.receiveKey('bob', 1)).toBeNull();
    expect(ring.receiveKey('bob', 2)).toBe('k2');
  });

  it('keeps the newer key current when an older index is replayed', () => {
    ring.addReceive('bob', 1, 'k1');
    ring.addReceive('bob', 2, 'k2');
    clock.advance(1_000);
    ring.addReceive('bob', 1, 'k1b');

    expect(ring.receiveKey('bob', 1)).toBe('k1b');
    clock.advance(KEY_RETAIN_MS - 1_000);
    expect(ring.receiveKey('bob', 1)).toBeNull();
    expect(ring.receiveKey('bob', 2)).toBe('k2');
  });

  it('does not bring an expired index back when it is replayed', () => {
    ring.addReceive('bob', 1, 'k1');
    ring.addReceive('bob', 2, 'k2');
    clock.advance(KEY_RETAIN_MS);
    ring.addReceive('bob', 1, 'k1');

    expect(ring.receiveKey('bob', 1)).toBeNull();
    ring.addReceive('bob', 3, 'k3');
    ring.addReceive('bob', 1, 'k1');
    expect(ring.receiveKey('bob', 1)).toBeNull();
    expect(ring.receiveKey('bob', 3)).toBe('k3');
  });

  it('forgets one sender and clears everything', () => {
    ring.setSend(1, 'a', 0);
    ring.addReceive('bob', 1, 'k1');
    ring.addReceive('carol', 1, 'c1');

    ring.forget('bob');
    expect(ring.receiveKey('bob', 1)).toBeNull();
    expect(ring.receiveKey('carol', 1)).toBe('c1');

    ring.clear();
    expect(ring.receiveKey('carol', 1)).toBeNull();
    expect(ring.sendKey()).toBeNull();
  });
});
