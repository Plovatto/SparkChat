import { beforeAll, describe, expect, it } from 'vitest';
import {
  FRAME_IV_BYTES,
  FRAME_TRAILER_BYTES,
  OPUS_CLEAR_BYTES,
  clearBytes,
  decryptFrame,
  encryptFrame,
  frameKeyIndex,
  importFrameKey,
} from './frame-cipher';

const TAG_BYTES = 16;

function frame(length: number): ArrayBuffer {
  return new Uint8Array(Array.from({ length }, (_, index) => (index * 7 + 1) % 256)).buffer;
}

function flipByte(data: ArrayBuffer, position: number): ArrayBuffer {
  const copy = new Uint8Array(data.slice(0));
  copy[position] = (copy[position] ?? 0) ^ 1;
  return copy.buffer;
}

function ivOf(data: ArrayBuffer): Uint8Array {
  return new Uint8Array(data.slice(data.byteLength - FRAME_TRAILER_BYTES, data.byteLength - FRAME_TRAILER_BYTES + FRAME_IV_BYTES));
}

let key: CryptoKey;
let otherKey: CryptoKey;

beforeAll(async () => {
  key = await importFrameKey(new Uint8Array(32).fill(1));
  otherKey = await importFrameKey(new Uint8Array(32).fill(2));
});

describe('frame cipher', () => {
  it('keeps the VP8 and Opus headers clear and round-trips', async () => {
    const vp8Key = frame(64);
    const out = await encryptFrame(vp8Key, clearBytes('video', true), key, 7);

    expect(new Uint8Array(out).slice(0, 10)).toEqual(new Uint8Array(vp8Key).slice(0, 10));
    expect(new Uint8Array(out).slice(10, 64)).not.toEqual(new Uint8Array(vp8Key).slice(10, 64));
    expect(out.byteLength).toBe(vp8Key.byteLength + TAG_BYTES + FRAME_TRAILER_BYTES);
    expect(frameKeyIndex(out)).toBe(7);
    expect(new Uint8Array((await decryptFrame(out, 10, key))!)).toEqual(new Uint8Array(vp8Key));
    expect(clearBytes('video', false)).toBe(3);
    expect(clearBytes('audio', false)).toBe(1);
    expect(clearBytes('audio', true)).toBe(OPUS_CLEAR_BYTES);
  });

  it('keeps a frame shorter than its header fully clear and still authenticates it', async () => {
    const short = frame(4);
    const out = await encryptFrame(short, 10, key, 255);

    expect(out.byteLength).toBe(short.byteLength + TAG_BYTES + FRAME_TRAILER_BYTES);
    expect(new Uint8Array(out).slice(0, 4)).toEqual(new Uint8Array(short));
    expect(new Uint8Array((await decryptFrame(out, 10, key))!)).toEqual(new Uint8Array(short));
    expect(await decryptFrame(flipByte(out, 0), 10, key)).toBeNull();
  });

  it('drops frames with a wrong key, a tampered header or a tampered index', async () => {
    const out = await encryptFrame(frame(64), 10, key, 7);

    expect(await decryptFrame(out, 10, otherKey)).toBeNull();
    expect(await decryptFrame(flipByte(out, 2), 10, key)).toBeNull();
    expect(await decryptFrame(flipByte(out, 20), 10, key)).toBeNull();
    expect(await decryptFrame(flipByte(out, out.byteLength - 1), 10, key)).toBeNull();
    expect(await decryptFrame(new ArrayBuffer(5), 1, key)).toBeNull();
  });

  it('never reuses an IV across frames', async () => {
    const data = frame(32);

    expect(ivOf(await encryptFrame(data, 1, key, 0))).not.toEqual(ivOf(await encryptFrame(data, 1, key, 0)));
  });

  it('reports no key index for a frame too short to carry a tag and a trailer', () => {
    expect(frameKeyIndex(new ArrayBuffer(TAG_BYTES + FRAME_TRAILER_BYTES - 1))).toBeNull();
  });

  it('refuses an index that does not fit in one byte', async () => {
    await expect(encryptFrame(frame(8), 1, key, 256)).rejects.toThrow(RangeError);
    await expect(encryptFrame(frame(8), 1, key, -1)).rejects.toThrow(RangeError);
  });

  it('imports only 32 byte keys and never lets them be exported', async () => {
    await expect(importFrameKey(new Uint8Array(16))).rejects.toThrow(RangeError);
    expect(key.extractable).toBe(false);
    expect([...key.usages].sort()).toEqual(['decrypt', 'encrypt']);
  });
});
