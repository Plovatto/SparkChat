import { useEffect, useReducer, useRef, useState } from 'react';
import type { IconType } from 'react-icons';
import { LuLoaderCircle } from 'react-icons/lu';
import { watchTrackMute } from '../lib/frozen-frame';
import { CallPersonTile, CallTileAvatar } from './CallPersonTile';
import { useStreamOn } from './call-hooks';

const MUTE_GRACE_MS = 1500;

function liveVideoTracks(stream: MediaStream | null): MediaStreamTrack[] {
  return stream?.getVideoTracks().filter((track) => track.readyState === 'live') ?? [];
}

function hasLiveVideo(stream: MediaStream | null): boolean {
  return liveVideoTracks(stream).some((track) => !track.muted);
}

function videoTrackKey(stream: MediaStream | null): string {
  return stream ? stream.getVideoTracks().map((track) => track.id).join(',') : '';
}

function useLiveVideo(stream: MediaStream | null): boolean {
  const [, refresh] = useReducer((count: number) => count + 1, 0);
  const [muteGrace, setMuteGrace] = useState(false);
  const trackKey = videoTrackKey(stream);
  useEffect(() => {
    setMuteGrace(false);
    if (!stream) {
      return;
    }
    const tracks = stream.getVideoTracks();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const clear = () => {
      clearTimeout(timer);
      timer = undefined;
    };
    const onMute = () => {
      refresh();
      if (timer === undefined) {
        setMuteGrace(true);
        timer = setTimeout(() => {
          timer = undefined;
          setMuteGrace(false);
        }, MUTE_GRACE_MS);
      }
    };
    const onUnmute = () => {
      clear();
      setMuteGrace(false);
      refresh();
    };
    const stopMute = watchTrackMute(tracks, onMute, onUnmute);
    for (const track of tracks) {
      track.addEventListener('ended', refresh);
    }
    stream.addEventListener?.('addtrack', refresh);
    stream.addEventListener?.('removetrack', refresh);
    return () => {
      clear();
      stopMute();
      for (const track of tracks) {
        track.removeEventListener('ended', refresh);
      }
      stream.removeEventListener?.('addtrack', refresh);
      stream.removeEventListener?.('removetrack', refresh);
    };
  }, [stream, trackKey]);
  return hasLiveVideo(stream) || (muteGrace && liveVideoTracks(stream).length > 0);
}

function TileVideo({ stream, mirrored }: { stream: MediaStream; mirrored: boolean }) {
  const ref = useRef<HTMLVideoElement>(null);
  useStreamOn(ref, stream);
  return <video ref={ref} autoPlay playsInline muted className="sc-call-self-video" data-mirror={mirrored || undefined} />;
}

export interface GroupTileProps {
  userId: string | null;
  name: string;
  avatar: number | undefined;
  icon?: IconType | undefined;
  video: MediaStream | null;
  speaking: boolean;
  muted: boolean;
  self?: boolean;
  mirrored?: boolean;
  waiting?: string | undefined;
  index: number;
}

export function GroupTile({ userId, name, avatar, icon, video, speaking, muted, self = false, mirrored = false, waiting, index }: GroupTileProps) {
  const live = useLiveVideo(video);
  return (
    <CallPersonTile
      userId={userId}
      avatarIndex={avatar}
      icon={icon}
      name={name}
      muted={muted}
      speaking={speaking}
      index={index}
      self={self}
      video={live}
      dim={waiting ? true : undefined}
      overlay={
        waiting ? (
          <span role="status">
            <LuLoaderCircle size={20} className="sc-call-spin sc-group-tile__spinner" aria-hidden="true" title={waiting} />
            <span className="sc-call-visually-hidden">{waiting}</span>
          </span>
        ) : undefined
      }
    >
      {live && video ? <TileVideo stream={video} mirrored={mirrored} /> : <CallTileAvatar userId={userId} avatarIndex={avatar} icon={icon} iconSize={self ? 48 : 52} speaking={speaking} className={self ? ' sc-call-avatar--self' : ''} />}
    </CallPersonTile>
  );
}
