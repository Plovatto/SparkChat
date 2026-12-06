import { createInviteEnvelope, generateEphemeralKeyPair, isCallKind, newCallId, openInviteEnvelope, type CallKind } from '@lib/e2ee/call-crypto';
import type { CurrentIdentity } from '@lib/e2ee/current-identity';
import type {
  GroupCallEndReasonWire,
  GroupCallIceServersResult,
  GroupCallIncomingPayload,
  GroupCallInviteOutcomeWire,
  GroupCallLeftReasonWire,
  GroupCallOriginWire,
  GroupDegradeWire,
  GroupTopologyWire,
  SocketErrorPayload,
} from '@lib/socket/socket-events';
import type { SimulcastLayer } from '../api/sfu-api';
import { HEARTBEAT_INTERVAL_MS, type CallSocket, type HandedOverCall, type NotificationCallAction, type ResolvedPeer } from '../lib/call-controller';
import { onPageResume } from '../lib/page-resume';
import type { TabOwnership } from '../lib/tab-ownership';
import { cancelInterval, cancelTimeout } from '../lib/timers';
import { readGroupCallState, readGroupKeyPayload, sanitizeGroupEndReason, sanitizeGroupLeftReason, type GroupCallServerState, type GroupParticipant } from './group-call-state';
import type { GroupEngineIo, GroupMediaEngine, GroupMediaSnapshot, ScreenShareResult } from './group-media-engine';
import { RoomCallStore } from './room-call-store';
import type { GroupSupport } from './group-support';

const GROUP_ICE_SERVERS_TIMEOUT_MS = 8_000;
const MAX_REMEMBERED_KINDS = 32;
const PENDING_ACTION_TTL_MS = 15_000;

export type GroupCallPhase = 'idle' | 'joining' | 'active' | 'reconnecting' | 'ended';

export type GroupCallNotice =
  | 'unsupported-browser'
  | 'other-tab'
  | 'busy'
  | 'disabled'
  | 'unavailable'
  | 'full'
  | 'quota-exhausted'
  | 'removed'
  | 'blocked'
  | 'lease-expired'
  | 'connection-lost'
  | 'transferred'
  | 'untrusted-participant'
  | 'screen-busy'
  | 'server-error';

export interface GroupIncomingCall {
  callId: string;
  origin: GroupCallOriginWire;
  roomId: string | null;
  kind: CallKind;
  invitedBy: string;
  ringExpiresAt: number;
}

export interface GroupInviteCandidates {
  callId: string;
  userIds: string[];
}

export interface GroupInviteTarget {
  callId: string;
  kind: CallKind;
}

export interface GroupOtherDeviceCall {
  callId: string;
  origin: GroupCallOriginWire;
  roomId: string | null;
  kind: CallKind;
  participants: number;
}

export interface GroupCallSnapshot {
  phase: GroupCallPhase;
  callId: string | null;
  origin: 'room' | 'private' | null;
  roomId: string | null;
  kind: CallKind | null;
  topology: GroupTopologyWire | null;
  degrade: GroupDegradeWire;
  participants: GroupParticipant[];
  endReason: GroupCallEndReasonWire | GroupCallLeftReasonWire | null;
  notice: { kind: GroupCallNotice; code?: string } | null;
  untrusted: string[];
  incoming: GroupIncomingCall[];
  otherDevice: GroupOtherDeviceCall | null;
  available: boolean;
  candidates: GroupInviteCandidates | null;
  invites: Record<string, GroupCallInviteOutcomeWire>;
  inviteError: string | null;
  inviteErrors: Record<string, string>;
  groupsEnabled: boolean;
  supported: boolean;
  media: GroupMediaSnapshot;
}

export interface GroupCallControllerDeps {
  socket: CallSocket;
  getIdentity: () => CurrentIdentity | null;
  tabs: TabOwnership;
  tabDevice: () => string;
  support: () => GroupSupport;
  isOneToOneLive: () => boolean;
  resolvePeer: (userId: string) => Promise<ResolvedPeer>;
  handOver: (fromCallId: string) => HandedOverCall | null;
  createEngine: (io: GroupEngineIo) => GroupMediaEngine;
  onPageResume?: (handler: () => void) => () => void;
  isSocketReady?: () => boolean;
  acquireWakeLock: () => void;
  releaseWakeLock: () => void;
  now: () => number;
}

interface Entry {
  callId: string;
  origin: GroupCallOriginWire | null;
  roomId: string | null;
  kind: CallKind;
  handover: HandedOverCall | null;
  announcement: { event: 'group-call:start' | 'group-call:join' | 'group-call:sync'; payload: Record<string, string> };
  transfer?: boolean;
}

interface PendingIce {
  promise: Promise<GroupCallIceServersResult | null>;
  resolve: (result: GroupCallIceServersResult | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface Session {
  callId: string;
  kind: CallKind;
  engine: GroupMediaEngine;
  handedOver: boolean;
  transfer: boolean;
  announced: boolean;
  confirmed: boolean;
  reportOnState: boolean;
  syncsAwaiting: number;
  busyCheck: 'idle' | 'probing' | 'done';
  reportedMedia: string;
  heartbeat: ReturnType<typeof setInterval> | null;
  ice: PendingIce | null;
  detach: Array<() => void>;
}

type Notice = GroupCallSnapshot['notice'];

interface Ending {
  endReason: GroupCallSnapshot['endReason'];
  notice: Notice;
}

const JOIN_REFUSALS: ReadonlyMap<string, GroupCallNotice> = new Map([
  ['groupCall.unavailable', 'unavailable'],
  ['groupCall.full', 'full'],
  ['groupCall.disabled', 'disabled'],
]);

const IDLE_MEDIA: GroupMediaSnapshot = {
  localStream: null,
  screenStream: null,
  muted: false,
  cameraOn: false,
  screenSharing: false,
  screenPaused: false,
  movieMode: false,
  route: null,
  remotes: [],
  quality: null,
  unstable: false,
  selfSpeaking: false,
  failure: null,
};

function idleSnapshot(groupsEnabled: boolean, supported: boolean): GroupCallSnapshot {
  return {
    phase: 'idle',
    callId: null,
    origin: null,
    roomId: null,
    kind: null,
    topology: null,
    degrade: 'none',
    participants: [],
    endReason: null,
    notice: null,
    untrusted: [],
    incoming: [],
    otherDevice: null,
    available: true,
    candidates: null,
    invites: {},
    inviteError: null,
    inviteErrors: {},
    groupsEnabled,
    supported,
    media: IDLE_MEDIA,
  };
}

export const EMPTY_GROUP_SNAPSHOT: GroupCallSnapshot = idleSnapshot(false, false);

function withoutDepartedAccepted(invites: Record<string, GroupCallInviteOutcomeWire>, participants: GroupParticipant[]): Record<string, GroupCallInviteOutcomeWire> {
  const present = new Set(participants.map(({ userId }) => userId));
  return Object.fromEntries(Object.entries(invites).filter(([userId, outcome]) => outcome !== 'accepted' || present.has(userId)));
}

function withoutKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([id]) => id !== key));
}

function joinEntry({ callId, origin, roomId, kind }: Pick<Entry, 'callId' | 'origin' | 'roomId' | 'kind'>, transfer = false): Entry {
  return { callId, origin, roomId, kind, handover: null, announcement: { event: 'group-call:join', payload: { callId } }, transfer };
}

function mediaKey(engine: GroupMediaEngine): string {
  return JSON.stringify(engine.mediaState());
}

export class GroupCallController {
  private readonly deps: GroupCallControllerDeps;
  private readonly listeners = new Set<() => void>();
  private readonly detach: Array<() => void> = [];
  private readonly callKinds = new Map<string, CallKind>();
  readonly roomCalls = new RoomCallStore();
  private roomCallsRequested = false;
  private pendingInvites: string[] = [];
  private readonly closedCallIds = new Set<string>();
  private readonly endedRings = new Map<string, number>();
  private readonly verifyingRings = new Map<string, number>();
  private readonly ringTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly pendingActions = new Map<string, { type: NotificationCallAction['type']; timer: ReturnType<typeof setTimeout> }>();
  private readonly resumeAttempts = new Set<string>();
  private pendingResume: GroupCallServerState | null = null;
  private otherDeviceProbe = 0;
  private snapshot: GroupCallSnapshot;
  private session: Session | null = null;
  private preparing = false;
  private disposed = false;

  constructor(deps: GroupCallControllerDeps) {
    this.deps = deps;
    this.snapshot = idleSnapshot(false, deps.support().supported);
    this.bindSocket();
    this.bindPage();
    if (deps.socket.connected !== false && deps.isSocketReady?.() === true) {
      this.onConnect();
    }
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): GroupCallSnapshot => this.snapshot;

  start(input: { roomId: string; kind: CallKind }): Promise<void> {
    const { roomId, kind } = input;
    return this.enter(async () => {
      const callId = await newCallId();
      return {
        callId,
        origin: 'room',
        roomId,
        kind,
        handover: null,
        announcement: { event: 'group-call:start', payload: { callId, roomId, kind } },
      };
    });
  }

  join(callId: string, knownKind?: CallKind): Promise<void> {
    this.removeIncoming(callId);
    return this.enter(() => Promise.resolve(joinEntry({ callId, origin: null, roomId: null, kind: knownKind ?? this.callKinds.get(callId) ?? 'voice' })));
  }

  transferHere(): Promise<void> {
    const other = this.snapshot.otherDevice;
    if (!other) {
      return Promise.resolve();
    }
    return this.enter(() => Promise.resolve(joinEntry(other, true)));
  }

  endOtherDeviceCall(): void {
    const other = this.snapshot.otherDevice;
    if (!other || this.session || this.preparing) {
      return;
    }
    this.deps.socket.emit('group-call:leave', { callId: other.callId, force: true });
    this.update({ otherDevice: null });
  }

  decline(callId: string): void {
    this.removeIncoming(callId);
    this.deps.socket.emit('group-call:decline', { callId });
  }

  leave(): void {
    const session = this.session;
    if (!session) {
      return;
    }
    this.notifyLeave(session);
    this.finish(session, { endReason: 'left', notice: null });
  }

  notifyPageHide(): void {
    if (this.session) {
      this.deps.socket.emit('group-call:unload', { callId: this.session.callId });
    }
  }

  setMuted(muted: boolean): void {
    const session = this.session;
    if (!session) {
      return;
    }
    session.engine.setMuted(muted);
    this.reportMediaChange(session);
  }

  async setCamera(on: boolean): Promise<void> {
    await this.changeMedia((engine) => engine.setCamera(on));
  }

  async setScreen(on: boolean): Promise<ScreenShareResult | null> {
    return this.screenOutcome(await this.changeMedia((engine) => engine.setScreen(on)));
  }

  async changeScreenSource(): Promise<ScreenShareResult | null> {
    return this.screenOutcome(await this.changeMedia((engine) => engine.changeScreenSource()));
  }

  async setMovieMode(on: boolean): Promise<void> {
    await this.changeMedia((engine) => engine.setMovieMode(on));
  }

  async switchMicrophone(): Promise<void> {
    await this.changeMedia((engine) => engine.switchMicrophone());
  }

  async switchCamera(): Promise<void> {
    await this.changeMedia((engine) => engine.switchCamera());
  }

  handleNotificationAction(action: NotificationCallAction): void {
    if (this.snapshot.incoming.some((entry) => entry.callId === action.callId)) {
      this.runNotificationAction(action.type, action.callId);
      return;
    }
    clearTimeout(this.pendingActions.get(action.callId)?.timer);
    const timer = setTimeout(() => this.pendingActions.delete(action.callId), PENDING_ACTION_TTL_MS);
    this.pendingActions.set(action.callId, { type: action.type, timer });
  }

  requestCandidates(callId: string): void {
    this.update({ candidates: null, inviteError: null, inviteErrors: {} });
    this.deps.socket.emit('group-call:candidates', { callId });
  }

  closeInvitePicker(): void {
    this.update({ candidates: null, inviteError: null, inviteErrors: {} });
  }

  clearInvites(): void {
    this.pendingInvites = [];
    this.update({ candidates: null, invites: {}, inviteError: null, inviteErrors: {} });
  }

  async invite(target: GroupInviteTarget, inviteeId: string): Promise<void> {
    const identity = this.deps.getIdentity();
    if (!identity || this.disposed) {
      return;
    }
    this.update({ inviteError: null, inviteErrors: withoutKey(this.snapshot.inviteErrors, inviteeId) });
    let envelope: string;
    try {
      const resolved = await this.deps.resolvePeer(inviteeId);
      if ('error' in resolved) {
        this.failInvite(inviteeId, resolved.error === 'key-changed' ? 'groupCall.keyChanged' : 'groupCall.unverifiable');
        return;
      }
      const ek = await generateEphemeralKeyPair();
      envelope = await createInviteEnvelope({
        identity,
        calleePublicKey: resolved.peer.publicKey,
        callId: target.callId,
        roomId: target.callId,
        kind: target.kind,
        calleeId: inviteeId,
        ekA: ek.publicKey,
      });
    } catch {
      this.failInvite(inviteeId, 'groupCall.error');
      return;
    }
    this.pendingInvites = [...this.pendingInvites, inviteeId];
    this.update({ invites: { ...this.snapshot.invites, [inviteeId]: 'ringing' } });
    this.deps.socket.emit('group-call:invite', { callId: target.callId, inviteeId, envelope, device: this.deps.tabDevice(), clientTempId: inviteeId });
  }

  setPreferredLayer(userId: string, layer: SimulcastLayer): void {
    this.session?.engine.setPreferredLayer(userId, layer);
  }

  dismiss(): void {
    if (this.session) {
      this.update({ notice: null });
      return;
    }
    const { incoming, available, otherDevice } = this.snapshot;
    this.update({ ...idleSnapshot(this.snapshot.groupsEnabled, this.snapshot.supported), incoming, available, otherDevice });
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.listeners.clear();
    for (const timer of this.ringTimers.values()) {
      clearTimeout(timer);
    }
    this.ringTimers.clear();
    for (const { timer } of this.pendingActions.values()) {
      clearTimeout(timer);
    }
    this.pendingActions.clear();
    this.leave();
    this.roomCalls.dispose();
    for (const undo of this.detach.splice(0)) {
      undo();
    }
  }

  private update(patch: Partial<GroupCallSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of Array.from(this.listeners)) {
      listener();
    }
  }

  private bindSocket(): void {
    const { socket } = this.deps;
    const handlers: Array<[string, (...args: never[]) => void]> = [
      ['call:config', (payload: { groups?: unknown }) => this.onConfig(payload)],
      ['group-call:incoming', (payload: GroupCallIncomingPayload) => this.onIncoming(payload)],
      ['group-call:availability', (payload: { available?: unknown }) => this.update({ available: payload.available !== false })],
      ['group-call:room-status', (payload: unknown) => this.roomCalls.applyStatus(payload)],
      ['group-call:room-calls-result', (payload: unknown) => this.roomCalls.applyResult(payload)],
      ['group-call:candidates-result', (payload: { callId: string; userIds: unknown }) => this.onCandidates(payload)],
      ['group-call:invite-update', (payload: { callId: string; inviteeId: string; outcome: GroupCallInviteOutcomeWire }) => this.onInviteUpdate(payload)],
      ['group-call:ring-ended', (payload: { callId: string }) => this.removeIncoming(payload.callId)],
      ['group-call:state', (payload: unknown) => this.onState(payload)],
      ['group-call:keys', (payload: unknown) => this.onKeys(payload)],
      ['group-call:signal', (payload: { callId: string; from: string; envelope: string }) => this.sessionFor(payload.callId)?.engine.receiveSignal(payload.from, payload.envelope)],
      ['group-call:ice-servers-result', (payload: GroupCallIceServersResult) => this.onIceResult(payload)],
      ['group-call:ended', (payload: { callId: string; reason: unknown }) => this.onEnded(payload)],
      ['group-call:left', (payload: { callId: string; reason: unknown }) => this.onLeft(payload)],
      ['group-call:transferred', (payload: { callId: string }) => this.onTransferred(payload)],
      ['group-call:upgraded', (payload: { fromCallId: string; callId: string }) => this.onUpgraded(payload)],
      ['error', (payload: SocketErrorPayload) => this.onSocketError(payload)],
      ['connect', () => this.resync()],
      ['disconnect', () => this.onDisconnect()],
      ['user:resumed', () => this.onConnect()],
      ['user:registered', () => this.onConnect()],
    ];
    for (const [event, handler] of handlers) {
      socket.on(event, handler);
      this.detach.push(() => socket.off(event, handler));
    }
  }

  private bindPage(): void {
    this.detach.push((this.deps.onPageResume ?? onPageResume)(() => this.onResumed()));
    if (typeof window !== 'undefined') {
      const online = () => this.onOnline();
      window.addEventListener('online', online);
      this.detach.push(() => window.removeEventListener('online', online));
    }
  }

  private refusal(): GroupCallNotice | null {
    if (!this.deps.support().supported) {
      return 'unsupported-browser';
    }
    if (this.deps.isOneToOneLive()) {
      return 'busy';
    }
    return this.snapshot.groupsEnabled ? null : 'disabled';
  }

  private async enter(prepare: () => Promise<Entry>): Promise<void> {
    if (this.disposed || this.preparing || this.session) {
      return;
    }
    const refusal = this.refusal();
    if (refusal) {
      this.update({ notice: { kind: refusal } });
      return;
    }
    const identity = this.deps.getIdentity();
    if (!identity) {
      return;
    }
    this.preparing = true;
    let opened: { entry: Entry; session: Session } | null = null;
    try {
      if (await this.deps.tabs.claimCall()) {
        const entry = await prepare();
        if (!this.disposed) {
          opened = { entry, session: this.open(entry) };
        }
      } else {
        this.update({ notice: { kind: 'other-tab' } });
      }
    } finally {
      this.preparing = false;
      if (!opened) {
        this.deps.tabs.releaseCall();
      }
    }
    if (opened) {
      await this.launch(opened.session, opened.entry, identity.userId);
    }
  }

  private open(entry: Entry): Session {
    const { callId, origin, roomId, kind } = entry;
    const io: GroupEngineIo = {
      emit: (event, payload) => {
        if (this.session === session) {
          if (event === 'group-call:sync') {
            session.syncsAwaiting += 1;
          }
          this.deps.socket.emit(event, payload);
        }
      },
      requestIceServers: () => this.requestIceServers(session),
    };
    const session: Session = {
      callId,
      kind,
      engine: this.deps.createEngine(io),
      handedOver: entry.handover !== null,
      transfer: entry.transfer === true,
      announced: false,
      confirmed: false,
      reportOnState: false,
      syncsAwaiting: 0,
      busyCheck: 'idle',
      reportedMedia: '',
      heartbeat: null,
      ice: null,
      detach: [],
    };
    this.session = session;
    this.closedCallIds.delete(callId);
    this.update({
      ...idleSnapshot(this.snapshot.groupsEnabled, this.snapshot.supported),
      available: this.snapshot.available,
      phase: 'joining',
      callId,
      origin,
      roomId,
      kind,
      media: session.engine.getSnapshot(),
    });
    this.deps.acquireWakeLock();
    session.detach.push(
      session.engine.subscribe(() => this.onEngineChange(session)),
      session.engine.onUntrusted((userId) => this.onUntrusted(userId)),
    );
    return session;
  }

  private async launch(session: Session, entry: Entry, selfId: string): Promise<void> {
    const { callId, kind, handover, announcement } = entry;
    try {
      await session.engine.start({ callId, selfId, kind, handover });
    } catch {
      this.abort(session, { kind: 'server-error' });
      return;
    }
    if (this.session !== session) {
      session.engine.stop();
      return;
    }
    if (session.engine.getSnapshot().failure === 'media-denied') {
      this.abort(session, null);
      return;
    }
    session.announced = true;
    session.reportedMedia = mediaKey(session.engine);
    if (announcement.event === 'group-call:sync') {
      session.syncsAwaiting += 1;
    }
    this.deps.socket.emit(announcement.event, { ...announcement.payload, device: this.deps.tabDevice() });
    session.heartbeat = setInterval(() => this.sendHeartbeat(session), HEARTBEAT_INTERVAL_MS);
  }

  private abort(session: Session, notice: Notice): void {
    if (this.session !== session) {
      return;
    }
    this.notifyLeave(session);
    this.finish(session, { endReason: null, notice });
  }

  private notifyLeave(session: Session): void {
    if (session.announced || session.handedOver) {
      this.deps.socket.emit('group-call:leave', { callId: session.callId });
    }
  }

  private finish(session: Session, ending: Ending): void {
    if (this.session !== session) {
      return;
    }
    this.session = null;
    this.closedCallIds.add(session.callId);
    this.callKinds.delete(session.callId);
    session.heartbeat = cancelInterval(session.heartbeat);
    this.settleIce(session, null);
    for (const undo of session.detach.splice(0)) {
      undo();
    }
    const { failure } = session.engine.getSnapshot();
    session.engine.stop();
    this.deps.releaseWakeLock();
    this.deps.tabs.releaseCall();
    this.update({ ...ending, phase: 'ended', topology: null, degrade: 'none', participants: [], media: { ...IDLE_MEDIA, failure } });
    if (session.transfer && !session.confirmed) {
      void this.requestResume();
    }
  }

  private sessionFor(callId: string): Session | null {
    return this.session?.callId === callId ? this.session : null;
  }

  private announcedSession(): Session | null {
    return this.session?.announced ? this.session : null;
  }

  private participationOf(callId: string): Session | null {
    const session = this.sessionFor(callId);
    return session && (session.confirmed || session.handedOver) ? session : null;
  }

  private requestRoomCalls(): void {
    if (this.roomCallsRequested || this.disposed || !this.snapshot.groupsEnabled || this.deps.socket.connected === false) {
      return;
    }
    this.roomCallsRequested = true;
    this.deps.socket.emit('group-call:room-calls');
  }

  private onConnect(): void {
    this.deps.socket.emit('group-call:availability');
    this.requestRoomCalls();
    if (!this.session && !this.preparing && !this.disposed) {
      void this.requestResume();
      return;
    }
    this.resync();
  }

  private async requestResume(): Promise<void> {
    const hostable = this.mayHostCall() && !(await this.deps.tabs.isCallHeldByOtherTab().catch(() => true));
    if (this.session || this.preparing || this.disposed) {
      return;
    }
    this.deps.socket.emit('group-call:sync', hostable ? { device: this.deps.tabDevice() } : {});
  }

  private mayHostCall(): boolean {
    return this.deps.support().supported && !this.deps.isOneToOneLive();
  }

  private onConfig(payload: { groups?: unknown }): void {
    this.update({ groupsEnabled: payload.groups === true });
    if (payload.groups === true) {
      this.requestRoomCalls();
    } else {
      this.roomCallsRequested = false;
      this.roomCalls.clear();
    }
    const pending = this.pendingResume;
    this.pendingResume = null;
    if (pending && payload.groups === true) {
      this.offerResume(pending);
    }
  }

  private offerResume(state: GroupCallServerState | null): void {
    const selfId = this.deps.getIdentity()?.userId;
    if (!state?.resumable || !selfId || this.disposed || this.preparing || this.session || !state.participants.some(({ userId }) => userId === selfId)) {
      return;
    }
    if (this.closedCallIds.has(state.callId) || this.resumeAttempts.has(state.callId) || !this.mayHostCall()) {
      this.deps.socket.emit('group-call:leave', { callId: state.callId });
      return;
    }
    if (!this.snapshot.groupsEnabled) {
      this.pendingResume = state;
      return;
    }
    this.resumeAttempts.add(state.callId);
    const { callId, origin, roomId, kind } = state;
    void this.enter(() => Promise.resolve<Entry>({ callId, origin, roomId, kind, handover: null, announcement: { event: 'group-call:sync', payload: {} } }));
  }

  private async trackOtherDevice(state: GroupCallServerState | null): Promise<void> {
    this.otherDeviceProbe += 1;
    const probe = this.otherDeviceProbe;
    const selfId = this.deps.getIdentity()?.userId;
    const elsewhere = state !== null && !state.resumable && selfId !== undefined && state.participants.some(({ userId }) => userId === selfId) && !this.deps.isOneToOneLive();
    const heldByOtherTab = elsewhere && (await this.deps.tabs.isCallHeldByOtherTab().catch(() => true));
    if (probe !== this.otherDeviceProbe || this.disposed || this.preparing || this.session) {
      return;
    }
    const otherDevice = state && elsewhere && !heldByOtherTab ? { callId: state.callId, origin: state.origin, roomId: state.roomId, kind: state.kind, participants: state.participants.length } : null;
    if (otherDevice || this.snapshot.otherDevice) {
      this.update({ otherDevice });
    }
  }

  private forgetOtherDevice(callId: string): void {
    if (this.snapshot.otherDevice?.callId === callId) {
      this.otherDeviceProbe += 1;
      this.update({ otherDevice: null });
    }
  }

  private onCandidates(payload: { callId: string; userIds: unknown }): void {
    if (!Array.isArray(payload.userIds)) {
      return;
    }
    const userIds = payload.userIds.filter((id): id is string => typeof id === 'string');
    this.update({ candidates: { callId: payload.callId, userIds } });
  }

  private onInviteUpdate({ inviteeId, outcome }: { callId: string; inviteeId: string; outcome: GroupCallInviteOutcomeWire }): void {
    this.settleInvite(inviteeId);
    this.update({ invites: { ...this.snapshot.invites, [inviteeId]: outcome } });
  }

  private settleInvite(inviteeId: string): void {
    const index = this.pendingInvites.indexOf(inviteeId);
    if (index >= 0) {
      this.pendingInvites = this.pendingInvites.filter((_, position) => position !== index);
    }
  }

  private refusedInvitee(clientTempId: string | undefined): string | undefined {
    if (clientTempId !== undefined) {
      this.settleInvite(clientTempId);
      return clientTempId;
    }
    const [oldest, ...waiting] = this.pendingInvites;
    this.pendingInvites = waiting;
    return oldest;
  }

  private failInvite(inviteeId: string, code: string): void {
    this.update({ inviteError: code, inviteErrors: { ...this.snapshot.inviteErrors, [inviteeId]: code } });
  }

  private async isGenuineInvite(payload: GroupCallIncomingPayload): Promise<boolean> {
    if (payload.origin !== 'private') {
      return true;
    }
    const identity = this.deps.getIdentity();
    if (!identity || typeof payload.envelope !== 'string' || !isCallKind(payload.kind)) {
      return false;
    }
    const resolved = await this.deps.resolvePeer(payload.invitedBy);
    if ('error' in resolved) {
      return false;
    }
    const opened = await openInviteEnvelope({
      identity,
      caller: resolved.peer,
      claimedCallerId: payload.invitedBy,
      claimedRoomId: null,
      claimedKind: payload.kind,
      envelope: payload.envelope,
      knownCallIds: new Set<string>(),
    });
    return opened !== null;
  }

  private onIncoming(payload: GroupCallIncomingPayload): void {
    if (!isCallKind(payload.kind)) {
      return;
    }
    this.rememberKind(payload.callId, payload.kind);
    const ringExpiresAt = Date.parse(payload.ringExpiresAt);
    if (this.endedBefore(payload.callId, ringExpiresAt)) {
      return;
    }
    this.endedRings.delete(payload.callId);
    this.verifyingRings.set(payload.callId, ringExpiresAt);
    void this.isGenuineInvite(payload)
      .catch(() => false)
      .then((genuine) => {
        if (this.verifyingRings.get(payload.callId) === ringExpiresAt) {
          this.verifyingRings.delete(payload.callId);
        }
        if (genuine && !this.disposed && !this.endedBefore(payload.callId, ringExpiresAt)) {
          this.ring(payload);
        }
      });
  }

  private ring(payload: GroupCallIncomingPayload): void {
    const ringExpiresAt = Date.parse(payload.ringExpiresAt);
    if (!isCallKind(payload.kind) || this.session || !Number.isFinite(ringExpiresAt) || ringExpiresAt <= this.deps.now()) {
      return;
    }
    const { callId, origin, roomId, kind, invitedBy } = payload;
    const incoming = this.snapshot.incoming.filter((entry) => entry.callId !== callId);
    this.update({ incoming: [...incoming, { callId, origin, roomId, kind, invitedBy, ringExpiresAt }] });
    this.scheduleRingExpiry(callId, ringExpiresAt - this.deps.now());
    const pending = this.pendingActions.get(callId);
    if (pending) {
      clearTimeout(pending.timer);
      this.pendingActions.delete(callId);
      this.runNotificationAction(pending.type, callId);
    }
  }

  private runNotificationAction(type: NotificationCallAction['type'], callId: string): void {
    if (type === 'answer') {
      void this.join(callId);
    } else {
      this.decline(callId);
    }
  }

  private scheduleRingExpiry(callId: string, delay: number): void {
    clearTimeout(this.ringTimers.get(callId));
    this.ringTimers.set(
      callId,
      setTimeout(() => this.removeIncoming(callId), delay),
    );
  }

  private removeIncoming(callId: string): void {
    const ended = this.snapshot.incoming.find((entry) => entry.callId === callId)?.ringExpiresAt ?? this.verifyingRings.get(callId) ?? this.deps.now();
    this.endedRings.delete(callId);
    this.endedRings.set(callId, ended);
    for (const oldest of this.endedRings.keys()) {
      if (this.endedRings.size <= MAX_REMEMBERED_KINDS) {
        break;
      }
      this.endedRings.delete(oldest);
    }
    clearTimeout(this.ringTimers.get(callId));
    this.ringTimers.delete(callId);
    if (this.snapshot.incoming.some((entry) => entry.callId === callId)) {
      this.update({ incoming: this.snapshot.incoming.filter((entry) => entry.callId !== callId) });
    }
  }

  private endedBefore(callId: string, ringExpiresAt: number): boolean {
    const ended = this.endedRings.get(callId);
    return ended !== undefined && !(ringExpiresAt > ended);
  }

  private rememberKind(callId: string, kind: CallKind): void {
    this.callKinds.delete(callId);
    this.callKinds.set(callId, kind);
    for (const oldest of this.callKinds.keys()) {
      if (this.callKinds.size <= MAX_REMEMBERED_KINDS) {
        break;
      }
      this.callKinds.delete(oldest);
    }
  }

  private onState(payload: unknown): void {
    const state = readGroupCallState(payload);
    if (state && !this.closedCallIds.has(state.callId)) {
      this.rememberKind(state.callId, state.kind);
    }
    if (!this.session) {
      void this.trackOtherDevice(state);
      this.offerResume(state);
      return;
    }
    const session = this.announcedSession();
    const answersSync = session !== null && session.syncsAwaiting > 0;
    if (session && answersSync) {
      session.syncsAwaiting -= 1;
    }
    if (session?.busyCheck === 'probing' && !session.confirmed) {
      this.settleBusyCheck(session, state);
      return;
    }
    if (!session || (state && state.callId !== session.callId && this.closedCallIds.has(state.callId))) {
      return;
    }
    if (!state && !answersSync) {
      return;
    }
    if (!state || state.callId !== session.callId) {
      this.notifyLeave(session);
      this.finish(session, { endReason: 'connection-lost', notice: { kind: 'connection-lost' } });
      return;
    }
    const report = !session.confirmed || session.reportOnState;
    session.confirmed = true;
    session.reportOnState = false;
    const { origin, roomId, kind, topology, degrade, participants } = state;
    this.update({ phase: 'active', origin, roomId, kind, topology, degrade, participants, invites: withoutDepartedAccepted(this.snapshot.invites, participants) });
    session.engine.applyState(state);
    if (report) {
      this.sendHeartbeat(session);
    }
  }

  private onKeys(payload: unknown): void {
    const key = readGroupKeyPayload(payload);
    if (key) {
      this.session?.engine.receiveKeys(key);
    }
  }

  private onIceResult(result: GroupCallIceServersResult): void {
    const session = this.sessionFor(result.callId);
    if (session) {
      this.settleIce(session, result);
    }
  }

  private requestIceServers(session: Session): Promise<GroupCallIceServersResult | null> {
    if (this.session !== session) {
      return Promise.resolve(null);
    }
    if (session.ice) {
      return session.ice.promise;
    }
    let resolve: PendingIce['resolve'] = () => undefined;
    const promise = new Promise<GroupCallIceServersResult | null>((done) => {
      resolve = done;
    });
    session.ice = { promise, resolve, timer: setTimeout(() => this.settleIce(session, null), GROUP_ICE_SERVERS_TIMEOUT_MS) };
    this.deps.socket.emit('group-call:ice-servers', { callId: session.callId });
    return promise;
  }

  private settleIce(session: Session, result: GroupCallIceServersResult | null): void {
    const pending = session.ice;
    if (!pending) {
      return;
    }
    session.ice = null;
    cancelTimeout(pending.timer);
    pending.resolve(result);
  }

  private onEnded(payload: { callId: string; reason: unknown }): void {
    this.removeIncoming(payload.callId);
    this.forgetOtherDevice(payload.callId);
    const session = this.sessionFor(payload.callId);
    if (!session) {
      return;
    }
    const endReason = sanitizeGroupEndReason(payload.reason);
    this.finish(session, { endReason, notice: endReason === 'quota-exhausted' ? { kind: endReason } : null });
  }

  private onLeft(payload: { callId: string; reason: unknown }): void {
    this.forgetOtherDevice(payload.callId);
    const session = this.participationOf(payload.callId);
    if (!session) {
      return;
    }
    const endReason = sanitizeGroupLeftReason(payload.reason);
    this.finish(session, { endReason, notice: endReason === 'left' ? null : { kind: endReason } });
  }

  private onTransferred(payload: { callId: string }): void {
    const session = this.participationOf(payload.callId);
    if (session) {
      this.finish(session, { endReason: null, notice: { kind: 'transferred' } });
    }
  }

  private onUpgraded({ fromCallId, callId }: { fromCallId: string; callId: string }): void {
    if (this.disposed || this.preparing || this.session) {
      return;
    }
    const handover = this.deps.handOver(fromCallId);
    if (!handover) {
      return;
    }
    const identity = this.deps.getIdentity();
    if (!identity) {
      handover.release();
      return;
    }
    const entry: Entry = {
      callId,
      origin: 'private',
      roomId: null,
      kind: handover.kind,
      handover,
      announcement: { event: 'group-call:sync', payload: {} },
    };
    const session = this.open(entry);
    void this.reclaimTab();
    void this.launch(session, entry, identity.userId);
  }

  private async reclaimTab(): Promise<void> {
    await Promise.resolve();
    await this.deps.tabs.claimCall();
    if (!this.session) {
      this.deps.tabs.releaseCall();
    }
  }

  private onSocketError(payload: SocketErrorPayload): void {
    const { event } = payload;
    if (event === 'group-call:invite') {
      const inviteeId = this.refusedInvitee(payload.clientTempId);
      const code = payload.code ?? 'groupCall.error';
      if (inviteeId === undefined) {
        this.update({ inviteError: code });
        return;
      }
      this.update({ invites: withoutKey(this.snapshot.invites, inviteeId) });
      this.failInvite(inviteeId, code);
      return;
    }
    const session = this.session;
    if (!session || typeof event !== 'string' || !event.startsWith('group-call:')) {
      return;
    }
    const code = payload.code ?? 'groupCall.error';
    if (code === 'groupCall.staleEpoch') {
      return;
    }
    if (event === 'group-call:ice-servers') {
      this.settleIce(session, null);
      if (code === 'call.rateLimited') {
        return;
      }
    }
    if (!session.announced || session.confirmed) {
      return;
    }
    const ongoing = event === 'group-call:start' && code === 'groupCall.roomBusy' ? payload.params?.callId : undefined;
    if (typeof ongoing === 'string') {
      const { kind } = session;
      this.finish(session, { endReason: null, notice: null });
      this.rememberKind(ongoing, kind);
      void this.join(ongoing);
      return;
    }
    if (code === 'call.alreadyInCall' && (event === 'group-call:start' || event === 'group-call:join')) {
      this.checkBusy(session);
      return;
    }
    const refusal = JOIN_REFUSALS.get(code);
    if (refusal) {
      this.finish(session, { endReason: null, notice: { kind: refusal } });
    } else if (event === 'group-call:start' || event === 'group-call:join') {
      this.finish(session, { endReason: null, notice: { kind: 'server-error', code } });
    }
  }

  private checkBusy(session: Session): void {
    if (session.busyCheck !== 'idle') {
      this.finish(session, { endReason: null, notice: { kind: 'busy' } });
      return;
    }
    session.busyCheck = 'probing';
    session.syncsAwaiting += 1;
    this.deps.socket.emit('group-call:sync', {});
  }

  private settleBusyCheck(session: Session, state: GroupCallServerState | null): void {
    if (state?.callId !== session.callId) {
      this.finish(session, { endReason: null, notice: { kind: 'busy' } });
      return;
    }
    session.busyCheck = 'done';
    this.deps.socket.emit('group-call:join', { callId: session.callId, device: this.deps.tabDevice() });
  }

  private onEngineChange(session: Session): void {
    this.update({ media: session.engine.getSnapshot() });
    this.reportMediaChange(session);
  }

  private onUntrusted(userId: string): void {
    if (!this.snapshot.untrusted.includes(userId)) {
      this.update({ untrusted: [...this.snapshot.untrusted, userId], notice: { kind: 'untrusted-participant' } });
    }
  }

  private async changeMedia<T>(change: (engine: GroupMediaEngine) => Promise<T>): Promise<T | null> {
    const session = this.session;
    if (!session) {
      return null;
    }
    const result = await change(session.engine);
    this.reportMediaChange(session);
    return result;
  }

  private screenOutcome(result: ScreenShareResult | null): ScreenShareResult | null {
    if (result === 'busy' && this.session) {
      this.update({ notice: { kind: 'screen-busy' } });
    }
    return result;
  }

  private reportMediaChange(session: Session): void {
    if (mediaKey(session.engine) !== session.reportedMedia) {
      this.sendHeartbeat(session);
    }
  }

  private sendHeartbeat(session: Session): void {
    if (this.session !== session || !session.announced || this.deps.socket.connected === false) {
      return;
    }
    const relayed = session.engine.relayed();
    session.reportedMedia = mediaKey(session.engine);
    this.deps.socket.emit('group-call:heartbeat', {
      callId: session.callId,
      device: this.deps.tabDevice(),
      media: session.engine.mediaState(),
      ...(relayed === null ? {} : { relayed }),
    });
  }

  private onDisconnect(): void {
    this.roomCallsRequested = false;
    this.roomCalls.clear();
    if (this.session) {
      this.update({ phase: 'reconnecting' });
    }
  }

  private resync(): void {
    const session = this.announcedSession();
    if (!session) {
      return;
    }
    session.reportOnState = true;
    session.syncsAwaiting += 1;
    this.deps.socket.emit('group-call:sync', { device: this.deps.tabDevice() });
    session.engine.resume('resync');
  }

  private onResumed(): void {
    const session = this.announcedSession();
    if (!session) {
      return;
    }
    if (this.deps.socket.connected === false) {
      this.deps.socket.connect?.();
      session.engine.resume('resync');
      return;
    }
    this.resync();
  }

  private onOnline(): void {
    const session = this.announcedSession();
    if (!session) {
      return;
    }
    if (this.deps.socket.connected === false) {
      this.deps.socket.connect?.();
    }
    session.engine.resume('online');
  }
}
