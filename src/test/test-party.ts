import type { PinnedPeer } from '@lib/e2ee/call-crypto';
import type { CurrentIdentity } from '@lib/e2ee/current-identity';
import { generateIdentity } from '@lib/e2ee/identity';
import { buildSigningProof } from '@lib/e2ee/signing';

export interface TestParty {
  identity: CurrentIdentity;
  pinned: PinnedPeer;
}

export async function makeParty(userId: string): Promise<TestParty> {
  const keys = await generateIdentity();
  const proof = await buildSigningProof(userId, keys.publicKey, keys.privateKey);
  return {
    identity: { userId, publicKey: keys.publicKey, privateKey: keys.privateKey },
    pinned: { publicKey: keys.publicKey, signingPublicKey: proof.signingPublicKey },
  };
}
