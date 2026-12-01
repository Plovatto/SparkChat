import { FrameKeyRing } from './frame-key-ring';
import {
  createFrameTransformer,
  handleWorkerMessage,
  type EncodedFrameLike,
  type FrameCryptoEvent,
  type FrameTransformOptions,
  type FrameWorkerMessage,
} from './frame-transform';

interface FrameTransformEvent extends Event {
  transformer: {
    readable: ReadableStream<EncodedFrameLike>;
    writable: WritableStream<EncodedFrameLike>;
    options: FrameTransformOptions;
  };
}

interface FrameWorkerScope {
  onmessage: ((event: MessageEvent<FrameWorkerMessage>) => void) | null;
  onrtctransform: ((event: FrameTransformEvent) => void) | null;
  postMessage: (event: FrameCryptoEvent) => void;
}

const scope = self as unknown as FrameWorkerScope;
const ring = new FrameKeyRing<CryptoKey>(() => Date.now());

scope.onmessage = (event) => {
  void handleWorkerMessage(ring, event.data);
};

scope.onrtctransform = ({ transformer }) => {
  const transform = createFrameTransformer(ring, transformer.options, (event) => scope.postMessage(event));
  void transformer.readable.pipeThrough(transform).pipeTo(transformer.writable);
};
