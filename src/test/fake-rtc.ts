export const LOCAL_FP = 'AA:AA:AA';

export interface FakeSenderParameters {
  encodings: Array<Record<string, unknown>>;
  degradationPreference?: string;
}

export interface FakeTransceiverInit {
  direction?: string;
  sendEncodings?: Array<Record<string, unknown>>;
}

export class FakeSender {
  track: { kind: string } | null;
  parameters: FakeSenderParameters;
  readonly parameterCalls: FakeSenderParameters[] = [];
  transform: unknown = null;
  rejectExtended = false;
  constructor(track: { kind: string } | null, sendEncodings: Array<Record<string, unknown>> = []) {
    this.track = track;
    this.parameters = { encodings: structuredClone(sendEncodings) };
  }
  failReplaces = 0;
  replaceTrack(track: { kind: string } | null): Promise<void> {
    if (this.failReplaces > 0) {
      this.failReplaces -= 1;
      return Promise.reject(new Error('replace failed'));
    }
    this.track = track;
    return Promise.resolve();
  }
  getParameters() {
    return structuredClone(this.parameters);
  }
  setParameters(parameters: FakeSenderParameters): Promise<void> {
    this.parameterCalls.push(structuredClone(parameters));
    if (this.rejectExtended && (parameters.degradationPreference !== undefined || parameters.encodings.some((encoding) => 'priority' in encoding))) {
      return Promise.reject(new Error('unsupported'));
    }
    this.parameters = structuredClone(parameters);
    return Promise.resolve();
  }
}

export class FakeTransceiver {
  readonly sender: FakeSender;
  readonly receiver: { track: { kind: string }; jitterBufferTarget?: number | null };
  direction: string;
  readonly sendEncodings: Array<Record<string, unknown>>;
  mid: string | null = null;
  codecs: Array<{ mimeType: string; sdpFmtpLine?: string }> | null = null;
  constructor(kind: string, track: { kind: string } | null, init: FakeTransceiverInit = {}) {
    this.direction = init.direction ?? 'sendrecv';
    this.sendEncodings = init.sendEncodings ?? [];
    this.sender = new FakeSender(track, this.sendEncodings);
    this.receiver = { track: { kind }, jitterBufferTarget: null };
  }
  setCodecPreferences(codecs: Array<{ mimeType: string; sdpFmtpLine?: string }>): void {
    this.codecs = codecs;
  }
}

export class FakeChannel {
  readyState = 'open';
  sent: string[] = [];
  onmessage: ((event: { data: unknown }) => void) | null = null;
  constructor(
    readonly label: string,
    readonly init: unknown,
  ) {}
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.readyState = 'closed';
  }
}

export class FakeConnection {
  signalingState = 'stable';
  iceConnectionState = 'new';
  connectionState = 'new';
  localDescription: { type: RTCSdpType; sdp: string } | null = null;
  readonly localDescriptions: RTCSessionDescriptionInit[] = [];
  remoteDescription: { type: string; sdp: string } | null = null;
  transceivers: FakeTransceiver[] = [];
  channels: FakeChannel[] = [];
  added: Array<Record<string, unknown>> = [];
  restartCalls = 0;
  closed = false;
  negotiationPending = false;
  private nextMid = 0;
  remoteCertificates: ArrayBuffer[] = [new ArrayBuffer(8)];
  configuration: Record<string, unknown>;
  onicecandidate: ((event: { candidate: unknown }) => void) | null = null;
  onnegotiationneeded: (() => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  ontrack: ((event: unknown) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;

  constructor(config: Record<string, unknown> = {}) {
    this.configuration = { ...config };
  }

  createDataChannel(label: string, init: unknown): FakeChannel {
    const channel = new FakeChannel(label, init);
    this.channels.push(channel);
    return channel;
  }

  addTransceiver(source: string | { kind: string }, init?: FakeTransceiverInit): FakeTransceiver {
    const kind = typeof source === 'string' ? source : source.kind;
    const transceiver = new FakeTransceiver(kind, typeof source === 'string' ? null : source, init);
    transceiver.mid = String(this.nextMid++);
    this.transceivers.push(transceiver);
    if (!this.negotiationPending) {
      this.negotiationPending = true;
      queueMicrotask(() => {
        this.negotiationPending = false;
        this.onnegotiationneeded?.();
      });
    }
    return transceiver;
  }

  addTrack(track: { kind: string }): FakeSender {
    const free = this.transceivers.find((transceiver) => transceiver.receiver.track.kind === track.kind && !transceiver.sender.track);
    if (free) {
      free.sender.track = track;
      return free.sender;
    }
    const transceiver = new FakeTransceiver(track.kind, track);
    this.transceivers.push(transceiver);
    return transceiver.sender;
  }

  getTransceivers(): FakeTransceiver[] {
    return this.transceivers;
  }

  transport = {
    state: 'new',
    onstatechange: null as (() => void) | null,
    getRemoteCertificates: (): ArrayBuffer[] => this.remoteCertificates,
  };

  hasTransport = true;

  getReceivers() {
    return this.hasTransport ? [{ transport: this.transport }] : [];
  }

  setDtls(state: string): void {
    this.transport.state = state;
    this.transport.onstatechange?.();
  }

  setLocalDescription(): Promise<void> {
    const type: RTCSdpType = this.signalingState === 'have-remote-offer' ? 'answer' : 'offer';
    this.localDescription = { type, sdp: `v=0\r\na=fingerprint:sha-256 ${LOCAL_FP}\r\n` };
    this.localDescriptions.push({ ...this.localDescription });
    this.signalingState = type === 'offer' ? 'have-local-offer' : 'stable';
    return Promise.resolve();
  }

  setRemoteDescription(description: { type: string; sdp: string }): Promise<void> {
    this.remoteDescription = description;
    this.signalingState = description.type === 'offer' ? 'have-remote-offer' : 'stable';
    return Promise.resolve();
  }

  addIceCandidate(candidate: Record<string, unknown>): Promise<void> {
    this.added.push(candidate);
    return Promise.resolve();
  }

  restartIce(): void {
    this.restartCalls += 1;
  }

  setConfiguration(configuration: Record<string, unknown>): void {
    this.configuration = { ...this.configuration, ...configuration };
  }

  getConfiguration(): Record<string, unknown> {
    return this.configuration;
  }

  stats = new Map<string, Record<string, unknown>>();

  getStats(): Promise<Map<string, Record<string, unknown>>> {
    return Promise.resolve(this.stats);
  }

  close(): void {
    this.closed = true;
  }

  fireTrack(mid: string, track: { kind: string }): void {
    const transceiver = this.transceivers.find((candidate) => candidate.mid === mid);
    if (!transceiver) {
      throw new Error(`no transceiver with mid ${mid}`);
    }
    this.ontrack?.({ track, receiver: transceiver.receiver, transceiver, streams: [] });
  }

  setConnectionState(state: string): void {
    this.connectionState = state;
    this.onconnectionstatechange?.();
  }

  setIce(state: string): void {
    this.iceConnectionState = state;
    this.oniceconnectionstatechange?.();
  }
}
