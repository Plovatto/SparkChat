import { describe, expect, it, vi } from 'vitest';
import { NO_ROOM_CALLS, RoomCallStore } from './room-call-store';

const CALL_ID = 'AbCdEfGhIjKlMnOpQrSt_-';
const call = { callId: CALL_ID, kind: 'voice', participants: ['ana'], startedAt: '2026-12-06T10:00:00.000Z' };

describe('RoomCallStore', () => {
  it('starts empty', () => {
    expect(new RoomCallStore().getSnapshot()).toBe(NO_ROOM_CALLS);
  });

  it('adds, changes and ends the call of a room, telling listeners each time', () => {
    const store = new RoomCallStore();
    const listener = vi.fn();
    store.subscribe(listener);
    store.applyStatus({ roomId: 'room-1', call });
    expect(store.getSnapshot().get('room-1')?.participants).toEqual(['ana']);
    store.applyStatus({ roomId: 'room-1', call: { ...call, participants: ['ana', 'bia'] } });
    expect(store.getSnapshot().get('room-1')?.participants).toEqual(['ana', 'bia']);
    store.applyStatus({ roomId: 'room-1', call: null });
    expect(store.getSnapshot()).toBe(NO_ROOM_CALLS);
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it('keeps the snapshot and stays silent when nothing changed', () => {
    const store = new RoomCallStore();
    store.applyStatus({ roomId: 'room-1', call });
    const before = store.getSnapshot();
    const listener = vi.fn();
    store.subscribe(listener);
    store.applyStatus({ roomId: 'room-1', call: { ...call } });
    store.applyStatus({ roomId: 'room-2', call: null });
    store.applyStatus({ roomId: 'room-1', call: { ...call, kind: 'broken' } });
    expect(store.getSnapshot()).toBe(before);
    expect(listener).not.toHaveBeenCalled();
  });

  it('leaves the other rooms alone when one room changes', () => {
    const store = new RoomCallStore();
    store.applyStatus({ roomId: 'room-1', call });
    store.applyStatus({ roomId: 'room-2', call: { ...call, participants: ['bia'] } });
    store.applyStatus({ roomId: 'room-1', call: null });
    expect([...store.getSnapshot().keys()]).toEqual(['room-2']);
  });

  it('replaces the whole list with a result and ignores a malformed one', () => {
    const store = new RoomCallStore();
    store.applyStatus({ roomId: 'room-1', call });
    store.applyResult({ calls: [{ ...call, roomId: 'room-2' }, { ...call, roomId: 'room-3' }] });
    expect([...store.getSnapshot().keys()]).toEqual(['room-2', 'room-3']);
    store.applyResult({ calls: 'none' });
    expect([...store.getSnapshot().keys()]).toEqual(['room-2', 'room-3']);
    store.applyResult({ calls: [] });
    expect(store.getSnapshot()).toBe(NO_ROOM_CALLS);
  });

  it('clears everything and stops notifying after dispose', () => {
    const store = new RoomCallStore();
    const listener = vi.fn();
    store.subscribe(listener);
    store.applyStatus({ roomId: 'room-1', call });
    store.clear();
    expect(store.getSnapshot()).toBe(NO_ROOM_CALLS);
    store.dispose();
    store.applyStatus({ roomId: 'room-1', call });
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('stops notifying a listener that unsubscribed', () => {
    const store = new RoomCallStore();
    const listener = vi.fn();
    store.subscribe(listener)();
    store.applyStatus({ roomId: 'room-1', call });
    expect(listener).not.toHaveBeenCalled();
  });
});
