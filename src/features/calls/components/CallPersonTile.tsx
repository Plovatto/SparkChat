import type { CSSProperties, ReactNode } from 'react';
import type { IconType } from 'react-icons';
import { LuMicOff } from 'react-icons/lu';
import { Avatar } from '@features/profile-photos/components/Avatar';

const FLUID_SIZE: CSSProperties = { width: undefined, height: undefined };

interface CallNameChipProps {
  name: string;
  muted: boolean;
  className?: string;
}

export function CallNameChip({ name, muted, className = '' }: CallNameChipProps) {
  if (!name && !muted) {
    return null;
  }
  return (
    <span className={`sc-call-chip sc-call-name-chip${className}`}>
      <span>{name}</span>
      {muted ? <LuMicOff size={14} className="sc-call-name-chip__muted" aria-hidden="true" /> : undefined}
    </span>
  );
}

interface CallPersonAvatarProps {
  userId: string | null;
  avatarIndex: number | undefined;
  icon?: IconType | undefined;
}

export function CallAura({ userId, avatarIndex, icon }: CallPersonAvatarProps) {
  return (
    <span className="sc-call-aura" aria-hidden="true">
      <Avatar userId={userId} avatarIndex={avatarIndex} icon={icon} size={8} iconSize={1} className="sc-call-aura__fill" style={FLUID_SIZE} photoTrigger="none" />
    </span>
  );
}

interface CallTileAvatarProps extends CallPersonAvatarProps {
  iconSize: number;
  speaking?: boolean;
  className?: string;
  before?: ReactNode;
  children?: ReactNode;
}

export function CallTileAvatar({ userId, avatarIndex, icon, iconSize, speaking = false, className = '', before, children }: CallTileAvatarProps) {
  return (
    <span className="sc-call-person__halo">
      {before}
      <Avatar
        userId={userId}
        avatarIndex={avatarIndex}
        icon={icon}
        size={112}
        iconSize={iconSize}
        className={`sc-call-avatar${speaking ? ' sc-call-speaking' : ''}${className}`}
        style={FLUID_SIZE}
      >
        {children}
      </Avatar>
    </span>
  );
}

interface CallPersonTileProps extends CallPersonAvatarProps {
  name: string;
  muted: boolean;
  speaking: boolean;
  index: number;
  self?: boolean;
  video?: boolean | undefined;
  dim?: boolean | undefined;
  ringing?: boolean | undefined;
  overlay?: ReactNode;
  children: ReactNode;
}

export function CallPersonTile({ userId, avatarIndex, icon, name, muted, speaking, index, self = false, video, dim, ringing, overlay, children }: CallPersonTileProps) {
  return (
    <div
      className={`sc-call-person${self ? ' sc-call-person--self' : ''}${speaking ? ' is-speaking' : ''}`}
      data-video={video}
      data-dim={dim}
      data-ringing={ringing}
      style={{ '--tile-index': index } as CSSProperties}
    >
      {video ? undefined : <CallAura userId={userId} avatarIndex={avatarIndex} icon={icon} />}
      <div className="sc-call-person__center">{children}</div>
      <CallNameChip name={name} muted={muted} />
      {overlay}
    </div>
  );
}
