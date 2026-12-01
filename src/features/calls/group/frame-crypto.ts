import type { FrameMediaKind } from './frame-cipher';
import type { FrameCryptoEvent, FrameTransformOptions, FrameWorkerMessage } from './frame-transform';

export interface FrameKeySink {
  setSendKey(index: number, key: Uint8Array, activateAt: number): void;
  addReceiveKey(senderId: string, index: number, key: Uint8Array): void;
  forgetSender(senderId: string): void;
}

export interface FrameCrypto extends FrameKeySink {
  attachSender(sender: RTCRtpSender, kind: FrameMediaKind): void;
  attachReceiver(receiver: RTCRtpReceiver, kind: FrameMediaKind, senderId: string): void;
  onEvent(listener: (event: FrameCryptoEvent) => void): () => void;
  dispose(): void;
}

export interface FrameCryptoDeps {
  createWorker: () => Promise<Worker>;
  createTransform: (worker: Worker, options: FrameTransformOptions) => RTCRtpScriptTransform;
}

async function browserWorker(): Promise<Worker> {
  const { default: url } = await import('./frame-crypto.worker.ts?worker&url');
  return new Worker(url, { type: 'module' });
}

function browserTransform(worker: Worker, options: FrameTransformOptions): RTCRtpScriptTransform {
  return new RTCRtpScriptTransform(worker, options);
}

const defaultDeps: FrameCryptoDeps = { createWorker: browserWorker, createTransform: browserTransform };

function takeKey(key: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(key);
  key.fill(0);
  return copy.buffer;
}

export async function createFrameCrypto(deps: Partial<FrameCryptoDeps> = {}): Promise<FrameCrypto> {
  const { createWorker, createTransform } = { ...defaultDeps, ...deps };
  const worker = await createWorker();
  const listeners = new Set<(event: FrameCryptoEvent) => void>();

  worker.onmessage = ({ data }: MessageEvent<FrameCryptoEvent>) => {
    for (const listener of listeners) {
      listener(data);
    }
  };

  const post = (message: FrameWorkerMessage): void => {
    worker.postMessage(message, 'key' in message ? [message.key] : []);
  };

  return {
    setSendKey: (index, key, activateAt) => post({ type: 'send-key', index, key: takeKey(key), activateAt }),
    addReceiveKey: (senderId, index, key) => post({ type: 'receive-key', senderId, index, key: takeKey(key) }),
    forgetSender: (senderId) => post({ type: 'forget-sender', senderId }),
    attachSender: (sender, kind) => {
      sender.transform = createTransform(worker, { mode: 'encrypt', kind });
    },
    attachReceiver: (receiver, kind, senderId) => {
      receiver.transform = createTransform(worker, { mode: 'decrypt', kind, senderId });
    },
    onEvent: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    dispose: () => {
      listeners.clear();
      worker.terminate();
    },
  };
}
