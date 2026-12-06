import { describe, expect, it } from 'vitest';
import { readRoomCall, readRoomCalls, readRoomStatus, sameRoomCall } from './room-call-state';

const CALL_ID = 'AbCdEfGhIjKlMnOpQrSt_-';
const STARTED_AT = '2026-12-06T10:00:00.000Z';
const CALL = { callId: CALL_ID, kind: 'video', participants: ['ana', 'bia'], startedAt: STARTED_AT };

function people(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `user-${index}`);
}

describe('readRoomCall', () => {
  it('accepts a live call and drops unknown fields', () => {
    expect(readRoomCall({ ...CALL, extra: 1 }, 'room-1')).toEqual({ roomId: 'room-1', callId: CALL_ID, kind: 'video', participants: ['ana', 'bia'], full: false, startedAt: STARTED_AT });
  });

  it('marks a call with eight people as full and refuses a ninth', () => {
    expect(readRoomCall({ ...CALL, participants: people(8) }, 'room-1')?.full).toBe(true);
    expect(readRoomCall({ ...CALL, participants: people(9) }, 'room-1')).toBeNull();
  });

  it.each([
    ['a missing payload', null],
    ['a call id of the wrong shape', { ...CALL, callId: 'short' }],
    ['an unknown kind', { ...CALL, kind: 'screen' }],
    ['a missing start time', { ...CALL, startedAt: undefined }],
    ['no participants', { ...CALL, participants: [] }],
    ['participants that are not a list', { ...CALL, participants: 'ana' }],
    ['a participant that is not an id', { ...CALL, participants: ['ana', 7] }],
    ['a repeated participant', { ...CALL, participants: ['ana', 'ana'] }],
  ])('drops %s', (_name, payload) => {
    expect(readRoomCall(payload, 'room-1')).toBeNull();
  });
});

describe('readRoomStatus', () => {
  it('reads a started or changed call', () => {
    expect(readRoomStatus({ roomId: 'room-1', call: CALL })).toEqual({ roomId: 'room-1', call: readRoomCall(CALL, 'room-1') });
  });

  it('reads the end of a call as a null call', () => {
    expect(readRoomStatus({ roomId: 'room-1', call: null })).toEqual({ roomId: 'room-1', call: null });
  });

  it.each([
    ['a payload that is not an object', 'room-1'],
    ['a missing room', { call: CALL }],
    ['an empty room id', { roomId: '', call: CALL }],
    ['a missing call', { roomId: 'room-1' }],
    ['a malformed call', { roomId: 'room-1', call: { ...CALL, kind: 'x' } }],
  ])('drops %s', (_name, payload) => {
    expect(readRoomStatus(payload)).toBeNull();
  });
});

describe('readRoomCalls', () => {
  it('keeps the valid calls of the list and skips the malformed ones', () => {
    const result = readRoomCalls({ calls: [{ ...CALL, roomId: 'room-1' }, { ...CALL, roomId: 'room-2', kind: 'bad' }, null, { ...CALL }, { ...CALL, roomId: 'room-3', kind: 'voice' }] });
    expect(result?.map(({ roomId, kind }) => [roomId, kind])).toEqual([
      ['room-1', 'video'],
      ['room-3', 'voice'],
    ]);
  });

  it('keeps the last call listed for a room', () => {
    const result = readRoomCalls({ calls: [{ ...CALL, roomId: 'room-1' }, { ...CALL, roomId: 'room-1', participants: ['cris'] }] });
    expect(result?.map(({ participants }) => participants)).toEqual([['cris']]);
  });

  it('refuses a payload without a list', () => {
    expect(readRoomCalls({ calls: 'none' })).toBeNull();
    expect(readRoomCalls(undefined)).toBeNull();
  });
});

describe('sameRoomCall', () => {
  const parsed = (payload: unknown) => readRoomCall(payload, 'room-1') ?? undefined;
  const base = parsed(CALL);

  it('compares the call and the people in it', () => {
    expect(sameRoomCall(base, parsed(CALL))).toBe(true);
    expect(sameRoomCall(base, parsed({ ...CALL, participants: ['bia', 'ana'] }))).toBe(false);
    expect(sameRoomCall(base, parsed({ ...CALL, participants: ['ana'] }))).toBe(false);
    expect(sameRoomCall(base, undefined)).toBe(false);
  });
});
