import { openLocalSecret, sealLocalSecret } from './key-store';

export const PROFILE_PHOTO_CACHE_DB_NAME = 'sparkchat-profile-photos';
export const MAX_CACHED_PROFILE_PHOTOS = 300;
export const MAX_CACHED_PROFILE_PHOTO_BYTES = 512 * 1024;

const DB_VERSION = 1;
const STORE_NAME = 'photos';
const STORED_AT_INDEX = 'by_stored_at';
const SEAL_CONTEXT = 'sparkchat:profile-photo-cache:v1';
const MIME_PATTERN = /^image\/[a-z0-9.+-]{1,64}$/;

export interface CachedProfilePhotoSubject {
  ownerId: string;
  kind: 'user' | 'room';
  id: string;
}

interface StoredProfilePhoto {
  key: string;
  ownerId: string;
  kind: 'user' | 'room';
  id: string;
  tag: string;
  mime: string;
  storedAt: number;
  sealed: unknown;
}

type PendingOperation = { type: 'get'; key: string; resolve: (record: StoredProfilePhoto | undefined) => void } | { type: 'delete'; key: string };

let pending: PendingOperation[] | null = null;
let lastStoredAt = 0;
let writeEpoch = 0;

function recordKey(subject: CachedProfilePhotoSubject): string {
  return [subject.ownerId, subject.kind, subject.id].join('\n');
}

function sealParts(subject: CachedProfilePhotoSubject, tag: string, mime: string): string[] {
  return [subject.ownerId, subject.kind, subject.id, tag, mime];
}

function nextStoredAt(): number {
  lastStoredAt = Math.max(Date.now(), lastStoredAt + 1);
  return lastStoredAt;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(PROFILE_PHOTO_CACHE_DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME, { keyPath: 'key' }).createIndex(STORED_AT_INDEX, 'storedAt');
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('profile photo cache unavailable'));
    request.onblocked = () => reject(new Error('profile photo cache blocked'));
  });
}

async function withStore(mode: IDBTransactionMode, apply: (store: IDBObjectStore) => void): Promise<void> {
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, mode);
      apply(tx.objectStore(STORE_NAME));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('profile photo cache failed'));
      tx.onabort = () => reject(tx.error ?? new Error('profile photo cache failed'));
    });
  } finally {
    db.close();
  }
}

function settleGets(batch: PendingOperation[], found: Map<string, StoredProfilePhoto>): void {
  for (const operation of batch) {
    if (operation.type === 'get') {
      operation.resolve(found.get(operation.key));
    }
  }
}

async function flush(): Promise<void> {
  const batch = pending ?? [];
  pending = null;
  const found = new Map<string, StoredProfilePhoto>();
  const mode: IDBTransactionMode = batch.some((operation) => operation.type === 'delete') ? 'readwrite' : 'readonly';
  try {
    await withStore(mode, (store) => {
      for (const operation of batch) {
        if (operation.type === 'delete') {
          store.delete(operation.key);
          continue;
        }
        const request = store.get(operation.key);
        request.onsuccess = () => {
          if (request.result) {
            found.set(operation.key, request.result as StoredProfilePhoto);
          }
        };
      }
    });
  } catch {
    found.clear();
  }
  settleGets(batch, found);
}

function enqueue(operation: PendingOperation): void {
  if (typeof indexedDB === 'undefined') {
    if (operation.type === 'get') {
      operation.resolve(undefined);
    }
    return;
  }
  if (!pending) {
    pending = [];
    setTimeout(() => {
      void flush();
    }, 0);
  }
  pending.push(operation);
}

function readRecord(key: string): Promise<StoredProfilePhoto | undefined> {
  return new Promise((resolve) => enqueue({ type: 'get', key, resolve }));
}

export function cancelProfilePhotoCacheWrites(): void {
  writeEpoch += 1;
}

export function forgetCachedProfilePhoto(subject: CachedProfilePhotoSubject): void {
  enqueue({ type: 'delete', key: recordKey(subject) });
}

export async function readCachedProfilePhoto(subject: CachedProfilePhotoSubject, tag: string): Promise<Blob | null> {
  const record = await readRecord(recordKey(subject));
  if (!record) {
    return null;
  }
  if (record.ownerId !== subject.ownerId || record.tag !== tag || typeof record.mime !== 'string' || !MIME_PATTERN.test(record.mime)) {
    forgetCachedProfilePhoto(subject);
    return null;
  }
  const bytes = await openLocalSecret(record.sealed, SEAL_CONTEXT, sealParts(subject, tag, record.mime)).catch(() => null);
  if (!bytes) {
    forgetCachedProfilePhoto(subject);
    return null;
  }
  const blob = new Blob([Uint8Array.from(bytes)], { type: record.mime });
  bytes.fill(0);
  return blob;
}

async function pruneOldest(): Promise<void> {
  await withStore('readwrite', (store) => {
    const count = store.count();
    count.onsuccess = () => {
      let excess = count.result - MAX_CACHED_PROFILE_PHOTOS;
      if (excess <= 0) {
        return;
      }
      const cursor = store.index(STORED_AT_INDEX).openKeyCursor();
      cursor.onsuccess = () => {
        if (!cursor.result || excess <= 0) {
          return;
        }
        store.delete(cursor.result.primaryKey);
        excess -= 1;
        cursor.result.continue();
      };
    };
  });
}

export async function writeCachedProfilePhoto(subject: CachedProfilePhotoSubject, tag: string, photo: Blob): Promise<void> {
  if (typeof indexedDB === 'undefined' || photo.size === 0 || photo.size > MAX_CACHED_PROFILE_PHOTO_BYTES || !MIME_PATTERN.test(photo.type)) {
    return;
  }
  const epoch = writeEpoch;
  try {
    const bytes = new Uint8Array(await photo.arrayBuffer());
    let sealed: unknown;
    try {
      sealed = await sealLocalSecret(SEAL_CONTEXT, sealParts(subject, tag, photo.type), bytes);
    } finally {
      bytes.fill(0);
    }
    const record: StoredProfilePhoto = { key: recordKey(subject), ...subject, tag, mime: photo.type, storedAt: nextStoredAt(), sealed };
    if (epoch !== writeEpoch) {
      return;
    }
    await withStore('readwrite', (store) => {
      if (epoch === writeEpoch) {
        store.put(record);
      }
    });
    await pruneOldest();
  } catch {
    return;
  }
}
