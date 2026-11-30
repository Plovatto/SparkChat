import { useCallback, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react';
import { parseFreePosition, placeInArea, positionInArea, type Box, type FreePosition, type Point } from '@lib/math/free-position';
import { getItem, setItem } from '@lib/storage';

const DRAG_THRESHOLD_PX = 6;
const KEY_STEP_PX = 16;
const KEY_LARGE_STEP_PX = 64;
const CONTROLS = 'button, a, input, select, textarea';
const HANDLE_ATTRIBUTE = 'data-drag-handle';

const KEY_DIRECTIONS: Partial<Record<string, readonly [number, number]>> = {
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
};

export type DragMotion = 'drag' | 'glide';

interface Layout {
  element: Box;
  area: Box;
}

interface Drag {
  pointerId: number;
  startX: number;
  startY: number;
  origin: Point;
  latest: FreePosition | null;
}

function boxOf(node: HTMLElement): Box {
  return { left: node.offsetLeft, top: node.offsetTop, width: node.offsetWidth, height: node.offsetHeight };
}

function startsOnControl(target: EventTarget): boolean {
  const control = target instanceof Element ? target.closest(CONTROLS) : null;
  return control !== null && !control.hasAttribute(HANDLE_ATTRIBUTE);
}

export function useDraggablePosition(storageKey: string, enabled: boolean) {
  const [element, setElement] = useState<HTMLElement | null>(null);
  const [area, setArea] = useState<HTMLElement | null>(null);
  const [position, setPosition] = useState(() => parseFreePosition(getItem(storageKey)));
  const [layout, setLayout] = useState<Layout | null>(null);
  const [motion, setMotion] = useState<DragMotion | null>(null);
  const dragRef = useRef<Drag | null>(null);

  const measure = useCallback((): Layout | null => (element && area ? { element: boxOf(element), area: boxOf(area) } : null), [element, area]);

  useLayoutEffect(() => {
    if (!enabled || !element || !area) {
      return;
    }
    const refit = () => {
      setLayout(measure());
      if (!dragRef.current) {
        setMotion(null);
      }
    };
    refit();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(refit);
    observer?.observe(element);
    observer?.observe(area);
    window.addEventListener('resize', refit);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', refit);
      dragRef.current = null;
      setMotion(null);
    };
  }, [enabled, element, area, measure]);

  const shownAt = (current: Layout): Point => (position ? placeInArea(position, current.element, current.area) : current.element);

  const moveTo = (point: Point, current: Layout): FreePosition => {
    const next = positionInArea(point, current.element, current.area, position);
    setLayout(current);
    setPosition(next);
    return next;
  };

  const onPointerDown = (event: PointerEvent<HTMLElement>) => {
    if (!enabled || event.button !== 0 || dragRef.current || startsOnControl(event.target)) {
      return;
    }
    const current = measure();
    if (!current) {
      return;
    }
    dragRef.current = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, origin: shownAt(current), latest: null };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const onPointerMove = (event: PointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) {
      return;
    }
    const deltaX = event.clientX - drag.startX;
    const deltaY = event.clientY - drag.startY;
    if (!drag.latest && Math.hypot(deltaX, deltaY) < DRAG_THRESHOLD_PX) {
      return;
    }
    const current = measure();
    if (!current) {
      return;
    }
    drag.latest = moveTo({ left: drag.origin.left + deltaX, top: drag.origin.top + deltaY }, current);
    setMotion('drag');
  };

  const finishDrag = (event: PointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) {
      return;
    }
    dragRef.current = null;
    if (drag.latest) {
      setItem(storageKey, drag.latest);
      setMotion(null);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const direction = KEY_DIRECTIONS[event.key];
    const current = measure();
    const shortcut = event.altKey || event.ctrlKey || event.metaKey;
    if (!enabled || shortcut || !direction || !current) {
      return;
    }
    event.preventDefault();
    const step = event.shiftKey ? KEY_LARGE_STEP_PX : KEY_STEP_PX;
    const origin = shownAt(current);
    setItem(storageKey, moveTo({ left: origin.left + direction[0] * step, top: origin.top + direction[1] * step }, current));
    setMotion('glide');
  };

  let style: CSSProperties | undefined;
  if (enabled && position && layout) {
    const target = placeInArea(position, layout.element, layout.area);
    style = { transform: `translate3d(${Math.round(target.left - layout.element.left)}px, ${Math.round(target.top - layout.element.top)}px, 0)` };
  }

  return {
    elementRef: setElement,
    areaRef: setArea,
    motion: enabled ? motion : null,
    style,
    dragProps: { onPointerDown, onPointerMove, onPointerUp: finishDrag, onPointerCancel: finishDrag, onLostPointerCapture: finishDrag },
    handleProps: { [HANDLE_ATTRIBUTE]: true, onKeyDown },
  };
}
