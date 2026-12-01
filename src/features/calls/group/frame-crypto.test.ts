import { describe, expect, it, vi } from 'vitest';
import { createFrameCrypto } from './frame-crypto';
import type { FrameCryptoEvent, FrameTransformOptions, FrameWorkerMessage } from './frame-transform';

class FakeWorker {
  readonly posted: FrameWorkerMessage[] = [];
  readonly transferred: Transferable[][] = [];
  onmessage: ((event: MessageEvent<FrameCryptoEvent>) => void) | null = null;
  terminated = false;

  postMessage(message: FrameWorkerMessage, transfer: Transferable[] = []): void {
    this.posted.push(message);
    this.transferred.push(transfer);
  }

  terminate(): void {
    this.terminated = true;
  }

  emit(data: FrameCryptoEvent): void {
    this.onmessage?.({ data } as MessageEvent<FrameCryptoEvent>);
  }
}

async function setup() {
  const worker = new FakeWorker();
  const frames = await createFrameCrypto({
    createWorker: () => Promise.resolve(worker as unknown as Worker),
    createTransform: (_worker, options: FrameTransformOptions) => ({ options }) as unknown as RTCRtpScriptTransform,
  });
  return { worker, frames };
}

const FIRST_FRAME: FrameCryptoEvent = { type: 'first-frame', senderId: 'alice', kind: 'audio' };

describe('frame crypto owner', () => {
  it('attaches a transform to senders and receivers', async () => {
    const { frames } = await setup();
    const sender = {} as RTCRtpSender;
    const receiver = {} as RTCRtpReceiver;

    frames.attachSender(sender, 'audio');
    frames.attachReceiver(receiver, 'video', 'alice');

    expect(sender.transform).toEqual({ options: { mode: 'encrypt', kind: 'audio' } });
    expect(receiver.transform).toEqual({ options: { mode: 'decrypt', kind: 'video', senderId: 'alice' } });
  });

  it('transfers a copy of each key to the worker and zeroes the bytes it was given', async () => {
    const { worker, frames } = await setup();
    const own = new Uint8Array(32).fill(7);
    const remote = new Uint8Array(32).fill(9);

    frames.setSendKey(1, own, 0);
    frames.addReceiveKey('alice', 2, remote);
    frames.forgetSender('alice');

    expect([...own, ...remote].every((byte) => byte === 0)).toBe(true);
    expect(worker.posted).toEqual([
      { type: 'send-key', index: 1, activateAt: 0, key: new Uint8Array(32).fill(7).buffer },
      { type: 'receive-key', senderId: 'alice', index: 2, key: new Uint8Array(32).fill(9).buffer },
      { type: 'forget-sender', senderId: 'alice' },
    ]);
    const keys = worker.posted.map((message) => ('key' in message ? [message.key] : []));
    expect(worker.transferred).toEqual(keys);
    expect(worker.transferred[0]?.[0]).toBe(keys[0]?.[0]);
  });

  it('forwards worker events until unsubscribed', async () => {
    const { worker, frames } = await setup();
    const listener = vi.fn();

    const unsubscribe = frames.onEvent(listener);
    worker.emit(FIRST_FRAME);
    unsubscribe();
    worker.emit(FIRST_FRAME);

    expect(listener.mock.calls).toEqual([[FIRST_FRAME]]);
  });

  it('terminates the worker and drops listeners on dispose', async () => {
    const { worker, frames } = await setup();
    const listener = vi.fn();
    frames.onEvent(listener);

    frames.dispose();
    worker.emit(FIRST_FRAME);

    expect(worker.terminated).toBe(true);
    expect(listener).not.toHaveBeenCalled();
  });
});
