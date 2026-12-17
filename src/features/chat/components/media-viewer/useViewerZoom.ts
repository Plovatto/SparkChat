import { useCallback, useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react';
import { followGrip, gripOf, keepInView, MAX_ZOOM, MIN_ZOOM, REST_TRANSFORM, zoomAt, type Point, type ViewerBounds, type ViewerTransform } from './viewer-transform';

const ZOOM_STEP = 0.5;
const DOUBLE_TAP_ZOOM = 2.5;
const DOUBLE_TAP_MS = 280;
const SWIPE_THRESHOLD_PX = 60;
const MOVE_THRESHOLD_PX = 6;
const WHEEL_ZOOM_RATE = 0.002;
const PINCH_WHEEL_ZOOM_RATE = 0.01;
const WHEEL_LINE_PX = 16;

interface ViewerZoomOptions {
  enabled: boolean;
  onSwipe?: (step: 1 | -1) => void;
}

interface Gesture extends Point {
  moved: boolean;
  pinched: boolean;
}

function measure(frame: HTMLElement): ViewerBounds {
  const rect = frame.getBoundingClientRect();
  return {
    media: { width: frame.offsetWidth, height: frame.offsetHeight },
    viewport: { width: window.innerWidth, height: window.innerHeight },
    center: { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 },
  };
}

function relativeTo(point: Point, center: Point): Point {
  return { x: point.x - center.x, y: point.y - center.y };
}

export function useViewerZoom({ enabled, onSwipe }: ViewerZoomOptions) {
  const [transform, setTransform] = useState<ViewerTransform>(REST_TRANSFORM);
  const [isGesturing, setIsGesturing] = useState(false);
  const [stage, setStage] = useState<HTMLElement | null>(null);
  const [frame, setFrame] = useState<HTMLElement | null>(null);
  const surface = stage ?? frame;
  const pointersRef = useRef(new Map<number, Point>());
  const gestureRef = useRef<Gesture | null>(null);
  const lastTapRef = useRef(0);

  const reset = useCallback(() => {
    setTransform(REST_TRANSFORM);
    setIsGesturing(false);
  }, []);

  const zoomIn = useCallback(() => {
    if (frame) {
      setTransform((current) => keepInView(zoomAt(current, current.zoom + ZOOM_STEP, REST_TRANSFORM), measure(frame)));
    }
  }, [frame]);

  const zoomOut = useCallback(() => {
    if (frame) {
      setTransform((current) => keepInView(zoomAt(current, current.zoom - ZOOM_STEP, REST_TRANSFORM), measure(frame)));
    }
  }, [frame]);

  useEffect(() => {
    if (!surface || !frame || !enabled) {
      return;
    }
    const pointers = pointersRef.current;
    const handleWheel = (event: WheelEvent) => {
      event.preventDefault();
      const delta = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? event.deltaY * WHEEL_LINE_PX : event.deltaY;
      const factor = Math.exp(-delta * (event.ctrlKey ? PINCH_WHEEL_ZOOM_RATE : WHEEL_ZOOM_RATE));
      const bounds = measure(frame);
      const point = relativeTo({ x: event.clientX, y: event.clientY }, bounds.center);
      setTransform((current) => keepInView(zoomAt(current, current.zoom * factor, point), bounds));
    };
    const handleResize = () => setTransform((current) => keepInView(current, measure(frame)));
    surface.addEventListener('wheel', handleWheel, { passive: false });
    window.addEventListener('resize', handleResize);
    return () => {
      surface.removeEventListener('wheel', handleWheel);
      window.removeEventListener('resize', handleResize);
      pointers.clear();
      gestureRef.current = null;
    };
  }, [surface, frame, enabled]);

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0) {
      return;
    }
    const pointers = pointersRef.current;
    if (event.isPrimary) {
      pointers.clear();
    }
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (enabled) {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    }
    if (pointers.size === 1) {
      gestureRef.current = { x: event.clientX, y: event.clientY, moved: false, pinched: false };
    } else if (gestureRef.current) {
      gestureRef.current.pinched = true;
    }
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const pointers = pointersRef.current;
    const gesture = gestureRef.current;
    if (!gesture || !pointers.has(event.pointerId)) {
      return;
    }
    const from = gripOf([...pointers.values()]);
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const to = gripOf([...pointers.values()]);
    if (Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) > MOVE_THRESHOLD_PX) {
      gesture.moved = true;
    }
    if (!enabled || !frame || !(gesture.moved || gesture.pinched)) {
      return;
    }
    const bounds = measure(frame);
    setIsGesturing(true);
    setTransform((current) =>
      keepInView(followGrip(current, { ...from, ...relativeTo(from, bounds.center) }, { ...to, ...relativeTo(to, bounds.center) }), bounds),
    );
  };

  const endPointer = (event: ReactPointerEvent<HTMLElement>): Gesture | null => {
    const gesture = gestureRef.current;
    if (!pointersRef.current.delete(event.pointerId) || pointersRef.current.size > 0) {
      return null;
    }
    gestureRef.current = null;
    setIsGesturing(false);
    return gesture;
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLElement>) => {
    const gesture = endPointer(event);
    if (!gesture || gesture.pinched) {
      return;
    }
    const dx = event.clientX - gesture.x;
    if (transform.zoom === MIN_ZOOM && Math.abs(dx) > SWIPE_THRESHOLD_PX && Math.abs(dx) > Math.abs(event.clientY - gesture.y)) {
      onSwipe?.(dx < 0 ? 1 : -1);
      return;
    }
    if (gesture.moved || !enabled || !frame) {
      return;
    }
    const now = Date.now();
    if (now - lastTapRef.current >= DOUBLE_TAP_MS) {
      lastTapRef.current = now;
      return;
    }
    lastTapRef.current = 0;
    const bounds = measure(frame);
    const point = relativeTo({ x: event.clientX, y: event.clientY }, bounds.center);
    setTransform((current) => (current.zoom > MIN_ZOOM ? REST_TRANSFORM : keepInView(zoomAt(current, DOUBLE_TAP_ZOOM, point), bounds)));
  };

  const mediaStyle: CSSProperties = { transform: `translate3d(${transform.x}px, ${transform.y}px, 0) scale(${transform.zoom})` };

  return {
    zoom: transform.zoom,
    isZoomed: transform.zoom > MIN_ZOOM,
    canZoomIn: transform.zoom < MAX_ZOOM,
    zoomIn,
    zoomOut,
    reset,
    mediaStyle,
    frameProps: {
      ref: setFrame,
      'data-zoomed': transform.zoom > MIN_ZOOM,
      'data-gesturing': isGesturing,
    },
    stageProps: {
      ref: setStage,
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => {
        endPointer(event);
      },
    },
  };
}
