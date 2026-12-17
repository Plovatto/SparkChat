import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resetBackLayersForTests } from '@hooks/useBackLayer';
import { MediaViewer } from './MediaViewer';
import type { MediaViewerItem } from './media-viewer-items';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@features/profile-photos/components/Avatar', () => ({ Avatar: () => null }));

vi.mock('../GalleryMediaTile', () => ({ GalleryMediaTile: () => null }));

vi.mock('@lib/e2ee', () => ({
  decryptMediaContentIfNeeded: vi.fn((content: string) => Promise.resolve(content)),
  downloadMessageMedia: vi.fn(),
}));

vi.mock('@hooks/useClipboardCopy', () => ({
  useClipboardCopy: () => ({ copy: vi.fn(), isCopied: () => false }),
}));

function photo(id: string): MediaViewerItem {
  return {
    id,
    kind: 'image',
    content: `blob:http://localhost/${id}`,
    roomId: '',
    fileMeta: null,
    caption: null,
    senderId: '',
    senderName: id,
    senderAvatar: undefined,
    timestamp: '',
    isGif: false,
    directUrl: `blob:http://localhost/${id}`,
  };
}

const ITEMS = [photo('first'), photo('second')];

function frame(): HTMLElement {
  return document.querySelector('.sc-viewer__frame') as HTMLElement;
}

function viewer(): HTMLElement {
  return document.querySelector('.sc-viewer') as HTMLElement;
}

function tap(x = 0, y = 0) {
  const pointer = { pointerId: 1, isPrimary: true, button: 0, clientX: x, clientY: y };
  fireEvent.pointerDown(frame(), pointer);
  fireEvent.pointerUp(frame(), pointer);
}

beforeEach(() => {
  Element.prototype.scrollTo = () => undefined;
  resetBackLayersForTests();
  window.history.replaceState(null, '');
});

describe('MediaViewer', () => {
  it('zooms in and out with a double tap', () => {
    render(<MediaViewer isOpen items={ITEMS} startIndex={0} onClose={vi.fn()} />);

    tap();
    tap();
    expect(viewer().dataset['zoomed']).toBe('true');

    tap();
    tap();
    expect(viewer().dataset['zoomed']).toBe('false');
  });

  it('zooms with the wheel and keeps the page still', () => {
    render(<MediaViewer isOpen items={ITEMS} startIndex={0} onClose={vi.fn()} />);

    const wasNotPrevented = fireEvent.wheel(frame(), { deltaY: -200 });

    expect(wasNotPrevented).toBe(false);
    expect(viewer().dataset['zoomed']).toBe('true');
  });

  it('zooms with two fingers without changing the photo', () => {
    render(<MediaViewer isOpen items={ITEMS} startIndex={0} onClose={vi.fn()} />);

    fireEvent.pointerDown(frame(), { pointerId: 1, isPrimary: true, button: 0, clientX: 100, clientY: 100 });
    fireEvent.pointerDown(frame(), { pointerId: 2, isPrimary: false, button: 0, clientX: 200, clientY: 100 });
    fireEvent.pointerMove(frame(), { pointerId: 2, clientX: 300, clientY: 100 });
    fireEvent.pointerUp(frame(), { pointerId: 2, clientX: 300, clientY: 100 });
    fireEvent.pointerUp(frame(), { pointerId: 1, clientX: 100, clientY: 100 });

    expect(screen.getByText('200%')).toBeTruthy();
    expect(screen.getByText('first')).toBeTruthy();
  });

  it('changes the photo with a swipe and drops the zoom of the previous one', () => {
    render(<MediaViewer isOpen items={ITEMS} startIndex={0} onClose={vi.fn()} />);

    fireEvent.pointerDown(frame(), { pointerId: 1, isPrimary: true, button: 0, clientX: 200, clientY: 100 });
    fireEvent.pointerMove(frame(), { pointerId: 1, clientX: 80, clientY: 100 });
    fireEvent.pointerUp(frame(), { pointerId: 1, clientX: 80, clientY: 100 });

    expect(screen.getByText('second')).toBeTruthy();
    expect(viewer().dataset['zoomed']).toBe('false');
  });

  it('closes only the viewer on top with Escape', () => {
    const closeBelow = vi.fn();
    const closeTop = vi.fn();
    render(<MediaViewer isOpen items={ITEMS} startIndex={0} onClose={closeBelow} />);
    render(<MediaViewer isOpen items={[photo('profile')]} startIndex={0} onClose={closeTop} />);

    fireEvent.keyDown(document, { key: 'Escape' });

    expect(closeTop).toHaveBeenCalledTimes(1);
    expect(closeBelow).not.toHaveBeenCalled();
  });

  it('zooms when only one finger lands on the photo', () => {
    render(<MediaViewer isOpen items={ITEMS} startIndex={0} onClose={vi.fn()} />);
    const stage = document.querySelector('.sc-viewer__stage') as HTMLElement;

    fireEvent.pointerDown(frame(), { pointerId: 1, isPrimary: true, button: 0, clientX: 100, clientY: 100 });
    fireEvent.pointerDown(stage, { pointerId: 2, isPrimary: false, button: 0, clientX: 200, clientY: 100 });
    fireEvent.pointerMove(stage, { pointerId: 2, clientX: 300, clientY: 100 });

    expect(viewer().dataset['zoomed']).toBe('true');
  });

  it('drops the zoom when the photo on screen is replaced', () => {
    const { rerender } = render(<MediaViewer isOpen items={ITEMS} startIndex={0} onClose={vi.fn()} />);
    tap();
    tap();

    rerender(<MediaViewer isOpen items={[photo('second')]} startIndex={0} onClose={vi.fn()} />);

    expect(viewer().dataset['zoomed']).toBe('false');
  });

  it('stays on the page when a video of its own goes fullscreen', () => {
    const { rerender } = render(<MediaViewer isOpen items={ITEMS} startIndex={0} onClose={vi.fn()} />);
    const opened = viewer();
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => document.createElement('video') });

    try {
      rerender(<MediaViewer isOpen items={[...ITEMS]} startIndex={0} onClose={vi.fn()} />);

      expect(viewer()).toBe(opened);
      expect(opened.isConnected).toBe(true);
    } finally {
      Reflect.deleteProperty(document, 'fullscreenElement');
    }
  });

  it('closes with the back button of the device', async () => {
    const onClose = vi.fn();
    render(<MediaViewer isOpen items={ITEMS} startIndex={0} onClose={onClose} />);
    await act(() => Promise.resolve());

    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate', { state: null }));
    });

    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
