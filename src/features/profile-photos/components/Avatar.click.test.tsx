import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeProfilePhoto, getProfilePhotoView } from '../lib/photo-viewer';

const photos = vi.hoisted(() => ({ user: new Map<string, string>() }));

vi.mock('../index', () => ({
  useUserPhoto: (userId: string | null | undefined) => (userId ? (photos.user.get(userId) ?? null) : null),
  useRoomPhoto: () => null,
}));

vi.mock('@features/theme', () => ({
  useTheme: () => ({ theme: {} }),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const { Avatar } = await import('./Avatar');

beforeEach(() => {
  photos.user.set('u1', 'blob:photo-u1');
});

afterEach(() => {
  closeProfilePhoto();
  photos.user.clear();
});

describe('clicking an avatar', () => {
  it('opens the photo and leaves the surrounding row alone', () => {
    const onRowClick = vi.fn();
    render(
      <div onClick={onRowClick}>
        <Avatar userId="u1" size={40} iconSize={20} photoTrigger="nested" />
      </div>,
    );

    fireEvent.click(screen.getByTitle('profilePhotos.view'));

    expect(getProfilePhotoView()).toMatchObject({ isOpen: true, userId: 'u1', roomId: null });
    expect(onRowClick).not.toHaveBeenCalled();
  });

  it('prefers the photo over the click action of the avatar', () => {
    const onClick = vi.fn();
    render(<Avatar userId="u1" size={40} iconSize={20} onClick={onClick} />);

    fireEvent.click(screen.getByRole('button', { name: 'profilePhotos.view' }));

    expect(getProfilePhotoView().isOpen).toBe(true);
    expect(onClick).not.toHaveBeenCalled();
  });

  it('keeps the click action while there is no photo', () => {
    const onClick = vi.fn();
    render(<Avatar userId="u2" size={40} iconSize={20} title="edit" onClick={onClick} />);

    fireEvent.click(screen.getByTitle('edit'));

    expect(onClick).toHaveBeenCalledTimes(1);
    expect(getProfilePhotoView().isOpen).toBe(false);
  });

  it('lets the row handle the click when the photo is decorative', () => {
    const onRowClick = vi.fn();
    const { container } = render(
      <div onClick={onRowClick}>
        <Avatar userId="u1" size={40} iconSize={20} photoTrigger="none" />
      </div>,
    );

    fireEvent.click(container.querySelector('[data-has-photo]') as HTMLElement);

    expect(onRowClick).toHaveBeenCalledTimes(1);
    expect(getProfilePhotoView().isOpen).toBe(false);
  });

  it('opens above a fixed layer such as the call screen', () => {
    render(
      <div style={{ position: 'fixed', zIndex: 10080 }}>
        <Avatar userId="u1" size={40} iconSize={20} />
      </div>,
    );

    fireEvent.click(screen.getByRole('button'));

    expect(getProfilePhotoView().zIndex).toBe(10081);
  });

  it('gives the focus back to the avatar after closing', () => {
    render(<Avatar userId="u1" size={40} iconSize={20} />);
    const avatar = screen.getByRole('button');
    fireEvent.click(avatar);

    closeProfilePhoto();

    expect(document.activeElement).toBe(avatar);
  });
});
