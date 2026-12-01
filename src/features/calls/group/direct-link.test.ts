import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as CallCryptoModule from '@lib/e2ee/call-crypto';
import { newCallId, type EphemeralKeyPair, type PinnedPeer } from '@lib/e2ee/call-crypto';
import type { CurrentIdentity } from '@lib/e2ee/current-identity';
import { sealGroupHello } from '@lib/e2ee/group-call-crypto';
import { generateIdentity } from '@lib/e2ee/identity';
import { buildSigningProof } from '@lib/e2ee/signing';
import { FakePeer } from '../../../test/fake-peer-session';
import { FALLBACK_STUN } from '../lib/call-controller';
import type { ControlMessage, IceRefresh } from '../lib/peer-session';
import { DirectLink, type DirectLinkOptions } from './direct-link';
import type { LinkStatus } from './topology-switch';

const ephemerals = vi.hoisted(() => [] as EphemeralKeyPair[]);

vi.mock('@lib/e2ee/call-crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof CallCryptoModule>();
  return {
    ...actual,
    generateEphemeralKeyPair: async () => {
      const pair = await actual.generateEphemeralKeyPair();
      ephemerals.push(pair);
      return pair;
    },
  };
});

type Name = 'alice' | 'bob';

interface Party {
  identity: CurrentIdentity;
  pinned: PinnedPeer;
}

interface Side {
  link: DirectLink | null;
  started: boolean;
  peers: FakePeer[];
  statuses: LinkStatus[];
  controls: ControlMessage[];
  inbox: string[];
  streams: MediaStream[];
  screens: MediaStream[];
}

const ICE: IceRefresh = { iceServers: [{ urls: 'turn:t.example:3478', username: 'u', credential: 'c' }] };
const OFFER = { type: 'offer', sdp: 'v=0' };

let parties: Record<Name | 'carol', Party>;
let callId: string;
let sides: Record<Name, Side>;

async function makeParty(userId: string): Promise<Party> {
  const keys = await generateIdentity();
  const proof = await buildSigningProof(userId, keys.publicKey, keys.privateKey);
  return {
    identity: { userId, publicKey: keys.publicKey, privateKey: keys.privateKey },
    pinned: { publicKey: keys.publicKey, signingPublicKey: proof.signingPublicKey },
  };
}

function emptySide(): Side {
  return { link: null, started: false, peers: [], statuses: [], controls: [], inbox: [], streams: [], screens: [] };
}

function otherOf(name: Name): Name {
  return name === 'alice' ? 'bob' : 'alice';
}

function newLink(name: Name, overrides: Partial<DirectLinkOptions> = {}): DirectLink {
  const side = sides[name];
  const peerName = otherOf(name);
  const link = new DirectLink({
    callId,
    selfId: name,
    peerId: peerName,
    kind: 'video',
    mobile: false,
    identity: parties[name].identity,
    peer: parties[peerName].pinned,
    localStream: null,
    degrade: null,
    sendEnvelope: (envelope) => {
      const target = sides[peerName];
      if (target.started) {
        target.inbox.push(envelope);
        void target.link?.receive(envelope);
      }
    },
    requestIceServers: () => Promise.resolve(ICE),
    createPeerSession: (options) => {
      const peer = new FakePeer(options);
      side.peers.push(peer);
      return peer;
    },
    onStatus: (status) => side.statuses.push(status),
    onRemoteStream: (stream) => side.streams.push(stream),
    onRemoteScreen: (stream) => side.screens.push(stream),
    onControl: (message) => side.controls.push(message),
    ...overrides,
  });
  side.link = link;
  const start = link.start.bind(link);
  link.start = () => {
    side.started = true;
    return start();
  };
  return link;
}

async function flush(): Promise<void> {
  for (let index = 0; index < 20; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

async function pairedLinks(): Promise<{ a: DirectLink; b: DirectLink }> {
  const a = newLink('alice');
  const b = newLink('bob');
  await a.start();
  await b.start();
  await flush();
  return { a, b };
}

function peerOf(name: Name): FakePeer {
  const peer = sides[name].peers.at(-1);
  if (!peer) {
    throw new Error(`no peer for ${name}`);
  }
  return peer;
}

async function exchange(from: Name): Promise<void> {
  peerOf(from).options.sendSignal('offer', { description: OFFER });
  await flush();
}

beforeAll(async () => {
  const [alice, bob, carol] = await Promise.all([makeParty('alice'), makeParty('bob'), makeParty('carol')]);
  parties = { alice, bob, carol };
  callId = await newCallId();
});

beforeEach(() => {
  sides = { alice: emptySide(), bob: emptySide() };
  ephemerals.length = 0;
});

describe('direct link pairing', () => {
  it('pairs two links over relayed envelopes and creates started peers with opposite roles', async () => {
    const { a } = await pairedLinks();

    expect(sides.alice.peers).toHaveLength(1);
    expect(sides.bob.peers).toHaveLength(1);
    expect(peerOf('alice').options).toMatchObject({ role: 'caller', kind: 'video', iceServers: ICE.iceServers, degrade: null });
    expect(peerOf('bob').options.role).toBe('callee');
    expect(peerOf('alice').started).toBe(true);
    expect(a.session()).toBe(peerOf('alice'));

    await exchange('alice');
    await exchange('bob');

    expect(peerOf('bob').received).toEqual([{ type: 'offer', payload: expect.objectContaining({ description: OFFER }) }]);
    expect(peerOf('alice').received).toHaveLength(1);
  });

  it('pairs when the callee starts first', async () => {
    const a = newLink('alice');
    const b = newLink('bob');
    await b.start();
    await a.start();
    await flush();
    await exchange('alice');

    expect(sides.alice.peers).toHaveLength(1);
    expect(peerOf('bob').received).toHaveLength(1);
  });

  it('converges when the callee hears the caller before starting', async () => {
    const a = newLink('alice');
    const b = newLink('bob');
    sides.bob.started = true;
    await a.start();
    await b.start();
    await flush();
    await exchange('alice');

    expect(peerOf('bob').received).toHaveLength(1);
    expect(sides.alice.peers.slice(0, -1).every((peer) => peer.closed)).toBe(true);
    expect(sides.bob.peers.slice(0, -1).every((peer) => peer.closed)).toBe(true);
  });

  it('zeroes every ephemeral key once the pairing is derived', async () => {
    await pairedLinks();

    expect(ephemerals.length).toBeGreaterThan(0);
    expect(ephemerals.every((pair) => pair.privateKey.every((byte) => byte === 0))).toBe(true);
  });

  it('ignores duplicated and replayed envelopes', async () => {
    const { a, b } = await pairedLinks();
    await exchange('alice');
    const toBob = [...sides.bob.inbox];
    const toAlice = [...sides.alice.inbox];

    for (const envelope of toBob) {
      await b.receive(envelope);
    }
    for (const envelope of toAlice) {
      await a.receive(envelope);
    }
    await flush();

    expect(sides.bob.inbox).toEqual(toBob);
    expect(sides.alice.inbox).toEqual(toAlice);
    expect(sides.alice.peers).toHaveLength(1);
    expect(sides.bob.peers).toHaveLength(1);
    expect(peerOf('bob').closed).toBe(false);
    expect(peerOf('bob').received).toHaveLength(1);
    expect(sides.bob.statuses).not.toContain('failed');
  });

  it('rebuilds the pairing when the callee reloads and ignores the stale reply', async () => {
    const { a, b } = await pairedLinks();
    const first = peerOf('alice');
    const staleReply = sides.alice.inbox.at(-1)!;
    b.close();
    const reloaded = newLink('bob');
    await reloaded.start();
    await flush();

    await a.receive(staleReply);
    await flush();
    await exchange('alice');

    expect(sides.alice.peers).toHaveLength(2);
    expect(first.closed).toBe(true);
    expect(peerOf('alice').closed).toBe(false);
    expect(peerOf('bob').received).toHaveLength(1);
  });

  it('ignores a reply to an attempt it already replaced', async () => {
    const held: string[] = [];
    const a = newLink('alice');
    const b = newLink('bob', { sendEnvelope: (envelope) => held.push(envelope) });
    await b.start();
    await a.start();
    await flush();
    const reply = held.at(-1)!;
    sides.bob.started = false;
    await a.start();
    await a.receive(reply);
    await flush();

    expect(sides.alice.peers).toHaveLength(0);
  });

  it('drops envelopes from a hello signed by another key', async () => {
    const { a } = await pairedLinks();
    const before = sides.bob.inbox.length;
    const forged = await sealGroupHello({
      identity: { ...parties.carol.identity, userId: 'bob' },
      recipientPublicKey: parties.alice.pinned.publicKey,
      callId,
      to: 'alice',
      attempt: await newCallId(),
      reply: null,
      ek: new Uint8Array(32),
    });

    await a.receive(forged);
    await a.receive('not an envelope');
    await flush();

    expect(sides.bob.inbox).toHaveLength(before);
    expect(sides.alice.peers).toHaveLength(1);
    expect(peerOf('alice').closed).toBe(false);
    expect(sides.alice.statuses).not.toContain('failed');
  });
});

describe('direct link session', () => {
  it('ignores a hangup control and forwards the others', async () => {
    await pairedLinks();

    peerOf('bob').options.onControl({ t: 'hangup' });
    peerOf('bob').options.onControl({ t: 'mute', on: true });

    expect(sides.bob.controls).toEqual([{ t: 'mute', on: true }]);
  });

  it('reports connecting, connected and failed once each and forwards remote streams', async () => {
    await pairedLinks();
    const options = peerOf('alice').options;
    const stream = {} as MediaStream;
    const screen = {} as MediaStream;

    options.onConnection('connected');
    options.onConnection('interrupted');
    options.onConnection('connected');
    options.onRemoteStream(stream);
    options.onRemoteScreen(screen);
    expect(options.canProbeDirect()).toBe(true);
    options.onFatal('dtls');

    expect(sides.alice.statuses).toEqual(['connecting', 'connected', 'failed']);
    expect(sides.alice.streams).toEqual([stream]);
    expect(sides.alice.screens).toEqual([screen]);
  });

  it('ignores callbacks and signals of a replaced peer', async () => {
    const { b } = await pairedLinks();
    const old = peerOf('alice').options;
    b.close();
    await newLink('bob').start();
    await flush();
    const sent = sides.bob.inbox.length;

    old.onConnection('connected');
    old.onFatal('late');
    old.onControl({ t: 'ping' });
    old.onRemoteStream({} as MediaStream);
    old.sendSignal('offer', { description: OFFER });
    await flush();

    expect(sides.alice.statuses).toEqual(['connecting']);
    expect(sides.alice.controls).toEqual([]);
    expect(sides.alice.streams).toEqual([]);
    expect(sides.bob.inbox).toHaveLength(sent);
  });

  it('falls back to the public stun server and passes the refresh callback through', async () => {
    const requestIceServers = vi.fn(() => Promise.resolve(null));
    const a = newLink('alice', { requestIceServers, degrade: 'video-360' });
    const b = newLink('bob');
    await a.start();
    await b.start();
    await flush();

    expect(peerOf('alice').options).toMatchObject({ iceServers: [FALLBACK_STUN], degrade: 'video-360' });
    await peerOf('alice').options.refreshIceServers();
    expect(requestIceServers).toHaveBeenCalledTimes(2);
  });

  it('holds signals that arrive before its peer session exists', async () => {
    let release: (value: IceRefresh) => void = () => undefined;
    const a = newLink('alice');
    const b = newLink('bob', {
      requestIceServers: () =>
        new Promise<IceRefresh>((resolve) => {
          release = resolve;
        }),
    });
    await a.start();
    await b.start();
    await flush();
    await exchange('alice');
    expect(sides.bob.peers).toHaveLength(0);

    release(ICE);
    await flush();

    expect(peerOf('bob').received.map((signal) => signal.type)).toEqual(['offer']);
  });

  it('reports failed when the peer session cannot be created', async () => {
    const a = newLink('alice', {
      createPeerSession: () => {
        throw new Error('no webrtc');
      },
    });
    const b = newLink('bob');
    await a.start();
    await b.start();
    await flush();

    expect(sides.alice.statuses).toEqual(['connecting', 'failed']);
    expect(a.session()).toBeNull();
  });

  it('closes the peer and stays silent afterwards', async () => {
    const { a } = await pairedLinks();
    const peer = peerOf('alice');
    const sent = sides.bob.inbox.length;

    a.close();
    await exchange('bob');
    peer.options.sendSignal('offer', { description: OFFER });
    await a.start();
    await flush();

    expect(peer.closed).toBe(true);
    expect(peer.received).toEqual([]);
    expect(a.session()).toBeNull();
    expect(sides.bob.inbox).toHaveLength(sent);
  });

  it('creates no peer when closed while the ice servers are pending', async () => {
    let release: (value: IceRefresh) => void = () => undefined;
    const a = newLink('alice', {
      requestIceServers: () =>
        new Promise<IceRefresh>((resolve) => {
          release = resolve;
        }),
    });
    const b = newLink('bob');
    await a.start();
    await b.start();
    await flush();

    a.close();
    release(ICE);
    await flush();

    expect(sides.alice.peers).toHaveLength(0);
  });
});
