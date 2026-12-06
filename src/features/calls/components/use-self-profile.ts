import { useMemo } from 'react';
import { getStoredSession } from '@features/auth/api/session-storage';
import { AVATARS } from '@features/auth/constants/avatars';

export interface SelfProfile {
  id: string | null;
  avatar: number | undefined;
}

const NO_PROFILE: SelfProfile = { id: null, avatar: undefined };

export function useSelfProfile(active: boolean): SelfProfile {
  return useMemo(() => {
    const session = active ? getStoredSession() : null;
    if (!session) {
      return NO_PROFILE;
    }
    return { id: session.id, avatar: AVATARS[session.avatar] ? session.avatar : undefined };
  }, [active]);
}
