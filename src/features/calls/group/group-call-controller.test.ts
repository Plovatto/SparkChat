import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as CallCryptoModule from '@lib/e2ee/call-crypto';
import { isCallId } from '@lib/e2ee/call-crypto';
import type { CurrentIdentity } from '@lib/e2ee/current-identity';
import type { GroupCallKeyPayload } from '@lib/socket/socket-events';
import { FakeSocket } from '../../../test/fake-call-socket';
import { FakeTabs } from '../../../test/fake-tab-ownership';
import { HEARTBEAT_INTERVAL_MS, type HandedOverCall } from '../lib/call-controller';
import type { GroupMediaState } from '../lib/media-state';
import { CALL_OWNER_LOCK, createTabOwnership, type LockManagerLike } from '../lib/tab-ownership';
import { GroupCallController, type GroupCallControllerDeps } from './group-call-controller';
import type { GroupCallServerState } from './group-call-state';
import type { GroupEngineIo, GroupMediaEngine, GroupMediaSnapshot, ScreenShareResult } from './group-media-engine';

vi.mock('@lib/e2ee/call-crypto', async (importOriginal) => ({
  ...(await importOriginal<typeof CallCryptoModule>()),
  generateEphemeralKeyPair: () => Promise.resolve({ publicKey: 'ephemeral', privateKey: new Uint8Array(32) }),
  createInviteEnvelope: ({ calleeId }: { calleeId: string }) => Promise.resolve(`envelope-${calleeId}`),
}));

const CALL_ID = 'AAAAAAAAAAAAAAAAAAAAAA';
const OTHER_CALL_ID = 'BBBBBBBBBBBBBBBBBBBBBB';
const ONE_TO_ONE = 'CCCCCCCCCCCCCCCCCCCCCC';
const DEVICE = 'device-1';
const NOW_ISO = '2026-12-01T10:00:00.000Z';

const STATE_SFU = {
  callId: CALL_ID,
  origin: 'room',
  roomId: 'room-1',
  kind: 'video',
  topology: 'sfu',
  epoch: 1,
  createdAt: NOW_ISO,
  degrade: 'none',
  participants: [
    { userId: 'alice', joinedAt: NOW_ISO, live: true },
    { userId: 'bob', joinedAt: NOW_ISO, live: true, media: { muted: false, camera: true } },
  ],
};

const KEYS_EPOCH_5 = { callId: CALL_ID, epoch: 5, from: 'bob', envelope: 'sealed' };
const ICE_RESULT = { callId: CALL_ID, iceServers: [{ urls: 'stun:example.test' }], expiresAt: NOW_ISO, degrade: 'none' as const };

const EMPTY_MEDIA: GroupMediaSnapshot = {
  localStream: null,
  screenStream: null,
  muted: false,
  cameraOn: true,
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

class FakeEngine implements GroupMediaEngine {
  readonly calls: string[] = [];
  readonly states: GroupCallServerState[] = [];
  readonly keys: GroupCallKeyPayload[] = [];
  readonly signals: Array<{ from: string; envelope: string }> = [];
  readonly resumes: string[] = [];
  readonly layers: Array<{ userId: string; layer: string }> = [];
  readonly movieModes: boolean[] = [];
  readonly startInputs: Array<Parameters<GroupMediaEngine['start']>[0]> = [];
  startResult: () => Promise<void> = () => Promise.resolve();
  readonly deviceSwitches: string[] = [];
  screenResult: ScreenShareResult = 'sharing';
  stops = 0;
  directRelayed: boolean | null = null;
  snapshot: GroupMediaSnapshot = { ...EMPTY_MEDIA };
  private readonly listeners = new Set<() => void>();
  private readonly untrustedListeners = new Set<(userId: string) => void>();

  constructor(readonly io: GroupEngineIo) {}

  get stopped(): boolean {
    return this.stops > 0;
  }

  get listenerCount(): number {
    return this.listeners.size + this.untrustedListeners.size;
  }

  start(input: Parameters<GroupMediaEngine['start']>[0]): Promise<void> {
    this.startInputs.push(input);
    return this.startResult();
  }

  applyState(state: GroupCallServerState): void {
    this.calls.push('applyState');
    this.states.push(state);
  }

  receiveKeys(payload: GroupCallKeyPayload): void {
    this.calls.push('receiveKeys');
    this.keys.push(payload);
  }

  receiveSignal(from: string, envelope: string): void {
    this.signals.push({ from, envelope });
  }

  setMuted(muted: boolean): void {
    this.change({ muted });
  }

  setCamera(on: boolean): Promise<boolean> {
    this.change({ cameraOn: on });
    return Promise.resolve(true);
  }

  setScreen(on: boolean): Promise<ScreenShareResult> {
    if (on && this.screenResult !== 'sharing') {
      return Promise.resolve(this.screenResult);
    }
    this.change({ screenSharing: on });
    return Promise.resolve(on ? 'sharing' : 'stopped');
  }

  changeScreenSource(): Promise<ScreenShareResult> {
    this.deviceSwitches.push('screen');
    return Promise.resolve(this.screenResult);
  }

  setMovieMode(on: boolean): Promise<boolean> {
    this.movieModes.push(on);
    this.change({ movieMode: on });
    return Promise.resolve(true);
  }

  switchMicrophone(): Promise<void> {
    this.deviceSwitches.push('microphone');
    return Promise.resolve();
  }

  switchCamera(): Promise<void> {
    this.deviceSwitches.push('camera');
    return Promise.resolve();
  }

  setPreferredLayer(userId: string, layer: 'high' | 'low'): void {
    this.layers.push({ userId, layer });
  }

  resume(reason: 'online' | 'resync'): void {
    this.resumes.push(reason);
  }

  mediaState(): GroupMediaState {
    const { muted, cameraOn, screenSharing } = this.snapshot;
    return { muted, camera: cameraOn, screen: screenSharing };
  }

  relayed(): boolean | null {
    return this.directRelayed;
  }

  getSnapshot(): GroupMediaSnapshot {
    return this.snapshot;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  onUntrusted(listener: (userId: string) => void): () => void {
    this.untrustedListeners.add(listener);
    return () => {
      this.untrustedListeners.delete(listener);
    };
  }

  stop(): void {
    this.stops += 1;
  }

  change(patch: Partial<GroupMediaSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of Array.from(this.listeners)) {
      listener();
    }
  }

  distrust(userId: string): void {
    for (const listener of Array.from(this.untrustedListeners)) {
      listener(userId);
    }
  }
}

function fakeLocks(held: Set<string>): LockManagerLike {
  return {
    request: (name, _options, callback) => {
      if (held.has(name)) {
        return callback(null);
      }
      held.add(name);
      return callback({}).finally(() => held.delete(name));
    },
    query: () => Promise.resolve({ held: Array.from(held, (name) => ({ name })) }),
  };
}

function handedOver(): HandedOverCall {
  return { callId: ONE_TO_ONE, kind: 'video', peerId: 'bob', media: null, screen: null, peerSession: null, remoteStream: null, remoteScreen: null, remoteScreenInfo: null, listen: vi.fn(), release: vi.fn() };
}

let socket: FakeSocket;
let tabs: FakeTabs;
let engines: FakeEngine[];
let prepareEngine: (engine: FakeEngine) => void;
let pageResume: () => void;
let handOver: ReturnType<typeof vi.fn<GroupCallControllerDeps['handOver']>>;
let wake: string[];
let browserWindow: EventTarget;
let controllers: GroupCallController[];

function sent() {
  return socket.emissions.filter(({ event }) => event !== 'group-call:room-calls');
}

function engine(): FakeEngine {
  const current = engines.at(-1);
  if (!current) {
    throw new Error('no engine was created');
  }
  return current;
}

function build(overrides: Partial<GroupCallControllerDeps> = {}, options: { enabled?: boolean } = {}): GroupCallController {
  const identity: CurrentIdentity = { userId: 'alice', publicKey: 'key', privateKey: new Uint8Array(32) };
  const controller = new GroupCallController({
    socket,
    getIdentity: () => identity,
    tabs,
    tabDevice: () => DEVICE,
    support: () => ({ supported: true }),
    isOneToOneLive: () => false,
    resolvePeer: () => Promise.resolve({ error: 'unverifiable' }),
    handOver,
    createEngine: (io) => {
      const created = new FakeEngine(io);
      prepareEngine(created);
      engines.push(created);
      return created;
    },
    onPageResume: (handler) => {
      pageResume = handler;
      return () => {
        pageResume = () => undefined;
      };
    },
    acquireWakeLock: () => wake.push('acquire'),
    releaseWakeLock: () => wake.push('release'),
    now: () => Date.now(),
    ...overrides,
  });
  controllers.push(controller);
  if (options.enabled !== false) {
    socket.serverEmit('call:config', { enabled: true, relayAvailable: true, groups: true });
  }
  return controller;
}

async function joined(overrides: Partial<GroupCallControllerDeps> = {}): Promise<GroupCallController> {
  const controller = build(overrides);
  await controller.join(CALL_ID);
  return controller;
}

async function active(overrides: Partial<GroupCallControllerDeps> = {}): Promise<GroupCallController> {
  const controller = await joined(overrides);
  socket.serverEmit('group-call:state', STATE_SFU);
  return controller;
}

function laterHeartbeats(): Array<Record<string, unknown>> {
  return socket.emitted('group-call:heartbeat').slice(1);
}

function flush(): Promise<unknown> {
  return vi.advanceTimersByTimeAsync(0);
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fail(event: string, code: string): void {
  socket.serverEmit('error', { event, code, message: '' });
}

beforeEach(() => {
  vi.useFakeTimers();
  browserWindow = new EventTarget();
  vi.stubGlobal('window', browserWindow);
  socket = new FakeSocket();
  socket.connected = true;
  tabs = new FakeTabs();
  engines = [];
  prepareEngine = () => undefined;
  pageResume = () => undefined;
  handOver = vi.fn<GroupCallControllerDeps['handOver']>(() => handedOver());
  wake = [];
  controllers = [];
});

afterEach(() => {
  for (const controller of controllers) {
    controller.dispose();
  }
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('local refusals', () => {
  it('refuses unsupported browsers without emitting anything', async () => {
    const c = build({ support: () => ({ supported: false, issue: 'no-frame-transform' }) });
    await c.join(CALL_ID);
    expect(socket.emitted('group-call:join')).toEqual([]);
    expect(c.getSnapshot()).toMatchObject({ phase: 'idle', supported: false });
    expect(c.getSnapshot().notice).toEqual({ kind: 'unsupported-browser' });
    expect(engines).toEqual([]);
  });

  it('refuses while a one to one call is live', async () => {
    const c = build({ isOneToOneLive: () => true });
    await c.start({ roomId: 'room-1', kind: 'video' });
    expect(c.getSnapshot().notice).toEqual({ kind: 'busy' });
    expect(sent()).toEqual([]);
    expect(tabs.held).toBe(false);
  });

  it('refuses until the server enables group calls', async () => {
    const c = build({}, { enabled: false });
    await c.join(CALL_ID);
    expect(c.getSnapshot()).toMatchObject({ groupsEnabled: false, notice: { kind: 'disabled' } });
    socket.serverEmit('call:config', { enabled: true, relayAvailable: true });
    expect(c.getSnapshot().groupsEnabled).toBe(false);
    socket.serverEmit('call:config', { enabled: true, relayAvailable: true, groups: true });
    expect(c.getSnapshot().groupsEnabled).toBe(true);
    expect(sent()).toEqual([]);
  });

  it('refuses when another tab owns the call', async () => {
    tabs.claimable = false;
    const c = build();
    await c.join(CALL_ID);
    expect(c.getSnapshot().notice).toEqual({ kind: 'other-tab' });
    expect(sent()).toEqual([]);
    expect(engines).toEqual([]);
    c.dismiss();
    expect(c.getSnapshot().notice).toBeNull();
  });

  it('ignores a second request while one is being prepared or live', async () => {
    const c = build();
    await Promise.all([c.join(CALL_ID), c.join(CALL_ID)]);
    await c.start({ roomId: 'room-1', kind: 'voice' });
    expect(engines).toHaveLength(1);
    expect(socket.emitted('group-call:join')).toHaveLength(1);
    expect(socket.emitted('group-call:start')).toEqual([]);
  });
});

describe('start and join', () => {
  it('starts the engine before announcing a new room call', async () => {
    const gate = deferred();
    prepareEngine = (created) => {
      created.startResult = () => gate.promise;
    };
    const c = build();
    const pending = c.start({ roomId: 'room-1', kind: 'video' });
    await vi.waitFor(() => expect(engine().startInputs).toHaveLength(1));
    expect(c.getSnapshot()).toMatchObject({ phase: 'joining', origin: 'room', roomId: 'room-1', kind: 'video' });
    expect(socket.emitted('group-call:start')).toEqual([]);
    gate.resolve();
    await pending;
    const [input] = engine().startInputs;
    expect(isCallId(input?.callId)).toBe(true);
    expect(input).toEqual({ callId: c.getSnapshot().callId, selfId: 'alice', kind: 'video', handover: null });
    expect(socket.emitted('group-call:start')).toEqual([{ callId: input?.callId, roomId: 'room-1', kind: 'video', device: DEVICE }]);
    expect(wake).toEqual(['acquire']);
    expect(tabs.held).toBe(true);
  });

  it('joins, applies the state and heartbeats with media and device', async () => {
    const c = await joined();
    expect(socket.emitted('group-call:join')).toEqual([{ callId: CALL_ID, device: DEVICE }]);
    expect(c.getSnapshot().phase).toBe('joining');
    socket.serverEmit('group-call:state', STATE_SFU);
    expect(engine().states.at(-1)).toMatchObject({ callId: CALL_ID, topology: 'sfu' });
    expect(c.getSnapshot()).toMatchObject({ phase: 'active', callId: CALL_ID, origin: 'room', roomId: 'room-1', kind: 'video', topology: 'sfu', degrade: 'none' });
    expect(c.getSnapshot().participants.map((participant) => participant.userId)).toEqual(['alice', 'bob']);
    expect(socket.emitted('group-call:heartbeat')).toEqual([{ callId: CALL_ID, device: DEVICE, media: { muted: false, camera: true, screen: false } }]);
    vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS);
    expect(socket.emitted('group-call:heartbeat')).toHaveLength(2);
  });

  it('reports its media as soon as the server confirms the participation, once', async () => {
    await joined();
    expect(socket.emitted('group-call:heartbeat')).toEqual([]);
    socket.serverEmit('group-call:state', STATE_SFU);
    socket.serverEmit('group-call:state', { ...STATE_SFU, epoch: 2 });
    expect(socket.emitted('group-call:heartbeat')).toHaveLength(1);
  });

  it('joins with the kind announced for that call and with voice when it is unknown', async () => {
    const c = build();
    socket.serverEmit('group-call:incoming', { callId: CALL_ID, origin: 'room', roomId: 'room-1', kind: 'video', invitedBy: 'bob', ringExpiresAt: NOW_ISO });
    await c.join(CALL_ID);
    expect(engine().startInputs.at(-1)).toMatchObject({ kind: 'video' });
    c.leave();
    await c.join(OTHER_CALL_ID);
    expect(engine().startInputs.at(-1)).toMatchObject({ kind: 'voice' });
  });

  it('forgets the kind of a call once it finished and ignores late states for it', async () => {
    const c = build();
    socket.serverEmit('group-call:incoming', { callId: CALL_ID, origin: 'room', roomId: 'room-1', kind: 'video', invitedBy: 'bob', ringExpiresAt: NOW_ISO });
    await c.join(CALL_ID);
    socket.serverEmit('group-call:ended', { callId: CALL_ID, reason: 'completed', endedAt: NOW_ISO });
    socket.serverEmit('group-call:state', STATE_SFU);

    await c.join(CALL_ID);

    expect(engine().startInputs.at(-1)).toMatchObject({ kind: 'voice' });
  });

  it('keeps the announced kinds of only the most recent calls', async () => {
    const c = build();
    for (let index = 0; index < 100; index += 1) {
      socket.serverEmit('group-call:incoming', { callId: `call-${index}`, origin: 'room', roomId: 'room-1', kind: 'video', invitedBy: 'bob', ringExpiresAt: NOW_ISO });
    }

    await c.join('call-0');
    expect(engine().startInputs.at(-1)).toMatchObject({ kind: 'voice' });
    c.leave();
    await c.join('call-99');
    expect(engine().startInputs.at(-1)).toMatchObject({ kind: 'video' });
  });

  it('ignores state answers before the call was announced', async () => {
    const gate = deferred();
    prepareEngine = (created) => {
      created.startResult = () => gate.promise;
    };
    const c = build();
    const pending = c.join(CALL_ID);
    await flush();
    socket.serverEmit('group-call:state', null);
    socket.serverEmit('group-call:state', STATE_SFU);
    socket.serverEmit('group-call:left', { callId: CALL_ID, reason: 'left' });
    pageResume();
    expect(c.getSnapshot().phase).toBe('joining');
    expect(engine().states).toEqual([]);
    expect(socket.emitted('group-call:sync')).toEqual([]);
    gate.resolve();
    await pending;
    expect(socket.emitted('group-call:join')).toHaveLength(1);
  });

  it('does not join without a microphone', async () => {
    prepareEngine = (created) => {
      created.snapshot = { ...EMPTY_MEDIA, failure: 'media-denied' };
    };
    const c = await joined();
    expect(sent()).toEqual([]);
    expect(c.getSnapshot()).toMatchObject({ phase: 'ended', notice: null, media: { failure: 'media-denied' } });
    expect(engine().stopped).toBe(true);
    expect(tabs.released).toBe(true);
  });

  it('ends with a server error when the engine cannot start', async () => {
    prepareEngine = (created) => {
      created.startResult = () => Promise.reject(new Error('no worker'));
    };
    const c = await joined();
    expect(sent()).toEqual([]);
    expect(c.getSnapshot()).toMatchObject({ phase: 'ended', notice: { kind: 'server-error' } });
    expect(tabs.released).toBe(true);
  });

  it('never announces a call left while the engine was starting', async () => {
    const gate = deferred();
    prepareEngine = (created) => {
      created.startResult = () => gate.promise;
    };
    const c = build();
    const pending = c.join(CALL_ID);
    await flush();
    c.leave();
    gate.resolve();
    await pending;
    vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS);
    expect(sent()).toEqual([]);
    expect(engine().stopped).toBe(true);
    expect(c.getSnapshot().phase).toBe('ended');
  });
});

describe('incoming rings', () => {
  async function ring(callId: string, afterMs: number): Promise<void> {
    socket.serverEmit('group-call:incoming', { callId, origin: 'room', roomId: 'room-1', kind: 'video', invitedBy: 'bob', ringExpiresAt: new Date(Date.now() + afterMs).toISOString() });
    await flush();
  }

  it('lists a ringing call and drops it when the ring ends, expires or the call ends', async () => {
    const c = build();
    await ring(CALL_ID, 45_000);
    await ring(OTHER_CALL_ID, 45_000);
    expect(c.getSnapshot().incoming.map((entry) => entry.callId)).toEqual([CALL_ID, OTHER_CALL_ID]);
    expect(c.getSnapshot().incoming[0]).toMatchObject({ roomId: 'room-1', kind: 'video', invitedBy: 'bob' });
    socket.serverEmit('group-call:ring-ended', { callId: CALL_ID });
    expect(c.getSnapshot().incoming.map((entry) => entry.callId)).toEqual([OTHER_CALL_ID]);
    vi.advanceTimersByTime(45_001);
    expect(c.getSnapshot().incoming).toEqual([]);
    await ring(CALL_ID, 45_000);
    socket.serverEmit('group-call:ended', { callId: CALL_ID, reason: 'completed', endedAt: NOW_ISO });
    expect(c.getSnapshot().incoming).toEqual([]);
  });

  it('removes the ring when declining or joining and ignores rings that already expired', async () => {
    const c = build();
    await ring(CALL_ID, 45_000);
    c.decline(CALL_ID);
    expect(c.getSnapshot().incoming).toEqual([]);
    expect(socket.emitted('group-call:decline')).toEqual([{ callId: CALL_ID }]);
    await ring(OTHER_CALL_ID, 45_000);
    await c.join(OTHER_CALL_ID);
    expect(c.getSnapshot().incoming).toEqual([]);
    c.leave();
    await ring(CALL_ID, -1);
    expect(c.getSnapshot().incoming).toEqual([]);
  });

  it('rings again when the same call invites again after an earlier ring ended', async () => {
    const c = build();
    await ring(CALL_ID, 45_000);
    c.decline(CALL_ID);
    vi.advanceTimersByTime(1_000);
    await ring(CALL_ID, 45_000);
    expect(c.getSnapshot().incoming.map((entry) => entry.callId)).toEqual([CALL_ID]);
    socket.serverEmit('group-call:ring-ended', { callId: CALL_ID });
    vi.advanceTimersByTime(1_000);
    await ring(CALL_ID, 45_000);
    expect(c.getSnapshot().incoming.map((entry) => entry.callId)).toEqual([CALL_ID]);
  });

  it('ignores a late copy of a ring that already ended', async () => {
    const c = build();
    const ringExpiresAt = new Date(Date.now() + 45_000).toISOString();
    socket.serverEmit('group-call:incoming', { callId: CALL_ID, origin: 'room', roomId: 'room-1', kind: 'video', invitedBy: 'bob', ringExpiresAt });
    await flush();
    socket.serverEmit('group-call:ring-ended', { callId: CALL_ID });
    socket.serverEmit('group-call:incoming', { callId: CALL_ID, origin: 'room', roomId: 'room-1', kind: 'video', invitedBy: 'bob', ringExpiresAt });
    await flush();
    expect(c.getSnapshot().incoming).toEqual([]);
  });

  it('drops a ring whose end arrives while the invite is still being checked', async () => {
    const c = build();
    socket.serverEmit('group-call:incoming', { callId: CALL_ID, origin: 'room', roomId: 'room-1', kind: 'video', invitedBy: 'bob', ringExpiresAt: new Date(Date.now() + 45_000).toISOString() });
    socket.serverEmit('group-call:ring-ended', { callId: CALL_ID });
    await flush();
    expect(c.getSnapshot().incoming).toEqual([]);
  });
});

describe('invites and availability', () => {
  it('tracks the availability the server reports and asks for it once registered', () => {
    const c = build();
    expect(c.getSnapshot().available).toBe(true);
    socket.serverEmit('group-call:availability', { available: false });
    expect(c.getSnapshot().available).toBe(false);
    socket.serverEmit('user:resumed');
    expect(socket.emitted('group-call:availability')).toHaveLength(1);
  });

  it('keeps the candidates of a call and the outcome of each invite', () => {
    const c = build();
    c.requestCandidates(CALL_ID);
    expect(socket.emitted('group-call:candidates')).toEqual([{ callId: CALL_ID }]);
    socket.serverEmit('group-call:candidates-result', { callId: CALL_ID, userIds: ['carol', 7] });
    expect(c.getSnapshot().candidates).toEqual({ callId: CALL_ID, userIds: ['carol'] });
    socket.serverEmit('group-call:invite-update', { callId: CALL_ID, inviteeId: 'carol', outcome: 'declined' });
    expect(c.getSnapshot().invites).toEqual({ carol: 'declined' });
    c.clearInvites();
    expect(c.getSnapshot()).toMatchObject({ candidates: null, invites: {} });
  });

  it('keeps invite outcomes when the picker closes and drops only the candidates and errors', () => {
    const c = build();
    c.requestCandidates(CALL_ID);
    socket.serverEmit('group-call:candidates-result', { callId: CALL_ID, userIds: ['carol'] });
    socket.serverEmit('group-call:invite-update', { callId: CALL_ID, inviteeId: 'carol', outcome: 'ringing' });
    c.closeInvitePicker();
    expect(c.getSnapshot()).toMatchObject({ candidates: null, invites: { carol: 'ringing' }, inviteError: null, inviteErrors: {} });
  });

  it('drops an accepted outcome once that person leaves the call and keeps the other outcomes', async () => {
    const c = await active();
    socket.serverEmit('group-call:invite-update', { callId: CALL_ID, inviteeId: 'bob', outcome: 'accepted' });
    socket.serverEmit('group-call:invite-update', { callId: CALL_ID, inviteeId: 'carol', outcome: 'declined' });
    expect(c.getSnapshot().invites).toEqual({ bob: 'accepted', carol: 'declined' });
    socket.serverEmit('group-call:state', { ...STATE_SFU, participants: [STATE_SFU.participants[0]] });
    expect(c.getSnapshot().invites).toEqual({ carol: 'declined' });
  });

  it('announces a page hide with the call id only while in a call', async () => {
    const c = build();
    c.notifyPageHide();
    expect(socket.emitted('group-call:unload')).toEqual([]);
    await c.join(CALL_ID);
    c.notifyPageHide();
    expect(socket.emitted('group-call:unload')).toEqual([{ callId: CALL_ID }]);
  });

  it('does not invite someone whose key cannot be verified and reports server refusals', async () => {
    const c = build();
    await c.invite({ callId: CALL_ID, kind: 'voice' }, 'carol');
    expect(socket.emitted('group-call:invite')).toEqual([]);
    expect(c.getSnapshot().inviteError).toBe('groupCall.unverifiable');
    socket.serverEmit('error', { event: 'group-call:invite', code: 'groupCall.inviteRefused' });
    expect(c.getSnapshot().inviteError).toBe('groupCall.inviteRefused');
  });

  it('blames a refused invite on the invitee it belongs to when invites overlap', async () => {
    const c = build({ resolvePeer: () => Promise.resolve({ peer: { publicKey: 'peer-key', signingPublicKey: 'peer-signing' } }) });
    const target = { callId: CALL_ID, kind: 'voice' as const };
    await c.invite(target, 'carol');
    await c.invite(target, 'dave');
    expect(socket.emitted('group-call:invite').map((payload) => payload.inviteeId)).toEqual(['carol', 'dave']);

    socket.serverEmit('error', { event: 'group-call:invite', code: 'call.peerBusy' });
    socket.serverEmit('group-call:invite-update', { callId: CALL_ID, inviteeId: 'dave', outcome: 'ringing' });

    expect(c.getSnapshot()).toMatchObject({ invites: { dave: 'ringing' }, inviteError: 'call.peerBusy', inviteErrors: { carol: 'call.peerBusy' } });
    expect(c.getSnapshot().invites).not.toHaveProperty('carol');

    await c.invite(target, 'carol');
    expect(c.getSnapshot().inviteErrors).toEqual({});
  });

  it('matches a refused invite by the id it was sent with, even out of order', async () => {
    const c = build({ resolvePeer: () => Promise.resolve({ peer: { publicKey: 'peer-key', signingPublicKey: 'peer-signing' } }) });
    const target = { callId: CALL_ID, kind: 'voice' as const };
    await c.invite(target, 'carol');
    await c.invite(target, 'dave');
    expect(socket.emitted('group-call:invite').map((payload) => payload.clientTempId)).toEqual(['carol', 'dave']);

    socket.serverEmit('error', { event: 'group-call:invite', code: 'call.rateLimited', clientTempId: 'dave' });
    socket.serverEmit('error', { event: 'group-call:invite', code: 'call.peerBusy' });

    expect(c.getSnapshot().inviteErrors).toEqual({ dave: 'call.rateLimited', carol: 'call.peerBusy' });
    expect(c.getSnapshot().invites).toEqual({});
  });

  it('never rings for a private invite without a verifiable envelope', async () => {
    const c = build();
    socket.serverEmit('group-call:incoming', { callId: CALL_ID, origin: 'private', roomId: null, kind: 'voice', invitedBy: 'bob', ringExpiresAt: new Date(Date.now() + 45_000).toISOString() });
    await flush();
    expect(c.getSnapshot().incoming).toEqual([]);
  });
});

describe('notification actions', () => {
  function ring(callId: string): Promise<unknown> {
    socket.serverEmit('group-call:incoming', { callId, origin: 'room', roomId: 'room-1', kind: 'voice', invitedBy: 'bob', ringExpiresAt: new Date(Date.now() + 45_000).toISOString() });
    return flush();
  }

  it('answers a ringing call from the notification', async () => {
    const c = build();
    await ring(CALL_ID);
    c.handleNotificationAction({ type: 'answer', callId: CALL_ID });
    await flush();
    expect(socket.emitted('group-call:join')).toHaveLength(1);
  });

  it('declines a ringing call from the notification', async () => {
    const c = build();
    await ring(CALL_ID);
    c.handleNotificationAction({ type: 'decline', callId: CALL_ID });
    expect(socket.emitted('group-call:decline')).toEqual([{ callId: CALL_ID }]);
  });

  it('keeps an action for a ring that is still on its way and drops it after a while', async () => {
    const c = build();
    c.handleNotificationAction({ type: 'answer', callId: CALL_ID });
    await ring(CALL_ID);
    await flush();
    expect(socket.emitted('group-call:join')).toHaveLength(1);
    c.leave();
    c.handleNotificationAction({ type: 'answer', callId: OTHER_CALL_ID });
    vi.advanceTimersByTime(16_000);
    await ring(OTHER_CALL_ID);
    expect(socket.emitted('group-call:join')).toHaveLength(1);
  });
});

describe('heartbeat', () => {
  it('reports the relay flag only for a direct route', async () => {
    await active();
    engine().directRelayed = false;
    vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS);
    expect(socket.emitted('group-call:heartbeat').at(-1)).toMatchObject({ relayed: false });
    engine().directRelayed = null;
    vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS);
    expect(socket.emitted('group-call:heartbeat').at(-1)).not.toHaveProperty('relayed');
  });

  it('passes device switches to the engine and reports the media that results', async () => {
    const c = await active();
    await c.switchMicrophone();
    engine().change({ cameraOn: false });
    await c.switchCamera();
    expect(engine().deviceSwitches).toEqual(['microphone', 'camera']);
    expect(socket.emitted('group-call:heartbeat').at(-1)).toMatchObject({ media: { camera: false } });
  });

  it('returns the screen share outcome and shows a notice when someone else already shares', async () => {
    const c = await active();
    expect(await c.setScreen(true)).toBe('sharing');
    expect(await c.setScreen(false)).toBe('stopped');

    engine().screenResult = 'busy';
    expect(await c.setScreen(true)).toBe('busy');
    expect(c.getSnapshot().notice).toEqual({ kind: 'screen-busy' });
    expect(await c.changeScreenSource()).toBe('busy');
    expect(engine().deviceSwitches).toEqual(['screen']);
  });

  it('skips heartbeats while the socket is down', async () => {
    await active();
    socket.disconnect();
    engine().change({ muted: true });
    vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS * 2);
    expect(laterHeartbeats()).toEqual([]);
  });

  it('sends an immediate heartbeat when the camera changes', async () => {
    const c = await active();
    await c.setCamera(false);
    expect(laterHeartbeats()).toHaveLength(1);
    expect(socket.emitted('group-call:heartbeat').at(-1)).toMatchObject({ media: { camera: false } });
    expect(c.getSnapshot().media.cameraOn).toBe(false);
  });

  it('sends one immediate heartbeat per mute or screen change, including engine driven ones', async () => {
    const c = await active();
    c.setMuted(true);
    await c.setScreen(true);
    engine().change({ screenSharing: false });
    engine().change({ selfSpeaking: true });
    expect(laterHeartbeats().map((beat) => beat.media)).toEqual([
      { muted: true, camera: true, screen: false },
      { muted: true, camera: true, screen: true },
      { muted: true, camera: true, screen: false },
    ]);
  });

  it('forwards movie mode and layer preferences to the engine', async () => {
    const c = await active();
    await c.setMovieMode(true);
    c.setPreferredLayer('bob', 'low');
    expect(engine().movieModes).toEqual([true]);
    expect(engine().layers).toEqual([{ userId: 'bob', layer: 'low' }]);
    expect(laterHeartbeats()).toEqual([]);
  });
});

describe('relayed events', () => {
  it('forwards keys that arrive before the state answer', async () => {
    await joined();
    socket.serverEmit('group-call:keys', KEYS_EPOCH_5);
    socket.serverEmit('group-call:state', { ...STATE_SFU, epoch: 5 });
    expect(engine().calls).toEqual(['receiveKeys', 'applyState']);
  });

  it('forwards keys of another call so they can be buffered and drops malformed ones', async () => {
    await active();
    socket.serverEmit('group-call:keys', { ...KEYS_EPOCH_5, callId: OTHER_CALL_ID });
    socket.serverEmit('group-call:keys', { callId: CALL_ID, from: 'bob' });
    expect(engine().keys).toEqual([{ ...KEYS_EPOCH_5, callId: OTHER_CALL_ID }]);
  });

  it('ignores events for other call ids', async () => {
    await active();
    socket.serverEmit('group-call:signal', { callId: 'other', from: 'bob', envelope: 'x' });
    socket.serverEmit('group-call:ice-servers-result', { ...ICE_RESULT, callId: OTHER_CALL_ID });
    socket.serverEmit('group-call:ended', { callId: OTHER_CALL_ID, reason: 'completed', endedAt: NOW_ISO });
    expect(engine().signals).toEqual([]);
    expect(engine().stopped).toBe(false);
    socket.serverEmit('group-call:signal', { callId: CALL_ID, from: 'bob', envelope: 'x' });
    expect(engine().signals).toEqual([{ from: 'bob', envelope: 'x' }]);
  });

  it('keeps an ice request pending when the answer is for another call', async () => {
    await active();
    const pending = engine().io.requestIceServers();
    socket.serverEmit('group-call:ice-servers-result', { ...ICE_RESULT, callId: OTHER_CALL_ID });
    socket.serverEmit('group-call:ice-servers-result', ICE_RESULT);
    await expect(pending).resolves.toEqual(ICE_RESULT);
  });

  it('relays engine emissions only while the call lasts', async () => {
    const c = await active();
    const { io } = engine();
    io.emit('group-call:topology-ready', { callId: CALL_ID, topology: 'sfu' });
    expect(socket.emitted('group-call:topology-ready')).toEqual([{ callId: CALL_ID, topology: 'sfu' }]);
    c.leave();
    io.emit('group-call:topology-ready', { callId: CALL_ID, topology: 'direct' });
    expect(socket.emitted('group-call:topology-ready')).toHaveLength(1);
    await expect(io.requestIceServers()).resolves.toBeNull();
    expect(socket.emitted('group-call:ice-servers')).toEqual([]);
  });

  it('answers an ice server request with the result, sharing the pending one', async () => {
    await active();
    const first = engine().io.requestIceServers();
    const second = engine().io.requestIceServers();
    socket.serverEmit('group-call:ice-servers-result', ICE_RESULT);
    await expect(first).resolves.toEqual(ICE_RESULT);
    await expect(second).resolves.toEqual(ICE_RESULT);
    expect(socket.emitted('group-call:ice-servers')).toEqual([{ callId: CALL_ID }]);
  });

  it('gives up on an unanswered or rate limited ice server request without ending the call', async () => {
    await joined();
    const unanswered = engine().io.requestIceServers();
    await vi.advanceTimersByTimeAsync(8_000);
    await expect(unanswered).resolves.toBeNull();
    const limited = engine().io.requestIceServers();
    fail('group-call:ice-servers', 'call.rateLimited');
    await expect(limited).resolves.toBeNull();
    expect(engine().stopped).toBe(false);
  });

  it('collects participants the engine does not trust', async () => {
    const c = await active();
    engine().distrust('bob');
    engine().distrust('bob');
    expect(c.getSnapshot()).toMatchObject({ untrusted: ['bob'], notice: { kind: 'untrusted-participant' } });
    c.dismiss();
    expect(c.getSnapshot()).toMatchObject({ phase: 'active', untrusted: ['bob'], notice: null });
  });
});

describe('endings', () => {
  it('shows the quota notice when the call ends for quota and releases everything', async () => {
    const c = await active();
    socket.serverEmit('group-call:ended', { callId: CALL_ID, reason: 'quota-exhausted', endedAt: NOW_ISO });
    expect(c.getSnapshot()).toMatchObject({ phase: 'ended', endReason: 'quota-exhausted', notice: { kind: 'quota-exhausted' }, participants: [] });
    expect(engine().stopped).toBe(true);
    expect(engine().listenerCount).toBe(0);
    expect(tabs.released).toBe(true);
    expect(wake).toEqual(['acquire', 'release']);
    vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS * 2);
    expect(laterHeartbeats()).toEqual([]);
  });

  it('ends without a notice for other end reasons and goes idle on dismiss', async () => {
    const c = await active();
    socket.serverEmit('group-call:ended', { callId: CALL_ID, reason: 'alone', endedAt: NOW_ISO });
    expect(c.getSnapshot()).toMatchObject({ phase: 'ended', endReason: 'alone', notice: null });
    c.dismiss();
    expect(c.getSnapshot()).toMatchObject({ phase: 'idle', callId: null, endReason: null, groupsEnabled: true, supported: true });
  });

  it.each(['removed', 'blocked', 'lease-expired', 'connection-lost'] as const)('explains being dropped: %s', async (reason) => {
    const c = await active();
    socket.serverEmit('group-call:left', { callId: CALL_ID, reason });
    expect(c.getSnapshot()).toMatchObject({ phase: 'ended', endReason: reason, notice: { kind: reason } });
    expect(engine().stopped).toBe(true);
  });

  it('stays quiet when this user left', async () => {
    const c = await active();
    socket.serverEmit('group-call:left', { callId: CALL_ID, reason: 'left' });
    expect(c.getSnapshot()).toMatchObject({ phase: 'ended', endReason: 'left', notice: null });
  });

  it('leaves at once and ignores the answer', async () => {
    const c = await active();
    c.leave();
    expect(socket.emitted('group-call:leave')).toEqual([{ callId: CALL_ID }]);
    expect(c.getSnapshot()).toMatchObject({ phase: 'ended', endReason: 'left', notice: null });
    expect(engine().stopped).toBe(true);
    expect(tabs.released).toBe(true);
    socket.serverEmit('group-call:left', { callId: CALL_ID, reason: 'left' });
    expect(engine().stops).toBe(1);
  });

  it('is not ended by the late answer of a previous participation', async () => {
    const c = await active();
    c.leave();
    await c.join(CALL_ID);
    socket.serverEmit('group-call:left', { callId: CALL_ID, reason: 'left' });
    expect(c.getSnapshot().phase).toBe('joining');
  });

  it('stops on transferred without emitting leave', async () => {
    const c = await active();
    socket.serverEmit('group-call:transferred', { callId: CALL_ID });
    expect(socket.emitted('group-call:leave')).toEqual([]);
    expect(c.getSnapshot().notice).toEqual({ kind: 'transferred' });
    expect(c.getSnapshot()).toMatchObject({ phase: 'ended', endReason: null });
    expect(engine().stopped).toBe(true);
  });

  it.each([
    ['no state', null],
    ['an unreadable state', { callId: CALL_ID }],
    ['another call', { ...STATE_SFU, callId: OTHER_CALL_ID }],
  ])('ends as connection lost and leaves when the server answers a resync with %s', async (_label, payload) => {
    const c = await active();
    socket.serverEmit('connect', undefined);
    socket.serverEmit('group-call:state', payload);
    expect(c.getSnapshot()).toMatchObject({ phase: 'ended', endReason: 'connection-lost', notice: { kind: 'connection-lost' } });
    expect(socket.emitted('group-call:leave')).toEqual([{ callId: CALL_ID }]);
    expect(engine().stopped).toBe(true);
  });

  it('ignores an empty state that answers a sync sent before this call started', async () => {
    const c = await active();
    socket.serverEmit('group-call:state', null);
    expect(c.getSnapshot().phase).toBe('active');
    expect(socket.emitted('group-call:leave')).toEqual([]);
    expect(engine().stopped).toBe(false);
  });

  it('is not ended by a late state of a call it already left', async () => {
    const c = await active();
    c.leave();
    await c.join(OTHER_CALL_ID);
    socket.serverEmit('group-call:state', STATE_SFU);
    expect(c.getSnapshot()).toMatchObject({ phase: 'joining', callId: OTHER_CALL_ID });
    expect(engine().states).toEqual([]);
  });

  it('leaves and detaches on dispose', async () => {
    const c = await active();
    c.dispose();
    expect(socket.emitted('group-call:leave')).toEqual([{ callId: CALL_ID }]);
    expect(engine().stopped).toBe(true);
    expect(tabs.released).toBe(true);
    expect(Array.from(socket.handlers.values()).every((handlers) => handlers.size === 0)).toBe(true);
    await c.join(CALL_ID);
    expect(engines).toHaveLength(1);
  });

  it('releases the tab when disposed while claiming it', async () => {
    const c = build();
    const pending = c.join(CALL_ID);
    c.dispose();
    await pending;
    expect(tabs.held).toBe(false);
    expect(engines).toEqual([]);
  });

  it('declines a ringing call', () => {
    const c = build();
    c.decline(CALL_ID);
    expect(socket.emitted('group-call:decline')).toEqual([{ callId: CALL_ID }]);
  });
});

describe('reconnect', () => {
  it('syncs after a reconnect and keeps media running while offline', async () => {
    const c = await active();
    socket.disconnect();
    expect(c.getSnapshot().phase).toBe('reconnecting');
    expect(engine().stopped).toBe(false);
    socket.reconnect();
    expect(socket.emitted('group-call:sync').at(-1)).toEqual({ device: DEVICE });
    expect(engine().resumes).toContain('resync');
    socket.serverEmit('group-call:state', STATE_SFU);
    expect(c.getSnapshot().phase).toBe('active');
  });

  it.each(['user:resumed', 'user:registered'])('syncs on %s', async (event) => {
    await active();
    socket.serverEmit(event, {});
    expect(socket.emitted('group-call:sync')).toEqual([{ device: DEVICE }]);
    expect(engine().resumes).toEqual(['resync']);
  });

  it('syncs when the page resumes and reconnects a dropped socket', async () => {
    await active();
    pageResume();
    expect(socket.emitted('group-call:sync')).toEqual([{ device: DEVICE }]);
    socket.disconnect();
    pageResume();
    expect(socket.connects).toBe(1);
    expect(socket.emitted('group-call:sync')).toHaveLength(1);
    expect(engine().resumes).toEqual(['resync', 'resync']);
  });

  it('resumes the media when the network returns', async () => {
    await active();
    browserWindow.dispatchEvent(new Event('online'));
    expect(engine().resumes).toEqual(['online']);
    expect(socket.connects).toBe(0);
    socket.disconnect();
    browserWindow.dispatchEvent(new Event('online'));
    expect(socket.connects).toBe(1);
  });

  it('reports its media again once the server answers the sync after a reconnect', async () => {
    await active();
    expect(socket.emitted('group-call:heartbeat')).toHaveLength(1);
    socket.serverEmit('user:registered', {});
    expect(socket.emitted('group-call:heartbeat')).toHaveLength(1);
    socket.serverEmit('group-call:state', { ...STATE_SFU, epoch: 2 });
    expect(socket.emitted('group-call:heartbeat')).toHaveLength(2);
    socket.serverEmit('group-call:state', { ...STATE_SFU, epoch: 3 });
    expect(socket.emitted('group-call:heartbeat')).toHaveLength(2);
  });

  it('asks for its call once registered and rejoins a call the server resumed for this tab', async () => {
    const c = build();
    socket.serverEmit('user:registered', {});
    await flush();
    expect(socket.emitted('group-call:sync')).toEqual([{ device: DEVICE }]);

    socket.serverEmit('group-call:state', { ...STATE_SFU, resumable: true });
    await flush();

    expect(engine().startInputs).toEqual([{ callId: CALL_ID, selfId: 'alice', kind: 'video', handover: null }]);
    expect(socket.emitted('group-call:sync')).toEqual([{ device: DEVICE }, { device: DEVICE }]);
    expect(tabs.held).toBe(true);
    socket.serverEmit('group-call:state', STATE_SFU);
    expect(c.getSnapshot()).toMatchObject({ phase: 'active', callId: CALL_ID, roomId: 'room-1' });
    expect(socket.emitted('group-call:heartbeat')).toHaveLength(1);
  });

  it('never rejoins a call that is not resumable, that it left or that it already tried', async () => {
    const c = build();
    socket.serverEmit('group-call:state', STATE_SFU);
    await flush();
    expect(engines).toEqual([]);

    await c.join(OTHER_CALL_ID);
    c.leave();
    socket.serverEmit('group-call:state', { ...STATE_SFU, callId: OTHER_CALL_ID, resumable: true });
    socket.serverEmit('group-call:state', { ...STATE_SFU, resumable: true, participants: [{ userId: 'bob', joinedAt: NOW_ISO, live: true }] });
    await flush();
    expect(engines).toHaveLength(1);
    expect(socket.emitted('group-call:leave')).toEqual([{ callId: OTHER_CALL_ID }, { callId: OTHER_CALL_ID }]);
  });

  it('rejoins after a reload whose socket authenticated before the controller started listening', async () => {
    build({ isSocketReady: () => true });
    await flush();
    expect(socket.emitted('group-call:sync')).toEqual([{ device: DEVICE }]);

    socket.serverEmit('group-call:state', { ...STATE_SFU, resumable: true });
    await flush();

    expect(engine().startInputs).toEqual([{ callId: CALL_ID, selfId: 'alice', kind: 'video', handover: null }]);
  });

  it('waits for the authentication when the socket is connected but not signed in yet', async () => {
    build({ isSocketReady: () => false });
    await flush();
    expect(socket.emitted('group-call:sync')).toEqual([]);
    socket.serverEmit('user:resumed', {});
    await flush();
    expect(socket.emitted('group-call:sync')).toEqual([{ device: DEVICE }]);
  });

  it('asks without its device so the server keeps the call where it is when another tab holds a call', async () => {
    tabs.isCallHeldByOtherTab = () => Promise.resolve(true);
    build();
    socket.serverEmit('user:registered', {});
    await flush();
    expect(socket.emitted('group-call:sync')).toEqual([{}]);
  });

  it('asks without its device while a one to one call is live or the browser cannot host the call', async () => {
    build({ isOneToOneLive: () => true });
    socket.serverEmit('user:registered', {});
    await flush();
    build({ support: () => ({ supported: false, issue: 'no-frame-transform' }) });
    socket.serverEmit('user:registered', {});
    await flush();
    expect(socket.emitted('group-call:sync')).toEqual([{}, {}, {}]);
  });

  it('leaves a call the server rebound to this tab when the tab will not take it back', async () => {
    let live = false;
    build({ isOneToOneLive: () => live });
    live = true;
    socket.serverEmit('group-call:state', { ...STATE_SFU, resumable: true });
    await flush();
    expect(engines).toEqual([]);
    expect(socket.emitted('group-call:leave')).toEqual([{ callId: CALL_ID }]);
  });

  it('waits for group calls to be enabled before rejoining', async () => {
    build({}, { enabled: false });
    socket.serverEmit('group-call:state', { ...STATE_SFU, resumable: true });
    await flush();
    expect(engines).toEqual([]);

    socket.serverEmit('call:config', { enabled: true, relayAvailable: true, groups: true });
    await flush();
    expect(engine().startInputs.at(-1)).toMatchObject({ callId: CALL_ID });
  });

  it('does nothing on resume without a call', () => {
    build();
    socket.reconnect();
    pageResume();
    browserWindow.dispatchEvent(new Event('online'));
    expect(socket.emitted('group-call:sync')).toEqual([]);
    expect(socket.emitted('group-call:heartbeat')).toEqual([]);
  });
});

describe('socket errors', () => {
  it('waits for the newer state on a stale epoch error instead of sending the old key again', async () => {
    const c = await active();
    fail('group-call:keys', 'groupCall.staleEpoch');
    expect(engine().stopped).toBe(false);
    expect(c.getSnapshot()).toMatchObject({ phase: 'active', notice: null });
  });

  it.each([
    ['groupCall.unavailable', 'unavailable'],
    ['groupCall.full', 'full'],
    ['groupCall.disabled', 'disabled'],
  ])('ends a join refused with %s', async (code, kind) => {
    const c = await joined();
    fail('group-call:join', code);
    expect(c.getSnapshot()).toMatchObject({ phase: 'ended', notice: { kind } });
    expect(engine().stopped).toBe(true);
    expect(tabs.released).toBe(true);
  });

  it.each(['group-call:start', 'group-call:join'])('reports any other refusal of %s with its code', async (event) => {
    const c = await joined();
    fail(event, 'groupCall.invalidState');
    expect(c.getSnapshot()).toMatchObject({ phase: 'ended', notice: { kind: 'server-error', code: 'groupCall.invalidState' } });
  });

  it('shows busy instead of a server error when the join is refused because the user is in another call', async () => {
    const c = await joined();
    fail('group-call:join', 'call.alreadyInCall');
    expect(socket.emitted('group-call:sync').at(-1)).toEqual({});
    expect(c.getSnapshot().phase).toBe('joining');

    socket.serverEmit('group-call:state', { ...STATE_SFU, callId: OTHER_CALL_ID });

    expect(c.getSnapshot()).toMatchObject({ phase: 'ended', notice: { kind: 'busy' } });
    expect(engine().stopped).toBe(true);
  });

  it('takes its place back when the refused join is for the call the user is already in', async () => {
    const c = await joined();
    fail('group-call:join', 'call.alreadyInCall');
    socket.serverEmit('group-call:state', STATE_SFU);
    expect(socket.emitted('group-call:join')).toEqual([
      { callId: CALL_ID, device: DEVICE },
      { callId: CALL_ID, device: DEVICE },
    ]);
    expect(c.getSnapshot().phase).toBe('joining');

    socket.serverEmit('group-call:state', STATE_SFU);
    expect(c.getSnapshot()).toMatchObject({ phase: 'active', notice: null });

    fail('group-call:join', 'call.alreadyInCall');
    expect(c.getSnapshot().phase).toBe('active');
  });

  it('shows busy when the join is refused again after taking its place back', async () => {
    const c = await joined();
    fail('group-call:join', 'call.alreadyInCall');
    socket.serverEmit('group-call:state', STATE_SFU);
    fail('group-call:join', 'call.alreadyInCall');
    expect(c.getSnapshot()).toMatchObject({ phase: 'ended', notice: { kind: 'busy' } });
  });

  it('joins the ongoing room call when starting one is refused because the room is busy', async () => {
    const c = build();
    await c.start({ roomId: 'room-1', kind: 'video' });
    socket.serverEmit('error', { event: 'group-call:start', code: 'groupCall.roomBusy', params: { callId: CALL_ID }, message: '' });
    await vi.waitFor(() => expect(socket.emitted('group-call:join')).toEqual([{ callId: CALL_ID, device: DEVICE }]));
    expect(engines).toHaveLength(2);
    expect(c.getSnapshot()).toMatchObject({ phase: 'joining', callId: CALL_ID, kind: 'video', notice: null });
  });

  it('ignores errors that are not about entering the call', async () => {
    const c = await joined();
    fail('call:start', 'call.disabled');
    fail('group-call:heartbeat', 'groupCall.notParticipant');
    socket.serverEmit('group-call:state', STATE_SFU);
    fail('group-call:join', 'groupCall.full');
    expect(c.getSnapshot()).toMatchObject({ phase: 'active', notice: null });
  });
});

describe('upgrade from a one to one call', () => {
  const upgraded = { fromCallId: ONE_TO_ONE, callId: CALL_ID };

  it('switches a 1:1 into the group call on upgraded', async () => {
    const handed = handedOver();
    handOver.mockReturnValue(handed);
    const c = build({}, { enabled: false });
    socket.serverEmit('group-call:upgraded', upgraded);
    await flush();
    expect(handOver).toHaveBeenCalledWith(ONE_TO_ONE);
    expect(engine().startInputs.at(-1)).toEqual({ callId: CALL_ID, selfId: 'alice', kind: 'video', handover: handed });
    expect(socket.emitted('group-call:sync').at(-1)).toEqual({ device: DEVICE });
    expect(c.getSnapshot()).toMatchObject({ phase: 'joining', origin: 'private', callId: CALL_ID });
    expect(tabs.held).toBe(true);
    socket.serverEmit('group-call:state', { ...STATE_SFU, origin: 'private', roomId: null });
    expect(c.getSnapshot()).toMatchObject({ phase: 'active', origin: 'private', roomId: null });
    vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS);
    expect(socket.emitted('group-call:heartbeat')).toHaveLength(2);
  });

  it('takes the one to one call over before the following call:ended can stop its media', () => {
    const order: string[] = [];
    build({
      handOver: () => {
        order.push('handed over');
        return handedOver();
      },
    });
    socket.on('call:ended', () => order.push('call ended'));
    socket.serverEmit('group-call:upgraded', upgraded);
    socket.serverEmit('call:ended', { callId: ONE_TO_ONE, reason: 'completed', endedAt: NOW_ISO });
    expect(order).toEqual(['handed over', 'call ended']);
  });

  it('ignores an upgrade of a call this device does not hold', async () => {
    handOver.mockReturnValue(null);
    const c = build();
    socket.serverEmit('group-call:upgraded', upgraded);
    await flush();
    expect(engines).toEqual([]);
    expect(sent()).toEqual([]);
    expect(c.getSnapshot().phase).toBe('idle');
  });

  it('takes the tab lock back after the one to one call released it', async () => {
    const held = new Set<string>();
    const shared = createTabOwnership({ locks: fakeLocks(held), createChannel: () => null, tabId: 'tab-1' });
    await shared.claimCall();
    build({
      tabs: shared,
      handOver: () => {
        shared.releaseCall();
        return handedOver();
      },
    });
    socket.serverEmit('group-call:upgraded', upgraded);
    await flush();
    expect(held.has(CALL_OWNER_LOCK)).toBe(true);
  });

  it('leaves the upgraded call when the engine cannot start', async () => {
    prepareEngine = (created) => {
      created.startResult = () => Promise.reject(new Error('no worker'));
    };
    const c = build();
    socket.serverEmit('group-call:upgraded', upgraded);
    await flush();
    expect(socket.emitted('group-call:leave')).toEqual([{ callId: CALL_ID }]);
    expect(c.getSnapshot()).toMatchObject({ phase: 'ended', notice: { kind: 'server-error' } });
    expect(engine().stopped).toBe(true);
  });
});

describe('room calls', () => {
  const STARTED_AT = '2026-12-06T10:00:00.000Z';
  const roomCall = { callId: CALL_ID, kind: 'video', participants: ['bob', 'carol'], startedAt: STARTED_AT };

  it('asks for the live room calls as soon as group calls are enabled, once per connection', () => {
    build();
    expect(socket.emitted('group-call:room-calls')).toHaveLength(1);
    socket.serverEmit('call:config', { enabled: true, relayAvailable: true, groups: true });
    socket.serverEmit('user:registered', {});
    expect(socket.emitted('group-call:room-calls')).toHaveLength(1);
  });

  it('does not ask while group calls are disabled', () => {
    build({}, { enabled: false });
    socket.serverEmit('user:registered', {});
    expect(socket.emitted('group-call:room-calls')).toEqual([]);
  });

  it('keeps one call per room from the status events and drops it when the call ends', () => {
    const c = build();
    socket.serverEmit('group-call:room-status', { roomId: 'room-1', call: roomCall });
    socket.serverEmit('group-call:room-status', { roomId: 'room-2', call: { ...roomCall, kind: 'voice', participants: ['dave'] } });
    expect([...c.roomCalls.getSnapshot().keys()]).toEqual(['room-1', 'room-2']);
    socket.serverEmit('group-call:room-status', { roomId: 'room-1', call: { ...roomCall, participants: ['bob', 'carol', 'dave'] } });
    expect(c.roomCalls.getSnapshot().get('room-1')?.participants).toEqual(['bob', 'carol', 'dave']);
    socket.serverEmit('group-call:room-status', { roomId: 'room-1', call: null });
    expect([...c.roomCalls.getSnapshot().keys()]).toEqual(['room-2']);
  });

  it('replaces everything with the answer to the request', () => {
    const c = build();
    socket.serverEmit('group-call:room-status', { roomId: 'room-1', call: roomCall });
    socket.serverEmit('group-call:room-calls-result', { calls: [{ ...roomCall, roomId: 'room-9' }, { roomId: 'broken' }] });
    expect([...c.roomCalls.getSnapshot().keys()]).toEqual(['room-9']);
  });

  it('forgets the room calls when the socket drops and asks again after it comes back', () => {
    const c = build();
    socket.serverEmit('group-call:room-status', { roomId: 'room-1', call: roomCall });
    socket.disconnect();
    expect(c.roomCalls.getSnapshot().size).toBe(0);
    socket.reconnect();
    socket.serverEmit('user:registered', {});
    expect(socket.emitted('group-call:room-calls')).toHaveLength(2);
  });

  it('forgets the room calls when the server turns group calls off', () => {
    const c = build();
    socket.serverEmit('group-call:room-status', { roomId: 'room-1', call: roomCall });
    socket.serverEmit('call:config', { enabled: true, relayAvailable: true, groups: false });
    expect(c.roomCalls.getSnapshot().size).toBe(0);
  });

  it('joins an ongoing room call with the kind the room announced', async () => {
    const c = build();
    await c.join(CALL_ID, 'video');
    expect(engine().startInputs[0]).toMatchObject({ callId: CALL_ID, kind: 'video' });
    expect(c.getSnapshot().kind).toBe('video');
    expect(socket.emitted('group-call:join')).toEqual([{ callId: CALL_ID, device: DEVICE }]);
  });
});

describe('call on another device', () => {
  const ELSEWHERE = { callId: CALL_ID, origin: 'room', roomId: 'room-1', kind: 'video', participants: 2 };

  async function seenElsewhere(overrides: Partial<GroupCallControllerDeps> = {}): Promise<GroupCallController> {
    const c = build(overrides);
    socket.serverEmit('group-call:state', STATE_SFU);
    await flush();
    return c;
  }

  it('shows a call this user holds on another device and clears it when they leave, it ends or the server has none', async () => {
    const c = await seenElsewhere();
    expect(c.getSnapshot().otherDevice).toEqual(ELSEWHERE);
    expect(engines).toEqual([]);

    socket.serverEmit('group-call:left', { callId: CALL_ID, reason: 'left' });
    expect(c.getSnapshot().otherDevice).toBeNull();

    socket.serverEmit('group-call:state', STATE_SFU);
    await flush();
    socket.serverEmit('group-call:ended', { callId: CALL_ID, reason: 'completed' });
    expect(c.getSnapshot().otherDevice).toBeNull();

    socket.serverEmit('group-call:state', STATE_SFU);
    await flush();
    socket.serverEmit('group-call:state', null);
    await flush();
    expect(c.getSnapshot().otherDevice).toBeNull();
  });

  it('ignores a call without this user, one another tab of this browser holds and one handed over from a live one to one call', async () => {
    let oneToOneLive = false;
    const c = build({ isOneToOneLive: () => oneToOneLive });
    socket.serverEmit('group-call:state', { ...STATE_SFU, participants: [{ userId: 'bob', joinedAt: NOW_ISO, live: true }] });
    await flush();
    expect(c.getSnapshot().otherDevice).toBeNull();

    tabs.isCallHeldByOtherTab = () => Promise.resolve(true);
    socket.serverEmit('group-call:state', STATE_SFU);
    await flush();
    expect(c.getSnapshot().otherDevice).toBeNull();

    tabs.isCallHeldByOtherTab = () => Promise.resolve(false);
    oneToOneLive = true;
    socket.serverEmit('group-call:state', STATE_SFU);
    await flush();
    expect(c.getSnapshot().otherDevice).toBeNull();
  });

  it('keeps the call on another device when the ended screen is dismissed', async () => {
    const c = await seenElsewhere();
    c.dismiss();
    expect(c.getSnapshot().otherDevice).toEqual(ELSEWHERE);
  });

  it('moves the call here by joining it from this tab', async () => {
    const c = await seenElsewhere();

    await c.transferHere();

    expect(socket.emitted('group-call:join')).toEqual([{ callId: CALL_ID, device: DEVICE }]);
    expect(engine().startInputs).toEqual([{ callId: CALL_ID, selfId: 'alice', kind: 'video', handover: null }]);
    expect(c.getSnapshot()).toMatchObject({ phase: 'joining', origin: 'room', roomId: 'room-1', kind: 'video', otherDevice: null });
    expect(tabs.held).toBe(true);
    socket.serverEmit('group-call:state', STATE_SFU);
    await flush();
    expect(c.getSnapshot()).toMatchObject({ phase: 'active', otherDevice: null });
  });

  it('never leaves the call on the other device while moving it here', async () => {
    const c = await seenElsewhere();

    const moving = c.transferHere();
    c.endOtherDeviceCall();
    await moving;

    expect(socket.emitted('group-call:leave')).toEqual([]);
  });

  it('respects the one call per tab rule and the local refusals when moving the call here', async () => {
    tabs.claimable = false;
    const c = await seenElsewhere();
    await c.transferHere();
    expect(c.getSnapshot()).toMatchObject({ phase: 'idle', notice: { kind: 'other-tab' }, otherDevice: ELSEWHERE });

    tabs.claimable = true;
    const unsupported = await seenElsewhere({ support: () => ({ supported: false, issue: 'no-frame-transform' }) });
    await unsupported.transferHere();
    expect(unsupported.getSnapshot().notice).toEqual({ kind: 'unsupported-browser' });
    expect(socket.emitted('group-call:join')).toEqual([]);
  });

  it('asks the server again after a refused move so the call on another device shows again', async () => {
    const c = await seenElsewhere();
    await c.transferHere();
    const syncsBefore = socket.emitted('group-call:sync').length;

    fail('group-call:join', 'groupCall.unavailable');
    await flush();

    expect(c.getSnapshot()).toMatchObject({ phase: 'ended', notice: { kind: 'unavailable' } });
    expect(socket.emitted('group-call:sync').slice(syncsBefore)).toEqual([{ device: DEVICE }]);
    socket.serverEmit('group-call:state', STATE_SFU);
    await flush();
    expect(c.getSnapshot().otherDevice).toEqual(ELSEWHERE);
  });

  it('offers to move the call back once it moved to another device', async () => {
    const c = await active();
    socket.serverEmit('group-call:transferred', { callId: CALL_ID });
    socket.serverEmit('group-call:state', STATE_SFU);
    await flush();
    expect(c.getSnapshot()).toMatchObject({ phase: 'ended', notice: { kind: 'transferred' }, otherDevice: ELSEWHERE });
  });

  it('ends the participation on the other device with a forced leave and hides the call', async () => {
    const c = await seenElsewhere();
    c.endOtherDeviceCall();
    expect(socket.emitted('group-call:leave')).toEqual([{ callId: CALL_ID, force: true }]);
    expect(c.getSnapshot().otherDevice).toBeNull();
  });
});
