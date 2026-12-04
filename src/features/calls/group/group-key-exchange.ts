import type { PinnedPeer } from '@lib/e2ee/call-crypto';
import type { CurrentIdentity } from '@lib/e2ee/current-identity';
import { newFrameKey, openGroupKey, sealGroupKey } from '@lib/e2ee/group-call-crypto';
import type { PeerLookup } from '../lib/call-peer';
import type { FrameKeySink } from './frame-crypto';
import { GroupKeyManager, type GroupKeysDeps } from './group-keys';

export interface KeyExchangeDeps {
  callId: string;
  selfId: string;
  sink: FrameKeySink;
  getIdentity: () => CurrentIdentity | null;
  resolvePeer: (userId: string) => Promise<PeerLookup>;
  send: GroupKeysDeps['send'];
  now: () => number;
  onUntrusted: (userId: string) => void;
}

function requireIdentity(getIdentity: KeyExchangeDeps['getIdentity']): CurrentIdentity {
  const identity = getIdentity();
  if (!identity) {
    throw new Error('No identity for the group call.');
  }
  return identity;
}

function randomKeyIndex(): number {
  return globalThis.crypto.getRandomValues(new Uint8Array(1))[0]!;
}

function pinnedPeers(resolvePeer: KeyExchangeDeps['resolvePeer']): (userId: string) => Promise<PinnedPeer | null> {
  const pinned = new Map<string, PinnedPeer>();
  return async (userId) => {
    const known = pinned.get(userId);
    if (known) {
      return known;
    }
    const resolved = await resolvePeer(userId);
    if ('peer' in resolved) {
      pinned.set(userId, resolved.peer);
      return resolved.peer;
    }
    if (resolved.error === 'unavailable') {
      throw new Error('The key of a participant is unavailable right now.');
    }
    return null;
  };
}

export function createKeyExchange(deps: KeyExchangeDeps): GroupKeyManager {
  const { callId, selfId, sink, getIdentity, resolvePeer, send, now, onUntrusted } = deps;
  const pinnedPeer = pinnedPeers(resolvePeer);
  return new GroupKeyManager({
    selfId,
    sink,
    send,
    seal: async (to, epoch, index, key) => {
      const identity = requireIdentity(getIdentity);
      const peer = await pinnedPeer(to);
      return peer ? sealGroupKey({ identity, recipientPublicKey: peer.publicKey, callId, to, epoch, index, key }) : null;
    },
    open: async (payload) => {
      const identity = requireIdentity(getIdentity);
      const sender = await pinnedPeer(payload.from);
      return sender ? openGroupKey({ identity, sender, claimedFrom: payload.from, callId: payload.callId, envelope: payload.envelope, epoch: payload.epoch }) : null;
    },
    newKey: newFrameKey,
    randomIndex: randomKeyIndex,
    now,
    onUntrusted,
  });
}
