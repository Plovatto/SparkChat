import { useLayoutEffect, useState, type RefObject } from 'react';
import { bestGridLayout, type GridLayout } from '../lib/group-grid-layout';

const EMPTY: GridLayout = { cols: 1, tileWidth: 0, tileHeight: 0 };

function gridGap(element: HTMLElement): number {
  const gap = Number.parseFloat(getComputedStyle(element).columnGap);
  return Number.isFinite(gap) ? gap : 0;
}

export function useGroupGrid(ref: RefObject<HTMLElement | null>, count: number, enabled: boolean): GridLayout & { gap: number } {
  const [layout, setLayout] = useState<GridLayout & { gap: number }>({ ...EMPTY, gap: 0 });
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || !enabled) {
      return;
    }
    const measure = () => {
      const gap = gridGap(element);
      const next = bestGridLayout(element.clientWidth, element.clientHeight, count, gap);
      setLayout((current) =>
        current.cols === next.cols && current.tileWidth === next.tileWidth && current.tileHeight === next.tileHeight && current.gap === gap ? current : { ...next, gap },
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref, count, enabled]);
  return layout;
}
