import { afterEach, describe, expect, it, vi } from 'vitest';
import { trapTabFocus } from './trap-tab-focus';

function setup() {
  document.body.innerHTML = '<div id="box"><button id="a"></button><button id="b" disabled></button><button id="c"></button></div>';
  const box = document.getElementById('box');
  const a = document.getElementById('a');
  const c = document.getElementById('c');
  if (!box || !a || !c) {
    throw new Error('missing fixture');
  }
  return { box, a, c };
}

function press(box: HTMLElement, shiftKey: boolean, key = 'Tab') {
  const preventDefault = vi.fn();
  trapTabFocus({ key, shiftKey, preventDefault }, box);
  return preventDefault;
}

describe('trapTabFocus', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('wraps forward from the last enabled control to the first', () => {
    const { box, a, c } = setup();
    c.focus();
    expect(press(box, false)).toHaveBeenCalled();
    expect(document.activeElement).toBe(a);
  });

  it('wraps backward from the first control to the last enabled one', () => {
    const { box, a, c } = setup();
    a.focus();
    expect(press(box, true)).toHaveBeenCalled();
    expect(document.activeElement).toBe(c);
  });

  it('leaves the browser alone in the middle of the dialog and for other keys', () => {
    const { box, a } = setup();
    a.focus();
    expect(press(box, false)).not.toHaveBeenCalled();
    expect(press(box, true, 'Enter')).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(a);
  });
});
