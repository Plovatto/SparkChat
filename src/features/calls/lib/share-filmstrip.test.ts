import { describe, expect, it } from 'vitest';
import { filmstripCapacity, noteSpeakers, planFilmstrip, type FilmstripItem } from './share-filmstrip';

function items(keys: string[], pinned: string[] = []): FilmstripItem[] {
  return keys.map((key) => ({ key, pinned: pinned.includes(key) }));
}

const group = items(['me', 'ana', 'bob', 'cy', 'dan', 'eve'], ['me']);

describe('planFilmstrip', () => {
  it('shows everyone in their order when they fit', () => {
    expect(planFilmstrip(items(['ada', 'me']), 4, {})).toEqual({ visible: ['ada', 'me'], hidden: [] });
    expect(planFilmstrip(group, 6, {})).toEqual({ visible: ['me', 'ana', 'bob', 'cy', 'dan', 'eve'], hidden: [] });
  });

  it('keeps the last slot for the overflow tile and hides the rest', () => {
    expect(planFilmstrip(group, 4, {})).toEqual({ visible: ['me', 'ana', 'bob'], hidden: ['cy', 'dan', 'eve'] });
  });

  it('always hides at least two people so the overflow tile never stands for one', () => {
    const plan = planFilmstrip(group, 5, {});
    expect(plan.hidden).toHaveLength(2);
    expect(plan.visible).toHaveLength(4);
  });

  it('promotes a hidden speaker into the slot of the least recently active person', () => {
    const recency = noteSpeakers(noteSpeakers({}, ['ana']), ['bob']);
    const before = planFilmstrip(group, 4, recency);
    expect(before.visible).toEqual(['me', 'ana', 'bob']);
    const after = planFilmstrip(group, 4, noteSpeakers(recency, ['dan']), before.visible);
    expect(after.visible).toEqual(['me', 'dan', 'bob']);
    expect(after.hidden).toEqual(['ana', 'cy', 'eve']);
  });

  it('never hides pinned tiles such as the local user or the sharer', () => {
    const pinned = items(['me', 'ana', 'bob', 'cy', 'sharer', 'eve'], ['me', 'sharer']);
    const plan = planFilmstrip(pinned, 4, noteSpeakers({}, ['ana', 'bob', 'cy', 'eve']));
    expect(plan.visible).toEqual(expect.arrayContaining(['me', 'sharer']));
    expect(plan.visible).toHaveLength(3);
  });

  it('keeps every pinned tile even when they alone exceed the room', () => {
    const plan = planFilmstrip(items(['me', 'sharer', 'ana', 'bob'], ['me', 'sharer']), 1, {});
    expect(plan.visible).toEqual(['me', 'sharer']);
    expect(plan.hidden).toEqual(['ana', 'bob']);
  });

  it('shows the single hidden person instead of an overflow tile for one', () => {
    const plan = planFilmstrip(items(['me', 'sharer', 'ana'], ['me', 'sharer']), 2, {});
    expect(plan).toEqual({ visible: ['me', 'sharer', 'ana'], hidden: [] });
  });

  it('keeps tiles in place when the plan is replayed with its own result', () => {
    const recency = noteSpeakers({}, ['eve']);
    const first = planFilmstrip(group, 4, recency, ['me', 'ana', 'bob']);
    expect(first.visible).toEqual(['me', 'ana', 'eve']);
    expect(planFilmstrip(group, 4, recency, first.visible)).toEqual(first);
  });

  it('fills the slot of someone who left the call', () => {
    const without = items(['me', 'bob', 'cy', 'dan', 'eve'], ['me']);
    expect(planFilmstrip(without, 4, {}, ['me', 'ana', 'bob']).visible).toEqual(['me', 'cy', 'bob']);
  });
});

describe('noteSpeakers', () => {
  it('marks the current speakers as the most recent', () => {
    const first = noteSpeakers({}, ['ana']);
    const second = noteSpeakers(first, ['bob', 'cy']);
    expect(second.ana).toBeLessThan(second.bob ?? 0);
    expect(second.bob).toBe(second.cy);
  });

  it('returns the same record when nobody speaks', () => {
    const recency = noteSpeakers({}, ['ana']);
    expect(noteSpeakers(recency, [])).toBe(recency);
  });
});

describe('filmstripCapacity', () => {
  it('counts how many tiles fit along the strip', () => {
    expect(filmstripCapacity({ length: 784, tile: 145, gap: 12 })).toBe(5);
    expect(filmstripCapacity({ length: 336, tile: 96, gap: 8 })).toBe(3);
  });

  it('leaves room for extra controls such as the see all tab', () => {
    expect(filmstripCapacity({ length: 784, tile: 145, gap: 12, reserved: [36] })).toBe(4);
  });

  it('always offers at least one slot', () => {
    expect(filmstripCapacity({ length: 60, tile: 145, gap: 12 })).toBe(1);
  });

  it('cannot measure a hidden strip', () => {
    expect(filmstripCapacity({ length: 0, tile: 145, gap: 12 })).toBeNull();
    expect(filmstripCapacity({ length: 500, tile: 0, gap: 12 })).toBeNull();
  });
});
