import { useEffect, useSyncExternalStore } from 'react';
import { useRoomPhoto, useUserPhoto } from '../hooks/usePhotos';
import { closeProfilePhoto, getProfilePhotoView, subscribeProfilePhotoView } from '../lib/photo-viewer';
import { ProfilePhotoViewer } from './ProfilePhotoViewer';

export function ProfilePhotoHost() {
  const { isOpen, userId, roomId, zIndex } = useSyncExternalStore(subscribeProfilePhotoView, getProfilePhotoView, getProfilePhotoView);
  const userPhoto = useUserPhoto(roomId ? null : userId);
  const roomPhoto = useRoomPhoto(roomId);
  const photo = roomId ? roomPhoto : userPhoto;

  useEffect(() => {
    if (isOpen && !photo) {
      closeProfilePhoto();
    }
  }, [isOpen, photo]);

  return <ProfilePhotoViewer photoUrl={isOpen ? photo : null} zIndex={zIndex} onClose={closeProfilePhoto} />;
}
