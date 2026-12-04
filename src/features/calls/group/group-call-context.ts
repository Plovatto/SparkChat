import { createContext, use } from 'react';
import type { CallKind } from '@lib/e2ee/call-crypto';
import type { RoomSummary } from '@lib/socket';
import type { SimulcastLayer } from '../api/sfu-api';
import { EMPTY_GROUP_SNAPSHOT, type GroupCallSnapshot, type GroupInviteTarget } from './group-call-controller';

export const MAX_GROUP_CALL_PARTICIPANTS = 8;

export interface GroupCallApi {
  snapshot: GroupCallSnapshot;
  active: boolean;
  canStart: (room: RoomSummary) => boolean;
  roomTitle: (roomId: string | null) => string;
  start: (roomId: string, kind: CallKind) => void;
  join: (callId: string) => void;
  decline: (callId: string) => void;
  leave: () => void;
  toggleMute: () => void;
  toggleCamera: () => void;
  toggleScreen: () => void;
  setMovieMode: (movie: boolean) => void;
  canFlipCamera: boolean;
  flipCamera: () => void;
  canChangeScreenSource: boolean;
  changeScreenSource: () => void;
  screenBusy: boolean;
  dismissScreenBusy: () => void;
  setPreferredLayer: (userId: string, layer: SimulcastLayer) => void;
  dismiss: () => void;
  inviteTarget: GroupInviteTarget | null;
  inviteOpen: boolean;
  openInvite: () => void;
  closeInvite: () => void;
  invite: (userId: string) => void;
  minimized: boolean;
  setMinimized: (minimized: boolean) => void;
}

const NOOP_API: GroupCallApi = {
  snapshot: EMPTY_GROUP_SNAPSHOT,
  active: false,
  canStart: () => false,
  roomTitle: () => '',
  start: () => undefined,
  join: () => undefined,
  decline: () => undefined,
  leave: () => undefined,
  toggleMute: () => undefined,
  toggleCamera: () => undefined,
  toggleScreen: () => undefined,
  setMovieMode: () => undefined,
  canFlipCamera: false,
  flipCamera: () => undefined,
  canChangeScreenSource: false,
  changeScreenSource: () => undefined,
  screenBusy: false,
  dismissScreenBusy: () => undefined,
  setPreferredLayer: () => undefined,
  dismiss: () => undefined,
  inviteTarget: null,
  inviteOpen: false,
  openInvite: () => undefined,
  closeInvite: () => undefined,
  invite: () => undefined,
  minimized: false,
  setMinimized: () => undefined,
};

export const GroupCallContext = createContext<GroupCallApi>(NOOP_API);

export function useGroupCall(): GroupCallApi {
  return use(GroupCallContext);
}

export function isGroupCallRoom(room: RoomSummary): boolean {
  return room.type !== 'private' && room.participants.length <= MAX_GROUP_CALL_PARTICIPANTS;
}
