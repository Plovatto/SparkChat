import { fireEvent, render, screen } from '@testing-library/react';
import type * as ReactI18next from 'react-i18next';
import { describe, expect, it, vi } from 'vitest';
import type { RoomParticipant, RoomSummary } from '@lib/socket';
import { fakeGroupApi } from '../../../test/fake-group-api';
import { CallContext, type CallApi } from '../call-context';
import { GroupCallContext, type GroupRoomCall } from '../group';
import { EMPTY_CALL_SNAPSHOT } from '../lib/call-controller';
import { CallStatusBar } from './CallMiniBar';
import { RoomCallBanner } from './RoomCallBanner';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactI18next>()),
  useTranslation: () => ({ t: (key: string, options?: { count?: number }) => (options?.count === undefined ? key : `${key}:${options.count}`) }),
}));

vi.mock('@features/profile-photos/components/Avatar', () => ({
  Avatar: ({ userId }: { userId?: string }) => <span data-testid="face" data-user={userId} />,
}));

const CALL_ID = 'AbCdEfGhIjKlMnOpQrSt_-';

function member(id: string, nickname: string): RoomParticipant {
  return { id, nickname, avatar: 2, status: 'online', statusText: null, lastSeen: '', isAdmin: false };
}

const ROOM = {
  id: 'room-1',
  type: 'group',
  participants: ['ana', 'bia', 'caio', 'duda', 'edu'].map((id) => member(id, id.toUpperCase())),
} as unknown as RoomSummary;

function liveCall(people: string[], kind: GroupRoomCall['kind'] = 'voice'): GroupRoomCall {
  return { roomId: 'room-1', callId: CALL_ID, kind, participants: people, full: people.length >= 8, startedAt: '2026-12-06T10:00:00.000Z' };
}

function eight(): string[] {
  return Array.from({ length: 8 }, (_, index) => `user-${index}`);
}

interface Setup {
  live?: GroupRoomCall | null;
  inCall?: 'this' | 'other' | null;
  oneToOne?: boolean;
}

function renderBanner({ live = liveCall(['ana', 'bia']), inCall = null, oneToOne = false }: Setup = {}) {
  const group = fakeGroupApi({
    snapshot: inCall ? { phase: 'active', callId: inCall === 'this' ? CALL_ID : 'other-call' } : { phase: 'idle', callId: null, roomId: null },
    api: { roomCall: () => live },
  });
  const call = { snapshot: { ...EMPTY_CALL_SNAPSHOT, state: { ...EMPTY_CALL_SNAPSHOT.state, phase: oneToOne ? 'active' : 'idle' } } } as unknown as CallApi;
  const view = render(
    <CallContext value={call}>
      <GroupCallContext value={group}>
        <RoomCallBanner room={ROOM} />
      </GroupCallContext>
    </CallContext>,
  );
  return { group, ...view };
}

describe('RoomCallBanner', () => {
  it('announces the live call with who is in it and a join button', () => {
    const { container } = renderBanner({ live: liveCall(['ana', 'bia'], 'video') });
    const bar = screen.getByRole('status');
    expect(bar.className).toContain('sc-livebar--attached');
    expect(bar.textContent).toContain('calls.group.room.title');
    expect(bar.textContent).toContain('calls.group.count:2');
    expect(screen.getAllByTestId('face').map((face) => face.getAttribute('data-user'))).toEqual(['ana', 'bia']);
    expect(container.querySelector('.sc-livebar__face[title="ANA"]')).not.toBeNull();
  });

  it('shows at most three faces and still counts everyone', () => {
    renderBanner({ live: liveCall(['ana', 'bia', 'caio', 'duda', 'edu']) });
    expect(screen.getAllByTestId('face')).toHaveLength(3);
    expect(screen.getByRole('status').textContent).toContain('calls.group.count:5');
  });

  it('joins the ongoing call with its kind from the join button', () => {
    const { group } = renderBanner({ live: liveCall(['ana'], 'video') });
    fireEvent.click(screen.getByRole('button', { name: 'calls.group.room.joinTitle' }));
    expect(group.join).toHaveBeenCalledWith(CALL_ID, 'video');
  });

  it('offers no way to join once eight people are in the call', () => {
    renderBanner({ live: liveCall(eight()) });
    expect(screen.queryByRole('button')).toBeNull();
    const bar = screen.getByRole('status');
    expect(bar.textContent).toContain('calls.group.room.titleFull');
    expect(bar.textContent).toContain('calls.group.count:8');
    expect(bar.textContent).not.toContain('calls.group.room.join');
  });

  it('renders nothing when the room has no live call', () => {
    const { container } = renderBanner({ live: null });
    expect(container.textContent).toBe('');
  });

  it('stays hidden while the viewer is in that very call', () => {
    const { container } = renderBanner({ inCall: 'this' });
    expect(container.textContent).toBe('');
  });

  it('keeps the banner but disables joining while the viewer is in another group call', () => {
    const { group } = renderBanner({ inCall: 'other' });
    const join = screen.getByRole('button', { name: 'calls.group.room.joinTitle' });
    expect(join).toHaveProperty('disabled', true);
    expect(join.getAttribute('title')).toBe('calls.alreadyInCall');
    fireEvent.click(join);
    expect(group.join).not.toHaveBeenCalled();
  });

  it('disables joining while a one to one call is going on', () => {
    renderBanner({ oneToOne: true });
    expect(screen.getByRole('button', { name: 'calls.group.room.joinTitle' })).toHaveProperty('disabled', true);
  });

  it('follows the live call as it appears and ends', () => {
    const group = fakeGroupApi({ snapshot: { phase: 'idle', callId: null }, api: { roomCall: () => null } });
    const { container, rerender } = render(
      <GroupCallContext value={group}>
        <RoomCallBanner room={ROOM} />
      </GroupCallContext>,
    );
    expect(container.textContent).toBe('');
    const live = fakeGroupApi({ snapshot: { phase: 'idle', callId: null }, api: { roomCall: () => liveCall(['ana']) } });
    rerender(
      <GroupCallContext value={live}>
        <RoomCallBanner room={ROOM} />
      </GroupCallContext>,
    );
    expect(screen.getByRole('status')).toBeTruthy();
  });

  it('takes the slot under the chat header through the status bar', () => {
    const group = fakeGroupApi({ snapshot: { phase: 'idle', callId: null }, api: { roomCall: () => liveCall(['ana']) } });
    const call = { hasStatusBar: false, registerStatusBar: vi.fn(() => () => undefined), snapshot: EMPTY_CALL_SNAPSHOT, minimized: false, peerDisplay: () => null } as unknown as CallApi;
    render(
      <CallContext value={call}>
        <GroupCallContext value={group}>
          <CallStatusBar room={ROOM} />
        </GroupCallContext>
      </CallContext>,
    );
    expect(screen.getByRole('button', { name: 'calls.group.room.joinTitle' })).toBeTruthy();
  });
});
