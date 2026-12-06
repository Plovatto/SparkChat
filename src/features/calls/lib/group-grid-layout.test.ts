import { describe, expect, it } from 'vitest';
import { bestGridLayout, MAX_TILE_HEIGHT, MAX_TILE_WIDTH, type GridLayout } from './group-grid-layout';

const VIEWPORTS = {
  desktop: { width: 1248, height: 600, gap: 20 },
  tablet: { width: 736, height: 820, gap: 12 },
  phone: { width: 336, height: 560, gap: 12 },
  phoneSmall: { width: 366, height: 600, gap: 12 },
  landscapePhone: { width: 716, height: 214, gap: 20 },
} as const;

function rows(layout: GridLayout, count: number): number {
  return Math.ceil(count / layout.cols);
}

function fits(layout: GridLayout, count: number, width: number, height: number, gap: number): boolean {
  const usedWidth = layout.cols * layout.tileWidth + (layout.cols - 1) * gap;
  const usedHeight = rows(layout, count) * layout.tileHeight + (rows(layout, count) - 1) * gap;
  return usedWidth <= width && usedHeight <= height;
}

describe('bestGridLayout', () => {
  it('gives two people the same side by side tiles as a one-to-one call on desktop', () => {
    const layout = bestGridLayout(1248, 600, 2, 20);
    expect(layout.cols).toBe(2);
    expect(layout.tileWidth).toBe(MAX_TILE_WIDTH);
    expect(layout.tileWidth / layout.tileHeight).toBeCloseTo(16 / 11, 1);
  });

  it('keeps a single person centered at the one-to-one tile size', () => {
    expect(bestGridLayout(1248, 600, 1, 20)).toEqual({ cols: 1, tileWidth: MAX_TILE_WIDTH, tileHeight: 385 });
  });

  it('puts three people in one row and four in a two by two grid on a wide screen', () => {
    expect(bestGridLayout(1900, 820, 3, 20).cols).toBe(3);
    expect(bestGridLayout(1900, 820, 4, 20).cols).toBe(2);
  });

  it('stacks two people in one column on a phone like the one-to-one screen', () => {
    const layout = bestGridLayout(336, 560, 2, 12);
    expect(layout.cols).toBe(1);
    expect(layout.tileWidth).toBe(336);
  });

  it('switches to two columns on a phone before tiles turn into thin strips', () => {
    expect(bestGridLayout(336, 560, 4, 12).cols).toBe(2);
    expect(bestGridLayout(336, 560, 8, 12).cols).toBe(2);
  });

  it('never exceeds the one-to-one tile size', () => {
    for (const count of [1, 2, 3, 4]) {
      const layout = bestGridLayout(3000, 2000, count, 20);
      expect(layout.tileWidth).toBeLessThanOrEqual(MAX_TILE_WIDTH);
      expect(layout.tileHeight).toBeLessThanOrEqual(MAX_TILE_HEIGHT);
    }
  });

  it('fits every participant count from one to eight on every target screen', () => {
    for (const [name, { width, height, gap }] of Object.entries(VIEWPORTS)) {
      for (let count = 1; count <= 8; count += 1) {
        const layout = bestGridLayout(width, height, count, gap);
        expect({ name, count, fits: fits(layout, count, width, height, gap) }).toEqual({ name, count, fits: true });
        expect(layout.tileWidth).toBeGreaterThan(0);
        expect(layout.tileHeight).toBeGreaterThan(0);
      }
    }
  });

  it('never makes tiles smaller as people leave', () => {
    for (const { width, height, gap } of Object.values(VIEWPORTS)) {
      for (let count = 2; count <= 8; count += 1) {
        const more = bestGridLayout(width, height, count, gap);
        const fewer = bestGridLayout(width, height, count - 1, gap);
        expect(fewer.tileWidth * fewer.tileHeight).toBeGreaterThanOrEqual(more.tileWidth * more.tileHeight);
      }
    }
  });

  it('answers a zero size container safely', () => {
    expect(bestGridLayout(0, 0, 3, 10)).toEqual({ cols: 1, tileWidth: 0, tileHeight: 0 });
  });
});
