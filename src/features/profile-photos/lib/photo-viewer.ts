const BASE_VIEWER_Z_INDEX = 10050;

export interface ProfilePhotoOwner {
  userId: string | null;
  roomId: string | null;
}

export interface ProfilePhotoView extends ProfilePhotoOwner {
  isOpen: boolean;
  zIndex: number;
}

const CLOSED_VIEW: ProfilePhotoView = { isOpen: false, userId: null, roomId: null, zIndex: BASE_VIEWER_Z_INDEX };

let view = CLOSED_VIEW;
let trigger: HTMLElement | null = null;
const listeners = new Set<() => void>();

function update(next: ProfilePhotoView): void {
  view = next;
  listeners.forEach((listener) => listener());
}

function zIndexAbove(element: HTMLElement): number {
  let zIndex = BASE_VIEWER_Z_INDEX;
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    const style = window.getComputedStyle(node);
    const level = Number.parseInt(style.zIndex, 10);
    if (style.position === 'fixed' && level >= zIndex) {
      zIndex = level + 1;
    }
  }
  return zIndex;
}

export function openProfilePhoto(owner: ProfilePhotoOwner, element: HTMLElement): void {
  trigger = element;
  update({ ...owner, isOpen: true, zIndex: zIndexAbove(element) });
}

export function closeProfilePhoto(): void {
  if (!view.isOpen) {
    return;
  }
  update({ ...view, isOpen: false });
  trigger?.focus({ preventScroll: true });
  trigger = null;
}

export function getProfilePhotoView(): ProfilePhotoView {
  return view;
}

export function subscribeProfilePhotoView(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
