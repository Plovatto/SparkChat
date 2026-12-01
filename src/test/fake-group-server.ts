import type { CallKind } from '@lib/e2ee/call-crypto';
import type { postSignedJson } from '@lib/api/session-auth';
import type { GroupCallKeyPayload, GroupTopologyWire } from '@lib/socket/socket-events';
import type { SfuTrackKind } from '@features/calls/api/sfu-api';
import type { FakeSocket } from './fake-call-socket';

export const FAKE_ICE_SERVERS = [{ urls: 'turn:turn.example:3478', username: 'user', credential: 'secret' }];

const FAR_FUTURE = '2999-01-01T00:00:00.000Z';
const FIRST_PULL_MID = 100;

type Payload = Record<string, unknown>;
type Handler = (userId: string, socket: FakeSocket, payload: Payload) => void;

interface Member {
  userId: string;
  device: string;
  socket: FakeSocket | null;
  joinedAt: string;
  media: { muted: boolean; camera: boolean; screen?: true } | null;
}

interface SfuSessionState {
  nextMid: number;
  pulls: Map<string, { userId: string; kind: SfuTrackKind }>;
}

interface Publication {
  userId: string;
  kind: SfuTrackKind;
  mid: string;
}

class ServerError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

function text(payload: Payload, key: string): string {
  const value = payload[key];
  if (typeof value !== 'string') {
    throw new ServerError('validation.invalidPayload');
  }
  return value;
}

function trackKind(payload: Payload): SfuTrackKind {
  const kind = payload.kind;
  if (kind !== 'audio' && kind !== 'camera' && kind !== 'screen') {
    throw new ServerError('validation.invalidPayload');
  }
  return kind;
}

function record(value: unknown): Payload {
  if (typeof value !== 'object' || value === null) {
    throw new ServerError('validation.invalidPayload');
  }
  return value as Payload;
}

function records(value: unknown): Payload[] {
  return Array.isArray(value) ? value.filter((entry): entry is Payload => typeof entry === 'object' && entry !== null) : [];
}

function json(body: object | null, status = 200): Response {
  return new Response(body === null ? null : JSON.stringify(body), { status });
}

function description(type: 'offer' | 'answer', sections: string[] = []): { type: 'offer' | 'answer'; sdp: string } {
  return { type, sdp: ['v=0', ...sections, ''].join('\r\n') };
}

export class FakeGroupServer {
  readonly publishedOffers: string[] = [];
  readonly relayRevocations: string[] = [];
  readonly heartbeats: Payload[] = [];
  readonly iceRequests: string[] = [];
  readonly keyEmissions: Array<{ from: string; epoch: number; to: string[] }> = [];
  readonly sfuRequests: Array<{ userId: string; operation: string }> = [];
  iceRateLimited = false;
  topology: GroupTopologyWire = 'direct';
  epoch = 0;
  private callId = '';
  private roomId = '';
  private kind: CallKind = 'video';
  private readonly members = new Map<string, Member>();
  private readonly sockets = new Map<string, FakeSocket>();
  private readonly ready = new Set<string>();
  private readonly relayedKeys = new Map<string, Map<string, GroupCallKeyPayload>>();
  private readonly sessions = new Map<string, SfuSessionState>();
  private readonly publications: Publication[] = [];
  private readonly handlers: Record<string, Handler> = {
    'group-call:start': (userId, socket, payload) => this.start(userId, socket, payload),
    'group-call:join': (userId, socket, payload) => this.join(userId, socket, payload),
    'group-call:leave': (userId) => this.leave(userId),
    'group-call:heartbeat': (userId, socket, payload) => this.heartbeat(userId, socket, payload),
    'group-call:sync': (userId, socket, payload) => this.sync(userId, socket, payload),
    'group-call:keys': (userId, socket, payload) => this.keys(userId, socket, payload),
    'group-call:signal': (userId, socket, payload) => this.signal(userId, socket, payload),
    'group-call:topology-ready': (userId, socket, payload) => this.topologyReady(userId, socket, payload),
    'group-call:ice-servers': (userId, socket) => this.iceServers(userId, socket),
  };

  attach(userId: string, socket: FakeSocket): void {
    this.sockets.set(userId, socket);
    socket.onEmit = (event, payload) => {
      const handler = this.handlers[event];
      if (!handler) {
        return;
      }
      try {
        handler(userId, socket, payload);
      } catch (error) {
        if (!(error instanceof ServerError)) {
          throw error;
        }
        this.deliver(socket, 'error', { event, code: error.code, message: '' });
      }
    };
  }

  drop(userId: string): void {
    const member = this.members.get(userId);
    const socket = member?.socket;
    if (!member || !socket) {
      return;
    }
    member.socket = null;
    socket.disconnect();
    this.broadcast();
  }

  tick(): void {
    if (this.topology === 'sfu' && this.members.size === 2) {
      this.topology = 'to-direct';
      this.ready.clear();
      this.broadcast();
    }
  }

  sfuPost(userId: string): typeof postSignedJson {
    return (_auth, path, body) => {
      const operation = path.slice(path.lastIndexOf('/') + 1);
      this.sfuRequests.push({ userId, operation });
      return Promise.resolve(this.sfuRequest(userId, operation, (body ?? {}) as Payload));
    };
  }

  publishedBy(userId: string, kind: SfuTrackKind): boolean {
    return this.publications.some((publication) => publication.userId === userId && publication.kind === kind);
  }

  private start(userId: string, socket: FakeSocket, payload: Payload): void {
    this.callId = text(payload, 'callId');
    this.roomId = text(payload, 'roomId');
    this.kind = text(payload, 'kind') === 'voice' ? 'voice' : 'video';
    this.epoch = 1;
    this.topology = 'direct';
    this.members.set(userId, this.newMember(userId, socket, payload));
    this.broadcast();
    for (const [otherId, other] of this.sockets) {
      if (otherId !== userId) {
        this.deliver(other, 'group-call:incoming', {
          callId: this.callId,
          origin: 'room',
          roomId: this.roomId,
          kind: this.kind,
          invitedBy: userId,
          ringExpiresAt: FAR_FUTURE,
        });
      }
    }
  }

  private join(userId: string, socket: FakeSocket, payload: Payload): void {
    if (text(payload, 'callId') !== this.callId) {
      throw new ServerError('groupCall.invalidState');
    }
    const existing = this.members.get(userId);
    if (!existing) {
      this.members.set(userId, this.newMember(userId, socket, payload));
      this.membershipChanged();
      return;
    }
    const previous = existing.socket;
    existing.socket = socket;
    existing.device = text(payload, 'device');
    existing.media = null;
    if (previous && previous !== socket) {
      this.deliver(previous, 'group-call:transferred', { callId: this.callId });
    }
    this.closeMedia(userId);
    this.relayRevocations.push(userId);
    this.membershipChanged();
  }

  private leave(userId: string): void {
    this.requireMember(userId);
    this.members.delete(userId);
    this.closeMedia(userId);
    this.relayRevocations.push(userId);
    this.membershipChanged();
  }

  private heartbeat(userId: string, socket: FakeSocket, payload: Payload): void {
    const member = this.requireBound(userId, socket);
    this.heartbeats.push(payload);
    if (payload.relayed === false) {
      this.relayRevocations.push(userId);
    }
    const media = payload.media as Payload | undefined;
    if (!media) {
      return;
    }
    const next = { muted: media.muted === true, camera: media.camera === true, ...(media.screen === true ? { screen: true as const } : {}) };
    const changed = JSON.stringify(next) !== JSON.stringify(member.media);
    member.media = next;
    if (changed) {
      this.broadcast();
    }
  }

  private sync(userId: string, socket: FakeSocket, payload: Payload): void {
    const member = this.members.get(userId);
    if (!member) {
      this.deliver(socket, 'group-call:state', null);
      return;
    }
    const bound = member.socket === socket;
    const resumed = !bound && member.device === payload.device && !member.socket?.connected;
    if (resumed) {
      member.socket = socket;
    }
    if (bound || resumed) {
      this.replayKeys(userId, socket);
    }
    this.deliver(socket, 'group-call:state', { ...this.statePayload(), ...(resumed ? { resumable: true } : {}) });
    if (resumed) {
      this.broadcast();
    }
  }

  private keys(userId: string, socket: FakeSocket, payload: Payload): void {
    this.requireBound(userId, socket);
    if (this.topology === 'direct') {
      throw new ServerError('groupCall.invalidState');
    }
    if (payload.epoch !== this.epoch) {
      throw new ServerError('groupCall.staleEpoch');
    }
    const envelopes = records(payload.envelopes).map((entry) => ({ to: text(entry, 'to'), envelope: text(entry, 'envelope') }));
    this.keyEmissions.push({ from: userId, epoch: this.epoch, to: envelopes.map(({ to }) => to) });
    for (const { to, envelope } of envelopes) {
      const recipient = this.members.get(to);
      if (!recipient || to === userId) {
        throw new ServerError('groupCall.notAllowed');
      }
      const key: GroupCallKeyPayload = { callId: this.callId, epoch: this.epoch, from: userId, envelope };
      this.relayedKeys.set(to, (this.relayedKeys.get(to) ?? new Map<string, GroupCallKeyPayload>()).set(userId, key));
      if (recipient.socket?.connected) {
        this.deliver(recipient.socket, 'group-call:keys', key);
      }
    }
  }

  private signal(userId: string, socket: FakeSocket, payload: Payload): void {
    this.requireBound(userId, socket);
    if (this.topology === 'sfu') {
      throw new ServerError('groupCall.invalidState');
    }
    const recipient = this.members.get(text(payload, 'to'));
    if (!recipient) {
      throw new ServerError('groupCall.notAllowed');
    }
    if (recipient.socket?.connected) {
      this.deliver(recipient.socket, 'group-call:signal', { callId: this.callId, from: userId, envelope: text(payload, 'envelope') });
    }
  }

  private topologyReady(userId: string, socket: FakeSocket, payload: Payload): void {
    this.requireBound(userId, socket);
    if (payload.topology === 'sfu') {
      this.relayRevocations.push(userId);
      return;
    }
    this.ready.add(userId);
    if ([...this.members.keys()].every((member) => this.ready.has(member))) {
      this.topology = 'direct';
      this.ready.clear();
      this.relayedKeys.clear();
      this.sessions.clear();
      this.publications.length = 0;
      this.broadcast();
    }
  }

  private iceServers(userId: string, socket: FakeSocket): void {
    this.requireBound(userId, socket);
    if (this.topology === 'sfu' || this.members.size !== 2) {
      throw new ServerError('groupCall.invalidState');
    }
    if (this.iceRateLimited) {
      throw new ServerError('call.rateLimited');
    }
    this.iceRequests.push(userId);
    this.deliver(socket, 'group-call:ice-servers-result', { callId: this.callId, iceServers: FAKE_ICE_SERVERS, expiresAt: FAR_FUTURE, degrade: 'none' });
  }

  private newMember(userId: string, socket: FakeSocket, payload: Payload): Member {
    return { userId, device: text(payload, 'device'), socket, joinedAt: new Date(0).toISOString(), media: null };
  }

  private requireMember(userId: string): Member {
    const member = this.members.get(userId);
    if (!member) {
      throw new ServerError('groupCall.notParticipant');
    }
    return member;
  }

  private requireBound(userId: string, socket: FakeSocket): Member {
    const member = this.requireMember(userId);
    if (member.socket !== socket) {
      throw new ServerError('groupCall.notParticipant');
    }
    return member;
  }

  private membershipChanged(): void {
    this.epoch += 1;
    this.relayedKeys.clear();
    if (this.members.size >= 3) {
      this.topology = 'sfu';
    } else if (this.members.size <= 1) {
      this.topology = 'direct';
      this.sessions.clear();
      this.publications.length = 0;
    } else if (this.topology === 'to-direct') {
      this.topology = 'sfu';
    }
    this.ready.clear();
    this.broadcast();
  }

  private statePayload(): object {
    return {
      callId: this.callId,
      origin: 'room',
      roomId: this.roomId,
      kind: this.kind,
      topology: this.topology,
      epoch: this.epoch,
      createdAt: new Date(0).toISOString(),
      degrade: 'none',
      participants: [...this.members.values()].map(({ userId, joinedAt, socket, media }) => ({
        userId,
        joinedAt,
        live: socket?.connected === true,
        ...(media ? { media } : {}),
      })),
    };
  }

  private broadcast(): void {
    const state = this.statePayload();
    for (const { socket } of this.members.values()) {
      if (socket?.connected) {
        this.deliver(socket, 'group-call:state', state);
      }
    }
  }

  private replayKeys(userId: string, socket: FakeSocket): void {
    for (const key of this.relayedKeys.get(userId)?.values() ?? []) {
      if (key.epoch === this.epoch) {
        this.deliver(socket, 'group-call:keys', key);
      }
    }
  }

  private deliver(socket: FakeSocket, event: string, payload: unknown): void {
    queueMicrotask(() => socket.serverEmit(event, payload));
  }

  private closeMedia(userId: string): void {
    this.sessions.delete(userId);
    for (let index = this.publications.length - 1; index >= 0; index -= 1) {
      if (this.publications[index]!.userId === userId) {
        this.publications.splice(index, 1);
      }
    }
  }

  private sfuRequest(userId: string, operation: string, body: Payload): Response {
    if (operation === 'session') {
      if (body.restart === true) {
        this.closeMedia(userId);
      }
      this.sessions.set(userId, { nextMid: FIRST_PULL_MID, pulls: new Map() });
      return json({ sessionId: `session-${userId}` });
    }
    const session = this.sessions.get(userId);
    if (!session) {
      return json({ code: 'groupCall.notParticipant' }, 403);
    }
    switch (operation) {
      case 'publish':
        return this.publish(userId, body);
      case 'pull':
        return this.pull(session, body);
      case 'close':
        return this.closeTracks(userId, session, body);
      default:
        return json(null, 204);
    }
  }

  private publish(userId: string, body: Payload): Response {
    this.publishedOffers.push(text(record(body.sessionDescription), 'sdp'));
    const tracks = records(body.tracks).map((entry) => ({ mid: text(entry, 'mid'), kind: trackKind(entry) }));
    for (const { mid, kind } of tracks) {
      this.publications.push({ userId, kind, mid });
    }
    return json({ sessionDescription: description('answer'), requiresImmediateRenegotiation: false, tracks: tracks.map((track) => ({ ...track, ok: true })) });
  }

  private pull(session: SfuSessionState, body: Payload): Response {
    const tracks = records(body.tracks).map((entry) => {
      const userId = text(entry, 'userId');
      const kind = trackKind(entry);
      if (!this.publishedBy(userId, kind)) {
        return { userId, kind, mid: null };
      }
      const mid = String(session.nextMid++);
      session.pulls.set(mid, { userId, kind });
      return { userId, kind, mid };
    });
    const sections = [...session.pulls].flatMap(([mid, { kind }]) => [
      `m=${kind === 'audio' ? 'audio' : 'video'} 9 UDP/TLS/RTP/SAVPF 111`,
      `a=mid:${mid}`,
      'a=sendonly',
    ]);
    return json({ sessionDescription: description('offer', sections), requiresImmediateRenegotiation: false, tracks });
  }

  private closeTracks(userId: string, session: SfuSessionState, body: Payload): Response {
    const mids = new Set(Array.isArray(body.mids) ? body.mids.filter((mid): mid is string => typeof mid === 'string') : []);
    for (const mid of mids) {
      session.pulls.delete(mid);
    }
    for (let index = this.publications.length - 1; index >= 0; index -= 1) {
      const publication = this.publications[index]!;
      if (publication.userId === userId && mids.has(publication.mid)) {
        this.publications.splice(index, 1);
      }
    }
    return json({ sessionDescription: description('answer'), requiresImmediateRenegotiation: false });
  }
}
