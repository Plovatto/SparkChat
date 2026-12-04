import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSfuApi } from '../api/sfu-api';
import { FALLBACK_STUN, HEARTBEAT_INTERVAL_MS, type PeerSessionFactoryOptions } from '../lib/call-controller';
import { STATS_INTERVAL_MS } from '../lib/call-stats';
import { FakeSocket } from '../../../test/fake-call-socket';
import { FakeMediaStream, fakeStream, fakeTrack } from '../../../test/fake-media';
import { FakePeer } from '../../../test/fake-peer-session';
import { FakeSfuConnection } from '../../../test/fake-rtc';
import { FAKE_ICE_SERVERS, FakeGroupServer } from '../../../test/fake-group-server';
import { FakeTabs } from '../../../test/fake-tab-ownership';
import { makeParty, type TestParty } from '../../../test/test-party';
import { DirectLink } from './direct-link';
import { createFrameCrypto } from './frame-crypto';
import { FrameKeyRing, KEY_RETAIN_MS } from './frame-key-ring';
import { createFrameTransformer, handleWorkerMessage, type EncodedFrameLike, type FrameCryptoEvent, type FrameTransformOptions, type FrameWorkerMessage } from './frame-transform';
import { KEY_ACTIVATE_DELAY_MS } from './group-keys';
import { createGroupMediaEngine, groupCallSupport, GroupCallController } from './index';
import { SfuSession } from './sfu-session';
import { DIRECT_LINGER_MS } from './topology-switch';

const NAMES = ['alice', 'bob', 'carol'] as const;
const ROOM = 'room-1';
const RELAYED_PAIR = new Map<string, Record<string, unknown>>([
  ['t', { type: 'transport', selectedCandidatePairId: 'pair' }],
  ['pair', { id: 'pair', type: 'candidate-pair', localCandidateId: 'local', remoteCandidateId: 'remote' }],
  ['local', { candidateType: 'host' }],
  ['remote', { candidateType: 'host' }],
]);
const SENDER_CODECS: RTCRtpCodec[] = [
  { mimeType: 'video/VP8', clockRate: 90_000 },
  { mimeType: 'audio/opus', clockRate: 48_000, channels: 2 },
];

class FakeFrameWorker {
  readonly ring = new FrameKeyRing<CryptoKey>(() => Date.now());
  onmessage: ((event: MessageEvent<FrameCryptoEvent>) => void) | null = null;
  terminated = false;

  postMessage(message: FrameWorkerMessage): void {
    void handleWorkerMessage(this.ring, message);
  }

  terminate(): void {
    this.terminated = true;
  }

  report(event: FrameCryptoEvent): void {
    this.onmessage?.(new MessageEvent('message', { data: event }));
  }
}

class FakeScriptTransform {
  private readonly writer: WritableStreamDefaultWriter<EncodedFrameLike>;
  private readonly reader: ReadableStreamDefaultReader<EncodedFrameLike>;
  private pending: Promise<ReadableStreamReadResult<EncodedFrameLike>> | null = null;

  constructor(
    worker: FakeFrameWorker,
    readonly options: FrameTransformOptions,
  ) {
    const transformer = createFrameTransformer(worker.ring, options, (event) => worker.report(event));
    this.writer = transformer.writable.getWriter();
    this.reader = transformer.readable.getReader();
  }

  async process(data: ArrayBuffer): Promise<ArrayBuffer | null> {
    this.pending ??= this.reader.read();
    await this.writer.write({ data, type: 'delta' });
    const outcome = await Promise.race([this.pending, Promise.resolve(null)]);
    if (!outcome) {
      return null;
    }
    this.pending = null;
    return outcome.value?.data ?? null;
  }
}

class ConnectedSfuConnection extends FakeSfuConnection {
  override setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {
    const applied = super.setRemoteDescription(description);
    if (description.type === 'answer' && this.connectionState === 'new') {
      queueMicrotask(() => this.setConnectionState('connected'));
    }
    return applied;
  }
}

class ConnectedPeer extends FakePeer {
  override start(): void {
    super.start();
    queueMicrotask(() => {
      if (this.options.role === 'caller') {
        this.options.sendSignal('offer', { description: { type: 'offer', sdp: 'v=0' } });
      }
      this.options.onConnection('connected');
    });
  }
}

interface Trace {
  connections: FakeSfuConnection[];
  peers: ConnectedPeer[];
  workers: FakeFrameWorker[];
  mediaRequests: number;
  cryptoRequests: number;
}

interface Client extends Trace {
  userId: string;
  socket: FakeSocket;
  tabs: FakeTabs;
  controller: GroupCallController;
  openGate: () => void;
}

let parties: Record<string, TestParty>;
let server: FakeGroupServer;
let clients: Client[];

function createClient(userId: string, options: { held?: boolean } = {}): Client {
  const socket = new FakeSocket();
  const tabs = new FakeTabs();
  const device = `device-${userId}`;
  let openGate: () => void = () => undefined;
  const gate = options.held
    ? new Promise<void>((resolve) => {
        openGate = resolve;
      })
    : Promise.resolve();
  const trace: Trace = { connections: [], peers: [], workers: [], mediaRequests: 0, cryptoRequests: 0 };
  const { identity } = parties[userId]!;
  const engineDeps = {
    getIdentity: () => identity,
    getAuth: () => ({ userId, sessionToken: 'token' }),
    tabDevice: () => device,
    resolvePeer: (peerId: string) => Promise.resolve({ peer: parties[peerId]!.pinned }),
    createFrameCrypto: async () => {
      trace.cryptoRequests += 1;
      await gate;
      return createFrameCrypto({
        createWorker: () => {
          const worker = new FakeFrameWorker();
          trace.workers.push(worker);
          return Promise.resolve(worker as unknown as Worker);
        },
        createTransform: (_worker, transformOptions) => {
          const worker = trace.workers.at(-1);
          if (!worker) {
            throw new Error('no worker for the transform');
          }
          return new FakeScriptTransform(worker, transformOptions);
        },
      });
    },
    acquireMedia: (kind: string) => {
      trace.mediaRequests += 1;
      return Promise.resolve({ stream: fakeStream(fakeTrack('audio'), ...(kind === 'video' ? [fakeTrack('video')] : [])), cameraFailed: false });
    },
    acquireCamera: () => Promise.resolve(fakeTrack('video')),
    acquireMicrophone: () => Promise.resolve(fakeTrack('audio')),
    acquireScreen: () => Promise.resolve(fakeStream(fakeTrack('video'))),
    applyShareConstraints: () => Promise.resolve(),
    stopMedia: (stream: MediaStream | null) => stream?.getTracks().forEach((track) => track.stop()),
    createSfuSession: (sessionOptions: ConstructorParameters<typeof SfuSession>[0]) =>
      new SfuSession({
        ...sessionOptions,
        codecCapabilities: () => [],
        createConnection: (config) => {
          const connection = new ConnectedSfuConnection({ ...config });
          trace.connections.push(connection);
          return connection as unknown as RTCPeerConnection;
        },
      }),
    createDirectLink: (linkOptions: ConstructorParameters<typeof DirectLink>[0]) => new DirectLink(linkOptions),
    createPeerSession: (peerOptions: PeerSessionFactoryOptions) => {
      const peer = new ConnectedPeer(peerOptions);
      trace.peers.push(peer);
      return peer;
    },
    createSfuApi: (callId: string) => createSfuApi({ auth: { userId, sessionToken: 'token' }, callId, device, post: server.sfuPost(userId) }),
    monitorSpeaking: () => () => undefined,
    isMobile: () => false,
    isPageHidden: () => false,
    now: () => Date.now(),
  };
  const controller = new GroupCallController({
    socket,
    getIdentity: engineDeps.getIdentity,
    tabs,
    tabDevice: engineDeps.tabDevice,
    support: () => groupCallSupport({ peerConnection: true, scriptTransform: true, worker: true, senderCodecs: () => SENDER_CODECS }),
    isOneToOneLive: () => false,
    resolvePeer: engineDeps.resolvePeer,
    handOver: () => null,
    createEngine: (io) => createGroupMediaEngine({ ...engineDeps, io }),
    onPageResume: () => () => undefined,
    acquireWakeLock: () => undefined,
    releaseWakeLock: () => undefined,
    now: () => Date.now(),
  });
  server.attach(userId, socket);
  socket.reconnect();
  socket.serverEmit('call:config', { enabled: true, relayAvailable: true, groups: true });
  const client: Client = Object.assign(trace, { userId, socket, tabs, controller, openGate });
  clients.push(client);
  return client;
}

function snapshot(client: Client) {
  return client.controller.getSnapshot();
}

function callIdOf(client: Client): string {
  const { callId } = snapshot(client);
  if (!callId) {
    throw new Error(`${client.userId} is not in a call`);
  }
  return callId;
}

function transformOf(client: Client, pick: (options: FrameTransformOptions) => boolean, side: 'sender' | 'receiver'): FakeScriptTransform | null {
  for (const transceiver of client.connections.at(-1)?.transceivers ?? []) {
    const transform: unknown = side === 'sender' ? transceiver.sender.transform : transceiver.receiver.transform;
    if (transform instanceof FakeScriptTransform && pick(transform.options)) {
      return transform;
    }
  }
  return null;
}

function sealer(client: Client): FakeScriptTransform | null {
  return transformOf(client, ({ mode, kind }) => mode === 'encrypt' && kind === 'audio', 'sender');
}

function opener(client: Client, senderId: string): FakeScriptTransform | null {
  return transformOf(client, (options) => options.mode === 'decrypt' && options.kind === 'audio' && options.senderId === senderId, 'receiver');
}

async function relay(seal: FakeScriptTransform | null, open: FakeScriptTransform | null, label: string): Promise<boolean> {
  if (!seal || !open) {
    return false;
  }
  const plain = new TextEncoder().encode(label);
  const sealed = await seal.process(plain.slice().buffer);
  const opened = sealed ? await open.process(sealed) : null;
  return opened !== null && new TextDecoder().decode(opened) === label;
}

function deliver(sender: Client, receiver: Client): Promise<boolean> {
  return relay(sealer(sender), opener(receiver, sender.userId), `${sender.userId} speaks`);
}

function allOrderedPairs(names: readonly string[]): string[][] {
  return names.flatMap((sender) => names.filter((receiver) => receiver !== sender).map((receiver) => [sender, receiver])).sort();
}

async function decryptedPairs(names: readonly string[]): Promise<string[][]> {
  const members = clients.filter((client) => names.includes(client.userId)).filter((client) => snapshot(client).phase === 'active');
  const pairs: string[][] = [];
  for (const sender of members) {
    for (const receiver of members) {
      if (sender !== receiver && (await deliver(sender, receiver))) {
        pairs.push([sender.userId, receiver.userId]);
      }
    }
  }
  return pairs.sort();
}

async function untilDecrypted(names: readonly string[]): Promise<void> {
  await vi.waitFor(async () => expect(await decryptedPairs(names)).toEqual(allOrderedPairs(names)), { timeout: 30_000, interval: 50 });
}

async function startCall(client: Client): Promise<void> {
  await client.controller.start({ roomId: ROOM, kind: 'video' });
  await vi.waitFor(() => expect(snapshot(client).phase).toBe('active'), { timeout: 10_000 });
}

async function joinCall(client: Client, starter: Client): Promise<void> {
  await client.controller.join(callIdOf(starter));
  await vi.waitFor(() => expect(snapshot(client).phase).toBe('active'), { timeout: 10_000 });
}

async function threeClients(): Promise<{ alice: Client; bob: Client; carol: Client }> {
  const [alice, bob, carol] = NAMES.map((name) => createClient(name)) as [Client, Client, Client];
  await startCall(alice);
  await joinCall(bob, alice);
  await vi.waitFor(() => expect([alice, bob].map((client) => snapshot(client).media.route)).toEqual(['direct', 'direct']), { timeout: 20_000 });
  await joinCall(carol, alice);
  await untilDecrypted(NAMES);
  return { alice, bob, carol };
}

beforeAll(async () => {
  parties = Object.fromEntries(await Promise.all(NAMES.map(async (name): Promise<[string, TestParty]> => [name, await makeParty(name)])));
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('MediaStream', FakeMediaStream);
  server = new FakeGroupServer();
  clients = [];
});

afterEach(() => {
  for (const client of clients) {
    client.socket.onEmit = null;
    client.controller.dispose();
  }
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('group call media end to end', () => {
  it('three clients exchange keys and decrypt each other through the fake sfu', async () => {
    const { alice, bob, carol } = await threeClients();

    expect(await decryptedPairs(NAMES)).toEqual(allOrderedPairs(NAMES));
    await vi.waitFor(() => expect([alice, bob, carol].map((client) => snapshot(client).media.route)).toEqual(['sfu', 'sfu', 'sfu']), { timeout: 20_000 });
    expect(alice.socket.emitted('group-call:topology-ready')).toEqual([{ callId: callIdOf(alice), topology: 'sfu' }]);
    expect(server.publishedOffers).toHaveLength(6);
    expect(server.publishedOffers.some((offer) => offer.includes('ssrc-audio-level'))).toBe(false);
    expect(server.keyEmissions.every(({ epoch }) => epoch === server.epoch)).toBe(true);
    expect(snapshot(carol).media.remotes.map(({ userId, audio, camera }) => [userId, audio !== null, camera !== null])).toEqual([
      ['alice', true, true],
      ['bob', true, true],
    ]);
  });

  it('a client that missed the rotation cannot decrypt frames after its key expires', async () => {
    const { alice, bob, carol } = await threeClients();
    const staleOpener = opener(carol, 'alice');

    carol.controller.leave();
    await vi.waitFor(() => expect(server.epoch).toBe(4));
    await vi.advanceTimersByTimeAsync(KEY_ACTIVATE_DELAY_MS + KEY_RETAIN_MS);
    await vi.waitFor(async () => expect(await decryptedPairs(['alice', 'bob'])).toEqual(allOrderedPairs(['alice', 'bob'])), { timeout: 30_000, interval: 50 });

    expect(await relay(sealer(alice), staleOpener, 'alice after the rotation')).toBe(false);
    expect(server.keyEmissions.filter(({ epoch }) => epoch === 4).flatMap(({ to }) => to)).not.toContain('carol');
    expect(snapshot(bob).media.remotes.map(({ userId }) => userId)).toEqual(['alice']);
  });

  it('a reload resumes decryption from the keys sent again after the join', async () => {
    const { alice, bob, carol } = await threeClients();
    const before = bob;

    before.socket.onEmit = null;
    server.drop('bob');
    before.controller.dispose();
    const reloaded = createClient('bob');
    await reloaded.controller.join(callIdOf(alice));
    await vi.waitFor(() => expect(snapshot(reloaded).phase).toBe('active'), { timeout: 10_000 });
    await untilDecrypted(NAMES);

    expect(snapshot(carol).phase).toBe('active');
    expect(server.epoch).toBe(4);
  });

  it('a dropped connection resumes decryption from the keys the server replays', async () => {
    const { bob, carol } = await threeClients();

    server.drop('bob');
    expect(snapshot(bob).phase).toBe('reconnecting');
    carol.controller.leave();
    await vi.waitFor(() => expect(server.epoch).toBe(4));
    await vi.waitFor(() => expect(server.keyEmissions.some(({ from, epoch, to }) => from === 'alice' && epoch === 4 && to.includes('bob'))).toBe(true));

    bob.socket.reconnect();
    await vi.waitFor(() => expect(snapshot(bob).phase).toBe('active'), { timeout: 10_000 });
    await vi.advanceTimersByTimeAsync(KEY_ACTIVATE_DELAY_MS);
    await vi.waitFor(async () => expect(await decryptedPairs(['alice', 'bob'])).toEqual(allOrderedPairs(['alice', 'bob'])), { timeout: 30_000, interval: 50 });

    expect(bob.socket.emitted('group-call:sync')).toContainEqual({ device: 'device-bob' });
  });

  it('shares a screen through the sfu and the others pull it', async () => {
    const { alice, bob, carol } = await threeClients();

    await alice.controller.setScreen(true);

    expect(server.publishedBy('alice', 'screen')).toBe(true);
    await vi.waitFor(
      () => expect([bob, carol].map((client) => snapshot(client).media.remotes.find(({ userId }) => userId === 'alice')?.screen !== null)).toEqual([true, true]),
      { timeout: 20_000, interval: 50 },
    );
  });
});

describe('group call direct route end to end', () => {
  it('returns to a direct link once two remain, asking the controller for the ice servers', async () => {
    const { alice, bob, carol } = await threeClients();
    await vi.advanceTimersByTimeAsync(DIRECT_LINGER_MS);

    const asked = server.iceRequests.length;

    carol.controller.leave();
    await vi.waitFor(() => expect(server.epoch).toBe(4));
    server.tick();
    await vi.waitFor(() => expect(server.topology).toBe('direct'), { timeout: 30_000, interval: 50 });

    expect(new Set(server.iceRequests.slice(asked))).toEqual(new Set(['alice', 'bob']));
    expect(alice.socket.emitted('group-call:ice-servers').every((request) => request.callId === callIdOf(alice))).toBe(true);
    expect(alice.peers.at(-1)?.options.iceServers).toEqual([{ urls: [FAKE_ICE_SERVERS[0]!.urls], username: 'user', credential: 'secret' }]);
    expect([alice, bob].map((client) => snapshot(client).media.route)).toEqual(['direct', 'direct']);
    expect([alice, bob].every((client) => client.connections.at(-1)?.closed === true)).toBe(true);
    expect([alice, bob].flatMap((client) => client.peers.at(-1)?.received.map(({ type }) => type) ?? [])).toEqual(['offer']);
  });

  it('falls back to stun when the server rate limits the ice servers and keeps the call up', async () => {
    server.iceRateLimited = true;
    const [alice, bob] = [createClient('alice'), createClient('bob')] as [Client, Client];
    await startCall(alice);
    await joinCall(bob, alice);
    await vi.waitFor(() => expect([alice, bob].map((client) => snapshot(client).media.route)).toEqual(['direct', 'direct']), { timeout: 20_000 });

    expect(alice.peers[0]?.options.iceServers).toEqual([FALLBACK_STUN]);
    expect(bob.peers[0]?.options.iceServers).toEqual([FALLBACK_STUN]);
    expect([alice, bob].map((client) => snapshot(client).phase)).toEqual(['active', 'active']);
  });

  it('reports a direct route in the heartbeat and keeps its relay credentials for a later ice restart', async () => {
    const [alice, bob] = [createClient('alice'), createClient('bob')] as [Client, Client];
    await startCall(alice);
    await joinCall(bob, alice);
    await vi.waitFor(() => expect([alice, bob].map((client) => snapshot(client).media.route)).toEqual(['direct', 'direct']), { timeout: 20_000 });
    const peer = alice.peers.at(-1)!;

    peer.statsReport = RELAYED_PAIR;
    await vi.advanceTimersByTimeAsync(STATS_INTERVAL_MS * 2);
    expect(peer.dropped).toBe(0);
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);

    expect(server.heartbeats.filter((beat) => 'relayed' in beat).map((beat) => beat.relayed)).toEqual([false]);
    expect(server.relayRevocations).toContain('alice');
    expect(peer.dropped).toBe(0);
  });
});

describe('group call lifecycle end to end', () => {
  it('leaving while the engine is still starting releases everything although stop runs twice', async () => {
    const alice = createClient('alice', { held: true });

    const starting = alice.controller.start({ roomId: ROOM, kind: 'video' });
    await vi.waitFor(() => expect(alice.cryptoRequests).toBe(1));
    alice.controller.leave();
    alice.openGate();
    await starting;
    await vi.advanceTimersByTimeAsync(0);

    expect(snapshot(alice).phase).toBe('ended');
    expect(alice.socket.emitted('group-call:start')).toEqual([]);
    expect(alice.mediaRequests).toBe(0);
    expect(alice.workers.every((worker) => worker.terminated)).toBe(true);
    expect(alice.tabs.held).toBe(false);
  });

  it('announces the camera and microphone with the first state so the others can pull the camera before any heartbeat interval', async () => {
    const [alice, bob] = [createClient('alice'), createClient('bob')] as [Client, Client];
    await startCall(alice);
    await joinCall(bob, alice);

    await vi.waitFor(() =>
      expect(snapshot(alice).participants.map(({ userId, media }) => [userId, media])).toEqual([
        ['alice', { muted: false, camera: true, screen: false }],
        ['bob', { muted: false, camera: true, screen: false }],
      ]),
    );
  });
});
