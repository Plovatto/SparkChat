import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeStream, fakeTrack } from '../../../test/fake-media';
import { GroupTile } from './GroupTile';

vi.mock('@features/profile-photos/components/Avatar', () => ({
  Avatar: ({ userId, avatarIndex }: { userId?: string | null; avatarIndex?: number }) => <span data-testid="avatar" data-user={userId ?? ''} data-avatar={avatarIndex ?? ''} />,
}));

vi.mock('./call-hooks', () => ({
  useStreamOn: () => undefined,
}));

function renderTile(video: MediaStream | null) {
  return render(<GroupTile userId="ana" name="Ana" avatar={0} video={video} speaking={false} muted={false} index={0} />);
}

function live(view: { container: HTMLElement }): string | null {
  return view.container.querySelector('.sc-call-person')?.getAttribute('data-video') ?? null;
}

describe('GroupTile live video', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps the video through a brief track mute and falls back to the avatar after the grace period', () => {
    const camera = fakeTrack('video');
    const view = renderTile(fakeStream(camera));
    expect(live(view)).toBe('true');
    act(() => camera.setMuted(true));
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(live(view)).toBe('true');
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(live(view)).toBe('false');
    act(() => camera.setMuted(false));
    expect(live(view)).toBe('true');
  });

  it('never drops to the avatar when the track unmutes inside the grace period', () => {
    const camera = fakeTrack('video');
    const view = renderTile(fakeStream(camera));
    act(() => camera.setMuted(true));
    act(() => {
      vi.advanceTimersByTime(800);
    });
    act(() => camera.setMuted(false));
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(live(view)).toBe('true');
  });

  it('shows the avatar at once when the track ends', () => {
    const camera = fakeTrack('video');
    const view = renderTile(fakeStream(camera));
    act(() => camera.end());
    expect(live(view)).toBe('false');
  });

  it('observes a video track added to the stream later, including its mute', () => {
    const stream = fakeStream();
    const added: Array<() => void> = [];
    const target = stream as unknown as { addEventListener: (type: string, listener: () => void) => void; removeEventListener: () => void };
    target.addEventListener = (type, listener) => {
      if (type === 'addtrack') {
        added.push(listener);
      }
    };
    target.removeEventListener = () => undefined;
    const view = renderTile(stream);
    expect(live(view)).toBe('false');
    const camera = fakeTrack('video');
    stream.addTrack(camera);
    act(() => added.forEach((listener) => listener()));
    expect(live(view)).toBe('true');
    act(() => camera.setMuted(true));
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(live(view)).toBe('true');
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(live(view)).toBe('false');
  });
});

describe('GroupTile identity', () => {
  it('labels the tile with the participant name and resolves the photo and preset avatar by user id', () => {
    const view = render(<GroupTile userId="ana" name="Ana" avatar={6} video={null} speaking={false} muted index={0} />);
    expect(view.container.querySelector('.sc-call-name-chip')?.textContent).toBe('Ana');
    expect(view.container.querySelector('.sc-call-name-chip__muted')).not.toBeNull();
    const avatars = screen.getAllByTestId('avatar');
    expect(avatars.length).toBeGreaterThan(0);
    for (const avatar of avatars) {
      expect(avatar.getAttribute('data-user')).toBe('ana');
      expect(avatar.getAttribute('data-avatar')).toBe('6');
    }
  });

  it('marks the own tile like the one-to-one self tile', () => {
    const view = render(<GroupTile userId="me" name="You" avatar={undefined} video={null} speaking={false} muted={false} self index={1} />);
    expect(view.container.querySelector('.sc-call-person--self')).not.toBeNull();
  });
});
