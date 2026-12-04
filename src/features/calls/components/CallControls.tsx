import type { RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { LuMic, LuMicOff, LuPhoneOff, LuScreenShare, LuScreenShareOff, LuUserPlus, LuVideo, LuVideoOff } from 'react-icons/lu';
import { useCall, useLocalSpeaking } from '../call-context';
import { useGroupCall } from '../group';
import { speakingClass } from '../lib/self-speaking';
import { CallSettingsButton } from './CallSettingsButton';
import type { BroadcastSettings } from './DevicePicker';
import { TorchButton } from './TorchButton';
import { useTorch } from './use-torch';
import { useToggleRipple } from './call-hooks';

interface CallControlsProps {
  supportsOutput: boolean;
  onAudioOutput: (deviceId: string) => void;
  infoRef?: RefObject<HTMLElement | null>;
  broadcast?: BroadcastSettings | null;
  onPanelChange?: (open: boolean) => void;
}

export function CallControls({ supportsOutput, onAudioOutput, infoRef, broadcast = null, onPanelChange }: CallControlsProps) {
  const { t } = useTranslation();
  const call = useCall();
  const group = useGroupCall();
  const localSpeaking = useLocalSpeaking();
  const { snapshot } = call;
  const connected = snapshot.state.phase === 'active' || snapshot.state.phase === 'reconnecting';
  const [muteRipple, armMuteRipple] = useToggleRipple(snapshot.muted);
  const [cameraRipple, armCameraRipple] = useToggleRipple(snapshot.cameraOn);
  const [shareRipple, armShareRipple] = useToggleRipple(snapshot.screenSharing);
  const muteLabel = snapshot.muted ? t('calls.unmute') : t('calls.mute');
  const muteTitle = localSpeaking ? `${muteLabel} · ${t('calls.micPickingUp')}` : muteLabel;
  const cameraLabel = snapshot.cameraOn ? t('calls.cameraOff') : t('calls.cameraOn');
  const shareBlocked = !snapshot.canShareScreen || snapshot.degrade === 'audio-only-relay';
  const torch = useTorch(snapshot.cameraOn ? (snapshot.localStream?.getVideoTracks()[0] ?? null) : null);
  const shareLabel = snapshot.screenSharing ? t('calls.share.stop') : shareBlocked ? t('calls.share.unavailable') : t('calls.share.start');

  return (
    <div className="sc-call-controls" role="toolbar" aria-label={t('calls.settings')}>
      <button
        type="button"
        className={speakingClass('sc-call-round', localSpeaking)}
        data-tone={snapshot.muted ? 'off' : undefined}
        onClick={() => {
          armMuteRipple();
          call.toggleMute();
        }}
        title={muteTitle}
        aria-label={muteLabel}
        aria-pressed={snapshot.muted}
        data-ripple={muteRipple}
      >
        <span key={snapshot.muted ? 'muted' : 'live'} className="sc-call-icon-swap">
          {snapshot.muted ? <LuMicOff size={22} /> : <LuMic size={22} />}
        </span>
      </button>
      <button
        type="button"
        className="sc-call-round"
        data-tone={snapshot.cameraOn ? 'on' : undefined}
        onClick={() => {
          if (snapshot.cameraOn) {
            torch.release();
          }
          armCameraRipple();
          call.toggleCamera();
        }}
        title={cameraLabel}
        aria-label={cameraLabel}
        aria-pressed={snapshot.cameraOn}
        data-ripple={cameraRipple}
        disabled={!connected}
      >
        <span key={snapshot.cameraOn ? 'on' : 'off'} className="sc-call-icon-swap">
          {snapshot.cameraOn ? <LuVideo size={22} /> : <LuVideoOff size={22} />}
        </span>
      </button>
      <TorchButton torch={torch} disabled={!connected} />
      {call.canShareScreen && (
        <span className="sc-call-anchor">
          <button
            type="button"
            className="sc-call-round"
            data-tone={snapshot.screenSharing ? 'live' : undefined}
            onClick={() => {
              armShareRipple();
              call.toggleScreenShare();
            }}
            title={shareLabel}
            aria-label={shareLabel}
            aria-pressed={snapshot.screenSharing}
            data-ripple={shareRipple}
            data-active={snapshot.screenSharing}
            disabled={!connected || (!snapshot.screenSharing && shareBlocked)}
          >
            <span key={snapshot.screenSharing ? 'live' : 'idle'} className="sc-call-icon-swap">
              {snapshot.screenSharing ? <LuScreenShareOff size={21} /> : <LuScreenShare size={21} />}
            </span>
          </button>
          {snapshot.screenSharing && <span className="sc-call-round__live" aria-hidden="true" />}
        </span>
      )}
      {group.inviteTarget && (
        <button type="button" className="sc-call-round" onClick={group.openInvite} title={t('calls.group.invite.title')} aria-label={t('calls.group.invite.title')} disabled={!connected}>
          <LuUserPlus size={21} />
        </button>
      )}
      <CallSettingsButton cameraOn={snapshot.cameraOn} supportsOutput={supportsOutput} onAudioOutput={onAudioOutput} infoRef={infoRef} broadcast={broadcast} onPanelChange={onPanelChange} />
      <span className="sc-call-controls__divider" aria-hidden="true" />
      <button
        type="button"
        className="sc-call-round sc-call-round--danger"
        onClick={() => {
          torch.release();
          call.hangup();
        }}
        title={t('calls.hangup')}
        aria-label={t('calls.hangup')}
      >
        <LuPhoneOff size={22} />
      </button>
    </div>
  );
}
