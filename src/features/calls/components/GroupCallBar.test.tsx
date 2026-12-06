import { fireEvent, render, screen } from '@testing-library/react';
import type * as ReactI18next from 'react-i18next';
import { describe, expect, it, vi } from 'vitest';
import { fakeGroupApi, type GroupApiPatch } from '../../../test/fake-group-api';
import { CallContext, type CallApi } from '../call-context';
import { GroupCallContext } from '../group';
import { EMPTY_CALL_SNAPSHOT } from '../lib/call-controller';
import { CallStatusBar } from './CallMiniBar';
import { GroupCallBar } from './GroupCallBar';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactI18next>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

function renderBar(patch: GroupApiPatch = {}) {
  const api = fakeGroupApi({ ...patch, api: { minimized: true, ...patch.api } });
  render(
    <GroupCallContext value={api}>
      <GroupCallBar />
    </GroupCallContext>,
  );
  return api;
}

describe('GroupCallBar', () => {
  it('mutes and unmutes from the minimized bar without expanding the call', () => {
    const api = renderBar({ media: { muted: false } });
    const mute = screen.getByRole('button', { name: 'calls.mute' });
    expect(mute.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(mute);
    expect(api.toggleMute).toHaveBeenCalledTimes(1);
    expect(api.setMinimized).not.toHaveBeenCalled();
  });

  it('marks the muted microphone', () => {
    renderBar({ media: { muted: true } });
    const unmute = screen.getByRole('button', { name: 'calls.unmute' });
    expect(unmute.getAttribute('aria-pressed')).toBe('true');
    expect(unmute.getAttribute('data-muted')).toBe('true');
  });

  it('leaves the call and expands it back from the bar', () => {
    const api = renderBar();
    fireEvent.click(screen.getByRole('button', { name: 'calls.hangup' }));
    fireEvent.click(screen.getByRole('button', { name: 'calls.group.return' }));
    expect(api.leave).toHaveBeenCalledTimes(1);
    expect(api.setMinimized).toHaveBeenCalledWith(false);
  });

  it('stays hidden while the call screen is open', () => {
    const { container } = render(
      <GroupCallContext value={fakeGroupApi()}>
        <GroupCallBar />
      </GroupCallContext>,
    );
    expect(container.textContent).toBe('');
  });

  it('renders through the shared live bar with the title and the participant count', () => {
    const { container } = render(
      <GroupCallContext value={fakeGroupApi({ api: { minimized: true } })}>
        <GroupCallBar />
      </GroupCallContext>,
    );
    const bar = screen.getByRole('status');
    expect(bar.className).toContain('sc-livebar--floating');
    expect(bar.textContent).toContain('Team');
    expect(bar.textContent).toContain('calls.group.count');
    expect(container.querySelector('.sc-livebar__btn--hangup')).not.toBeNull();
  });

  it('attaches under the chat header and yields the floating bar', () => {
    const registerStatusBar = vi.fn(() => () => undefined);
    const call = { hasStatusBar: false, registerStatusBar, snapshot: EMPTY_CALL_SNAPSHOT, minimized: false, peerDisplay: () => null } as unknown as CallApi;
    const group = fakeGroupApi({ api: { minimized: true } });
    const { container } = render(
      <CallContext value={call}>
        <GroupCallContext value={group}>
          <CallStatusBar />
        </GroupCallContext>
      </CallContext>,
    );
    expect(registerStatusBar).toHaveBeenCalled();
    expect(container.querySelector('.sc-livebar--attached')).not.toBeNull();
  });

  it('hides the floating bar while the chat column shows its own', () => {
    const call = { hasStatusBar: true, registerStatusBar: vi.fn(() => () => undefined) } as unknown as CallApi;
    const { container } = render(
      <CallContext value={call}>
        <GroupCallContext value={fakeGroupApi({ api: { minimized: true } })}>
          <GroupCallBar />
        </GroupCallContext>
      </CallContext>,
    );
    expect(container.textContent).toBe('');
  });
});
