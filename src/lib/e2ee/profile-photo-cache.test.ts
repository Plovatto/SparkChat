import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as CacheNamespace from './profile-photo-cache';
import type * as KeyStoreNamespace from './key-store';

const PLAINTEXT = new Uint8Array([137, 80, 78, 71, 211, 7, 199, 42, 63, 251, 18, 94]);
const ALICE = { ownerId: 'bob', kind: 'user', id: 'alice' } as const;
const GROUP = { ownerId: 'bob', kind: 'room', id: 'group' } as const;

async function fresh(): Promise<{ cache: typeof CacheNamespace; keyStore: typeof KeyStoreNamespace }> {
  vi.resetModules();
  return { cache: await import('./profile-photo-cache'), keyStore: await import('./key-store') };
}

function photo(bytes: Uint8Array = PLAINTEXT, type = 'image/webp'): Blob {
  return new Blob([Uint8Array.from(bytes)], { type });
}

async function bytesOf(blob: Blob | null): Promise<number[]> {
  return blob ? Array.from(new Uint8Array(await blob.arrayBuffer())) : [];
}

function rawRecords(): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('sparkchat-profile-photos');
    request.onsuccess = () => {
      if (!request.result.objectStoreNames.contains('photos')) {
        request.result.close();
        resolve([]);
        return;
      }
      const all = request.result.transaction('photos', 'readonly').objectStore('photos').getAll();
      all.onsuccess = () => {
        request.result.close();
        resolve(all.result as unknown[]);
      };
      all.onerror = () => reject(all.error ?? new Error('read failed'));
    };
    request.onerror = () => reject(request.error ?? new Error('open failed'));
  });
}

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('profile photo cache', () => {
  it('returns the decrypted photo for the same account, subject and server tag', async () => {
    const { cache } = await fresh();
    await cache.writeCachedProfilePhoto(ALICE, '1|e2e:pp1:first', photo());

    const cached = await cache.readCachedProfilePhoto(ALICE, '1|e2e:pp1:first');
    expect(cached?.type).toBe('image/webp');
    expect(await bytesOf(cached)).toEqual(Array.from(PLAINTEXT));
  });

  it('keeps the photo sealed at rest with the local wrapping key', async () => {
    const { cache } = await fresh();
    await cache.writeCachedProfilePhoto(ALICE, '1|e2e:pp1:first', photo());

    const raw = JSON.stringify(await rawRecords(), (_key, value: unknown) => (value instanceof Uint8Array ? Array.from(value) : value));
    expect(raw).not.toContain(Array.from(PLAINTEXT).join(','));
    expect(raw).toContain('"sealed"');
  });

  it('drops the cached photo once the server reports a different photo', async () => {
    const { cache } = await fresh();
    await cache.writeCachedProfilePhoto(ALICE, '1|e2e:pp1:first', photo());

    expect(await cache.readCachedProfilePhoto(ALICE, '2|e2e:pp1:second')).toBeNull();
    expect(await cache.readCachedProfilePhoto(ALICE, '1|e2e:pp1:first')).toBeNull();
    expect(await rawRecords()).toEqual([]);
  });

  it('never serves a photo cached by another account', async () => {
    const { cache } = await fresh();
    await cache.writeCachedProfilePhoto(ALICE, '1|e2e:pp1:first', photo());

    expect(await cache.readCachedProfilePhoto({ ...ALICE, ownerId: 'carol' }, '1|e2e:pp1:first')).toBeNull();
    expect(await bytesOf(await cache.readCachedProfilePhoto(ALICE, '1|e2e:pp1:first'))).toEqual(Array.from(PLAINTEXT));
  });

  it('becomes unreadable once the wrapping key is wiped on logout', async () => {
    const { cache, keyStore } = await fresh();
    await cache.writeCachedProfilePhoto(GROUP, 'k1|e2e:rp1:photo', photo());
    await keyStore.clearWrappingKey();
    keyStore.forgetCachedWrappingKey();

    expect(await cache.readCachedProfilePhoto(GROUP, 'k1|e2e:rp1:photo')).toBeNull();
  });

  it('forgets a removed photo', async () => {
    const { cache } = await fresh();
    await cache.writeCachedProfilePhoto(GROUP, 'k1|e2e:rp1:photo', photo());

    cache.forgetCachedProfilePhoto(GROUP);
    expect(await cache.readCachedProfilePhoto(GROUP, 'k1|e2e:rp1:photo')).toBeNull();
  });

  it('serves several subjects requested together', async () => {
    const { cache } = await fresh();
    await cache.writeCachedProfilePhoto(ALICE, '1|e2e:pp1:first', photo());
    await cache.writeCachedProfilePhoto(GROUP, 'k1|e2e:rp1:photo', photo(new Uint8Array([1, 2, 3]), 'image/png'));

    const [alice, group] = await Promise.all([cache.readCachedProfilePhoto(ALICE, '1|e2e:pp1:first'), cache.readCachedProfilePhoto(GROUP, 'k1|e2e:rp1:photo')]);
    expect(await bytesOf(alice)).toEqual(Array.from(PLAINTEXT));
    expect(await bytesOf(group)).toEqual([1, 2, 3]);
  });

  it('refuses empty, oversized and non-image photos', async () => {
    const { cache } = await fresh();
    await cache.writeCachedProfilePhoto(ALICE, 'empty', photo(new Uint8Array(0)));
    await cache.writeCachedProfilePhoto(ALICE, 'huge', photo(new Uint8Array(cache.MAX_CACHED_PROFILE_PHOTO_BYTES + 1)));
    await cache.writeCachedProfilePhoto(ALICE, 'html', photo(PLAINTEXT, 'text/html'));

    expect(await rawRecords()).toEqual([]);
  });

  it('drops a write that was still running when the photos were reset', async () => {
    const { cache } = await fresh();
    const write = cache.writeCachedProfilePhoto(ALICE, '1|e2e:pp1:first', photo());
    cache.cancelProfilePhotoCacheWrites();
    await write;
    await cache.writeCachedProfilePhoto(GROUP, 'k1|e2e:rp1:photo', photo());

    expect(await cache.readCachedProfilePhoto(ALICE, '1|e2e:pp1:first')).toBeNull();
    expect(await bytesOf(await cache.readCachedProfilePhoto(GROUP, 'k1|e2e:rp1:photo'))).toEqual(Array.from(PLAINTEXT));
  });

  it('keeps only the most recent photos', async () => {
    const { cache } = await fresh();
    for (let index = 0; index <= cache.MAX_CACHED_PROFILE_PHOTOS; index += 1) {
      await cache.writeCachedProfilePhoto({ ownerId: 'bob', kind: 'user', id: `user-${index}` }, 'tag', photo());
    }

    expect(await rawRecords()).toHaveLength(cache.MAX_CACHED_PROFILE_PHOTOS);
    expect(await cache.readCachedProfilePhoto({ ownerId: 'bob', kind: 'user', id: 'user-0' }, 'tag')).toBeNull();
    expect(await cache.readCachedProfilePhoto({ ownerId: 'bob', kind: 'user', id: 'user-1' }, 'tag')).not.toBeNull();
  }, 30_000);

  it('does nothing without IndexedDB', async () => {
    vi.stubGlobal('indexedDB', undefined);
    const { cache } = await fresh();
    await cache.writeCachedProfilePhoto(ALICE, '1|e2e:pp1:first', photo());
    cache.forgetCachedProfilePhoto(ALICE);

    expect(await cache.readCachedProfilePhoto(ALICE, '1|e2e:pp1:first')).toBeNull();
  });
});
