import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as GroupCallCryptoModule from '@lib/e2ee/group-call-crypto';
import type { GroupCallKeyPayload } from '@lib/socket/socket-events';
import { toApiError } from '@lib/api/api-error';
import { FakeMediaStream, fakeStream as stream, fakeTrack, type FakeTrack } from '../../../test/fake-media';
import { FakePeer } from '../../../test/fake-peer-session';
import { carriesAudio, type SfuApi, type SfuTrackKind, type SimulcastLayer } from '../api/sfu-api';
import type { HandedOverCall, HandoverEvents, PeerSessionFactoryOptions } from '../lib/call-controller';
import { STATS_INTERVAL_MS } from '../lib/call-stats';
import type { GroupMediaState } from '../lib/media-state';
import type { DirectLinkOptions } from './direct-link';
import type { FrameCrypto } from './frame-crypto';
import type { FrameCryptoEvent } from './frame-transform';
import type { GroupCallServerState } from './group-call-state';
import { MAX_RELINK_ATTEMPTS } from './group-direct-route';
import { createGroupMediaEngine, KEY_SYNC_INTERVAL_MS, type DirectLinkLike, type GroupMediaEngineDeps, type SfuSessionLike } from './group-media-engine';
import { SFU_RESTART_WATCHDOG_MS, SFU_SLOW_RESTART_MS } from './group-sfu-route';
import { STALE_PULL_MS } from './pull-health';
import { NOT_LIVE_GRACE_MS, PULL_RETRY_MS, type OpenPull, type PullItem, type PullKey } from './pull-planner';
import type { CameraEncoding } from './simulcast-layers';
import type { SfuSessionOptions } from './sfu-session';
import { DIRECT_LINGER_MS, SFU_CUTOVER_TIMEOUT_MS } from './topology-switch';

vi.mock('@lib/e2ee/group-call-crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof GroupCallCryptoModule>();
  return {
    ...actual,
    newFrameKey: () => Promise.resolve(new Uint8Array(32)),
    sealGroupKey: ({ to }: { to: string }) => Promise.resolve(`sealed-${to}`),
    openGroupKey: ({ claimedFrom, epoch }: { claimedFrom: string; epoch: number }) =>
      Promise.resolve({ callId: 'call-1', from: claimedFrom, to: 'alice', epoch, index: 1, key: new Uint8Array(32) }),
  };
});

const CALL_ID = 'call-1';
const SELF = 'alice';
const USERS = ['alice', 'bob', 'carol', 'dave', 'erin', 'frank'];

function peerOptions(): PeerSessionFactoryOptions {
  return {
    role: 'caller',
    kind: 'video',
    mobile: false,
    iceServers: [],
    degrade: null,
    localStream: null,
    sendSignal: () => undefined,
    refreshIceServers: () => Promise.resolve(null),
    onConnection: () => undefined,
    onFatal: () => undefined,
    onRemoteStream: () => undefined,
    onRemoteScreen: () => undefined,
    onControl: () => undefined,
    onDegrade: () => undefined,
    onRestart: () => undefined,
    canProbeDirect: () => false,
  };
}

class FakeCrypto implements FrameCrypto {
  disposed = false;
  private readonly listeners = new Set<(event: FrameCryptoEvent) => void>();
  setSendKey(): void {}
  addReceiveKey(): void {}
  forgetSender(): void {}
  attachSender(): void {}
  attachReceiver(): void {}
  onEvent(listener: (event: FrameCryptoEvent) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }
  dispose(): void {
    this.disposed = true;
  }
  emit(event: FrameCryptoEvent): void {
    this.listeners.forEach((listener) => listener(event));
  }
}

class FakeSfu implements SfuSessionLike {
  readonly ops: string[] = [];
  readonly published: SfuTrackKind[] = [];
  readonly unpublished: SfuTrackKind[] = [];
  readonly publishEncodings: CameraEncoding[][] = [];
  readonly encodings: CameraEncoding[][] = [];
  readonly layerCalls: { mid: string; layer: SimulcastLayer }[][] = [];
  readonly pullCalls: PullItem[][] = [];
  readonly closeCalls: string[][] = [];
  readonly pulls = new Map<string, OpenPull>();
  readonly tracks = new Map<string, FakeTrack>();
  readonly rejected = new Set<SfuTrackKind>();
  missing: PullKey[] = [];
  coverageFull = false;
  restartResult: () => Promise<void> = () => Promise.reject(new Error('restart refused'));
  restarts = 0;
  closed = false;
  stats: (tick: number) => Map<string, Record<string, unknown>> = () => new Map();
  private statsTick = 0;
  private nextMid = 10;

  constructor(readonly options: SfuSessionOptions) {}

  start(): Promise<void> {
    this.ops.push('start');
    this.options.onStatus('connecting');
    return Promise.resolve();
  }
  connect(): void {
    this.options.onStatus('connected');
  }
  fail(): void {
    this.options.onStatus('failed');
  }
  publish(kind: SfuTrackKind, _track: MediaStreamTrack, encodings?: CameraEncoding[]): Promise<boolean> {
    if (this.rejected.has(kind)) {
      return Promise.reject(toApiError({ code: 'groupCall.screenBusy' }, 'calls.notice.server-error'));
    }
    this.ops.push(`publish:${kind}`);
    this.published.push(kind);
    if (encodings) {
      this.publishEncodings.push(encodings);
    }
    return Promise.resolve(true);
  }
  replaceTrack(): Promise<void> {
    return Promise.resolve();
  }
  unpublish(kind: SfuTrackKind): Promise<void> {
    this.unpublished.push(kind);
    return Promise.resolve();
  }
  pull(items: PullItem[]): Promise<{ opened: OpenPull[]; missing: PullKey[]; coverageFull: boolean }> {
    this.ops.push('pull');
    this.pullCalls.push(items);
    if (this.coverageFull) {
      this.coverageFull = false;
      return Promise.resolve({ opened: [], missing: [], coverageFull: true });
    }
    const opened: OpenPull[] = [];
    const missing: PullKey[] = [];
    for (const { userId, kind, layer, source } of items) {
      const index = this.missing.findIndex((item) => item.userId === userId && item.kind === kind);
      if (index >= 0) {
        this.missing.splice(index, 1);
        missing.push({ userId, kind });
        continue;
      }
      const pull: OpenPull = { userId, kind, mid: String(this.nextMid++), layer: layer ?? null, source: source ?? null };
      const track = fakeTrack(carriesAudio(kind) ? 'audio' : 'video');
      this.pulls.set(pull.mid, pull);
      this.tracks.set(pull.mid, track);
      opened.push(pull);
      this.options.onRemoteTrack({ userId, kind, mid: pull.mid, track });
    }
    return Promise.resolve({ opened, missing, coverageFull: false });
  }
  closePulls(mids: string[]): Promise<void> {
    this.ops.push('close');
    this.closeCalls.push(mids);
    for (const mid of mids) {
      this.pulls.delete(mid);
      this.options.onRemoteTrackClosed(mid);
    }
    return Promise.resolve();
  }
  setLayers(changes: { mid: string; layer: SimulcastLayer }[]): Promise<void> {
    this.layerCalls.push(changes);
    for (const { mid, layer } of changes) {
      const pull = this.pulls.get(mid);
      if (pull) {
        this.pulls.set(mid, { ...pull, layer });
      }
    }
    return Promise.resolve();
  }
  setCameraEncodings(encodings: CameraEncoding[]): Promise<void> {
    this.encodings.push(encodings);
    return Promise.resolve();
  }
  openPulls(): OpenPull[] {
    return [...this.pulls.values()].map((pull) => ({ ...pull }));
  }
  restart(): Promise<void> {
    this.restarts += 1;
    return this.restartResult().then(() => {
      for (const mid of [...this.pulls.keys()]) {
        this.pulls.delete(mid);
        this.options.onRemoteTrackClosed(mid);
      }
    });
  }
  getStats(): Promise<RTCStatsReport> {
    this.statsTick += 1;
    return Promise.resolve(this.stats(this.statsTick) as unknown as RTCStatsReport);
  }
  close(): void {
    this.closed = true;
  }
  layerOf(userId: string, kind: SfuTrackKind): SimulcastLayer | null | undefined {
    return [...this.pulls.values()].find((pull) => pull.userId === userId && pull.kind === kind)?.layer;
  }
}

class FakeDirect implements DirectLinkLike {
  readonly peer = new FakePeer(peerOptions());
  readonly received: string[] = [];
  started = false;
  closed = false;
  private connected = false;

  constructor(readonly options: DirectLinkOptions) {}

  start(): Promise<void> {
    this.started = true;
    return Promise.resolve();
  }
  receive(envelope: string): Promise<void> {
    this.received.push(envelope);
    return Promise.resolve();
  }
  session(): FakePeer | null {
    return this.connected ? this.peer : null;
  }
  connect(): void {
    this.connected = true;
    this.options.onStatus('connected');
  }
  fail(): void {
    this.options.onStatus('failed');
  }
  close(): void {
    this.closed = true;
  }
}

function handedCall(peerSession: FakePeer | null) {
  let events: HandoverEvents | null = null;
  const call: HandedOverCall = {
    callId: 'one-to-one',
    kind: 'video',
    peerId: 'bob',
    media: null,
    screen: null,
    peerSession,
    remoteStream: null,
    remoteScreen: null,
    remoteScreenInfo: null,
    listen: (next) => {
      events = next;
    },
    release: vi.fn(),
  };
  return { ...call, events: () => events };
}

function unusedApi(): SfuApi {
  const refuse = () => Promise.reject(new Error('unused'));
  return { openSession: refuse, publish: refuse, pull: refuse, renegotiate: refuse, close: refuse, setLayers: refuse, abort: () => undefined };
}

function media(overrides: Partial<GroupMediaState> = {}): GroupMediaState {
  return { muted: false, camera: true, screen: false, ...overrides };
}

function stateOf(
  topology: GroupCallServerState['topology'],
  count: number,
  extra: Partial<GroupCallServerState> = {},
  mediaOf: Record<string, Partial<GroupMediaState>> = {},
): GroupCallServerState {
  return {
    callId: CALL_ID,
    origin: 'room',
    roomId: 'room-1',
    kind: 'video',
    topology,
    epoch: 1,
    createdAt: '2026-12-01T10:00:00.000Z',
    degrade: 'none',
    participants: USERS.slice(0, count).map((userId) => ({ userId, joinedAt: '2026-12-01T10:00:00.000Z', live: true, media: media(mediaOf[userId]) })),
    resumable: false,
    ...extra,
  };
}

const direct2 = stateOf('direct', 2);
const sfu3 = stateOf('sfu', 3);

function lossyReport(tick: number): Map<string, Record<string, unknown>> {
  return new Map<string, Record<string, unknown>>([
    ['in', { type: 'inbound-rtp', kind: 'audio', packetsReceived: tick * 80, packetsLost: tick * 20 }],
    ['out', { type: 'outbound-rtp', id: 'out', packetsSent: tick * 100 }],
    ['rr', { type: 'remote-inbound-rtp', id: 'rr', localId: 'out', fractionLost: 0.3, packetsLost: tick * 30, roundTripTimeMeasurements: tick }],
  ]);
}

function build(overrides: Partial<GroupMediaEngineDeps> = {}) {
  const emissions: Array<{ event: string; payload: object }> = [];
  const sfus: FakeSfu[] = [];
  const directs: FakeDirect[] = [];
  const crypto = new FakeCrypto();
  const monitors = new Map<string, (speaking: boolean) => void>();
  const view = { hidden: false };
  const deps: GroupMediaEngineDeps = {
    io: {
      emit: (event, payload) => emissions.push({ event, payload }),
      requestIceServers: vi.fn(() => Promise.resolve(null)),
    },
    getIdentity: () => ({ userId: SELF, publicKey: 'self-key', privateKey: new Uint8Array(32) }),
    getAuth: () => ({ userId: SELF, sessionToken: 'token' }),
    tabDevice: () => 'tab-1',
    resolvePeer: vi.fn(() => Promise.resolve({ peer: { publicKey: 'peer-key', signingPublicKey: 'peer-signing' } })),
    acquireMedia: vi.fn(() => Promise.resolve({ stream: stream(fakeTrack('audio'), fakeTrack('video')), cameraFailed: false })),
    acquireCamera: vi.fn(() => Promise.resolve<MediaStreamTrack | null>(fakeTrack('video'))),
    acquireMicrophone: vi.fn(() => Promise.resolve<MediaStreamTrack | null>(fakeTrack('audio'))),
    acquireScreen: vi.fn(() => Promise.resolve<MediaStream | null>(stream(fakeTrack('video')))),
    applyShareConstraints: vi.fn(() => Promise.resolve()),
    stopMedia: vi.fn(),
    createFrameCrypto: () => Promise.resolve(crypto),
    createSfuSession: (options) => {
      const sfu = new FakeSfu(options);
      sfus.push(sfu);
      return sfu;
    },
    createDirectLink: (options) => {
      const direct = new FakeDirect(options);
      directs.push(direct);
      return direct;
    },
    createPeerSession: (options) => new FakePeer(options),
    createSfuApi: () => unusedApi(),
    monitorSpeaking: vi.fn((watched: MediaStream, onChange: (speaking: boolean) => void) => {
      monitors.set(watched.id, onChange);
      return () => void monitors.delete(watched.id);
    }),
    isMobile: () => false,
    isPageHidden: () => view.hidden,
    now: () => Date.now(),
    ...overrides,
  };
  const engine = createGroupMediaEngine(deps);
  const sfu = () => sfus.at(-1)!;
  const direct = () => directs.at(-1)!;
  const emitted = (event: string) => emissions.filter((entry) => entry.event === event).map((entry) => entry.payload);
  return { engine, deps, sfus, directs, sfu, direct, crypto, monitors, view, emitted };
}

type Context = ReturnType<typeof build>;

const flush = () => vi.advanceTimersByTimeAsync(0);

async function begin(overrides: Partial<GroupMediaEngineDeps> = {}, handover: HandedOverCall | null = null): Promise<Context> {
  const context = build(overrides);
  await context.engine.start({ callId: CALL_ID, selfId: SELF, kind: 'video', handover });
  return context;
}

async function onSfu(state: GroupCallServerState = sfu3, overrides: Partial<GroupMediaEngineDeps> = {}): Promise<Context> {
  const context = await begin(overrides);
  context.engine.applyState(state);
  await flush();
  context.sfu().connect();
  await flush();
  return context;
}

async function onDirect(overrides: Partial<GroupMediaEngineDeps> = {}): Promise<Context> {
  const context = await begin(overrides);
  context.engine.applyState(direct2);
  await flush();
  context.direct().connect();
  await flush();
  return context;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('MediaStream', FakeMediaStream);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('group media engine direct screen', () => {
  it('shows the remote screen of the direct link only while the server says that participant shares', async () => {
    const { engine, direct } = await onDirect();
    const screen = stream(fakeTrack('video'));
    direct().options.onRemoteScreen(screen);
    await flush();
    const bobScreen = () => engine.getSnapshot().remotes.find((remote) => remote.userId === 'bob')?.screen ?? null;

    expect(bobScreen()).toBeNull();

    engine.applyState(stateOf('direct', 2, {}, { bob: { screen: true } }));
    await flush();
    expect(bobScreen()).toBe(screen);

    engine.applyState(stateOf('direct', 2));
    await flush();
    expect(bobScreen()).toBeNull();
  });

  it('shows the remote camera of the direct link only while the server says that camera is on', async () => {
    const { engine, direct } = await onDirect();
    const remote = stream(fakeTrack('audio'), fakeTrack('video'));
    direct().options.onRemoteStream(remote);
    await flush();
    const bobCamera = () => engine.getSnapshot().remotes.find((entry) => entry.userId === 'bob')?.camera ?? null;

    expect(bobCamera()).toBe(remote);

    engine.applyState(stateOf('direct', 2, {}, { bob: { camera: false } }));
    await flush();
    expect(bobCamera()).toBeNull();
    expect(engine.getSnapshot().remotes.find((entry) => entry.userId === 'bob')?.audio).toBe(remote);
  });

  it('falls back to the received video before the server knows the media flags of a participant', async () => {
    const { engine, direct } = await onDirect();
    const unknownMedia = { ...direct2, participants: direct2.participants.map((participant) => ({ ...participant, media: null })) };
    engine.applyState(unknownMedia);
    const camera = fakeTrack('video');
    const remote = stream(fakeTrack('audio'), camera);
    const screen = stream(Object.assign(fakeTrack('video'), { muted: true }));
    direct().options.onRemoteStream(remote);
    direct().options.onRemoteScreen(screen);
    await flush();
    const bob = () => engine.getSnapshot().remotes.find((entry) => entry.userId === 'bob');

    expect(bob()?.camera).toBe(remote);
    expect(bob()?.screen).toBeNull();

    Object.assign(camera, { muted: true });
    direct().options.onRemoteStream(remote);
    await flush();
    expect(bob()?.camera).toBeNull();
  });

  it('never shows a received screen before the server says the participant is sharing', async () => {
    const { engine, direct } = await onDirect();
    engine.applyState({ ...direct2, participants: direct2.participants.map((participant) => ({ ...participant, media: null })) });
    const screen = stream(fakeTrack('video'));
    direct().options.onRemoteScreen(screen);
    await flush();
    const bob = () => engine.getSnapshot().remotes.find((entry) => entry.userId === 'bob');

    expect(bob()?.screen).toBeNull();

    engine.applyState(stateOf('direct', 2, {}, { bob: { screen: true } }));
    await flush();
    expect(bob()?.screen).toBe(screen);
  });
});

describe('group media engine topology', () => {
  it('goes 2 to 3 with make-before-break, keeping the screen share and dropping movie mode', async () => {
    const { engine, sfu, direct, crypto, emitted } = await onDirect();
    expect(await engine.setScreen(true)).toBe('sharing');
    expect(await engine.setMovieMode(true)).toBe(true);
    const peer = direct().peer;

    engine.applyState({ ...sfu3, epoch: 2 });
    await flush();
    sfu().connect();
    await flush();

    expect(sfu().published).toEqual(['audio', 'camera', 'screen']);
    expect(direct().closed).toBe(false);
    expect(engine.getSnapshot().route).toBe('direct');
    crypto.emit({ type: 'first-frame', senderId: 'bob', kind: 'audio' });
    expect(direct().closed).toBe(false);
    expect(emitted('group-call:topology-ready')).toEqual([{ callId: CALL_ID, topology: 'sfu' }]);
    await vi.advanceTimersByTimeAsync(DIRECT_LINGER_MS);
    expect(direct().closed).toBe(true);
    expect(engine.getSnapshot()).toMatchObject({ route: 'sfu', movieMode: false, screenSharing: true });
    expect(peer.movieCalls).toEqual([true, false]);
    expect(peer.screenTracks).toHaveLength(1);
  });

  it('turns movie mode off when the direct link is dropped for a retry', async () => {
    const { engine, direct, directs, deps } = await onDirect();
    await engine.setScreen(true);
    expect(await engine.setMovieMode(true)).toBe(true);
    const peer = direct().peer;

    direct().fail();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(directs).toHaveLength(2);
    expect(engine.getSnapshot().movieMode).toBe(false);
    expect(peer.movieCalls).toEqual([true, false]);
    expect(vi.mocked(deps.applyShareConstraints).mock.calls.at(-1)?.[1]).toBe(false);
  });

  it('keeps a direct link that recovered before its scheduled retry', async () => {
    const { direct, directs } = await onDirect();

    direct().fail();
    await flush();
    direct().connect();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(directs).toHaveLength(1);
    expect(direct().closed).toBe(false);
  });

  it('cuts over after the timeout when no sfu media from the direct peer decrypts', async () => {
    const { engine, sfu, direct } = await onDirect();
    engine.applyState({ ...sfu3, epoch: 2 });
    await flush();
    sfu().connect();
    await flush();

    await vi.advanceTimersByTimeAsync(SFU_CUTOVER_TIMEOUT_MS - 1);
    expect(engine.getSnapshot().route).toBe('direct');
    await vi.advanceTimersByTimeAsync(1);
    expect(engine.getSnapshot().route).toBe('sfu');
    expect(direct().closed).toBe(false);
    await vi.advanceTimersByTimeAsync(DIRECT_LINGER_MS);
    expect(direct().closed).toBe(true);
  });

  it('returns to direct only after the direct link connects and closes the sfu on the direct state', async () => {
    const { engine, sfu, directs, emitted } = await onSfu();
    expect(emitted('group-call:topology-ready')).toEqual([{ callId: CALL_ID, topology: 'sfu' }]);

    engine.applyState(stateOf('to-direct', 2, { epoch: 2 }));
    await flush();

    expect(directs).toHaveLength(1);
    expect(sfu().closed).toBe(false);
    expect(engine.getSnapshot().route).toBe('sfu');
    directs[0]!.connect();
    expect(emitted('group-call:topology-ready').at(-1)).toEqual({ callId: CALL_ID, topology: 'direct' });
    expect(engine.getSnapshot().route).toBe('direct');
    engine.applyState(stateOf('direct', 2, { epoch: 2 }));
    expect(sfu().closed).toBe(true);
  });

  it('delivers direct signals that arrive before the link exists', async () => {
    const { engine, direct } = await begin();
    engine.receiveSignal('bob', 'hello-1');
    engine.applyState(direct2);
    engine.receiveSignal('bob', 'hello-2');
    await flush();

    expect(direct().started).toBe(true);
    expect(direct().received).toEqual(['hello-1', 'hello-2']);
  });

  it('relays direct signals and keeps an untrusted peer unconnected', async () => {
    const untrusted: string[] = [];
    const { engine, directs, emitted } = await begin({ resolvePeer: () => Promise.resolve({ error: 'key-changed' }) });
    engine.onUntrusted((userId) => untrusted.push(userId));

    engine.applyState(direct2);
    await flush();
    engine.applyState(direct2);
    await flush();

    expect(directs).toEqual([]);
    expect(untrusted).toEqual(['bob']);
    expect(emitted('group-call:signal')).toEqual([]);
  });

  it('retries pairing after an unverifiable peer without reporting it untrusted', async () => {
    const untrusted: string[] = [];
    const resolvePeer = vi.fn<GroupMediaEngineDeps['resolvePeer']>(() => Promise.resolve({ error: 'unverifiable' }));
    const { engine, directs } = await begin({ resolvePeer });
    engine.onUntrusted((userId) => untrusted.push(userId));

    engine.applyState(direct2);
    await flush();
    expect(directs).toEqual([]);

    resolvePeer.mockResolvedValue({ peer: { publicKey: 'peer-key', signingPublicKey: 'peer-signing' } });
    engine.applyState(direct2);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(resolvePeer).toHaveBeenCalledTimes(2);
    expect(directs).toHaveLength(1);
    expect(untrusted).toEqual([]);
  });

  it('keeps resolving a peer whose key changed and reports it untrusted once', async () => {
    const untrusted: string[] = [];
    const resolvePeer = vi.fn<GroupMediaEngineDeps['resolvePeer']>(() => Promise.resolve({ error: 'key-changed' }));
    const { engine } = await begin({ resolvePeer });
    engine.onUntrusted((userId) => untrusted.push(userId));

    engine.applyState(direct2);
    await flush();
    engine.applyState(direct2);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(resolvePeer.mock.calls.length).toBeGreaterThan(1);
    expect(untrusted).toEqual(['bob']);
  });

  it('sends direct signals through the socket', async () => {
    const { direct, emitted } = await onDirect();
    direct().options.sendEnvelope('envelope-1');
    expect(emitted('group-call:signal')).toEqual([{ callId: CALL_ID, to: 'bob', envelope: 'envelope-1' }]);
  });

  it('applies states, keys and signals that arrive while starting, in order', async () => {
    let resolveCrypto: (crypto: FrameCrypto) => void = () => undefined;
    const context = build({ createFrameCrypto: () => new Promise<FrameCrypto>((resolve) => (resolveCrypto = resolve)) });
    const starting = context.engine.start({ callId: CALL_ID, selfId: SELF, kind: 'video', handover: null });
    const keys: GroupCallKeyPayload = { callId: CALL_ID, epoch: 1, from: 'bob', envelope: 'sealed' };
    context.engine.receiveKeys(keys);
    context.engine.applyState(sfu3);
    expect(context.sfus).toEqual([]);

    resolveCrypto(context.crypto);
    await starting;
    await flush();

    expect(context.sfus).toHaveLength(1);
  });
});

describe('group media engine sfu', () => {
  it('publishes the microphone before the first pull and pulls every live track', async () => {
    const { sfu } = await onSfu();
    expect(sfu().ops.slice(0, 4)).toEqual(['start', 'publish:audio', 'publish:camera', 'pull']);
    expect(sfu().pullCalls[0]).toEqual([
      { userId: 'bob', kind: 'audio' },
      { userId: 'carol', kind: 'audio' },
      { userId: 'bob', kind: 'camera', layer: 'high' },
      { userId: 'carol', kind: 'camera', layer: 'high' },
    ]);
  });

  it('distributes its frame key to the other participants on the sfu', async () => {
    const { emitted } = await onSfu();
    expect(emitted('group-call:keys')).toEqual([
      { callId: CALL_ID, epoch: 1, envelopes: [{ to: 'bob', envelope: 'sealed-bob' }] },
      { callId: CALL_ID, epoch: 1, envelopes: [{ to: 'carol', envelope: 'sealed-carol' }] },
    ]);
  });

  it('re-layers and rescales when the count crosses 4 and 5 or quota degrades', async () => {
    const { engine, sfu } = await onSfu();
    engine.applyState(stateOf('sfu', 5, { epoch: 2 }));
    await flush();
    expect(sfu().encodings.at(-1)!.map((encoding) => encoding.scaleResolutionDownBy)).toEqual([2, 4]);

    engine.applyState(stateOf('sfu', 5, { epoch: 2, degrade: 'video-low' }));
    await flush();

    expect(sfu().layerCalls.at(-1)!.every((change) => change.layer === 'low')).toBe(true);
    expect(sfu().encodings.at(-1)!.find((encoding) => encoding.rid === 'h')!.active).toBe(false);
    expect(sfu().unpublished).toEqual([]);
  });

  it('retries pulls the server could not resolve yet', async () => {
    const context = await begin();
    context.engine.applyState(sfu3);
    context.sfus[0]!.missing = [{ userId: 'carol', kind: 'camera' }];
    await flush();

    await vi.advanceTimersByTimeAsync(499);
    expect(context.sfu().pullCalls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(context.sfu().pullCalls.at(-1)).toEqual([{ userId: 'carol', kind: 'camera', layer: 'high' }]);
  });

  it('waits for the next state once coverage is full', async () => {
    const context = await begin();
    context.engine.applyState(sfu3);
    context.sfus[0]!.coverageFull = true;
    await flush();

    await vi.advanceTimersByTimeAsync(30_000);
    expect(context.sfu().pullCalls).toHaveLength(1);
    context.engine.applyState(sfu3);
    await flush();
    expect(context.sfu().pullCalls).toHaveLength(2);
  });

  it('closes the pulls of a departed publisher before pulling a newcomer', async () => {
    const { engine, sfu } = await onSfu();
    const carolMids = sfu().openPulls().filter((pull) => pull.userId === 'carol').map((pull) => pull.mid);
    sfu().ops.length = 0;

    engine.applyState({ ...stateOf('sfu', 4, { epoch: 2 }), participants: stateOf('sfu', 4).participants.filter((p) => p.userId !== 'carol') });
    await flush();

    expect(sfu().closeCalls).toEqual([carolMids]);
    expect(sfu().ops).toEqual(['close', 'pull']);
    expect(engine.getSnapshot().remotes.map((remote) => remote.userId)).toEqual(['bob', 'dave']);
  });

  it('pulls the screen of the participant who shares and follows preferred layers', async () => {
    const { engine, sfu } = await onSfu(stateOf('sfu', 3, {}, { carol: { screen: true } }));
    expect(sfu().pullCalls[0]).toContainEqual({ userId: 'carol', kind: 'screen' });

    engine.setPreferredLayer('bob', 'low');
    await flush();

    expect(sfu().layerOf('bob', 'camera')).toBe('low');
    expect(engine.getSnapshot().remotes.find((remote) => remote.userId === 'carol')?.screen).not.toBeNull();
  });

  it('turns the camera off and on across the sfu', async () => {
    const { engine, sfu } = await onSfu();
    expect(await engine.setCamera(false)).toBe(true);
    expect(sfu().unpublished).toEqual(['camera']);
    expect(engine.mediaState()).toEqual({ muted: false, camera: false, screen: false });

    expect(await engine.setCamera(true)).toBe(true);
    expect(sfu().published).toEqual(['audio', 'camera', 'camera']);
    expect(sfu().publishEncodings.at(-1)!.map((encoding) => encoding.rid)).toEqual(['h', 'l']);
  });

  it('refuses a second screen share and a share the server reports busy', async () => {
    const busy = await onSfu(stateOf('sfu', 3, {}, { bob: { screen: true } }));
    expect(await busy.engine.setScreen(true)).toBe('busy');
    expect(busy.deps.acquireScreen).not.toHaveBeenCalled();

    const refused = await onSfu();
    refused.sfu().rejected.add('screen');
    expect(await refused.engine.setScreen(true)).toBe('busy');
    expect(refused.engine.getSnapshot().screenSharing).toBe(false);
    expect(refused.deps.stopMedia).toHaveBeenCalled();
  });

  it('allows movie mode only on the direct route', async () => {
    const { engine } = await onSfu();
    expect(await engine.setMovieMode(true)).toBe(false);
    expect(engine.getSnapshot().movieMode).toBe(false);
  });

  it('pulls a track again when its remote track ends', async () => {
    const { sfu } = await onSfu();
    const mid = sfu().openPulls().find((pull) => pull.userId === 'bob' && pull.kind === 'audio')!.mid;

    sfu().tracks.get(mid)!.end();
    await flush();

    expect(sfu().closeCalls.at(-1)).toEqual([mid]);
    expect(sfu().pullCalls.at(-1)).toEqual([{ userId: 'bob', kind: 'audio' }]);
  });

  it('pulls a track again when it stops receiving packets after it was live', async () => {
    const { sfu } = await onSfu();
    const mid = sfu().openPulls().find((pull) => pull.userId === 'carol' && pull.kind === 'camera')!.mid;
    sfu().stats = (tick) => new Map([['in', { type: 'inbound-rtp', mid, packetsReceived: Math.min(tick, 2) * 50 }]]);

    await vi.advanceTimersByTimeAsync(STATS_INTERVAL_MS * 2 + STALE_PULL_MS - 1);
    expect(sfu().closeCalls).toEqual([]);
    await vi.advanceTimersByTimeAsync(STATS_INTERVAL_MS);

    expect(sfu().closeCalls).toEqual([[mid]]);
    expect(sfu().pullCalls.at(-1)).toEqual([{ userId: 'carol', kind: 'camera', layer: 'high' }]);
  });

  it('pulls a camera again when it went off and on while another pull was running', async () => {
    const { engine, sfu } = await onSfu();
    const mid = sfu().openPulls().find((pull) => pull.userId === 'bob' && pull.kind === 'camera')!.mid;
    let release: () => void = () => undefined;
    const original = sfu().closePulls.bind(sfu());
    vi.spyOn(sfu(), 'closePulls').mockImplementationOnce((mids) => new Promise<void>((done) => (release = () => void original(mids).then(done))));

    engine.applyState(stateOf('sfu', 2, { epoch: 2 }));
    await flush();
    engine.applyState(stateOf('sfu', 3, { epoch: 3 }, { bob: { camera: false } }));
    engine.applyState(stateOf('sfu', 3, { epoch: 3 }));
    release();
    await flush();

    expect(sfu().closeCalls.flat()).toContain(mid);
    expect(sfu().pullCalls.at(-1)).toContainEqual({ userId: 'bob', kind: 'camera', layer: 'high' });
  });

  it('pulls a newcomer at once while another track backs off', async () => {
    const context = await begin();
    context.engine.applyState(sfu3);
    context.sfus[0]!.missing = [{ userId: 'carol', kind: 'camera' }];
    await flush();

    context.engine.applyState(stateOf('sfu', 4));
    await flush();

    expect(context.sfu().pullCalls.at(-1)).toEqual([
      { userId: 'dave', kind: 'audio' },
      { userId: 'carol', kind: 'camera', layer: 'high' },
      { userId: 'dave', kind: 'camera', layer: 'high' },
    ]);
  });

  it('keeps the pulls of a participant who is briefly not live', async () => {
    const { engine, sfu } = await onSfu();
    const away = stateOf('sfu', 3);
    away.participants = away.participants.map((participant) => (participant.userId === 'bob' ? { ...participant, live: false } : participant));

    engine.applyState(away);
    await flush();
    expect(sfu().closeCalls).toEqual([]);

    await vi.advanceTimersByTimeAsync(NOT_LIVE_GRACE_MS);
    expect(sfu().openPulls().some((pull) => pull.userId === 'bob')).toBe(false);
  });

  it('stops sharing when the browser ends the screen track', async () => {
    const screenTrack = fakeTrack('video');
    const { engine, sfu } = await onSfu(sfu3, { acquireScreen: () => Promise.resolve(stream(screenTrack)) });
    await engine.setScreen(true);

    screenTrack.end();
    await flush();

    expect(sfu().unpublished).toEqual(['screen']);
    expect(engine.mediaState().screen).toBe(false);
  });
});

describe('group media engine sfu recovery', () => {
  it('restarts a failed session with backoff, one attempt at a time, reports failure when exhausted and keeps retrying slowly', async () => {
    const { engine, sfu } = await onSfu();
    sfu().fail();
    await flush();
    expect(sfu().restarts).toBe(1);
    engine.applyState(sfu3);
    await flush();
    expect(sfu().restarts).toBe(1);

    for (const delay of [500, 1_000, 2_000, 4_000]) {
      await vi.advanceTimersByTimeAsync(delay);
    }
    expect(sfu().restarts).toBe(5);
    expect(engine.getSnapshot().failure).toBeNull();
    await vi.advanceTimersByTimeAsync(8_000);
    expect(sfu().restarts).toBe(6);
    expect(engine.getSnapshot().failure).toBe('sfu-failed');
    await vi.advanceTimersByTimeAsync(SFU_SLOW_RESTART_MS - 1);
    expect(sfu().restarts).toBe(6);
    await vi.advanceTimersByTimeAsync(1);
    expect(sfu().restarts).toBe(7);
    await vi.advanceTimersByTimeAsync(SFU_SLOW_RESTART_MS * 2);
    expect(sfu().restarts).toBe(9);

    sfu().restartResult = () => Promise.resolve();
    await vi.advanceTimersByTimeAsync(SFU_SLOW_RESTART_MS);
    expect(sfu().restarts).toBe(10);
    expect(engine.getSnapshot().failure).toBeNull();
  });

  it('gives up on a restart that never settles and tries again', async () => {
    const { sfu } = await onSfu();
    sfu().restartResult = () => new Promise<void>(() => undefined);

    sfu().fail();
    await flush();
    expect(sfu().restarts).toBe(1);

    await vi.advanceTimersByTimeAsync(SFU_RESTART_WATCHDOG_MS + PULL_RETRY_MS[0]!);
    expect(sfu().restarts).toBe(2);
  });

  it('still uses a restart that succeeds after the watchdog gave up on it', async () => {
    const { engine, sfu } = await onSfu();
    let finish: () => void = () => undefined;
    sfu().restartResult = () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      });

    sfu().fail();
    await flush();
    await vi.advanceTimersByTimeAsync(SFU_RESTART_WATCHDOG_MS);
    const pulls = sfu().pullCalls.length;
    finish();
    await flush();

    expect(sfu().pullCalls.length).toBe(pulls + 1);
    expect(engine.getSnapshot().failure).toBeNull();
    await vi.advanceTimersByTimeAsync(SFU_SLOW_RESTART_MS);
    expect(sfu().restarts).toBe(1);
  });

  it('retries when a restart reconnects and then fails to republish', async () => {
    const { sfu } = await onSfu();
    sfu().restartResult = () => {
      sfu().options.onStatus('connecting');
      return Promise.reject(new Error('republish failed'));
    };

    sfu().fail();
    await flush();
    expect(sfu().restarts).toBe(1);

    sfu().restartResult = () => Promise.resolve();
    await vi.advanceTimersByTimeAsync(500);

    expect(sfu().restarts).toBe(2);
  });

  it('pulls again after a successful restart and clears the failure', async () => {
    const { engine, sfu } = await onSfu();
    sfu().restartResult = () => Promise.resolve();
    const pulls = sfu().pullCalls.length;

    sfu().fail();
    await flush();

    expect(sfu().restarts).toBe(1);
    expect(sfu().pullCalls.length).toBe(pulls + 1);
    expect(engine.getSnapshot().failure).toBeNull();
    expect(sfu().closed).toBe(false);
  });

  it('reports sfu-failed when the session fails and restart is not available', async () => {
    const { engine, sfu } = await onSfu();
    sfu().fail();
    await flush();
    expect(engine.getSnapshot().failure).toBeNull();

    engine.resume('online');
    await flush();

    expect(sfu().restarts).toBe(2);
    expect(engine.getSnapshot().failure).toBe('sfu-failed');
  });

  it('forces a restart on online and on resync once the backoff is used up', async () => {
    const { sfu, engine } = await onSfu();
    sfu().fail();
    await flush();
    for (const delay of [500, 1_000, 2_000, 4_000, 8_000]) {
      await vi.advanceTimersByTimeAsync(delay);
    }
    expect(sfu().restarts).toBe(6);

    engine.resume('resync');
    await flush();
    expect(sfu().restarts).toBe(7);

    engine.resume('online');
    await flush();
    expect(sfu().restarts).toBe(8);
  });

  it('keeps media running on resync and only re-plans', async () => {
    const context = await begin();
    context.engine.applyState(sfu3);
    context.sfus[0]!.coverageFull = true;
    await flush();

    context.engine.resume('resync');
    await flush();

    expect(context.sfu().closed).toBe(false);
    expect(context.sfu().restarts).toBe(0);
    expect(context.sfu().pullCalls).toHaveLength(2);
  });

  it('recovers an unhealthy direct link on resume', async () => {
    const { engine, direct } = await onDirect();
    engine.resume('resync');
    engine.resume('online');
    expect(direct().peer.recoveries).toEqual(['resync', 'online']);
    expect(direct().closed).toBe(false);
  });
});

describe('group media engine media', () => {
  it('reuses the handed-over 1:1 media without asking for the camera again', async () => {
    const mic = fakeTrack('audio');
    const cam = fakeTrack('video');
    const handedStream = stream(mic, cam);
    const remote = stream(fakeTrack('audio'), fakeTrack('video'));
    const peerSession = new FakePeer(peerOptions());
    const release = vi.fn();
    const handover: HandedOverCall = { ...handedCall(peerSession), media: { stream: handedStream, cameraFailed: false }, remoteStream: remote, release };
    const { engine, deps, sfu, crypto } = await begin({}, handover);

    expect(deps.acquireMedia).not.toHaveBeenCalled();
    expect(handedStream.getTracks()).toEqual([]);
    expect(engine.getSnapshot().localStream?.getTracks()).toEqual([mic, cam]);

    engine.applyState(sfu3);
    await flush();
    sfu().connect();
    await flush();
    expect(engine.getSnapshot().remotes.find((entry) => entry.userId === 'bob')?.audio).toBe(remote);
    expect(release).not.toHaveBeenCalled();

    crypto.emit({ type: 'first-frame', senderId: 'bob', kind: 'audio' });

    expect(engine.getSnapshot().route).toBe('sfu');
    expect(release).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(DIRECT_LINGER_MS);
    expect(release).toHaveBeenCalledTimes(1);
    expect(mic.readyState).toBe('live');
  });

  it('keeps the call with audio when the camera is denied', async () => {
    const { engine } = await begin({ acquireMedia: () => Promise.resolve({ stream: stream(fakeTrack('audio')), cameraFailed: true }) });
    expect(engine.getSnapshot()).toMatchObject({ cameraOn: false, failure: null });
  });

  it('reports a denied microphone', async () => {
    const { engine } = await begin({ acquireMedia: () => Promise.reject(new DOMException('denied', 'NotAllowedError')) });
    expect(engine.getSnapshot()).toMatchObject({ localStream: null, failure: 'media-denied' });
  });

  it('mutes the microphone locally and on the direct link', async () => {
    const { engine, direct } = await onDirect();
    engine.setMuted(true);

    expect(engine.getSnapshot().localStream?.getAudioTracks()[0]?.enabled).toBe(false);
    expect(direct().peer.muted).toBe(true);
    expect(engine.mediaState()).toEqual({ muted: true, camera: true, screen: false });
  });

  it('marks who is speaking from the local and remote audio', async () => {
    const { engine, monitors } = await onSfu();
    const local = engine.getSnapshot().localStream!;
    const bobAudio = engine.getSnapshot().remotes.find((remote) => remote.userId === 'bob')!.audio!;

    monitors.get(local.id)!(true);
    monitors.get(bobAudio.id)!(true);

    expect(engine.getSnapshot().selfSpeaking).toBe(true);
    expect(engine.getSnapshot().remotes.find((remote) => remote.userId === 'bob')?.speaking).toBe(true);
  });

  it('flags a remote whose frames have not decrypted for 3 s, asks for the keys again and clears it once failures stop', async () => {
    const { engine, crypto, emitted } = await onSfu();
    const bob = () => engine.getSnapshot().remotes.find((remote) => remote.userId === 'bob')!;
    for (let second = 0; second < 3; second += 1) {
      crypto.emit({ type: 'decrypt-failed', senderId: 'bob', count: 10 });
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(bob().decrypting).toBe(true);
    expect(emitted('group-call:sync')).toEqual([]);
    crypto.emit({ type: 'decrypt-failed', senderId: 'bob', count: 10 });
    expect(bob().decrypting).toBe(false);
    expect(emitted('group-call:sync')).toEqual([{ device: 'tab-1' }]);

    await vi.advanceTimersByTimeAsync(3_000);
    expect(bob().decrypting).toBe(true);
  });

  it('asks the server to replay the keys at most once every 5 s while frames keep failing', async () => {
    const { crypto, emitted } = await onSfu();
    const failFor = async (ms: number) => {
      for (let elapsed = 0; elapsed < ms; elapsed += 500) {
        crypto.emit({ type: 'decrypt-failed', senderId: 'bob', count: 5 });
        crypto.emit({ type: 'decrypt-failed', senderId: 'carol', count: 5 });
        await vi.advanceTimersByTimeAsync(500);
      }
    };

    await failFor(3_500);
    expect(emitted('group-call:sync')).toHaveLength(1);
    await failFor(KEY_SYNC_INTERVAL_MS - 1_000);
    expect(emitted('group-call:sync')).toHaveLength(1);
    await failFor(1_000);
    expect(emitted('group-call:sync')).toHaveLength(2);
  });

  it('takes a new microphone when the current one ends and swaps it on every route', async () => {
    const mic = fakeTrack('audio');
    const fresh = fakeTrack('audio');
    const { engine, sfu, deps } = await onSfu(sfu3, {
      acquireMedia: () => Promise.resolve({ stream: stream(mic, fakeTrack('video')), cameraFailed: false }),
      acquireMicrophone: vi.fn(() => Promise.resolve<MediaStreamTrack | null>(fresh)),
    });
    engine.setMuted(true);
    const replaced = vi.spyOn(sfu(), 'replaceTrack');

    mic.end();
    await flush();

    expect(deps.acquireMicrophone).toHaveBeenCalledTimes(1);
    expect(engine.getSnapshot().localStream?.getAudioTracks()).toEqual([fresh]);
    expect(fresh.enabled).toBe(false);
    expect(replaced).toHaveBeenCalledWith('audio', fresh);
  });

  it('takes a dead microphone again only once when the device list also reports it', async () => {
    const mic = fakeTrack('audio');
    const fresh = fakeTrack('audio');
    const { engine, deps } = await onSfu(sfu3, {
      acquireMedia: () => Promise.resolve({ stream: stream(mic, fakeTrack('video')), cameraFailed: false }),
      acquireMicrophone: vi.fn(() => Promise.resolve<MediaStreamTrack | null>(fresh)),
    });

    mic.end();
    await engine.switchMicrophone();
    await flush();

    expect(deps.acquireMicrophone).toHaveBeenCalledTimes(1);
    expect(engine.getSnapshot().localStream?.getAudioTracks()).toEqual([fresh]);

    await engine.switchMicrophone();

    expect(deps.acquireMicrophone).toHaveBeenCalledTimes(2);
  });

  it('turns the camera off when it ends and cannot be taken again', async () => {
    const cam = fakeTrack('video');
    const { engine, sfu } = await onSfu(sfu3, {
      acquireMedia: () => Promise.resolve({ stream: stream(fakeTrack('audio'), cam), cameraFailed: false }),
      acquireCamera: vi.fn(() => Promise.resolve<MediaStreamTrack | null>(null)),
    });

    cam.end();
    await flush();

    expect(engine.mediaState().camera).toBe(false);
    expect(sfu().unpublished).toEqual(['camera']);
  });

  it('tries once more before turning off a camera that ended while the device was still being released', async () => {
    const cam = fakeTrack('video');
    const next = fakeTrack('video');
    const cameras: Array<MediaStreamTrack | null> = [null, next];
    const acquireCamera = vi.fn(() => Promise.resolve(cameras.shift() ?? null));
    const { engine, sfu } = await onSfu(sfu3, {
      acquireMedia: () => Promise.resolve({ stream: stream(fakeTrack('audio'), cam), cameraFailed: false }),
      acquireCamera,
    });

    cam.end();
    await flush();

    expect(acquireCamera).toHaveBeenCalledTimes(2);
    expect(engine.mediaState().camera).toBe(true);
    expect(engine.getSnapshot().localStream?.getVideoTracks()).toEqual([next]);
    expect(sfu().unpublished).toEqual([]);
  });
});

describe('group media engine stats', () => {
  it('never lets hidden-page stats lower layers', async () => {
    const { sfu, view } = await onSfu();
    view.hidden = true;
    sfu().stats = lossyReport;

    await vi.advanceTimersByTimeAsync(STATS_INTERVAL_MS * 4);

    expect(sfu().layerCalls).toEqual([]);
    expect(sfu().encodings).toEqual([]);
  });

  it('moves camera pulls to low and drops the high layer on a lossy visible link', async () => {
    const { engine, sfu } = await onSfu();
    sfu().stats = lossyReport;

    await vi.advanceTimersByTimeAsync(STATS_INTERVAL_MS * 4);

    expect(sfu().layerCalls.at(-1)!.every((change) => change.layer === 'low')).toBe(true);
    expect(sfu().encodings.at(-1)!.find((encoding) => encoding.rid === 'h')!.active).toBe(false);
    expect(engine.getSnapshot()).toMatchObject({ unstable: true, quality: 1 });
  });

  it('reports the relay of the direct link only', async () => {
    const { engine, direct } = await onDirect();
    direct().peer.statsReport = new Map<string, Record<string, unknown>>([
      ['t', { type: 'transport', selectedCandidatePairId: 'pair' }],
      ['pair', { id: 'pair', type: 'candidate-pair', localCandidateId: 'local', remoteCandidateId: 'remote' }],
      ['local', { candidateType: 'relay' }],
      ['remote', { candidateType: 'host' }],
    ]);

    await vi.advanceTimersByTimeAsync(STATS_INTERVAL_MS);
    expect(engine.relayed()).toBe(true);

    const sfuOnly = await onSfu();
    expect(sfuOnly.engine.relayed()).toBeNull();
  });
});

describe('group media engine direct relay', () => {
  const ICE = {
    callId: CALL_ID,
    iceServers: [{ urls: 'turn:t.example:3478', username: 'u', credential: 'c' }],
    expiresAt: '2999-01-01T00:00:00.000Z',
    degrade: 'none' as const,
  };

  function relayReport(local: 'host' | 'relay'): Map<string, Record<string, unknown>> {
    return new Map<string, Record<string, unknown>>([
      ['t', { type: 'transport', selectedCandidatePairId: 'pair' }],
      ['pair', { id: 'pair', type: 'candidate-pair', localCandidateId: 'local', remoteCandidateId: 'remote' }],
      ['local', { candidateType: local }],
      ['remote', { candidateType: 'host' }],
    ]);
  }

  it('asks the server again on every ice refresh so revoked credentials are never reused', async () => {
    const requestIceServers = vi.fn(() => Promise.resolve(ICE));
    const { engine, direct } = await begin({ io: { emit: () => undefined, requestIceServers } });
    engine.applyState(direct2);
    await flush();

    const first = await direct().options.requestIceServers();
    await direct().options.requestIceServers();

    expect(requestIceServers).toHaveBeenCalledTimes(2);
    expect(first).toEqual({ iceServers: [{ urls: ['turn:t.example:3478'], username: 'u', credential: 'c' }], degrade: null });
  });

  it('reports no route while the direct link is unhealthy or a route change is unconfirmed', async () => {
    const { engine, direct } = await onDirect();
    direct().peer.statsReport = relayReport('host');
    await vi.advanceTimersByTimeAsync(STATS_INTERVAL_MS);
    expect(engine.relayed()).toBe(false);

    direct().peer.iceHealthy = false;
    expect(engine.relayed()).toBeNull();

    direct().peer.iceHealthy = true;
    direct().peer.statsReport = relayReport('relay');
    await vi.advanceTimersByTimeAsync(STATS_INTERVAL_MS);
    expect(engine.relayed()).toBeNull();

    await vi.advanceTimersByTimeAsync(STATS_INTERVAL_MS);
    expect(engine.relayed()).toBe(true);
  });

});

describe('group media engine handover bridge', () => {
  async function bridged() {
    const handedPeer = new FakePeer(peerOptions());
    const handed = { ...handedCall(handedPeer), media: { stream: stream(fakeTrack('audio'), fakeTrack('video')), cameraFailed: false }, remoteStream: stream(fakeTrack('audio')) };
    const context = await begin({}, handed);
    await flush();
    return { ...context, handed, handedPeer };
  }

  it('opens a fresh direct link at once, sends local changes through the handed session and releases it once the link connects', async () => {
    const { engine, directs, direct, handed, handedPeer } = await bridged();
    expect(directs).toHaveLength(1);
    expect(direct().started).toBe(true);
    engine.applyState(direct2);
    await flush();
    expect(engine.getSnapshot().route).toBe('direct');

    expect(await engine.setCamera(false)).toBe(true);
    expect(handedPeer.videoTrack).toBeNull();
    expect(handed.release).not.toHaveBeenCalled();

    direct().connect();
    await flush();

    expect(handed.release).toHaveBeenCalledTimes(1);
    expect(direct().peer.videoTrack).toBeNull();
    expect(direct().peer.muted).toBe(false);
    expect(directs).toHaveLength(1);
    expect(engine.getSnapshot().route).toBe('direct');
  });

  it('delivers the peer signals to the fresh link', async () => {
    const { engine, direct } = await bridged();
    engine.receiveSignal('bob', 'hello-1');
    expect(direct().received).toEqual(['hello-1']);
  });

  it('carries the remote share across the bridge and learns when the handed session dies', async () => {
    const handedPeer = new FakePeer(peerOptions());
    const remoteScreen = stream(fakeTrack('video'), fakeTrack('audio'));
    const handed = { ...handedCall(handedPeer), remoteScreen, remoteScreenInfo: { surface: 'browser' as const, label: 'Docs', audio: true, movie: false, paused: true } };
    const { engine, direct } = await begin({}, handed);
    await flush();
    engine.applyState(stateOf('direct', 2, {}, { bob: { screen: true } }));
    await flush();
    const bob = () => engine.getSnapshot().remotes.find((remote) => remote.userId === 'bob')!;

    expect(bob()).toMatchObject({ screen: remoteScreen, screenPaused: true, screenSurface: 'browser', screenLabel: 'Docs' });
    expect(bob().screenAudio?.getAudioTracks()).toEqual(remoteScreen.getAudioTracks());

    handed.events()!.onControl({ t: 'screen', on: true, surface: 'window' });
    expect(bob()).toMatchObject({ screenPaused: false, screenSurface: 'window' });

    handed.events()!.onFatal('gone');
    await flush();
    expect(handed.release).toHaveBeenCalledTimes(1);
    expect(bob().screen).toBeNull();

    direct().connect();
    await flush();
    expect(engine.getSnapshot().route).toBe('direct');
  });

  it('sends the screen again on the fresh link once it learns the peer can receive a screen', async () => {
    const handedPeer = new FakePeer(peerOptions());
    const video = fakeTrack('video');
    const handed = { ...handedCall(handedPeer), media: { stream: stream(fakeTrack('audio'), fakeTrack('video')), cameraFailed: false } };
    const { engine, direct } = await begin({ acquireScreen: () => Promise.resolve(stream(video)) }, handed);
    await flush();
    engine.applyState(direct2);
    await flush();
    expect(await engine.setScreen(true)).toBe('sharing');
    expect(handedPeer.screenTracks.at(-1)).toEqual({ video, audio: null });

    direct().peer.shareable = false;
    direct().peer.screenResult = false;
    direct().connect();
    await flush();
    expect(handed.release).toHaveBeenCalledTimes(1);
    const refused = direct().peer.screenTracks.length;

    direct().peer.shareable = true;
    direct().peer.screenResult = true;
    direct().options.onControl({ t: 'caps', screen: true });
    await flush();

    expect(direct().peer.screenTracks.length).toBe(refused + 1);
    expect(direct().peer.screenTracks.at(-1)).toEqual({ video, audio: null });
    expect(engine.getSnapshot().screenSharing).toBe(true);
  });

  it('gives the handed session up after five failed fresh links so the normal recovery takes over', async () => {
    const { engine, directs, handed } = await bridged();
    engine.applyState(direct2);
    await flush();
    for (let attempt = 0; attempt < MAX_RELINK_ATTEMPTS; attempt += 1) {
      directs.at(-1)!.fail();
      await flush();
      await vi.advanceTimersByTimeAsync(PULL_RETRY_MS.at(-1)!);
    }
    expect(directs).toHaveLength(MAX_RELINK_ATTEMPTS + 1);
    expect(handed.release).not.toHaveBeenCalled();

    directs.at(-1)!.fail();
    await flush();

    expect(handed.release).toHaveBeenCalledTimes(1);
    expect(directs.at(-1)!.closed).toBe(true);
  });

  it('retries the fresh link while the handed session still carries the call', async () => {
    const { engine, directs, direct, handed } = await bridged();
    engine.applyState(direct2);
    direct().fail();
    await flush();

    expect(handed.release).not.toHaveBeenCalled();
    expect(engine.getSnapshot().route).toBe('direct');
    await vi.advanceTimersByTimeAsync(PULL_RETRY_MS[0]!);
    expect(directs).toHaveLength(2);
    expect(directs[0]!.closed).toBe(true);

    directs[1]!.connect();
    await flush();
    expect(handed.release).toHaveBeenCalledTimes(1);
  });
});

describe('group media engine screen parity', () => {
  it('sends the screen audio and its share info on the direct link like a 1:1 call', async () => {
    const video = fakeTrack('video');
    const audio = fakeTrack('audio');
    const { engine, direct } = await onDirect({ acquireScreen: () => Promise.resolve(stream(video, audio)) });

    expect(await engine.setScreen(true)).toBe('sharing');
    expect(direct().peer.screenTracks).toEqual([{ video, audio }]);
    expect(direct().peer.screenInfos.at(-1)).toEqual({ surface: 'unknown', label: null, audio: true, movie: false, paused: false });

    video.setMuted(true);
    expect(engine.getSnapshot().screenPaused).toBe(true);
    expect(direct().peer.screenInfos.at(-1)).toMatchObject({ paused: true });
  });

  it('exposes the remote share state of the direct link only while that participant shares', async () => {
    const { engine, direct } = await onDirect();
    const bob = () => engine.getSnapshot().remotes.find((remote) => remote.userId === 'bob')!;
    direct().options.onRemoteScreen(stream(fakeTrack('video')));
    direct().options.onControl({ t: 'screen', on: true, surface: 'monitor', paused: true, movie: true });
    expect(bob()).toMatchObject({ screenPaused: false, screenMovie: false, screenSurface: null });

    engine.applyState(stateOf('direct', 2, {}, { bob: { screen: true } }));
    expect(bob()).toMatchObject({ screenPaused: true, screenSurface: 'monitor', screenMovie: true, screenLabel: null });

    direct().options.onControl({ t: 'screen', on: false });
    expect(bob()).toMatchObject({ screenPaused: false, screenSurface: null });
  });

  it('publishes the screen audio on the sfu and keeps sharing video when the server refuses it', async () => {
    const sharedScreen = () => Promise.resolve<MediaStream | null>(stream(fakeTrack('video'), fakeTrack('audio')));
    const accepted = await onSfu(sfu3, { acquireScreen: sharedScreen });
    expect(await accepted.engine.setScreen(true)).toBe('sharing');
    expect(accepted.sfu().published).toEqual(['audio', 'camera', 'screen', 'screenAudio']);

    const refused = await onSfu(sfu3, { acquireScreen: sharedScreen });
    refused.sfu().rejected.add('screenAudio');
    expect(await refused.engine.setScreen(true)).toBe('sharing');
    expect(refused.engine.getSnapshot().screenSharing).toBe(true);
    expect(refused.sfu().published).toEqual(['audio', 'camera', 'screen']);

    const publish = vi.spyOn(refused.sfu(), 'publish');
    await refused.engine.setCamera(false);
    await refused.engine.setCamera(true);
    expect(publish.mock.calls.map(([kind]) => kind)).toEqual(['camera']);
  });

  it('pulls and exposes the screen audio of the sharer', async () => {
    const sharing = stateOf('sfu', 3, {}, { carol: { screen: true } });
    sharing.participants = sharing.participants.map((participant) => (participant.userId === 'carol' ? { ...participant, sources: { screen: 's1', screenAudio: 'sa1' } } : participant));
    const { engine, sfu } = await onSfu(sharing);

    expect(sfu().pullCalls[0]).toContainEqual({ userId: 'carol', kind: 'screenAudio', source: 'sa1' });
    expect(engine.getSnapshot().remotes.find((remote) => remote.userId === 'carol')?.screenAudio?.getAudioTracks()).toHaveLength(1);
    expect(engine.getSnapshot().remotes.find((remote) => remote.userId === 'bob')?.screenAudio).toBeNull();
  });

  it('switches the shared source in place and keeps the share when the picker is cancelled', async () => {
    const first = stream(fakeTrack('video'));
    const nextVideo = fakeTrack('video');
    const nextAudio = fakeTrack('audio');
    const acquireScreen = vi.fn<GroupMediaEngineDeps['acquireScreen']>().mockResolvedValueOnce(first).mockResolvedValueOnce(stream(nextVideo, nextAudio)).mockResolvedValueOnce(null);
    const { engine, direct, deps } = await onDirect({ acquireScreen });
    await engine.setScreen(true);

    expect(await engine.changeScreenSource()).toBe('sharing');
    expect(direct().peer.screenTracks.at(-1)).toEqual({ video: nextVideo, audio: nextAudio });
    expect(deps.stopMedia).toHaveBeenCalledWith(first);
    expect(engine.getSnapshot().screenStream?.getVideoTracks()).toEqual([nextVideo]);

    expect(await engine.changeScreenSource()).toBe('cancelled');
    expect(engine.getSnapshot().screenSharing).toBe(true);
  });
});

describe('group media engine stop', () => {
  function handoverWith(release: () => void): HandedOverCall {
    return { ...handedCall(null), kind: 'voice', release };
  }

  it('releases the hand-over when stopped before the frame crypto is ready', async () => {
    let resolveCrypto: (crypto: FrameCrypto) => void = () => undefined;
    const release = vi.fn();
    const context = build({ createFrameCrypto: () => new Promise<FrameCrypto>((resolve) => (resolveCrypto = resolve)) });
    const starting = context.engine.start({ callId: CALL_ID, selfId: SELF, kind: 'voice', handover: handoverWith(release) });

    context.engine.stop();
    resolveCrypto(context.crypto);
    await starting;

    expect(release).toHaveBeenCalledTimes(1);
    expect(context.crypto.disposed).toBe(true);
  });

  it('releases the hand-over when the frame crypto cannot be created', async () => {
    const release = vi.fn();
    const context = build({ createFrameCrypto: () => Promise.reject(new Error('worker blocked')) });

    await expect(context.engine.start({ callId: CALL_ID, selfId: SELF, kind: 'voice', handover: handoverWith(release) })).rejects.toThrow('worker blocked');

    expect(release).toHaveBeenCalledTimes(1);
  });

  it('closes links, disposes crypto, stops its media and resets the snapshot', async () => {
    const { engine, sfu, crypto, deps } = await onSfu();
    const local = engine.getSnapshot().localStream;
    const listener = vi.fn();
    engine.subscribe(listener);

    engine.stop();

    expect(sfu().closed).toBe(true);
    expect(crypto.disposed).toBe(true);
    expect(deps.stopMedia).toHaveBeenCalledWith(local);
    expect(engine.getSnapshot()).toMatchObject({ localStream: null, route: null, remotes: [] });
    expect(listener).toHaveBeenCalled();
  });

  it('releases the hand-over on stop', async () => {
    const release = vi.fn();
    const { engine } = await begin({}, handoverWith(release));
    engine.stop();
    expect(release).toHaveBeenCalledTimes(1);
  });
});
