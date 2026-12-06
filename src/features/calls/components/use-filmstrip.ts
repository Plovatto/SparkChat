import { useLayoutEffect, useState, type RefObject } from 'react';
import { filmstripCapacity, noteSpeakers, planFilmstrip, type FilmstripItem, type FilmstripPlan, type SpeakingRecency } from '../lib/share-filmstrip';

function tileExtent(tile: HTMLElement, row: boolean): number {
  if (!row) {
    return tile.offsetHeight;
  }
  const minimum = Number.parseFloat(getComputedStyle(tile).minWidth);
  return Number.isFinite(minimum) && minimum > 0 ? minimum : tile.offsetWidth;
}

function measureStrip(strip: HTMLElement): number | null {
  const tile = strip.querySelector<HTMLElement>('[data-strip-tile]');
  if (!tile) {
    return null;
  }
  const style = getComputedStyle(strip);
  const row = style.flexDirection.startsWith('row');
  const extras = Array.from(strip.querySelectorAll<HTMLElement>('[data-strip-extra]'), (extra) => (row ? extra.offsetWidth : extra.offsetHeight));
  return filmstripCapacity({
    length: row ? strip.clientWidth : strip.clientHeight,
    tile: tileExtent(tile, row),
    gap: Number.parseFloat(row ? style.columnGap : style.rowGap) || 0,
    reserved: extras,
  });
}

export function useFilmstripCapacity(ref: RefObject<HTMLElement | null>, count: number, enabled: boolean): number {
  const [capacity, setCapacity] = useState(Number.POSITIVE_INFINITY);
  useLayoutEffect(() => {
    const strip = ref.current;
    if (!strip || !enabled) {
      return;
    }
    const measure = () => {
      const next = measureStrip(strip);
      if (next !== null) {
        setCapacity(next);
      }
    };
    measure();
    if (typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver(measure);
    observer.observe(strip);
    return () => observer.disconnect();
  }, [ref, count, enabled]);
  return capacity;
}

function sameKeys(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((key, index) => key === b[index]);
}

function useSpeakingRecency(speakers: readonly string[]): SpeakingRecency {
  const key = speakers.join('\n');
  const [state, setState] = useState<{ key: string; recency: SpeakingRecency }>({ key: '', recency: {} });
  if (state.key !== key) {
    const next = { key, recency: noteSpeakers(state.recency, speakers) };
    setState(next);
    return next.recency;
  }
  return state.recency;
}

export function useFilmstrip<Key extends string>(ref: RefObject<HTMLElement | null>, items: readonly FilmstripItem<Key>[], speakers: readonly Key[], enabled: boolean): FilmstripPlan<Key> {
  const capacity = useFilmstripCapacity(ref, items.length, enabled);
  const recency = useSpeakingRecency(speakers);
  const [arranged, setArranged] = useState<readonly Key[]>([]);
  const plan = planFilmstrip(items, capacity, recency, arranged);
  if (!sameKeys(plan.visible, arranged)) {
    setArranged(plan.visible);
  }
  return plan;
}
