import { isCallId, isCallKind, isId, isRecord, type CallKind } from '@lib/e2ee/call-crypto';
import { MAX_GROUP_KEY_ENVELOPE_LENGTH } from '@lib/e2ee/group-call-crypto';
import type {
  GroupCallEndReasonWire,
  GroupCallKeyPayload,
  GroupCallLeftReasonWire,
  GroupCallOriginWire,
  GroupCallSfuSourcesWire,
  GroupDegradeWire,
  GroupTopologyWire,
} from '@lib/socket/socket-events';
import { SFU_TRACK_KINDS } from '../api/sfu-api';
import { readGroupMediaState, type GroupMediaState } from '../lib/media-state';

export const MAX_PARTICIPANTS = 8;
const MAX_NICKNAME_LENGTH = 64;

const ORIGINS: Record<GroupCallOriginWire, true> = { room: true, private: true };
const TOPOLOGIES: Record<GroupTopologyWire, true> = { direct: true, sfu: true, 'to-direct': true };
const DEGRADES: Record<GroupDegradeWire, true> = { none: true, 'video-low': true };
const END_REASONS: Record<GroupCallEndReasonWire, true> = {
  completed: true,
  alone: true,
  'max-duration': true,
  'server-restart': true,
  'quota-exhausted': true,
  cancelled: true,
};
const LEFT_REASONS: Record<GroupCallLeftReasonWire, true> = {
  left: true,
  removed: true,
  'connection-lost': true,
  'lease-expired': true,
  blocked: true,
};

export interface GroupParticipant {
  userId: string;
  joinedAt: string;
  live: boolean;
  media: GroupMediaState | null;
  sources?: GroupCallSfuSourcesWire;
  nickname?: string;
  avatar?: number;
}

export interface GroupCallServerState {
  callId: string;
  origin: GroupCallOriginWire;
  roomId: string | null;
  kind: CallKind;
  topology: GroupTopologyWire;
  epoch: number;
  createdAt: string;
  degrade: GroupDegradeWire;
  participants: GroupParticipant[];
  resumable: boolean;
}

function isOneOf<T extends string>(allowed: Record<T, true>, value: unknown): value is T {
  return typeof value === 'string' && Object.hasOwn(allowed, value);
}

function isEpoch(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function readSources(value: unknown): GroupCallSfuSourcesWire | null {
  if (!isRecord(value)) {
    return null;
  }
  const sources: GroupCallSfuSourcesWire = {};
  for (const kind of SFU_TRACK_KINDS) {
    const source = value[kind];
    if (isId(source)) {
      sources[kind] = source;
    }
  }
  return sources;
}

function readParticipant(value: unknown): GroupParticipant | null {
  if (!isRecord(value)) {
    return null;
  }
  const { userId, joinedAt, live, media } = value;
  if (!isId(userId) || typeof joinedAt !== 'string' || typeof live !== 'boolean') {
    return null;
  }
  const sources = readSources(value.sources);
  const { nickname, avatar } = value;
  return {
    userId,
    joinedAt,
    live,
    media: readGroupMediaState(media),
    ...(sources ? { sources } : {}),
    ...(typeof nickname === 'string' && nickname.length > 0 && nickname.length <= MAX_NICKNAME_LENGTH ? { nickname } : {}),
    ...(isEpoch(avatar) ? { avatar } : {}),
  };
}

function readParticipants(value: unknown): GroupParticipant[] | null {
  if (!Array.isArray(value) || value.length > MAX_PARTICIPANTS) {
    return null;
  }
  const participants = new Map<string, GroupParticipant>();
  for (const entry of value) {
    const participant = readParticipant(entry);
    if (!participant || participants.has(participant.userId)) {
      return null;
    }
    participants.set(participant.userId, participant);
  }
  return [...participants.values()];
}

export function readGroupCallState(payload: unknown): GroupCallServerState | null {
  if (!isRecord(payload)) {
    return null;
  }
  const { callId, origin, roomId, kind, topology, epoch, createdAt, degrade, resumable } = payload;
  if (!isCallId(callId) || !isOneOf(ORIGINS, origin) || !(roomId === null || isId(roomId)) || !isCallKind(kind)) {
    return null;
  }
  if (!isOneOf(TOPOLOGIES, topology) || !isEpoch(epoch) || typeof createdAt !== 'string' || !isOneOf(DEGRADES, degrade)) {
    return null;
  }
  const participants = readParticipants(payload.participants);
  if (!participants) {
    return null;
  }
  return { callId, origin, roomId, kind, topology, epoch, createdAt, degrade, participants, resumable: resumable === true };
}

export function readGroupKeyPayload(payload: unknown): GroupCallKeyPayload | null {
  if (!isRecord(payload)) {
    return null;
  }
  const { callId, epoch, from, envelope } = payload;
  if (!isCallId(callId) || !isEpoch(epoch) || !isId(from)) {
    return null;
  }
  if (typeof envelope !== 'string' || envelope.length === 0 || envelope.length > MAX_GROUP_KEY_ENVELOPE_LENGTH) {
    return null;
  }
  return { callId, epoch, from, envelope };
}

export function sanitizeGroupEndReason(reason: unknown): GroupCallEndReasonWire {
  return isOneOf(END_REASONS, reason) ? reason : 'completed';
}

export function sanitizeGroupLeftReason(reason: unknown): GroupCallLeftReasonWire {
  return isOneOf(LEFT_REASONS, reason) ? reason : 'left';
}

export function otherParticipants(state: GroupCallServerState, selfId: string): GroupParticipant[] {
  return state.participants.filter((participant) => participant.userId !== selfId);
}
