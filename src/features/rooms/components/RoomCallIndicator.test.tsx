import { render, screen } from '@testing-library/react';
import type * as ReactI18next from 'react-i18next';
import { describe, expect, it, vi } from 'vitest';
import { GroupCallContext, type GroupRoomCall } from '@features/calls';
import { fakeGroupApi } from '../../../test/fake-group-api';
import { RoomCallIndicator } from './RoomCallIndicator';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactI18next>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

function live(kind: GroupRoomCall['kind']): GroupRoomCall {
  return { roomId: 'room-1', callId: 'AbCdEfGhIjKlMnOpQrSt_-', kind, participants: ['ana'], full: false, startedAt: '2026-12-06T10:00:00.000Z' };
}

function renderIndicator(roomId: string, call: GroupRoomCall | null) {
  return render(
    <GroupCallContext value={fakeGroupApi({ api: { roomCall: (id) => (id === call?.roomId ? call : null) } })}>
      <RoomCallIndicator roomId={roomId} />
    </GroupCallContext>,
  );
}

describe('RoomCallIndicator', () => {
  it('labels the room that has a live call', () => {
    renderIndicator('room-1', live('voice'));
    const indicator = screen.getByRole('img', { name: 'calls.group.room.title' });
    expect(indicator.getAttribute('data-tone')).toBe('success');
  });

  it('marks a video call as well', () => {
    renderIndicator('room-1', live('video'));
    expect(screen.getByRole('img', { name: 'calls.group.room.title' })).toBeTruthy();
  });

  it('shows nothing for a room without a live call', () => {
    const { container } = renderIndicator('room-2', live('voice'));
    expect(container.textContent).toBe('');
    expect(container.querySelector('[role="img"]')).toBeNull();
  });
});
