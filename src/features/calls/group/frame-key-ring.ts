export const KEY_RETAIN_MS = 5_000;
export const MAX_KEYS_PER_SENDER = 3;

interface SendEntry<K> {
  index: number;
  key: K;
  activateAt: number;
}

interface ReceiveEntry<K> {
  index: number;
  key: K;
  expiresAt: number;
}

export class FrameKeyRing<K> {
  private readonly now: () => number;
  private sending: SendEntry<K>[] = [];
  private readonly receiving = new Map<string, ReceiveEntry<K>[]>();

  constructor(now: () => number) {
    this.now = now;
  }

  setSend(index: number, key: K, activateAt: number): void {
    this.sending.push({ index, key, activateAt });
  }

  sendKey(): { index: number; key: K } | null {
    const time = this.now();
    const active = this.sending.findLastIndex((entry) => entry.activateAt <= time);
    if (active < 0) {
      return null;
    }
    this.sending = this.sending.slice(active);
    const { index, key } = this.sending[0]!;
    return { index, key };
  }

  addReceive(senderId: string, index: number, key: K): void {
    const time = this.now();
    const known = this.receiving.get(senderId) ?? [];
    if (known.some((entry) => entry.index === index)) {
      this.receiving.set(senderId, known.map((entry) => (entry.index === index ? { ...entry, key } : entry)));
      return;
    }
    const older = known.map((entry) => (entry.expiresAt > time ? { ...entry, expiresAt: time + KEY_RETAIN_MS } : entry));
    const entries = [...older, { index, key, expiresAt: Number.POSITIVE_INFINITY }];
    this.receiving.set(senderId, entries.slice(-MAX_KEYS_PER_SENDER));
  }

  receiveKey(senderId: string, index: number): K | null {
    const time = this.now();
    const found = this.receiving.get(senderId)?.find((entry) => entry.index === index && entry.expiresAt > time);
    return found ? found.key : null;
  }

  forget(senderId: string): void {
    this.receiving.delete(senderId);
  }

  clear(): void {
    this.sending = [];
    this.receiving.clear();
  }
}
