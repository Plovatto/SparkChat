import { describe, expect, it, vi } from 'vitest';
import type * as E2eeModule from '@lib/e2ee';
import { lookupContactTrust } from '@lib/e2ee';
import type { AppSocket, RoomSummary } from '@lib/socket';
import { isPrivateRoomWith, lookupPinnedPeer, resolvePinnedPeer } from './call-peer';

vi.mock('@lib/e2ee', async (importOriginal) => ({ ...(await importOriginal<typeof E2eeModule>()), lookupContactTrust: vi.fn() }));

type Trust = Awaited<ReturnType<typeof lookupContactTrust>>;

const socket = {} as AppSocket;
const pin = { publicKey: 'ana-key', signingPublicKey: 'ana-signing' };

function trust(status: string, signing = true): Trust {
  return { contactId: 'ana', status, pin: signing ? pin : { publicKey: pin.publicKey } } as unknown as Trust;
}

function room(overrides: Partial<RoomSummary>, ids: string[]): RoomSummary {
  return {
    id: 'room-1',
    type: 'private',
    participants: ids.map((id) => ({ id, nickname: id, avatar: 0, status: 'online', statusText: null, lastSeen: '', isAdmin: false })),
    ...overrides,
  } as RoomSummary;
}

describe('isPrivateRoomWith', () => {
  it('accepts a private room with exactly self and the caller and the matching id', () => {
    expect(isPrivateRoomWith([room({}, ['me', 'ana'])], 'room-1', 'me', 'ana')).toBe(true);
  });

  it('rejects unknown rooms, other ids, groups and rooms with extra members', () => {
    expect(isPrivateRoomWith([], 'room-1', 'me', 'ana')).toBe(false);
    expect(isPrivateRoomWith([room({}, ['me', 'ana'])], 'room-2', 'me', 'ana')).toBe(false);
    expect(isPrivateRoomWith([room({}, ['me', 'bia'])], 'room-1', 'me', 'ana')).toBe(false);
    expect(isPrivateRoomWith([room({ type: 'group' }, ['me', 'ana'])], 'room-1', 'me', 'ana')).toBe(false);
    expect(isPrivateRoomWith([room({}, ['me', 'ana', 'bia'])], 'room-1', 'me', 'ana')).toBe(false);
  });
});

describe('pinned peer lookup', () => {
  it.each([
    ['a lookup that got no answer', 'unavailable' as const, { error: 'unavailable' }, { error: 'unverifiable' }],
    ['a refused or missing key', null, { error: 'unverifiable' }, { error: 'unverifiable' }],
    ['a changed key', trust('changed'), { error: 'key-changed' }, { error: 'key-changed' }],
    ['an invalid key', trust('invalid'), { error: 'unverifiable' }, { error: 'unverifiable' }],
    ['a key without a signing key', trust('unverified', false), { error: 'unverifiable' }, { error: 'unverifiable' }],
    ['a pinned key', trust('verified'), { peer: pin }, { peer: pin }],
  ])('maps %s for group and 1:1 calls', async (_label, found, group, oneToOne) => {
    vi.mocked(lookupContactTrust).mockResolvedValue(found);

    await expect(lookupPinnedPeer(socket, 'ana')).resolves.toEqual(group);
    await expect(resolvePinnedPeer(socket, 'ana')).resolves.toEqual(oneToOne);
  });
});
