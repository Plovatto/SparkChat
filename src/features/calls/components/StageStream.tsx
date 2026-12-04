import { useRef, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { LuEyeOff, LuScreenShare } from 'react-icons/lu';
import { useStreamOn } from './call-hooks';
import { useFrozenFrame } from './use-frozen-frame';
import '../styles/call-stage.css';

interface StreamVideoProps {
  stream: MediaStream | null;
  mirror?: boolean;
  fit?: 'contain';
  videoRef?: RefObject<HTMLVideoElement | null>;
  label?: string | undefined;
  holdFrame?: { paused: boolean } | undefined;
}

export function StreamVideo({ stream, mirror = false, fit = 'contain', videoRef, label, holdFrame }: StreamVideoProps) {
  const ownRef = useRef<HTMLVideoElement>(null);
  const ref = videoRef ?? ownRef;
  useStreamOn(ref, stream);
  const frame = useFrozenFrame(ref, stream, holdFrame !== undefined, holdFrame?.paused ?? false);
  return (
    <>
      <video ref={ref} autoPlay playsInline muted aria-label={label} className="sc-stage-video" style={{ objectFit: fit, transform: mirror ? 'scaleX(-1)' : undefined }} />
      {holdFrame && <canvas ref={frame.canvasRef} aria-hidden="true" className="sc-stage-video sc-stage-frozen" data-frozen={frame.frozen} style={{ objectFit: fit }} />}
    </>
  );
}

interface StageStreamProps {
  stream: MediaStream | null;
  local: boolean;
  label: string;
  previewHidden: boolean;
  paused: boolean;
}

export function StageStream({ stream, local, label, previewHidden, paused }: StageStreamProps) {
  const { t } = useTranslation();
  if (local && previewHidden) {
    return (
      <div className="sc-stage-placeholder">
        <span className="sc-stage-placeholder__icon">
          <LuScreenShare size={30} aria-hidden="true" />
        </span>
        <span>{t('calls.share.banner')}</span>
      </div>
    );
  }
  return (
    <>
      <StreamVideo stream={stream} fit="contain" label={label} holdFrame={local ? undefined : { paused }} />
      {paused && !local && (
        <div className="sc-stage-paused" role="status">
          <span className="sc-stage-placeholder__icon">
            <LuEyeOff size={28} aria-hidden="true" />
          </span>
          <span>{t('calls.share.pausedViewer')}</span>
        </div>
      )}
    </>
  );
}
