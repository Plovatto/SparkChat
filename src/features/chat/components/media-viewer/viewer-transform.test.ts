import { describe, expect, it } from 'vitest';
import { followGrip, gripOf, keepInView, MAX_ZOOM, REST_TRANSFORM, zoomAt, type ViewerBounds } from './viewer-transform';

const PHONE: ViewerBounds = { media: { width: 336, height: 252 }, viewport: { width: 360, height: 640 }, center: { x: 180, y: 300 } };

describe('viewer transform', () => {
  it('keeps the touched point still while zooming', () => {
    const point = { x: 100, y: -40 };
    const zoomed = zoomAt({ zoom: 1.5, x: 12, y: 8 }, 3, point);
    const contentBefore = { x: (point.x - 12) / 1.5, y: (point.y - 8) / 1.5 };

    expect(zoomed.x + contentBefore.x * 3).toBeCloseTo(point.x);
    expect(zoomed.y + contentBefore.y * 3).toBeCloseTo(point.y);
  });

  it('limits the zoom range', () => {
    expect(zoomAt(REST_TRANSFORM, 50, REST_TRANSFORM).zoom).toBe(MAX_ZOOM);
    expect(zoomAt(REST_TRANSFORM, 0.2, REST_TRANSFORM).zoom).toBe(1);
  });

  it('returns to the original place without zoom', () => {
    expect(keepInView({ zoom: 1, x: 90, y: 40 }, PHONE)).toEqual(REST_TRANSFORM);
  });

  it('never lets a zoomed photo leave an empty side on the screen', () => {
    const zoomed = keepInView({ zoom: 3, x: 5000, y: -5000 }, PHONE);
    const halfWidth = (PHONE.media.width * 3) / 2;
    const halfHeight = (PHONE.media.height * 3) / 2;

    expect(PHONE.center.x + zoomed.x - halfWidth).toBeCloseTo(0);
    expect(PHONE.center.y + zoomed.y + halfHeight).toBeCloseTo(PHONE.viewport.height);
  });

  it('holds an axis that still fits the screen in place', () => {
    const zoomed = keepInView({ zoom: 2, x: 0, y: 200 }, PHONE);

    expect(zoomed.y).toBe(0);
  });

  it('zooms and follows the fingers of a pinch', () => {
    const from = gripOf([{ x: -50, y: 0 }, { x: 50, y: 0 }]);
    const to = gripOf([{ x: -90, y: 10 }, { x: 110, y: 10 }]);

    expect(followGrip(REST_TRANSFORM, from, to)).toEqual({ zoom: 2, x: 10, y: 10 });
  });

  it('only moves with a single finger', () => {
    const start = { zoom: 2, x: 5, y: 5 };

    expect(followGrip(start, gripOf([{ x: 0, y: 0 }]), gripOf([{ x: 30, y: -10 }]))).toEqual({ zoom: 2, x: 35, y: -5 });
  });
});
