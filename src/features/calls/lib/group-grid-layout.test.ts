import { describe, expect, it } from 'vitest';
import { bestGridLayout } from './group-grid-layout';

describe('bestGridLayout', () => {
  it('fills a wide screen with one row for two people', () => {
    const layout = bestGridLayout(1800, 800, 2, 10);
    expect(layout.cols).toBe(2);
    expect(layout.tileWidth / layout.tileHeight).toBeCloseTo(16 / 9, 1);
  });

  it('uses two rows for three and four people on a wide screen', () => {
    expect(bestGridLayout(1900, 820, 3, 10).cols).toBe(2);
    expect(bestGridLayout(1900, 820, 4, 10).cols).toBe(2);
  });

  it('never overflows the container', () => {
    for (const count of [1, 2, 3, 5, 7, 8]) {
      const { cols, tileWidth, tileHeight } = bestGridLayout(1200, 700, count, 10);
      const rows = Math.ceil(count / cols);
      expect(cols * tileWidth + (cols - 1) * 10).toBeLessThanOrEqual(1200);
      expect(rows * tileHeight + (rows - 1) * 10).toBeLessThanOrEqual(700);
    }
  });

  it('stacks people vertically on a tall phone screen', () => {
    const layout = bestGridLayout(360, 640, 3, 8);
    expect(layout.tileHeight).toBeGreaterThan(layout.tileWidth);
  });

  it('answers a zero size container safely', () => {
    expect(bestGridLayout(0, 0, 3, 10)).toEqual({ cols: 1, tileWidth: 0, tileHeight: 0 });
  });
});
