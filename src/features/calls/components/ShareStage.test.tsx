import { act, fireEvent, render, screen } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ShareStage, type ShareStageProps, type StagePerson } from './ShareStage';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@features/profile-photos/components/Avatar', () => ({
  Avatar: () => <span data-testid="avatar" />,
}));

class FakeTrack extends EventTarget {
  kind = 'video';
}

class FakeStream {
  readonly track = new FakeTrack();
  getVideoTracks() {
    return [this.track];
  }
  getAudioTracks() {
    return [];
  }
  getTracks() {
    return [this.track];
  }
}

function props(stream: FakeStream, patch: Partial<ShareStageProps> = {}): ShareStageProps {
  return {
    stream: stream as unknown as MediaStream,
    local: false,
    title: 'Ada is sharing',
    detail: 'A window',
    people: [{ id: 'ada', name: 'Ada', avatar: undefined, stream: null, speaking: false, muted: false, sharer: true }],
    myScreen: null,
    stageRef: createRef<HTMLDivElement>(),
    streamVideoRef: createRef<HTMLVideoElement>(),
    fullscreen: { available: false, active: false, toggle: () => undefined },
    pip: { available: false, open: false, toggle: () => undefined },
    previewHidden: false,
    paused: false,
    streamWindow: null,
    onStop: null,
    ...patch,
  };
}

describe('ShareStage frozen share', () => {
  const drawImage = vi.fn();

  beforeEach(() => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
    Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', { configurable: true, writable: true, value: null });
    Object.defineProperty(HTMLVideoElement.prototype, 'videoWidth', { configurable: true, get: () => 640 });
    Object.defineProperty(HTMLVideoElement.prototype, 'videoHeight', { configurable: true, get: () => 360 });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((() => ({ drawImage })) as unknown as HTMLCanvasElement['getContext']);
    drawImage.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('shows no overlay while the share is flowing', () => {
    render(<ShareStage {...props(new FakeStream())} />);
    expect(screen.queryByText('calls.share.pausedViewer')).toBeNull();
  });

  it('overlays the minimized message on the kept frame and clears it on resume', () => {
    const stream = new FakeStream();
    const view = render(<ShareStage {...props(stream)} />);

    view.rerender(<ShareStage {...props(stream, { paused: true })} />);
    expect(screen.getByRole('status').textContent).toContain('calls.share.pausedViewer');
    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(document.querySelector('canvas[data-frozen="true"]')).not.toBeNull();

    view.rerender(<ShareStage {...props(stream, { paused: false })} />);
    expect(screen.queryByText('calls.share.pausedViewer')).toBeNull();
    expect(document.querySelector('canvas[data-frozen="true"]')).toBeNull();
  });

  it('keeps the last frame when the received track is muted and releases it on unmute', () => {
    const stream = new FakeStream();
    render(<ShareStage {...props(stream)} />);
    expect(document.querySelector('canvas[data-frozen="true"]')).toBeNull();

    act(() => {
      stream.track.dispatchEvent(new Event('mute'));
    });
    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(document.querySelector('canvas[data-frozen="true"]')).not.toBeNull();

    act(() => {
      stream.track.dispatchEvent(new Event('unmute'));
    });
    expect(document.querySelector('canvas[data-frozen="true"]')).toBeNull();
  });

  it('never overlays the sharer own preview', () => {
    render(<ShareStage {...props(new FakeStream(), { local: true, paused: true })} />);
    expect(screen.queryByText('calls.share.pausedViewer')).toBeNull();
    expect(document.querySelector('canvas')).toBeNull();
  });
});

describe('ShareStage self view', () => {
  beforeEach(() => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
    Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', { configurable: true, writable: true, value: null });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function camera(facingMode?: string): MediaStream {
    const track = Object.assign(new FakeTrack(), { getSettings: () => (facingMode ? { facingMode } : {}) });
    return { getVideoTracks: () => [track], getAudioTracks: () => [], getTracks: () => [track] } as unknown as MediaStream;
  }

  function selfVideo(facingMode?: string): HTMLVideoElement {
    const people = [
      { id: 'ada', name: 'Ada', avatar: undefined, stream: null, speaking: false, muted: false, sharer: true },
      { id: 'me', name: 'You', avatar: undefined, stream: camera(facingMode), speaking: false, muted: false, self: true },
    ];
    render(<ShareStage {...props(new FakeStream(), { people })} />);
    return screen.getByRole('button', { name: 'calls.you' }).querySelector('video') as HTMLVideoElement;
  }

  it('mirrors a front camera self view', () => {
    expect(selfVideo('user').style.transform).toBe('scaleX(-1)');
  });

  it('mirrors a desktop webcam self view', () => {
    expect(selfVideo().style.transform).toBe('scaleX(-1)');
  });

  it('does not mirror a rear camera self view', () => {
    expect(selfVideo('environment').style.transform).toBe('');
  });

  it('shows the full camera frame and never mirrors the remote camera or the share', () => {
    const people = [{ id: 'ada', name: 'Ada', avatar: undefined, stream: camera('user'), speaking: false, muted: false, sharer: true }];
    render(<ShareStage {...props(new FakeStream(), { people })} />);
    const remoteVideo = screen.getByRole('button', { name: 'Ada' }).querySelector('video') as HTMLVideoElement;
    expect(remoteVideo.style.transform).toBe('');
    expect(remoteVideo.style.objectFit).toBe('contain');
    for (const video of document.querySelectorAll('video')) {
      expect(video.style.objectFit).toBe('contain');
      if (video.closest('.sc-call-tile') === null) {
        expect(video.style.transform).toBe('');
      }
    }
  });
});

describe('ShareStage group filmstrip', () => {
  const names = ['me', 'ana', 'bob', 'cy', 'dan', 'eve'];

  function group(speaking: string[] = []): StagePerson[] {
    return names.map((id) => ({ id, name: id, avatar: undefined, stream: null, speaking: speaking.includes(id), muted: id === 'cy', self: id === 'me', sharer: id === 'ana' }));
  }

  const sizeProperties = [
    { owner: HTMLElement.prototype, name: 'offsetHeight' },
    { owner: HTMLElement.prototype, name: 'offsetWidth' },
    { owner: Element.prototype, name: 'clientHeight' },
    { owner: Element.prototype, name: 'clientWidth' },
  ] as const;
  const originalSizes = sizeProperties.map(({ owner, name }) => Object.getOwnPropertyDescriptor(owner, name));

  function stubStripSize(name: string, value: (element: HTMLElement) => number) {
    Object.defineProperty(HTMLElement.prototype, name, {
      configurable: true,
      get(this: HTMLElement) {
        return value(this);
      },
    });
  }

  function strip(): HTMLElement {
    return document.querySelector('.sc-stage-tiles') as HTMLElement;
  }

  function tileNames(): string[] {
    return Array.from(strip().querySelectorAll('.sc-call-tile:not(.sc-call-tile--more)'), (tile) => tile.getAttribute('aria-label') ?? '');
  }

  beforeEach(() => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
    Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', { configurable: true, writable: true, value: null });
    const tileSize = (element: HTMLElement) => (element.hasAttribute('data-strip-extra') ? 30 : 100);
    const stripSize = (element: HTMLElement) => (element.classList.contains('sc-stage-tiles') ? 430 : 0);
    stubStripSize('offsetHeight', tileSize);
    stubStripSize('offsetWidth', tileSize);
    stubStripSize('clientHeight', stripSize);
    stubStripSize('clientWidth', stripSize);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    sizeProperties.forEach(({ owner, name }, index) => {
      Reflect.deleteProperty(HTMLElement.prototype, name);
      const original = originalSizes[index];
      if (original) {
        Object.defineProperty(owner, name, original);
      }
    });
  });

  it('keeps the 1:1 strip without overflow tile or see all tab', () => {
    render(<ShareStage {...props(new FakeStream(), { people: group().slice(0, 2) })} />);
    expect(tileNames()).toEqual(['calls.you', 'ana']);
    expect(screen.queryByRole('button', { name: 'calls.share.moreParticipants' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'calls.share.roster.open' })).toBeNull();
  });

  it('shows the tiles that fit, pins the local user and the sharer, and counts the rest', () => {
    render(<ShareStage {...props(new FakeStream(), { people: group() })} />);
    expect(tileNames()).toEqual(['calls.you', 'ana', 'bob']);
    const more = screen.getByRole('button', { name: 'calls.share.moreParticipants' });
    expect(more.textContent).toContain('+3');
  });

  it('promotes a hidden participant who starts speaking', () => {
    const view = render(<ShareStage {...props(new FakeStream(), { people: group() })} />);
    view.rerender(<ShareStage {...props(new FakeStream(), { people: group(['dan']) })} />);
    expect(tileNames()).toEqual(['calls.you', 'ana', 'dan']);
    expect(screen.getByRole('button', { name: 'calls.share.moreParticipants' }).textContent).toContain('+3');
  });

  it('opens the participant list from the overflow tile and the see all tab and closes it with Escape', () => {
    render(<ShareStage {...props(new FakeStream(), { people: group(['bob']) })} />);
    const tab = screen.getByRole('button', { name: 'calls.share.roster.open' });
    fireEvent.click(screen.getByRole('button', { name: 'calls.share.moreParticipants' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog.querySelectorAll('li')).toHaveLength(names.length);
    expect(screen.getByRole('button', { name: 'cy · calls.mutedBadge' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'bob · calls.share.roster.speaking' })).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'calls.share.roster.close' }));
    expect(tab.getAttribute('aria-expanded')).toBe('true');

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(tab.getAttribute('aria-expanded')).toBe('false');
  });

  it('closes the participant list while the stage is fullscreen', () => {
    const base = props(new FakeStream(), { people: group() });
    const view = render(<ShareStage {...base} />);
    const tab = screen.getByRole('button', { name: 'calls.share.roster.open' });
    fireEvent.click(tab);
    expect(tab.getAttribute('aria-expanded')).toBe('true');

    view.rerender(<ShareStage {...base} fullscreen={{ ...base.fullscreen, available: true, active: true }} />);
    expect(tab.getAttribute('aria-expanded')).toBe('false');
  });

  it('puts a participant picked from the list on the main stage', () => {
    render(<ShareStage {...props(new FakeStream(), { people: group() })} />);
    fireEvent.click(screen.getByRole('button', { name: 'calls.share.roster.open' }));
    fireEvent.click(screen.getByRole('button', { name: 'eve · calls.share.roster.micOn' }));
    expect(document.querySelector('.sc-call-stage')?.getAttribute('data-focus')).toBe('person:eve');
    expect(screen.getByRole('button', { name: 'calls.share.roster.open' }).getAttribute('aria-expanded')).toBe('false');
  });
});
