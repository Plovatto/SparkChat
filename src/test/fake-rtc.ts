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
  readonly receiver: { track: { kind: string }; jitterBufferTarget?: number | null; transform?: unknown };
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
  stopped = false;
  stop(): void {
    this.stopped = true;
    this.direction = 'stopped';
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

  setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescription = { type: description.type, sdp: description.sdp ?? '' };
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

export const FAKE_SFU_LOCAL_SDP = [
  'v=0',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  'a=extmap:1 urn:ietf:params:rtp-hdrext:ssrc-audio-level',
  'a=extmap:4 urn:ietf:params:rtp-hdrext:sdes:mid',
  'a=rtpmap:111 opus/48000/2',
  'a=fmtp:111 minptime=10',
  '',
].join('\r\n');

export class FakeSfuConnection extends FakeConnection {
  private readonly receivingMids = new Set<string>();

  constructor(
    config: Record<string, unknown> = {},
    readonly operations: string[] = [],
  ) {
    super(config);
  }

  createOffer(): Promise<RTCSessionDescriptionInit> {
    this.operations.push('createOffer');
    return Promise.resolve({ type: 'offer', sdp: FAKE_SFU_LOCAL_SDP });
  }

  createAnswer(): Promise<RTCSessionDescriptionInit> {
    this.operations.push('createAnswer');
    return Promise.resolve({ type: 'answer', sdp: FAKE_SFU_LOCAL_SDP });
  }

  override setLocalDescription(description?: RTCSessionDescriptionInit): Promise<void> {
    if (!description) {
      return super.setLocalDescription();
    }
    if (description.type === 'rollback') {
      return this.rollback();
    }
    this.operations.push('setLocalDescription');
    this.localDescription = { type: description.type, sdp: description.sdp ?? '' };
    this.localDescriptions.push({ ...this.localDescription });
    this.signalingState = description.type === 'offer' ? 'have-local-offer' : 'stable';
    return Promise.resolve();
  }

  override setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {
    if (description.type === 'rollback') {
      return this.rollback();
    }
    this.operations.push('setRemoteDescription');
    const applied = super.setRemoteDescription(description);
    if (description.type === 'offer') {
      this.receiveSections(description.sdp ?? '');
    }
    return applied;
  }

  override close(): void {
    super.close();
    this.signalingState = 'closed';
  }

  private rollback(): Promise<void> {
    this.operations.push('rollback');
    this.signalingState = 'stable';
    return Promise.resolve();
  }

  private receiveSections(sdp: string): void {
    for (const section of sdp.split(/^(?=m=)/m)) {
      const kind = /^m=(audio|video)/.exec(section)?.[1];
      const mid = /^a=mid:(\S+)/m.exec(section)?.[1];
      if (!kind || !mid) {
        continue;
      }
      if (!/^a=sendonly\r?$/m.test(section)) {
        this.receivingMids.delete(mid);
        continue;
      }
      if (this.receivingMids.has(mid)) {
        continue;
      }
      this.receivingMids.add(mid);
      if (!this.transceivers.some((transceiver) => transceiver.mid === mid)) {
        const transceiver = new FakeTransceiver(kind, null, { direction: 'recvonly' });
        transceiver.mid = mid;
        this.transceivers.push(transceiver);
      }
      this.fireTrack(mid, { kind });
    }
  }
}
