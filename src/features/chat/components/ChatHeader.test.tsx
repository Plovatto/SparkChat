import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RoomParticipant, RoomSummary } from '@lib/socket';
import { ChatHeader } from './ChatHeader';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@features/theme', () => ({
  useTheme: () => ({ theme: new Proxy({}, { get: () => '#123456' }) }),
}));

vi.mock('@features/profile-photos/components/Avatar', () => ({
  Avatar: ({ children }: { children?: React.ReactNode }) => <span data-testid="avatar">{children}</span>,
}));

const calls = vi.hoisted(() => {
  const mocks: {
    call: { canCall: () => boolean; snapshot: { state: object }; startCall: (room: unknown, kind: string) => void } | null;
    group: { active: boolean; roomCall?: (roomId: string) => unknown; join?: (callId: string, kind: string) => void };
  } = { call: null, group: { active: false } };
  return mocks;
});

vi.mock('@features/calls', () => ({
  useOptionalCall: () => calls.call,
  useGroupCall: () => calls.group,
  blocksNewCall: () => false,
}));

vi.mock('@features/rooms', async () => import('@features/rooms/utils/room-display'));

vi.mock('../hooks/useGroupInviteLink', () => ({
  useGroupInviteLink: () => ({ isAvailable: false, createLink: () => Promise.resolve(null) }),
}));

function participant(id: string, nickname: string, status: 'online' | 'offline', statusText: string | null = null): RoomParticipant {
  return { id, nickname, avatar: 0, status, statusText, lastSeen: '', isAdmin: false };
}

function privateRoom(other: RoomParticipant): RoomSummary {
  return {
    id: 'room-1',
    type: 'private',
    participants: [participant('me', 'Me', 'online'), other],
    lastMessage: null,
    unreadCount: 0,
    mentionCount: 0,
    blockedBy: {},
    isBlockedBy: false,
    userBlocked: false,
    isMutuallyBlocked: false,
  };
}

function duplicateKeyErrors(calls: unknown[][]): unknown[][] {
  return calls.filter((call) => call.some((part) => typeof part === 'string' && part.includes('same key')));
}

describe('ChatHeader', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    calls.call = null;
    calls.group = { active: false };
  });

  it.each([
    ['offline', participant('u1', 'Joana', 'offline')],
    ['online', participant('u1', 'Joana', 'online')],
  ])('renders the %s presence without duplicate React keys', (status, other) => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const { rerender } = render(<ChatHeader room={privateRoom(other)} currentUserId="me" onBack={vi.fn()} onOpenInfo={vi.fn()} />);
    rerender(<ChatHeader room={privateRoom(participant('u1', 'Joana', status === 'online' ? 'offline' : 'online'))} currentUserId="me" onBack={vi.fn()} onOpenInfo={vi.fn()} />);

    expect(screen.getByText('Joana')).toBeTruthy();
    expect(duplicateKeyErrors(errorSpy.mock.calls)).toEqual([]);
  });

  describe('group call button', () => {
    const live = { callId: 'AbCdEfGhIjKlMnOpQrSt_-', kind: 'video', participants: ['ana'], full: false };

    function groupRoom(): RoomSummary {
      return { ...privateRoom(participant('u1', 'Joana', 'online')), type: 'group', name: 'Team' };
    }

    function setup(roomCall: unknown) {
      const startCall = vi.fn();
      const join = vi.fn();
      calls.call = { canCall: () => true, snapshot: { state: {} }, startCall };
      calls.group = { active: false, roomCall: () => roomCall, join };
      render(<ChatHeader room={groupRoom()} currentUserId="me" onBack={vi.fn()} onOpenInfo={vi.fn()} />);
      return { startCall, join };
    }

    it('starts a call when the group has none', () => {
      const { startCall, join } = setup(null);
      fireEvent.click(screen.getByRole('button', { name: 'chat.header.voiceCall' }));
      expect(startCall).toHaveBeenCalledWith(expect.objectContaining({ id: 'room-1' }), 'voice');
      expect(join).not.toHaveBeenCalled();
    });

    it('joins the live call instead of starting another one', () => {
      const { startCall, join } = setup(live);
      fireEvent.click(screen.getByRole('button', { name: 'calls.group.room.joinTitle' }));
      expect(join).toHaveBeenCalledWith(live.callId, 'video');
      expect(startCall).not.toHaveBeenCalled();
    });

    it('disables the button when the live call is full', () => {
      setup({ ...live, full: true });
      const button = screen.getByRole('button', { name: 'calls.group.room.joinTitle' });
      expect(button).toHaveProperty('disabled', true);
      expect(button.getAttribute('title')).toBe('calls.group.room.titleFull');
    });
  });
});
