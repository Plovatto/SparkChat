import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useViewportHeight } from './useViewportHeight';

describe('useViewportHeight', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.documentElement.style.removeProperty('--app-height');
  });

  it('sets the app height on mount', () => {
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(640);
    renderHook(() => useViewportHeight());
    expect(document.documentElement.style.getPropertyValue('--app-height')).toBe('640px');
  });

  it('skips rewriting the root variable when the height is unchanged', () => {
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(640);
    renderHook(() => useViewportHeight());
    const setProperty = vi.spyOn(document.documentElement.style, 'setProperty');

    act(() => {
      window.dispatchEvent(new Event('resize'));
    });

    expect(setProperty).not.toHaveBeenCalled();
  });

  it('updates the root variable when the height changes', () => {
    const height = vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(640);
    renderHook(() => useViewportHeight());
    height.mockReturnValue(480);

    act(() => {
      window.dispatchEvent(new Event('resize'));
    });

    expect(document.documentElement.style.getPropertyValue('--app-height')).toBe('480px');
  });
});
