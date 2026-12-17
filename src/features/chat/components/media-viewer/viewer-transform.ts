export interface Point {
  x: number;
  y: number;
}

export interface Size {
  width: number;
  height: number;
}

export interface ViewerTransform extends Point {
  zoom: number;
}

export interface Grip extends Point {
  spread: number;
}

export interface ViewerBounds {
  media: Size;
  viewport: Size;
  center: Point;
}

export const MIN_ZOOM = 1;
export const MAX_ZOOM = 4;
export const REST_TRANSFORM: ViewerTransform = { zoom: MIN_ZOOM, x: 0, y: 0 };

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function clampAxis(offset: number, scaled: number, viewport: number, center: number): number {
  const half = scaled / 2;
  if (scaled <= viewport) {
    return clamp(center, half, viewport - half) - center;
  }
  return clamp(center + offset, viewport - half, half) - center;
}

export function keepInView(transform: ViewerTransform, { media, viewport, center }: ViewerBounds): ViewerTransform {
  if (transform.zoom <= MIN_ZOOM) {
    return REST_TRANSFORM;
  }
  return {
    zoom: transform.zoom,
    x: clampAxis(transform.x, media.width * transform.zoom, viewport.width, center.x),
    y: clampAxis(transform.y, media.height * transform.zoom, viewport.height, center.y),
  };
}

export function zoomAt(transform: ViewerTransform, zoom: number, from: Point, to: Point = from): ViewerTransform {
  const next = clamp(zoom, MIN_ZOOM, MAX_ZOOM);
  const ratio = next / transform.zoom;
  return {
    zoom: next,
    x: to.x - (from.x - transform.x) * ratio,
    y: to.y - (from.y - transform.y) * ratio,
  };
}

export function gripOf(points: readonly Point[]): Grip {
  const count = Math.max(points.length, 1);
  const x = points.reduce((sum, point) => sum + point.x, 0) / count;
  const y = points.reduce((sum, point) => sum + point.y, 0) / count;
  const [first, second] = points;
  return { x, y, spread: first && second ? Math.hypot(first.x - second.x, first.y - second.y) : 0 };
}

export function followGrip(transform: ViewerTransform, from: Grip, to: Grip): ViewerTransform {
  const ratio = from.spread > 0 && to.spread > 0 ? to.spread / from.spread : 1;
  return zoomAt(transform, transform.zoom * ratio, from, to);
}
