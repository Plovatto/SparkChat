import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OVERLAY_HIDE_MS, OverlayVisibility, availableItems, isPersonItem, personItem, resolveFocus, stripItems } from './stage-focus';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

const all = { stream: true, people: ['ada', 'me'], myScreen: true };

describe('stage focus', () => {
  it('lists the stream first, then every person in order and my screen', () => {
    expect(availableItems(all)).toEqual(['stream', 'person:ada', 'person:me', 'my-screen']);
    expect(availableItems({ stream: true, people: ['ada'], myScreen: false })).toEqual(['stream', 'person:ada']);
  });

  it('lists every member of a group call', () => {
    expect(availableItems({ stream: true, people: ['me', 'ada', 'bob', 'cy'], myScreen: false })).toEqual(['stream', 'person:me', 'person:ada', 'person:bob', 'person:cy']);
  });

  it('keeps a focused tile on the stage and puts the rest in the strip', () => {
    expect(resolveFocus(personItem('ada'), all)).toBe('person:ada');
    expect(stripItems(personItem('ada'), all)).toEqual(['stream', 'person:me', 'my-screen']);
    expect(stripItems('stream', all)).toEqual(['person:ada', 'person:me', 'my-screen']);
  });

  it('falls back to the stream when the focused person leaves', () => {
    expect(resolveFocus(personItem('me'), { stream: true, people: ['ada'], myScreen: false })).toBe('stream');
    expect(stripItems(personItem('me'), { stream: true, people: ['ada'], myScreen: false })).toEqual(['person:ada']);
  });

  it('falls back to the first person when there is no stream', () => {
    expect(resolveFocus('stream', { stream: false, people: ['ada', 'me'], myScreen: false })).toBe('person:ada');
  });

  it('tells person items apart from the stream and my screen', () => {
    expect(isPersonItem(personItem('ada'))).toBe(true);
    expect(isPersonItem('stream')).toBe(false);
    expect(isPersonItem('my-screen')).toBe(false);
  });
});

describe('overlay visibility', () => {
  function overlay() {
    const changes: boolean[] = [];
    const visibility = new OverlayVisibility((visible) => changes.push(visible));
    return { visibility, changes };
  }

  it('shows on activity and hides after 2.5 s without activity', () => {
    const { visibility, changes } = overlay();
    visibility.activity();
    vi.advanceTimersByTime(OVERLAY_HIDE_MS - 1);
    visibility.activity();
    vi.advanceTimersByTime(OVERLAY_HIDE_MS - 1);
    expect(visibility.isVisible).toBe(true);
    vi.advanceTimersByTime(1);
    expect(visibility.isVisible).toBe(false);
    expect(changes).toEqual([true, false]);
  });

  it('stays open while the pointer is over the controls and resumes the timer after', () => {
    const { visibility } = overlay();
    visibility.activity();
    visibility.holdOpen(true);
    vi.advanceTimersByTime(OVERLAY_HIDE_MS * 3);
    expect(visibility.isVisible).toBe(true);
    visibility.holdOpen(false);
    vi.advanceTimersByTime(OVERLAY_HIDE_MS);
    expect(visibility.isVisible).toBe(false);
  });

  it('toggles on tap and cancels timers on dispose', () => {
    const { visibility, changes } = overlay();
    visibility.toggle();
    visibility.toggle();
    expect(changes).toEqual([true, false]);
    visibility.toggle();
    visibility.dispose();
    vi.advanceTimersByTime(OVERLAY_HIDE_MS * 2);
    expect(visibility.isVisible).toBe(true);
  });
});
