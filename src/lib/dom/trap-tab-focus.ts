const DEFAULT_SELECTOR = 'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function trapTabFocus(event: { key: string; shiftKey: boolean; preventDefault: () => void }, container: HTMLElement | null, selector: string = DEFAULT_SELECTOR): void {
  if (event.key !== 'Tab' || !container) {
    return;
  }
  const focusable = Array.from(container.querySelectorAll<HTMLElement>(selector));
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (!first || !last) {
    return;
  }
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}
