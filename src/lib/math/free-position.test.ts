import { describe, expect, it } from 'vitest';
import { parseFreePosition, placeInArea, positionInArea } from './free-position';

const area = { left: 8, top: 8, width: 984, height: 684 };
const size = { width: 440, height: 128 };

describe('placeInArea', () => {
  it('spreads the position over the room left by the element', () => {
    expect(placeInArea({ x: 0, y: 0 }, size, area)).toEqual({ left: 8, top: 8 });
    expect(placeInArea({ x: 1, y: 1 }, size, area)).toEqual({ left: 552, top: 564 });
    expect(placeInArea({ x: 0.5, y: 0.5 }, size, area)).toEqual({ left: 280, top: 286 });
  });

  it('centres an element larger than the area so the overflow is shared by both sides', () => {
    expect(placeInArea({ x: 1, y: 0 }, { width: 1004, height: 704 }, area)).toEqual({ left: -2, top: -2 });
  });
});

describe('positionInArea', () => {
  it('is the inverse of the placement', () => {
    expect(positionInArea({ left: 280, top: 286 }, size, area, null)).toEqual({ x: 0.5, y: 0.5 });
  });

  it('keeps points outside the area at the nearest edge', () => {
    expect(positionInArea({ left: -500, top: 5000 }, size, area, null)).toEqual({ x: 0, y: 1 });
  });

  it('keeps the previous ratio on an axis without room to move', () => {
    const wide = { width: area.width, height: 128 };
    expect(positionInArea({ left: 300, top: 8 }, wide, area, { x: 0.9, y: 0.4 })).toEqual({ x: 0.9, y: 0 });
    expect(positionInArea({ left: 300, top: 8 }, wide, area, null)).toEqual({ x: 0.5, y: 0 });
  });
});

describe('parseFreePosition', () => {
  it('accepts stored ratios and pulls them back into range', () => {
    expect(parseFreePosition({ x: 0.25, y: 0.75 })).toEqual({ x: 0.25, y: 0.75 });
    expect(parseFreePosition({ x: -2, y: 7 })).toEqual({ x: 0, y: 1 });
  });

  it('rejects anything that is not a pair of finite numbers', () => {
    for (const value of [null, undefined, 'x', 3, [], {}, { x: 1 }, { x: '0', y: 0 }, { x: Number.NaN, y: 0 }, { x: 0, y: Number.POSITIVE_INFINITY }]) {
      expect(parseFreePosition(value)).toBeNull();
    }
  });
});
