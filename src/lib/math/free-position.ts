import { clamp } from './clamp';

export interface Point {
  left: number;
  top: number;
}

export interface Size {
  width: number;
  height: number;
}

export type Box = Point & Size;

export interface FreePosition {
  x: number;
  y: number;
}

const CENTERED = 0.5;

function placeAxis(ratio: number, start: number, travel: number): number {
  return start + (travel > 0 ? travel * ratio : travel / 2);
}

function ratioAxis(point: number, start: number, travel: number, previous: number): number {
  return travel > 0 ? clamp((point - start) / travel, 0, 1) : previous;
}

export function placeInArea(position: FreePosition, size: Size, area: Box): Point {
  return {
    left: placeAxis(position.x, area.left, area.width - size.width),
    top: placeAxis(position.y, area.top, area.height - size.height),
  };
}

export function positionInArea(point: Point, size: Size, area: Box, previous: FreePosition | null): FreePosition {
  return {
    x: ratioAxis(point.left, area.left, area.width - size.width, previous?.x ?? CENTERED),
    y: ratioAxis(point.top, area.top, area.height - size.height, previous?.y ?? CENTERED),
  };
}

export function parseFreePosition(value: unknown): FreePosition | null {
  if (!value || typeof value !== 'object') {
    return null;
  }
  const { x, y } = value as Partial<Record<keyof FreePosition, unknown>>;
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
    return null;
  }
  return { x: clamp(x, 0, 1), y: clamp(y, 0, 1) };
}
