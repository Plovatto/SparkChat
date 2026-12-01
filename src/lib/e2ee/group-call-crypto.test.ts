import { beforeAll, describe, expect, it } from 'vitest';
import { SignalChannel, deriveSessionKeys, generateEphemeralKeyPair, newCallId, type PinnedPeer } from './call-crypto';
import type { CurrentIdentity } from './current-identity';
import {
  FRAME_KEY_BYTES,
  MAX_GROUP_KEY_ENVELOPE_LENGTH,
  directRole,
  isGroupHello,
  newFrameKey,
  openGroupHello,
  openGroupKey,
  sealGroupHello,
  sealGroupKey,
} from './group-call-crypto';
import { generateIdentity } from './identity';
import { buildSigningProof } from './signing';

interface Party {
  identity: CurrentIdentity;
  pinned: PinnedPeer;
}

async function party(userId: string): Promise<Party> {
  const keys = await generateIdentity();
  const proof = await buildSigningProof(userId, keys.publicKey, keys.privateKey);
  return {
    identity: { userId, publicKey: keys.publicKey, privateKey: keys.privateKey },
    pinned: { publicKey: keys.publicKey, signingPublicKey: proof.signingPublicKey },
  };
}

let alice: Party;
let bob: Party;
let carol: Party;
let dave: Party;
let callId: string;
let otherCallId: string;
let key: Uint8Array;

beforeAll(async () => {
  [alice, bob, carol, dave] = await Promise.all([party('alice'), party('bob'), party('carol'), party('dave')]);
  callId = await newCallId();
  otherCallId = await newCallId();
  key = await newFrameKey();
});

function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}

function keyInput() {
  return { identity: alice.identity, recipientPublicKey: carol.pinned.publicKey, callId, to: 'carol', epoch: 4, index: 9, key };
}

function openKeyAs(recipient: Party, envelope: unknown) {
  return { identity: recipient.identity, sender: alice.pinned, claimedFrom: 'alice', callId, epoch: 4, envelope };
}

async function helloInput(reply: string | null = null) {
  const ek = await generateEphemeralKeyPair();
  return {
    identity: alice.identity,
    recipientPublicKey: carol.pinned.publicKey,
    callId,
    to: 'carol',
    attempt: await newCallId(),
    reply,
    ek: ek.publicKey,
  };
}

function openHelloAs(recipient: Party, envelope: unknown) {
  return { identity: recipient.identity, sender: alice.pinned, claimedFrom: 'alice', callId, envelope };
}

describe('group call keys', () => {
  it('generates distinct 32 byte frame keys', async () => {
    const other = await newFrameKey();

    expect(key).toHaveLength(FRAME_KEY_BYTES);
    expect(other).not.toEqual(key);
  });

  it('fits the server key envelope limit', async () => {
    const longId = 'u'.repeat(128);
    const envelope = await sealGroupKey({
      ...keyInput(),
      identity: { ...alice.identity, userId: longId },
      to: longId,
      epoch: Number.MAX_SAFE_INTEGER,
      index: 255,
    });

    expect(envelope.length).toBeLessThanOrEqual(MAX_GROUP_KEY_ENVELOPE_LENGTH);
    expect(MAX_GROUP_KEY_ENVELOPE_LENGTH).toBe(2048);
  });

  it('opens a key only for the bound call, epoch, sender and recipient', async () => {
    const envelope = await sealGroupKey(keyInput());

    expect(await openGroupKey(openKeyAs(carol, envelope))).toEqual({ callId, from: 'alice', to: 'carol', epoch: 4, index: 9, key });
    expect(await openGroupKey({ ...openKeyAs(carol, envelope), epoch: 5 })).toBeNull();
    expect(await openGroupKey({ ...openKeyAs(carol, envelope), callId: otherCallId })).toBeNull();
    expect(await openGroupKey({ ...openKeyAs(carol, envelope), claimedFrom: 'bob' })).toBeNull();
    expect(await openGroupKey(openKeyAs(dave, envelope))).toBeNull();
    expect(await openGroupKey({ ...openKeyAs(carol, envelope), sender: bob.pinned })).toBeNull();
  });

  it('rejects a key envelope longer than the limit', async () => {
    const envelope = await sealGroupKey(keyInput());

    expect(await openGroupKey(openKeyAs(carol, envelope.padEnd(MAX_GROUP_KEY_ENVELOPE_LENGTH, ' ')))).not.toBeNull();
    expect(await openGroupKey(openKeyAs(carol, envelope.padEnd(MAX_GROUP_KEY_ENVELOPE_LENGTH + 1, ' ')))).toBeNull();
  });

  it('rejects a key addressed to someone else even when it can be decrypted', async () => {
    const envelope = await sealGroupKey({ ...keyInput(), to: 'dave' });

    expect(await openGroupKey(openKeyAs(carol, envelope))).toBeNull();
  });

  it('rejects a key claiming to come from the recipient', async () => {
    const envelope = await sealGroupKey({ ...keyInput(), recipientPublicKey: alice.pinned.publicKey, to: 'alice' });

    expect(await openGroupKey(openKeyAs(alice, envelope))).toBeNull();
  });

  it('refuses to seal a malformed key', async () => {
    await expect(sealGroupKey({ ...keyInput(), key: new Uint8Array(16) })).rejects.toThrow('Invalid group call key.');
    await expect(sealGroupKey({ ...keyInput(), index: 256 })).rejects.toThrow('Invalid group call key.');
    await expect(sealGroupKey({ ...keyInput(), epoch: -1 })).rejects.toThrow('Invalid group call key.');
  });

  it('does not accept a hello as a key', async () => {
    const hello = await sealGroupHello(await helloInput());

    expect(await openGroupKey(openKeyAs(carol, hello))).toBeNull();
  });
});

describe('group call hellos', () => {
  it('round-trips a hello and tells it apart from a channel signal', async () => {
    const input = await helloInput();
    const hello = await sealGroupHello(input);
    const own = await generateEphemeralKeyPair();
    const peer = await generateEphemeralKeyPair();
    const channel = new SignalChannel({
      callId,
      selfId: 'alice',
      peerId: 'carol',
      keys: await deriveSessionKeys({
        role: 'caller',
        callId,
        callerPublicKey: alice.pinned.publicKey,
        calleePublicKey: carol.pinned.publicKey,
        ownEphemeral: own,
        peerEphemeralPublicKey: toBase64Url(peer.publicKey),
      }),
    });

    expect(isGroupHello(hello)).toBe(true);
    expect(isGroupHello(await channel.seal('offer', { sdp: 'v=0' }))).toBe(false);
    expect(await openGroupHello(openHelloAs(carol, hello))).toEqual({
      callId,
      from: 'alice',
      to: 'carol',
      attempt: input.attempt,
      reply: null,
      ek: toBase64Url(input.ek),
    });
  });

  it('keeps the attempt a hello replies to', async () => {
    const reply = await newCallId();
    const hello = await sealGroupHello(await helloInput(reply));

    expect(await openGroupHello(openHelloAs(carol, hello))).toMatchObject({ reply });
  });

  it('opens a hello only for the bound call, sender and recipient', async () => {
    const hello = await sealGroupHello(await helloInput());

    expect(await openGroupHello({ ...openHelloAs(carol, hello), callId: otherCallId })).toBeNull();
    expect(await openGroupHello({ ...openHelloAs(carol, hello), claimedFrom: 'bob' })).toBeNull();
    expect(await openGroupHello(openHelloAs(dave, hello))).toBeNull();
    expect(await openGroupHello({ ...openHelloAs(carol, hello), sender: bob.pinned })).toBeNull();
    expect(await openGroupHello(openHelloAs(carol, await sealGroupKey(keyInput())))).toBeNull();
  });

  it('refuses to seal a malformed hello', async () => {
    const input = await helloInput();

    await expect(sealGroupHello({ ...input, attempt: 'short' })).rejects.toThrow('Invalid group call hello.');
    await expect(sealGroupHello({ ...input, reply: 'short' })).rejects.toThrow('Invalid group call hello.');
    await expect(sealGroupHello({ ...input, ek: new Uint8Array(16) })).rejects.toThrow('Invalid group call hello.');
  });

  it('treats anything that is not a signed object as not a hello', () => {
    for (const wire of ['', 'not json', 'null', '[]', '{}', '"sig"']) {
      expect(isGroupHello(wire)).toBe(false);
    }
  });
});

describe('direct role', () => {
  it('assigns the caller role to the smaller id on both sides', () => {
    expect(directRole('a', 'b')).toBe('caller');
    expect(directRole('b', 'a')).toBe('callee');
  });
});
