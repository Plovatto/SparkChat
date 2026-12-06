import { isCallId, isCallKind, isId, isRecord, type CallKind } from '@lib/e2ee/call-crypto';
import { MAX_PARTICIPANTS } from './group-call-state';

export interface GroupRoomCall {
  roomId: string;
  callId: string;
  kind: CallKind;
  participants: string[];
  full: boolean;
  startedAt: string;
}

export type RoomCallMap = ReadonlyMap<string, GroupRoomCall>;

function readParticipantIds(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_PARTICIPANTS) {
    return null;
  }
  const ids = new Set<string>();
  for (const entry of value) {
    if (!isId(entry) || ids.has(entry)) {
      return null;
    }
    ids.add(entry);
  }
  return [...ids];
}

export function readRoomCall(payload: unknown, roomId: string): GroupRoomCall | null {
  if (!isRecord(payload)) {
    return null;
  }
  const { callId, kind, startedAt } = payload;
  const participants = readParticipantIds(payload.participants);
  if (!isCallId(callId) || !isCallKind(kind) || typeof startedAt !== 'string' || !participants) {
    return null;
  }
  return { roomId, callId, kind, participants, full: participants.length >= MAX_PARTICIPANTS, startedAt };
}

export type RoomStatusUpdate = { roomId: string; call: GroupRoomCall | null };

export function readRoomStatus(payload: unknown): RoomStatusUpdate | null {
  if (!isRecord(payload) || !isId(payload.roomId)) {
    return null;
  }
  const { roomId, call } = payload;
  if (call === null) {
    return { roomId, call: null };
  }
  const parsed = readRoomCall(call, roomId);
  return parsed ? { roomId, call: parsed } : null;
}

export function readRoomCalls(payload: unknown): GroupRoomCall[] | null {
  if (!isRecord(payload) || !Array.isArray(payload.calls)) {
    return null;
  }
  const calls = new Map<string, GroupRoomCall>();
  for (const entry of payload.calls) {
    if (!isRecord(entry) || !isId(entry.roomId)) {
      continue;
    }
    const call = readRoomCall(entry, entry.roomId);
    if (call) {
      calls.set(call.roomId, call);
    }
  }
  return [...calls.values()];
}

export function sameRoomCall(a: GroupRoomCall | undefined, b: GroupRoomCall | undefined): boolean {
  return a === b || (a !== undefined && b !== undefined && a.callId === b.callId && a.kind === b.kind && a.startedAt === b.startedAt && a.participants.length === b.participants.length && a.participants.every((id, index) => id === b.participants[index]));
}
