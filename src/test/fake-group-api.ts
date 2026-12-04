import { vi } from 'vitest';
import { EMPTY_GROUP_SNAPSHOT, type GroupCallApi, type GroupCallSnapshot, type GroupMediaSnapshot } from '@features/calls/group';

export interface GroupApiPatch {
  snapshot?: Partial<GroupCallSnapshot>;
  media?: Partial<GroupMediaSnapshot>;
  api?: Partial<GroupCallApi>;
}

export function fakeGroupApi({ snapshot = {}, media = {}, api = {} }: GroupApiPatch = {}): GroupCallApi {
  const merged: GroupCallSnapshot = { ...EMPTY_GROUP_SNAPSHOT, phase: 'active', callId: 'call-1', roomId: 'room-1', kind: 'video', ...snapshot, media: { ...EMPTY_GROUP_SNAPSHOT.media, ...media } };
  return {
    snapshot: merged,
    active: merged.phase === 'joining' || merged.phase === 'active' || merged.phase === 'reconnecting',
    canStart: () => true,
    roomTitle: () => 'Team',
    start: vi.fn(),
    join: vi.fn(),
    decline: vi.fn(),
    leave: vi.fn(),
    toggleMute: vi.fn(),
    toggleCamera: vi.fn(),
    toggleScreen: vi.fn(),
    setMovieMode: vi.fn(),
    canFlipCamera: false,
    flipCamera: vi.fn(),
    canChangeScreenSource: false,
    changeScreenSource: vi.fn(),
    screenBusy: false,
    dismissScreenBusy: vi.fn(),
    setPreferredLayer: vi.fn(),
    dismiss: vi.fn(),
    inviteTarget: null,
    inviteOpen: false,
    openInvite: vi.fn(),
    closeInvite: vi.fn(),
    invite: vi.fn(),
    minimized: false,
    setMinimized: vi.fn(),
    ...api,
  };
}
