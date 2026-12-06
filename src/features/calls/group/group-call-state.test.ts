import { describe, expect, it } from 'vitest';
import {
  otherParticipants,
  readGroupCallState,
  readGroupKeyPayload,
  sanitizeGroupEndReason,
  sanitizeGroupLeftReason,
  type GroupCallServerState,
} from './group-call-state';

const CALL_ID = 'AbCdEfGhIjKlMnOpQrSt_-';
const JOINED_AT = '2026-12-01T10:00:00.000Z';

const alice = { userId: 'alice', joinedAt: JOINED_AT, live: true, media: { muted: false, camera: true } };
const bob = { userId: 'bob', joinedAt: JOINED_AT, live: false };

const STATE = {
  callId: CALL_ID,
  origin: 'room',
  roomId: 'room-1',
  kind: 'video',
  topology: 'sfu',
  epoch: 3,
  createdAt: JOINED_AT,
  degrade: 'none',
  participants: [alice, bob],
};

const PARSED: GroupCallServerState = {
  callId: CALL_ID,
  origin: 'room',
  roomId: 'room-1',
  kind: 'video',
  topology: 'sfu',
  epoch: 3,
  createdAt: JOINED_AT,
  degrade: 'none',
  participants: [
    { userId: 'alice', joinedAt: JOINED_AT, live: true, media: { muted: false, camera: true, screen: false } },
    { userId: 'bob', joinedAt: JOINED_AT, live: false, media: null },
  ],
  resumable: false,
};

function people(count: number) {
  return Array.from({ length: count }, (_, index) => ({ ...bob, userId: `user-${index}` }));
}

describe('readGroupCallState', () => {
  it('accepts a valid state and drops unknown fields', () => {
    const payload = { ...STATE, extra: 1, participants: [{ ...alice, extra: 2, media: { ...alice.media, extra: 3 } }, bob] };
    expect(readGroupCallState(payload)).toEqual(PARSED);
  });

  it('accepts a private call without a room, a returning device and the lowered video quality', () => {
    const payload = { ...STATE, origin: 'private', roomId: null, kind: 'voice', topology: 'to-direct', epoch: 0, degrade: 'video-low', resumable: true };
    expect(readGroupCallState(payload)).toEqual({ ...PARSED, origin: 'private', roomId: null, kind: 'voice', topology: 'to-direct', epoch: 0, degrade: 'video-low', resumable: true });
  });

  it('keeps the nickname and avatar the server sends for each participant', () => {
    const payload = { ...STATE, participants: [{ ...alice, nickname: 'Alice', avatar: 4 }, { ...bob, nickname: 'Bob', avatar: 0 }] };
    const participants = readGroupCallState(payload)?.participants;
    expect(participants?.map(({ userId, nickname, avatar }) => [userId, nickname, avatar])).toEqual([
      ['alice', 'Alice', 4],
      ['bob', 'Bob', 0],
    ]);
  });

  it('drops an empty, oversized or malformed nickname and avatar without rejecting the participant', () => {
    const payload = {
      ...STATE,
      participants: [
        { ...alice, nickname: '', avatar: -1 },
        { ...bob, nickname: 'x'.repeat(65), avatar: 1.5 },
      ],
    };
    expect(readGroupCallState(payload)).toEqual(PARSED);
  });

  it('accepts a full call of eight participants', () => {
    expect(readGroupCallState({ ...STATE, participants: people(8) })?.participants).toHaveLength(8);
  });

  it('keeps the screen share flag of whoever is sharing', () => {
    const sharing = { ...alice, media: { muted: true, camera: false, screen: true } };
    expect(readGroupCallState({ ...STATE, participants: [sharing] })?.participants[0]?.media).toEqual({ muted: true, camera: false, screen: true });
  });

  it('ignores a malformed media state without rejecting the call', () => {
    const broken = { ...alice, media: { muted: 'no', camera: true } };
    expect(readGroupCallState({ ...STATE, participants: [broken] })?.participants[0]?.media).toBeNull();
  });

  it('keeps the published sfu sources and drops malformed ones without rejecting the call', () => {
    const publishing = { ...alice, sources: { audio: 'audio-a1', camera: 7, screen: '', extra: 'x' } };
    expect(readGroupCallState({ ...STATE, participants: [publishing] })?.participants[0]?.sources).toEqual({ audio: 'audio-a1' });
    expect(readGroupCallState({ ...STATE, participants: [{ ...alice, sources: 'audio' }] })?.participants[0]).not.toHaveProperty('sources');
    expect(readGroupCallState(STATE)?.participants[0]).not.toHaveProperty('sources');
  });

  it('keeps the screen audio source of a sharer', () => {
    const sharing = { ...alice, sources: { screen: 'screen-a1', screenAudio: 'screen-audio-a1' } };
    expect(readGroupCallState({ ...STATE, participants: [sharing] })?.participants[0]?.sources).toEqual({ screen: 'screen-a1', screenAudio: 'screen-audio-a1' });
  });

  it('rejects states the server can never send', () => {
    expect(readGroupCallState({ ...STATE, participants: people(9) })).toBeNull();
    expect(readGroupCallState({ ...STATE, topology: 'mesh' })).toBeNull();
    expect(readGroupCallState({ ...STATE, epoch: -1 })).toBeNull();
    expect(readGroupCallState({ ...STATE, participants: [alice, alice] })).toBeNull();
    expect(readGroupCallState({ ...STATE, degrade: 'audio-only' })).toBeNull();
  });

  it.each([
    ['a missing payload', null],
    ['a short call id', { ...STATE, callId: 'short' }],
    ['an unknown origin', { ...STATE, origin: 'public' }],
    ['a missing room id', { ...STATE, roomId: undefined }],
    ['an unknown kind', { ...STATE, kind: 'screen' }],
    ['a fractional epoch', { ...STATE, epoch: 1.5 }],
    ['a missing creation date', { ...STATE, createdAt: undefined }],
    ['participants that are not a list', { ...STATE, participants: {} }],
    ['a participant without an id', { ...STATE, participants: [{ ...alice, userId: '' }] }],
    ['a participant without a join date', { ...STATE, participants: [{ ...alice, joinedAt: 1 }] }],
    ['a participant without liveness', { ...STATE, participants: [{ ...alice, live: 'yes' }] }],
  ])('rejects %s', (_label, payload) => {
    expect(readGroupCallState(payload)).toBeNull();
  });
});

describe('sanitized reasons', () => {
  it('maps unknown end and left reasons to safe values', () => {
    expect(sanitizeGroupEndReason('quota-exhausted')).toBe('quota-exhausted');
    expect(sanitizeGroupEndReason('weird')).toBe('completed');
    expect(sanitizeGroupEndReason(undefined)).toBe('completed');
    expect(sanitizeGroupLeftReason('lease-expired')).toBe('lease-expired');
    expect(sanitizeGroupLeftReason('call-ended')).toBe('left');
    expect(sanitizeGroupLeftReason(7)).toBe('left');
  });
});

describe('readGroupKeyPayload', () => {
  const KEY = { callId: CALL_ID, epoch: 2, from: 'bob', envelope: 'x'.repeat(2048) };

  it('accepts a valid key payload and drops unknown fields', () => {
    expect(readGroupKeyPayload({ ...KEY, extra: 1 })).toEqual(KEY);
  });

  it('rejects key payloads with oversized envelopes or bad epochs', () => {
    expect(readGroupKeyPayload({ callId: CALL_ID, epoch: 2, from: 'bob', envelope: 'x'.repeat(2049) })).toBeNull();
    expect(readGroupKeyPayload({ callId: CALL_ID, epoch: 1.5, from: 'bob', envelope: 'x' })).toBeNull();
  });

  it.each([
    ['a missing payload', undefined],
    ['a bad call id', { ...KEY, callId: 'short' }],
    ['a negative epoch', { ...KEY, epoch: -1 }],
    ['an empty sender', { ...KEY, from: '' }],
    ['an empty envelope', { ...KEY, envelope: '' }],
  ])('rejects %s', (_label, payload) => {
    expect(readGroupKeyPayload(payload)).toBeNull();
  });
});

describe('otherParticipants', () => {
  it('leaves the own participant out', () => {
    expect(otherParticipants(PARSED, 'alice').map((participant) => participant.userId)).toEqual(['bob']);
  });
});
