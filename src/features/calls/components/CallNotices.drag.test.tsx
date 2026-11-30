import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CallContext, type CallApi } from '../call-context';
import { EMPTY_CALL_SNAPSHOT, type CallSnapshot } from '../lib/call-controller';
import { CallNotices } from './CallNotices';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@lib/i18n/app-i18n', () => ({
  translate: (key: string) => key,
}));

vi.mock('@lib/api/api-error', () => ({
  translateErrorPayload: () => 'error',
}));

const STORAGE_KEY = 'chatCallNoticePosition';
const METRICS = ['offsetLeft', 'offsetTop', 'offsetWidth', 'offsetHeight'] as const;

interface Frame {
  offsetLeft: number;
  offsetTop: number;
  offsetWidth: number;
  offsetHeight: number;
}

const frame = (offsetLeft: number, offsetTop: number, offsetWidth: number, offsetHeight: number): Frame => ({ offsetLeft, offsetTop, offsetWidth, offsetHeight });

let regionFrame = frame(280, 560, 440, 128);
let boundsFrame = frame(8, 8, 984, 684);

const otherDevice: CallSnapshot['otherDevice'] = { callId: 'c', peerId: 'p', kind: 'voice', roomId: 'r', role: 'caller', answeredAt: null };

function apiFor(patch: Partial<CallSnapshot>) {
  return {
    snapshot: { ...EMPTY_CALL_SNAPSHOT, ...patch },
    minimized: false,
    dismissNotice: vi.fn(),
    transferHere: vi.fn(),
    endOtherDeviceCall: vi.fn(),
  } as unknown as CallApi;
}

function tree(api: CallApi) {
  return (
    <CallContext value={api}>
      <CallNotices />
    </CallContext>
  );
}

function renderNotice(patch: Partial<CallSnapshot> = { otherDevice }) {
  const api = apiFor(patch);
  const view = render(tree(api));
  const region = () => view.container.querySelector<HTMLElement>('.sc-call-toast-region') as HTMLElement;
  return { api, view, region };
}

const stored = (): unknown => JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null');

function drag(target: Element, from: [number, number], to: [number, number], pointerType = 'mouse') {
  fireEvent.pointerDown(target, { pointerId: 1, pointerType, button: 0, clientX: from[0], clientY: from[1] });
  fireEvent.pointerMove(target, { pointerId: 1, pointerType, clientX: to[0], clientY: to[1] });
  fireEvent.pointerUp(target, { pointerId: 1, pointerType, clientX: to[0], clientY: to[1] });
}

beforeEach(() => {
  regionFrame = frame(280, 560, 440, 128);
  boundsFrame = frame(8, 8, 984, 684);
  localStorage.clear();
  for (const metric of METRICS) {
    Object.defineProperty(HTMLElement.prototype, metric, {
      configurable: true,
      get(this: HTMLElement) {
        if (this.classList.contains('sc-call-toast-region')) {
          return regionFrame[metric];
        }
        return this.classList.contains('sc-call-toast-bounds') ? boundsFrame[metric] : 0;
      },
    });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const metric of METRICS) {
    Reflect.deleteProperty(HTMLElement.prototype, metric);
  }
});

describe('CallNotices call on another device placement', () => {
  it('stays in the default place until the user moves it', () => {
    const { region } = renderNotice();
    expect(region().style.transform).toBe('');
    expect(stored()).toBeNull();
  });

  it.each(['mouse', 'touch', 'pen'])('follows a %s drag and remembers where it was left', (pointerType) => {
    const { region } = renderNotice();
    drag(screen.getByText('calls.otherDeviceHint'), [500, 600], [400, 300], pointerType);
    expect(region().style.transform).toBe('translate3d(-100px, -300px, 0)');
    expect(stored()).toEqual({ x: 172 / 544, y: 252 / 556 });
  });

  it('ignores a tap that barely moves', () => {
    const { region } = renderNotice();
    drag(screen.getByText('calls.otherDeviceHint'), [500, 600], [503, 603]);
    expect(region().style.transform).toBe('');
    expect(stored()).toBeNull();
  });

  it('leaves the action buttons to be clicked, even when the finger slides on them', () => {
    const { api, region } = renderNotice();
    for (const name of ['calls.transferHere', 'calls.otherDeviceEnd']) {
      const button = screen.getByRole('button', { name });
      drag(button, [500, 600], [400, 300], 'touch');
      fireEvent.click(button);
    }
    expect(region().style.transform).toBe('');
    expect(api.transferHere).toHaveBeenCalledTimes(1);
    expect(api.endOtherDeviceCall).toHaveBeenCalledTimes(1);
  });

  it('ignores secondary buttons, other pointers and moves after release', () => {
    const { region } = renderNotice();
    const text = screen.getByText('calls.otherDeviceHint');
    fireEvent.pointerDown(text, { pointerId: 1, button: 2, clientX: 500, clientY: 600 });
    fireEvent.pointerMove(text, { pointerId: 1, clientX: 400, clientY: 300 });
    expect(region().style.transform).toBe('');

    fireEvent.pointerDown(text, { pointerId: 1, button: 0, clientX: 500, clientY: 600 });
    fireEvent.pointerDown(text, { pointerId: 2, button: 0, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(text, { pointerId: 2, clientX: 400, clientY: 300 });
    expect(region().style.transform).toBe('');

    fireEvent.pointerMove(text, { pointerId: 1, clientX: 490, clientY: 590 });
    fireEvent.pointerCancel(text, { pointerId: 1 });
    fireEvent.pointerMove(text, { pointerId: 1, clientX: 100, clientY: 100 });
    expect(region().style.transform).toBe('translate3d(-10px, -10px, 0)');
    expect(region().hasAttribute('data-motion')).toBe(false);
  });

  it('marks the drag while it lasts and captures the pointer', () => {
    const capture = vi.fn();
    const { region } = renderNotice();
    region().setPointerCapture = capture;
    const text = screen.getByText('calls.otherDeviceHint');
    fireEvent.pointerDown(text, { pointerId: 4, button: 0, clientX: 500, clientY: 600 });
    fireEvent.pointerMove(text, { pointerId: 4, clientX: 500, clientY: 500 });
    expect(capture).toHaveBeenCalledWith(4);
    expect(region().getAttribute('data-motion')).toBe('drag');
    fireEvent.pointerUp(text, { pointerId: 4, clientX: 500, clientY: 500 });
    expect(region().hasAttribute('data-motion')).toBe(false);
  });

  it('never leaves the visible area', () => {
    const { region } = renderNotice();
    drag(screen.getByText('calls.otherDeviceHint'), [500, 600], [-2000, -2000]);
    expect(region().style.transform).toBe('translate3d(-272px, -552px, 0)');
    expect(stored()).toEqual({ x: 0, y: 0 });
    drag(screen.getByText('calls.otherDeviceHint'), [10, 10], [4000, 4000]);
    expect(region().style.transform).toBe('translate3d(272px, 4px, 0)');
    expect(stored()).toEqual({ x: 1, y: 1 });
  });

  it('comes back where it was left on this device', () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ x: 1, y: 0 }));
    const { region } = renderNotice();
    expect(region().style.transform).toBe('translate3d(272px, -552px, 0)');
  });

  it('fits itself again after a resize or rotation without forgetting the choice', () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ x: 1, y: 0 }));
    const { region } = renderNotice();

    regionFrame = frame(150, 220, 440, 128);
    boundsFrame = frame(8, 8, 724, 344);
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });

    expect(region().style.transform).toBe('translate3d(142px, -212px, 0)');
    expect(stored()).toEqual({ x: 1, y: 0 });
  });

  it('moves with the arrow keys from its handle without scrolling the page', () => {
    const { region } = renderNotice();
    const handle = screen.getByRole('button', { name: 'calls.otherDeviceMove' });

    expect(fireEvent.keyDown(handle, { key: 'ArrowUp' })).toBe(false);
    expect(region().style.transform).toBe('translate3d(0px, -16px, 0)');
    expect(region().getAttribute('data-motion')).toBe('glide');

    fireEvent.keyDown(handle, { key: 'ArrowLeft', shiftKey: true });
    expect(region().style.transform).toBe('translate3d(-64px, -16px, 0)');

    fireEvent.keyDown(handle, { key: 'ArrowRight' });
    fireEvent.keyDown(handle, { key: 'ArrowDown', shiftKey: true });
    expect(region().style.transform).toBe('translate3d(-48px, 4px, 0)');
    expect(stored()).toEqual({ x: 224 / 544, y: 1 });

    expect(fireEvent.keyDown(handle, { key: 'Tab' })).toBe(true);
  });

  it('keeps the arrow keys of the action buttons untouched', () => {
    const { region } = renderNotice();
    expect(fireEvent.keyDown(screen.getByRole('button', { name: 'calls.transferHere' }), { key: 'ArrowUp' })).toBe(true);
    expect(region().style.transform).toBe('');
  });

  it.each(['altKey', 'ctrlKey', 'metaKey'])('leaves the arrow keys held with %s to the browser', (modifier) => {
    const { region } = renderNotice();
    const handle = screen.getByRole('button', { name: 'calls.otherDeviceMove' });
    expect(fireEvent.keyDown(handle, { key: 'ArrowLeft', [modifier]: true })).toBe(true);
    expect(region().style.transform).toBe('');
    expect(stored()).toBeNull();
  });

  it('can also be dragged by its handle', () => {
    const { region } = renderNotice();
    drag(screen.getByRole('button', { name: 'calls.otherDeviceMove' }), [700, 580], [700, 480], 'touch');
    expect(region().style.transform).toBe('translate3d(0px, -100px, 0)');
  });

  it('falls back to the default place when the saved value is unusable', () => {
    localStorage.setItem(STORAGE_KEY, '{broken');
    expect(renderNotice().region().style.transform).toBe('');
  });

  it('still moves when storage is blocked', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    const { region } = renderNotice();
    drag(screen.getByText('calls.otherDeviceHint'), [500, 600], [500, 500]);
    expect(region().style.transform).toBe('translate3d(0px, -100px, 0)');
  });

  it('keeps every other notice in its usual place', () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ x: 0, y: 0 }));
    const { view, region } = renderNotice({ notice: { kind: 'transferred' } });
    expect(region().style.transform).toBe('');
    expect(region().hasAttribute('data-movable')).toBe(false);
    expect(screen.queryByRole('button', { name: 'calls.otherDeviceMove' })).toBeNull();
    drag(screen.getByText('calls.notice.transferred'), [500, 600], [400, 300]);
    expect(region().style.transform).toBe('');
    view.rerender(tree(apiFor({ otherDevice })));
    expect(region().getAttribute('data-movable')).toBe('true');
    expect(region().style.transform).toBe('translate3d(-272px, -552px, 0)');
  });

  it('stays in the default place while leaving as the call opens on this device', () => {
    const { view, region } = renderNotice();
    view.rerender(tree(apiFor({ state: { ...EMPTY_CALL_SNAPSHOT.state, phase: 'active', callId: 'c' } })));
    expect(region().getAttribute('data-over-call')).toBe('false');
    expect(region().style.transform).toBe('');
  });

  it('does not jump while leaving as the call opens on this device', () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ x: 0, y: 0 }));
    const { view, region } = renderNotice();
    view.rerender(tree(apiFor({ state: { ...EMPTY_CALL_SNAPSHOT.state, phase: 'active', callId: 'c' } })));
    expect(region().getAttribute('data-over-call')).toBe('false');
    expect(region().style.transform).toBe('translate3d(-272px, -552px, 0)');
  });
});
