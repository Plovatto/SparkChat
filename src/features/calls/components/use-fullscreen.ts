import { useEffect, useState, type RefObject } from 'react';

export interface FullscreenControl {
  supported: boolean;
  active: boolean;
  toggle: () => void;
}

export function useFullscreen(target: RefObject<HTMLElement | null>): FullscreenControl {
  const [active, setActive] = useState(false);
  const supported = typeof document !== 'undefined' && document.fullscreenEnabled === true;
  useEffect(() => {
    const update = () => setActive(document.fullscreenElement !== null && document.fullscreenElement === target.current);
    document.addEventListener('fullscreenchange', update);
    return () => document.removeEventListener('fullscreenchange', update);
  }, [target]);
  const toggle = () => {
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined);
    } else {
      void target.current?.requestFullscreen().catch(() => undefined);
    }
  };
  return { supported, active, toggle };
}
