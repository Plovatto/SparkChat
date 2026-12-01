export const FRAME_IV_BYTES = 12;
export const FRAME_TRAILER_BYTES = 13;
export const VP8_KEY_FRAME_CLEAR_BYTES = 10;
export const VP8_DELTA_FRAME_CLEAR_BYTES = 3;
export const OPUS_CLEAR_BYTES = 1;

const FRAME_KEY_LENGTH = 32;
const TAG_BYTES = 16;
const MAX_KEY_INDEX = 255;

export type FrameMediaKind = 'audio' | 'video';

export function clearBytes(kind: FrameMediaKind, keyFrame: boolean): number {
  if (kind === 'audio') {
    return OPUS_CLEAR_BYTES;
  }
  return keyFrame ? VP8_KEY_FRAME_CLEAR_BYTES : VP8_DELTA_FRAME_CLEAR_BYTES;
}

export async function importFrameKey(raw: Uint8Array): Promise<CryptoKey> {
  if (raw.byteLength !== FRAME_KEY_LENGTH) {
    throw new RangeError('Invalid frame key length.');
  }
  return crypto.subtle.importKey('raw', raw.slice(), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

function gcmParams(iv: Uint8Array<ArrayBuffer>, header: Uint8Array, index: number): AesGcmParams {
  const additionalData = new Uint8Array(header.byteLength + 1);
  additionalData.set(header);
  additionalData[header.byteLength] = index;
  return { name: 'AES-GCM', iv, additionalData, tagLength: TAG_BYTES * 8 };
}

export async function encryptFrame(data: ArrayBuffer, clear: number, key: CryptoKey, index: number): Promise<ArrayBuffer> {
  if (!Number.isInteger(index) || index < 0 || index > MAX_KEY_INDEX) {
    throw new RangeError('Invalid frame key index.');
  }
  const headerLength = Math.min(clear, data.byteLength);
  const header = new Uint8Array(data, 0, headerLength);
  const iv = crypto.getRandomValues(new Uint8Array(FRAME_IV_BYTES));
  const sealed = new Uint8Array(await crypto.subtle.encrypt(gcmParams(iv, header, index), key, new Uint8Array(data, headerLength)));
  const out = new Uint8Array(headerLength + sealed.byteLength + FRAME_TRAILER_BYTES);
  out.set(header);
  out.set(sealed, headerLength);
  out.set(iv, headerLength + sealed.byteLength);
  out[out.byteLength - 1] = index;
  return out.buffer;
}

export function frameKeyIndex(data: ArrayBuffer): number | null {
  if (data.byteLength < TAG_BYTES + FRAME_TRAILER_BYTES) {
    return null;
  }
  return new Uint8Array(data)[data.byteLength - 1] ?? null;
}

export async function decryptFrame(data: ArrayBuffer, clear: number, key: CryptoKey): Promise<ArrayBuffer | null> {
  const index = frameKeyIndex(data);
  if (index === null) {
    return null;
  }
  const headerLength = Math.min(clear, data.byteLength - TAG_BYTES - FRAME_TRAILER_BYTES);
  const ivStart = data.byteLength - FRAME_TRAILER_BYTES;
  const header = new Uint8Array(data, 0, headerLength);
  const iv = new Uint8Array(data.slice(ivStart, ivStart + FRAME_IV_BYTES));
  try {
    const body = new Uint8Array(
      await crypto.subtle.decrypt(gcmParams(iv, header, index), key, new Uint8Array(data, headerLength, ivStart - headerLength)),
    );
    const out = new Uint8Array(headerLength + body.byteLength);
    out.set(header);
    out.set(body, headerLength);
    return out.buffer;
  } catch (error) {
    if (error instanceof DOMException && error.name === 'OperationError') {
      return null;
    }
    throw error;
  }
}
