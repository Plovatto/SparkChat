import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  FAILURE_REPORT_INTERVAL_MS,
  createFrameTransformer,
  handleWorkerMessage,
  type EncodedFrameLike,
  type FrameCryptoEvent,
  type FrameTransformOptions,
  type FrameWorkerMessage,
} from './frame-transform';
import { FrameKeyRing } from './frame-key-ring';

const K = new Uint8Array(32).fill(3);

const sendKey = (index: number, key: Uint8Array, activateAt: number): FrameWorkerMessage => ({
  type: 'send-key',
  index,
  key: new Uint8Array(key).buffer,
  activateAt,
});

const receiveKey = (senderId: string, index: number, key: Uint8Array): FrameWorkerMessage => ({
  type: 'receive-key',
  senderId,
  index,
  key: new Uint8Array(key).buffer,
});

const videoFrame = (): EncodedFrameLike => ({ type: 'key', data: new Uint8Array(Array.from({ length: 40 }, (_, i) => i + 1)).buffer });

const bytes = (data: ArrayBuffer) => [...new Uint8Array(data)];

const newRing = () => new FrameKeyRing<CryptoKey>(() => Date.now());

const encryptVideo: FrameTransformOptions = { mode: 'encrypt', kind: 'video' };
const decrypt = (senderId: string, kind: 'audio' | 'video' = 'video'): FrameTransformOptions => ({ mode: 'decrypt', kind, senderId });

const noop = () => undefined;

async function pipe(transform: TransformStream<EncodedFrameLike, EncodedFrameLike>, frames: EncodedFrameLike[]): Promise<EncodedFrameLike[]> {
  const source = new ReadableStream<EncodedFrameLike>({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue({ ...frame });
      }
      controller.close();
    },
  });
  const out: EncodedFrameLike[] = [];
  await source.pipeThrough(transform).pipeTo(new WritableStream({ write: (frame) => void out.push(frame) }));
  return out;
}

let sealed: EncodedFrameLike;

beforeAll(async () => {
  const ring = newRing();
  await handleWorkerMessage(ring, sendKey(3, K, 0));
  sealed = (await pipe(createFrameTransformer(ring, encryptVideo, noop), [videoFrame()]))[0]!;
});

afterEach(() => {
  vi.useRealTimers();
});

describe('frame transformer', () => {
  it('encrypts on send and decrypts on receive with the current keys', async () => {
    const ring = newRing();
    const report = vi.fn<(event: FrameCryptoEvent) => void>();
    await handleWorkerMessage(ring, receiveKey('alice', 3, K));

    expect(bytes(sealed.data)).not.toEqual(bytes(videoFrame().data));
    const back = await pipe(createFrameTransformer(ring, decrypt('alice'), report), [sealed, sealed]);

    expect(back.map((frame) => bytes(frame.data))).toEqual([bytes(videoFrame().data), bytes(videoFrame().data)]);
    expect(report.mock.calls).toEqual([[{ type: 'first-frame', senderId: 'alice', kind: 'video' }]]);
  });

  it('drops instead of sending clear frames when no send key exists', async () => {
    expect(await pipe(createFrameTransformer(newRing(), encryptVideo, noop), [videoFrame()])).toEqual([]);
  });

  it('drops undecryptable frames and reports them at most once per second per sender', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 10_000 });
    const ring = newRing();
    const report = vi.fn<(event: FrameCryptoEvent) => void>();
    const video = () => createFrameTransformer(ring, decrypt('bob'), report);
    const audio = () => createFrameTransformer(ring, decrypt('bob', 'audio'), report);

    expect(await pipe(video(), [sealed, sealed, sealed])).toEqual([]);
    await pipe(audio(), [sealed]);
    expect(report.mock.calls).toEqual([[{ type: 'decrypt-failed', senderId: 'bob', count: 1 }]]);

    vi.setSystemTime(10_000 + FAILURE_REPORT_INTERVAL_MS);
    await pipe(video(), [sealed]);
    expect(report.mock.calls[1]).toEqual([{ type: 'decrypt-failed', senderId: 'bob', count: 4 }]);
  });

  it('drops a frame that fails to encrypt and keeps the stream alive', async () => {
    const ring = newRing();
    const transform = createFrameTransformer(ring, encryptVideo, noop);
    await handleWorkerMessage(ring, sendKey(300, K, 0));

    expect(await pipe(transform, [videoFrame(), videoFrame()])).toEqual([]);
  });

  it('drops and reports a frame whose decryption throws and keeps the stream alive', async () => {
    const ring = newRing();
    const report = vi.fn<(event: FrameCryptoEvent) => void>();
    const unusable = await crypto.subtle.importKey('raw', K.slice(), { name: 'AES-GCM' }, false, ['encrypt']);
    ring.addReceive('carol', 3, unusable);

    expect(await pipe(createFrameTransformer(ring, decrypt('carol'), report), [sealed, sealed])).toEqual([]);
    expect(report.mock.calls).toEqual([[{ type: 'decrypt-failed', senderId: 'carol', count: 1 }]]);
  });

  it('drops frames sealed with another key and frames too short to carry one', async () => {
    const ring = newRing();
    await handleWorkerMessage(ring, receiveKey('alice', 3, new Uint8Array(32).fill(4)));

    expect(await pipe(createFrameTransformer(ring, decrypt('alice'), noop), [sealed, { data: new ArrayBuffer(4) }])).toEqual([]);
  });

  it('applies key messages in the order they arrive', async () => {
    const ring = newRing();

    await Promise.all([
      handleWorkerMessage(ring, receiveKey('alice', 3, K)),
      handleWorkerMessage(ring, { type: 'forget-sender', senderId: 'alice' }),
    ]);

    expect(ring.receiveKey('alice', 3)).toBeNull();
  });

  it('keeps applying messages after one is rejected', async () => {
    const ring = newRing();

    const rejected = handleWorkerMessage(ring, receiveKey('alice', 1, new Uint8Array(4)));
    const applied = handleWorkerMessage(ring, receiveKey('alice', 3, K));

    await expect(rejected).rejects.toThrow(RangeError);
    await applied;
    expect(ring.receiveKey('alice', 3)).not.toBeNull();
  });
});
