import { useEffect, useReducer, useRef, type CSSProperties } from 'react';
import { LuLoaderCircle, LuMicOff } from 'react-icons/lu';
import { Avatar } from '@features/profile-photos/components/Avatar';
import { watchTrackMute } from '../lib/frozen-frame';
import { useStreamOn } from './call-hooks';

function hasLiveVideo(stream: MediaStream | null): boolean {
  return stream?.getVideoTracks().some((track) => track.readyState === 'live' && !track.muted) ?? false;
}

export function useLiveVideo(stream: MediaStream | null): boolean {
  const [, refresh] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    if (!stream) {
      return;
    }
    const tracks = stream.getVideoTracks();
    const stopMute = watchTrackMute(tracks, refresh, refresh);
    for (const track of tracks) {
      track.addEventListener('ended', refresh);
    }
    stream.addEventListener?.('addtrack', refresh);
    stream.addEventListener?.('removetrack', refresh);
    return () => {
      stopMute();
      for (const track of tracks) {
        track.removeEventListener('ended', refresh);
      }
      stream.removeEventListener?.('addtrack', refresh);
      stream.removeEventListener?.('removetrack', refresh);
    };
  }, [stream]);
  return hasLiveVideo(stream);
}

function TileVideo({ stream, mirrored }: { stream: MediaStream; mirrored: boolean }) {
  const ref = useRef<HTMLVideoElement>(null);
  useStreamOn(ref, stream);
  return <video ref={ref} autoPlay playsInline muted className="sc-call-self-video" data-mirror={mirrored || undefined} />;
}

export interface GroupTileProps {
  userId: string;
  name: string;
  avatar: number;
  video: MediaStream | null;
  speaking: boolean;
  muted: boolean;
  mirrored?: boolean;
  waiting?: string | undefined;
  index: number;
}

export function GroupTile({ userId, name, avatar, video, speaking, muted, mirrored = false, waiting, index }: GroupTileProps) {
  const live = useLiveVideo(video);
  return (
    <div className={`sc-call-person${speaking ? ' is-speaking' : ''}`} data-video={live} data-dim={waiting ? true : undefined} style={{ '--tile-index': index } as CSSProperties}>
      <span className="sc-call-aura" aria-hidden="true">
        <Avatar userId={userId} avatarIndex={avatar} size={8} iconSize={1} className="sc-call-aura__fill" style={{ width: undefined, height: undefined }} />
      </span>
      <div className="sc-call-person__center">
        {live && video ? (
          <TileVideo stream={video} mirrored={mirrored} />
        ) : (
          <span className="sc-call-person__halo">
            <Avatar userId={userId} avatarIndex={avatar} size={112} iconSize={52} className={`sc-call-avatar${speaking ? ' sc-call-speaking' : ''}`} style={{ width: undefined, height: undefined }} />
          </span>
        )}
      </div>
      <span className="sc-call-chip sc-call-name-chip">
        <span>{name}</span>
        {muted && <LuMicOff size={14} className="sc-call-name-chip__muted" aria-hidden="true" />}
      </span>
      {waiting ? (
        <span role="status">
          <LuLoaderCircle size={20} className="sc-call-spin sc-group-tile__spinner" aria-hidden="true" title={waiting} />
          <span className="sc-call-visually-hidden">{waiting}</span>
        </span>
      ) : undefined}
    </div>
  );
}
