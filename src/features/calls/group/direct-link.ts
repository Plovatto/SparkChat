import {
  SignalChannel,
  deriveSessionKeys,
  generateEphemeralKeyPair,
  newCallId,
  zeroEphemeralKeyPair,
  type CallKind,
  type CallRole,
  type EphemeralKeyPair,
  type OpenedSignal,
  type PinnedPeer,
  type SignalType,
} from '@lib/e2ee/call-crypto';
import type { CurrentIdentity } from '@lib/e2ee/current-identity';
import { directRole, isGroupHello, openGroupHello, sealGroupHello } from '@lib/e2ee/group-call-crypto';
import { FALLBACK_STUN, type PeerSessionFactoryOptions, type PeerSessionLike } from '../lib/call-controller';
import type { ControlMessage, DegradeStep, IceRefresh } from '../lib/peer-session';
import type { LinkStatus } from './topology-switch';

export interface DirectLinkOptions {
  callId: string;
  selfId: string;
  peerId: string;
  kind: CallKind;
  mobile: boolean;
  identity: CurrentIdentity;
  peer: PinnedPeer;
  localStream: MediaStream | null;
  degrade: DegradeStep | null;
  sendEnvelope: (envelope: string) => void;
  requestIceServers: () => Promise<IceRefresh | null>;
  createPeerSession: (options: PeerSessionFactoryOptions) => PeerSessionLike;
  onStatus: (status: LinkStatus) => void;
  onRemoteStream: (stream: MediaStream) => void;
  onRemoteScreen: (stream: MediaStream) => void;
  onControl: (message: ControlMessage) => void;
}

interface Attempt {
  id: string;
  ek: EphemeralKeyPair;
}

interface Pairing {
  channel: SignalChannel;
  peerSession: PeerSessionLike | null;
  pendingSignals: OpenedSignal[];
  sendChain: Promise<void>;
}

export class DirectLink {
  private readonly options: DirectLinkOptions;
  private readonly role: CallRole;
  private readonly seenAttempts = new Set<string>();
  private attempt: Attempt | null = null;
  private pairing: Pairing | null = null;
  private queue: Promise<void> = Promise.resolve();
  private status: LinkStatus = 'none';
  private closed = false;

  constructor(options: DirectLinkOptions) {
    this.options = options;
    this.role = directRole(options.selfId, options.peerId);
  }

  start(): Promise<void> {
    if (this.closed) {
      return Promise.resolve();
    }
    this.setStatus('connecting');
    return this.enqueue(() => (this.role === 'caller' ? this.beginAttempt() : this.requestAttempt()));
  }

  receive(envelope: string): Promise<void> {
    return this.enqueue(() => (isGroupHello(envelope) ? this.onHello(envelope) : this.onSignal(envelope)));
  }

  session(): PeerSessionLike | null {
    return this.pairing?.peerSession ?? null;
  }

  close(): void {
    this.closed = true;
    this.discardAttempt();
    this.dropPairing();
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    this.queue = this.queue.then(() => (this.closed ? undefined : task())).catch(() => this.setStatus('failed'));
    return this.queue;
  }

  private setStatus(status: LinkStatus): void {
    if (this.closed || this.status === status) {
      return;
    }
    this.status = status;
    this.options.onStatus(status);
  }

  private async beginAttempt(): Promise<void> {
    this.setStatus('connecting');
    this.dropPairing();
    this.discardAttempt();
    const attempt = { id: await newCallId(), ek: await generateEphemeralKeyPair() };
    if (this.closed) {
      zeroEphemeralKeyPair(attempt.ek);
      return;
    }
    this.attempt = attempt;
    await this.sendHello(attempt.id, null, attempt.ek);
  }

  private async requestAttempt(): Promise<void> {
    const ek = await generateEphemeralKeyPair();
    try {
      await this.sendHello(await newCallId(), null, ek);
    } finally {
      zeroEphemeralKeyPair(ek);
    }
  }

  private async sendHello(attempt: string, reply: string | null, ek: EphemeralKeyPair): Promise<void> {
    const { identity, peer, callId, peerId } = this.options;
    const envelope = await sealGroupHello({ identity, recipientPublicKey: peer.publicKey, callId, to: peerId, attempt, reply, ek: ek.publicKey });
    if (!this.closed) {
      this.options.sendEnvelope(envelope);
    }
  }

  private async onHello(envelope: string): Promise<void> {
    const { identity, peer, callId, peerId } = this.options;
    const hello = await openGroupHello({ identity, sender: peer, claimedFrom: peerId, callId, envelope });
    if (!hello || this.closed || this.seenAttempts.has(hello.attempt)) {
      return;
    }
    if (this.role === 'caller') {
      await this.onCalleeHello(hello.attempt, hello.reply, hello.ek);
    } else if (hello.reply === null) {
      await this.answerCallerHello(hello.attempt, hello.ek);
    }
  }

  private async onCalleeHello(peerAttempt: string, reply: string | null, peerEk: string): Promise<void> {
    if (reply === null) {
      this.seenAttempts.add(peerAttempt);
      await this.beginAttempt();
      return;
    }
    const attempt = this.attempt;
    if (!attempt || reply !== attempt.id) {
      return;
    }
    this.seenAttempts.add(peerAttempt);
    this.attempt = null;
    try {
      this.adopt(await this.openChannel(attempt.ek, peerEk));
    } finally {
      zeroEphemeralKeyPair(attempt.ek);
    }
  }

  private async answerCallerHello(peerAttempt: string, peerEk: string): Promise<void> {
    this.seenAttempts.add(peerAttempt);
    this.setStatus('connecting');
    this.dropPairing();
    const ek = await generateEphemeralKeyPair();
    try {
      await this.sendHello(await newCallId(), peerAttempt, ek);
      this.adopt(await this.openChannel(ek, peerEk));
    } finally {
      zeroEphemeralKeyPair(ek);
    }
  }

  private async openChannel(ownEphemeral: EphemeralKeyPair, peerEphemeralPublicKey: string): Promise<SignalChannel> {
    const { identity, peer, callId, selfId, peerId } = this.options;
    const caller = this.role === 'caller';
    const keys = await deriveSessionKeys({
      role: this.role,
      callId,
      callerPublicKey: caller ? identity.publicKey : peer.publicKey,
      calleePublicKey: caller ? peer.publicKey : identity.publicKey,
      ownEphemeral,
      peerEphemeralPublicKey,
    });
    return new SignalChannel({ callId, selfId, peerId, keys });
  }

  private adopt(channel: SignalChannel): void {
    if (this.closed) {
      channel.dispose();
      return;
    }
    this.dropPairing();
    const pairing: Pairing = { channel, peerSession: null, pendingSignals: [], sendChain: Promise.resolve() };
    this.pairing = pairing;
    void this.connect(pairing).catch(() => this.failPairing(pairing));
  }

  private async connect(pairing: Pairing): Promise<void> {
    const refresh = await this.options.requestIceServers().catch(() => null);
    if (this.pairing !== pairing) {
      return;
    }
    const current = () => this.pairing === pairing;
    const peerSession = this.options.createPeerSession({
      role: this.role,
      kind: this.options.kind,
      mobile: this.options.mobile,
      iceServers: refresh && refresh.iceServers.length > 0 ? refresh.iceServers : [FALLBACK_STUN],
      degrade: refresh?.degrade === undefined ? this.options.degrade : refresh.degrade,
      localStream: this.options.localStream,
      sendSignal: (type, payload) => this.sendSignal(pairing, type, payload),
      refreshIceServers: this.options.requestIceServers,
      onConnection: (status) => {
        if (current() && status === 'connected') {
          this.setStatus('connected');
        }
      },
      onFatal: () => this.failPairing(pairing),
      onRemoteStream: (stream) => {
        if (current()) {
          this.options.onRemoteStream(stream);
        }
      },
      onRemoteScreen: (stream) => {
        if (current()) {
          this.options.onRemoteScreen(stream);
        }
      },
      onControl: (message) => {
        if (current() && message.t !== 'hangup') {
          this.options.onControl(message);
        }
      },
      onDegrade: () => undefined,
      onRestart: () => undefined,
      canProbeDirect: () => current() && this.status === 'connected',
    });
    pairing.peerSession = peerSession;
    peerSession.start();
    for (const signal of pairing.pendingSignals.splice(0)) {
      void peerSession.receiveSignal(signal.type, signal.payload);
    }
  }

  private sendSignal(pairing: Pairing, type: SignalType, payload: Record<string, unknown>): void {
    pairing.sendChain = pairing.sendChain
      .then(async () => {
        if (this.pairing !== pairing) {
          return;
        }
        const envelope = await pairing.channel.seal(type, payload);
        if (this.pairing === pairing) {
          this.options.sendEnvelope(envelope);
        }
      })
      .catch(() => this.failPairing(pairing));
  }

  private async onSignal(envelope: string): Promise<void> {
    const pairing = this.pairing;
    if (!pairing) {
      return;
    }
    const signal = await pairing.channel.open(envelope, this.options.peerId);
    if (!signal || this.pairing !== pairing) {
      return;
    }
    if (pairing.peerSession) {
      void pairing.peerSession.receiveSignal(signal.type, signal.payload);
    } else {
      pairing.pendingSignals.push(signal);
    }
  }

  private failPairing(pairing: Pairing): void {
    if (this.pairing === pairing) {
      this.setStatus('failed');
    }
  }

  private discardAttempt(): void {
    if (this.attempt) {
      zeroEphemeralKeyPair(this.attempt.ek);
      this.attempt = null;
    }
  }

  private dropPairing(): void {
    const pairing = this.pairing;
    this.pairing = null;
    pairing?.peerSession?.close();
    pairing?.channel.dispose();
  }
}
