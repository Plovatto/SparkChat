import { LuUser } from 'react-icons/lu';
import { Avatar } from '@features/profile-photos/components/Avatar';

export interface StagePerson {
  id: string;
  name: string;
  avatar: number | undefined;
  stream: MediaStream | null;
  speaking: boolean;
  muted: boolean;
  self?: boolean;
  sharer?: boolean;
  waiting?: string | undefined;
}

export function StageAvatar({ person, size, className = 'sc-stage-avatar' }: { person: StagePerson; size: number; className?: string }) {
  return <Avatar userId={person.id || null} avatarIndex={person.avatar} icon={person.avatar === undefined ? LuUser : undefined} size={size} iconSize={Math.round(size / 2)} className={className} />;
}
