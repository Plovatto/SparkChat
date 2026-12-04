import { useEffect, useMemo, useRef } from 'react';
import type { GroupRemoteMedia } from '../group';
import { autoplay } from '../lib/autoplay';
import { useCallVolume } from '../lib/call-settings';
import { keepElementsPlaying } from '../lib/media-playback';
import { audioTrackKey, voiceOnly } from '../lib/voice-stream';
import { useStreamOn } from './call-hooks';
import { useShareMonitor } from './use-share-monitor';
import { useVoicePlayback } from './use-voice-playback';

function GroupVoice({ stream, volume }: { stream: MediaStream; volume: number }) {
  const ref = useRef<HTMLAudioElement>(null);
  const trackKey = audioTrackKey(stream);
  const voice = useMemo(() => voiceOnly(stream, trackKey), [stream, trackKey]);
  useVoicePlayback(ref, voice, volume);
  return <audio ref={ref} autoPlay data-call-audio="group" />;
}

function GroupShareMonitor({ track, volume }: { track: MediaStreamTrack | null; volume: number }) {
  const ref = useRef<HTMLAudioElement>(null);
  useShareMonitor(ref, track, volume);
  return <audio ref={ref} data-call-audio="monitor" />;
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
  monitorTrack: MediaStreamTrack | null;
  monitorVolume: number;
}

export function GroupCallAudio({ remotes, shareAudio, shareVolume, monitorTrack, monitorVolume }: GroupCallAudioProps) {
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
      <GroupShareMonitor track={monitorTrack} volume={monitorVolume} />
    </div>
  );
}
