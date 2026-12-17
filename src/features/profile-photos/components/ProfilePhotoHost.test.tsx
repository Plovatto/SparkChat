import { render, screen } from '@testing-library/react';
import { act } from 'react';
import { expect, it, vi } from 'vitest';
import { getProfilePhotoView, openProfilePhoto } from '../lib/photo-viewer';
import { ProfilePhotoHost } from './ProfilePhotoHost';

const photos = vi.hoisted((): { current: string | null } => ({ current: 'blob:photo' }));

vi.mock('../hooks/usePhotos', () => ({
  useUserPhoto: (userId: string | null) => (userId ? photos.current : null),
  useRoomPhoto: () => null,
}));

vi.mock('./ProfilePhotoViewer', () => ({
  ProfilePhotoViewer: ({ photoUrl }: { photoUrl: string | null }) => <output>{photoUrl ?? 'closed'}</output>,
}));

it('closes for good when the open photo is removed', () => {
  const { rerender } = render(<ProfilePhotoHost />);
  act(() => openProfilePhoto({ userId: 'u1', roomId: null }, document.body));
  expect(screen.getByText('blob:photo')).toBeTruthy();

  photos.current = null;
  rerender(<ProfilePhotoHost />);
  expect(getProfilePhotoView().isOpen).toBe(false);

  photos.current = 'blob:new-photo';
  rerender(<ProfilePhotoHost />);
  expect(screen.getByText('closed')).toBeTruthy();
});
