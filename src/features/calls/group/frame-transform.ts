import { clearBytes, decryptFrame, encryptFrame, frameKeyIndex, importFrameKey, type FrameMediaKind } from './frame-cipher';
import type { FrameKeyRing } from './frame-key-ring';
import { createSerialQueue, type SerialQueue } from './serial-queue';

export const FAILURE_REPORT_INTERVAL_MS = 1_000;

export type FrameTransformOptions = { mode: 'encrypt'; kind: FrameMediaKind } | { mode: 'decrypt'; kind: FrameMediaKind; senderId: string };

export type FrameCryptoEvent =
  | { type: 'first-frame'; senderId: string; kind: FrameMediaKind }
  | { type: 'decrypt-failed'; senderId: string; count: number };

export type FrameWorkerMessage =
  | { type: 'send-key'; index: number; key: ArrayBuffer; activateAt: number }
  | { type: 'receive-key'; senderId: string; index: number; key: ArrayBuffer }
  | { type: 'forget-sender'; senderId: string };

export interface EncodedFrameLike {
  data: ArrayBuffer;
  type?: 'key' | 'delta' | 'empty';
}

type Ring = FrameKeyRing<CryptoKey>;
type Report = (event: FrameCryptoEvent) => void;

interface FailureTally {
  count: number;
  reportedAt: number;
}

const failures = new WeakMap<Ring, Map<string, FailureTally>>();
const queues = new WeakMap<Ring, SerialQueue>();

function countFailure(ring: Ring, senderId: string, report: Report): void {
  const senders = failures.get(ring) ?? new Map<string, FailureTally>();
  failures.set(ring, senders);
  const tally = senders.get(senderId) ?? { count: 0, reportedAt: Number.NEGATIVE_INFINITY };
  senders.set(senderId, tally);
  tally.count += 1;
  const time = Date.now();
  if (time - tally.reportedAt < FAILURE_REPORT_INTERVAL_MS) {
    return;
  }
  report({ type: 'decrypt-failed', senderId, count: tally.count });
  tally.count = 0;
  tally.reportedAt = time;
}

async function seal(ring: Ring, kind: FrameMediaKind, frame: EncodedFrameLike): Promise<ArrayBuffer | null> {
  const sending = ring.sendKey();
  return sending ? encryptFrame(frame.data, clearBytes(kind, frame.type === 'key'), sending.key, sending.index) : null;
}

async function unseal(ring: Ring, senderId: string, kind: FrameMediaKind, frame: EncodedFrameLike): Promise<ArrayBuffer | null> {
  const index = frameKeyIndex(frame.data);
  const key = index === null ? null : ring.receiveKey(senderId, index);
  return key ? decryptFrame(frame.data, clearBytes(kind, frame.type === 'key'), key) : null;
}

const dropFrame = (): null => null;

export function createFrameTransformer(
  ring: Ring,
  options: FrameTransformOptions,
  report: Report,
): TransformStream<EncodedFrameLike, EncodedFrameLike> {
  let decrypted = false;

  const convert = async (frame: EncodedFrameLike): Promise<ArrayBuffer | null> => {
    if (options.mode === 'encrypt') {
      return seal(ring, options.kind, frame).catch(dropFrame);
    }
    const { senderId, kind } = options;
    const data = await unseal(ring, senderId, kind, frame).catch(dropFrame);
    if (!data) {
      countFailure(ring, senderId, report);
    } else if (!decrypted) {
      decrypted = true;
      report({ type: 'first-frame', senderId, kind });
    }
    return data;
  };

  return new TransformStream<EncodedFrameLike, EncodedFrameLike>({
    async transform(frame, controller) {
      const data = await convert(frame);
      if (data) {
        frame.data = data;
        controller.enqueue(frame);
      }
    },
  });
}

async function applyMessage(ring: Ring, message: FrameWorkerMessage): Promise<void> {
  switch (message.type) {
    case 'send-key':
      ring.setSend(message.index, await importFrameKey(new Uint8Array(message.key)), message.activateAt);
      return;
    case 'receive-key':
      ring.addReceive(message.senderId, message.index, await importFrameKey(new Uint8Array(message.key)));
      return;
    case 'forget-sender':
      ring.forget(message.senderId);
  }
}

export function handleWorkerMessage(ring: Ring, message: FrameWorkerMessage): Promise<void> {
  const queue = queues.get(ring) ?? createSerialQueue();
  queues.set(ring, queue);
  return queue(() => applyMessage(ring, message));
}
