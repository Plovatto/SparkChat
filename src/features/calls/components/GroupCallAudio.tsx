import { useEffect, useRef } from 'react';
import type { GroupRemoteMedia } from '../group';
import { autoplay } from '../lib/autoplay';
import { useCallVolume } from '../lib/call-settings';
import { keepElementsPlaying } from '../lib/media-playback';
import { useStreamOn } from './call-hooks';
import { useVoicePlayback } from './use-voice-playback';

function GroupVoice({ stream, volume }: { stream: MediaStream; volume: number }) {
  const ref = useRef<HTMLAudioElement>(null);
  useVoicePlayback(ref, stream, volume);
  return <audio ref={ref} autoPlay data-call-audio="group" />;
}

function GroupShareAudio({ stream, volume }: { stream: MediaStream; volume: number }) {
  const ref = useRef<HTMLAudioElement>(null);
  useStreamOn(ref, stream);
  useEffect(() => {
    if (ref.current) {
      ref.current.volume = volume;
    }
  }, [volume]);
  return <audio ref={ref} autoPlay data-call-audio="group-share" />;
}

interface GroupCallAudioProps {
  remotes: GroupRemoteMedia[];
  shareAudio: MediaStream | null;
  shareVolume: number;
}

export function GroupCallAudio({ remotes, shareAudio, shareVolume }: GroupCallAudioProps) {
  const [callVolume] = useCallVolume();
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(
    () =>
      keepElementsPlaying(() => Array.from(rootRef.current?.querySelectorAll('audio') ?? []), {
        play: (element) => autoplay.play(element),
      }),
    [],
  );

  return (
    <div ref={rootRef} style={{ display: 'contents' }}>
      {remotes.map((remote) => (remote.audio ? <GroupVoice key={remote.userId} stream={remote.audio} volume={callVolume} /> : undefined))}
      {shareAudio ? <GroupShareAudio stream={shareAudio} volume={shareVolume} /> : undefined}
    </div>
  );
}
