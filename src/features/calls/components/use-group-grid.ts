import { useLayoutEffect, useState, type RefObject } from 'react';
import { bestGridLayout, type GridLayout } from '../lib/group-grid-layout';

const EMPTY: GridLayout = { cols: 1, tileWidth: 0, tileHeight: 0 };

export function useGroupGrid(ref: RefObject<HTMLElement | null>, count: number, gap: number, enabled: boolean): GridLayout {
  const [layout, setLayout] = useState<GridLayout>(EMPTY);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || !enabled) {
      return;
    }
    const measure = () => {
      const next = bestGridLayout(element.clientWidth, element.clientHeight, count, gap);
      setLayout((current) => (current.cols === next.cols && current.tileWidth === next.tileWidth && current.tileHeight === next.tileHeight ? current : next));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref, count, gap, enabled]);
  return layout;
}
