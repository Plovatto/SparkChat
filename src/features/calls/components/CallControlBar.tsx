import { useTranslation } from 'react-i18next';
import { LuMic, LuMicOff, LuPhoneOff, LuScreenShare, LuScreenShareOff, LuSwitchCamera, LuUserPlus, LuVideo, LuVideoOff } from 'react-icons/lu';
import { speakingClass } from '../lib/self-speaking';
import { CallSettingsButton, type CallSettingsButtonProps } from './CallSettingsButton';
import { TorchButton } from './TorchButton';
import { useToggleRipple } from './call-hooks';
import { useTorch } from './use-torch';

interface ToggleControl {
  on: boolean;
  disabled: boolean;
  onToggle: () => void;
}

interface ShareControl extends ToggleControl {
  label: string;
}

interface ActionControl {
  disabled: boolean;
  onPress: () => void;
}

export interface CallControlBarProps {
  label: string;
  mic: { muted: boolean; speaking: boolean; onToggle: () => void };
  camera: ToggleControl & { track: MediaStreamTrack | null };
  flip: ActionControl | null;
  share: ShareControl | null;
  invite: ActionControl | null;
  settings: Omit<CallSettingsButtonProps, 'cameraOn'>;
  onHangup: () => void;
}

export function controlDensity(buttons: number): 'compact' | 'tight' | undefined {
  if (buttons >= 6) {
    return 'tight';
  }
  return buttons >= 5 ? 'compact' : undefined;
}

export function CallControlBar({ label, mic, camera, flip, share, invite, settings, onHangup }: CallControlBarProps) {
  const { t } = useTranslation();
  const torch = useTorch(camera.on ? camera.track : null);
  const [muteRipple, armMuteRipple] = useToggleRipple(mic.muted);
  const [cameraRipple, armCameraRipple] = useToggleRipple(camera.on);
  const [shareRipple, armShareRipple] = useToggleRipple(share?.on ?? false);
  const muteLabel = mic.muted ? t('calls.unmute') : t('calls.mute');
  const cameraLabel = camera.on ? t('calls.cameraOff') : t('calls.cameraOn');
  const showFlip = flip !== null && camera.on;
  const buttons = [true, true, showFlip, torch.supported, share !== null, invite !== null, true].filter(Boolean).length;

  return (
    <div className="sc-call-controls" role="toolbar" aria-label={label} data-density={controlDensity(buttons)}>
      <button
        type="button"
        className={speakingClass('sc-call-round', mic.speaking)}
        data-tone={mic.muted ? 'off' : undefined}
        onClick={() => {
          armMuteRipple();
          mic.onToggle();
        }}
        title={mic.speaking ? `${muteLabel} · ${t('calls.micPickingUp')}` : muteLabel}
        aria-label={muteLabel}
        aria-pressed={mic.muted}
        data-ripple={muteRipple}
      >
        <span key={mic.muted ? 'muted' : 'live'} className="sc-call-icon-swap">
          {mic.muted ? <LuMicOff size={22} /> : <LuMic size={22} />}
        </span>
      </button>
      <button
        type="button"
        className="sc-call-round"
        data-tone={camera.on ? 'on' : undefined}
        onClick={() => {
          if (camera.on) {
            torch.release();
          }
          armCameraRipple();
          camera.onToggle();
        }}
        title={cameraLabel}
        aria-label={cameraLabel}
        aria-pressed={camera.on}
        data-ripple={cameraRipple}
        disabled={camera.disabled}
      >
        <span key={camera.on ? 'on' : 'off'} className="sc-call-icon-swap">
          {camera.on ? <LuVideo size={22} /> : <LuVideoOff size={22} />}
        </span>
      </button>
      {flip && showFlip ? (
        <button type="button" className="sc-call-round" onClick={flip.onPress} title={t('calls.group.flipCamera')} aria-label={t('calls.group.flipCamera')} disabled={flip.disabled}>
          <LuSwitchCamera size={21} />
        </button>
      ) : undefined}
      <TorchButton torch={torch} disabled={camera.disabled} />
      {share ? (
        <span className="sc-call-anchor">
          <button
            type="button"
            className="sc-call-round"
            data-tone={share.on ? 'live' : undefined}
            onClick={() => {
              armShareRipple();
              share.onToggle();
            }}
            title={share.label}
            aria-label={share.label}
            aria-pressed={share.on}
            data-ripple={shareRipple}
            data-active={share.on}
            disabled={share.disabled}
          >
            <span key={share.on ? 'live' : 'idle'} className="sc-call-icon-swap">
              {share.on ? <LuScreenShareOff size={21} /> : <LuScreenShare size={21} />}
            </span>
          </button>
          {share.on ? <span className="sc-call-round__live" aria-hidden="true" /> : undefined}
        </span>
      ) : undefined}
      {invite ? (
        <button type="button" className="sc-call-round" onClick={invite.onPress} title={t('calls.group.invite.title')} aria-label={t('calls.group.invite.title')} disabled={invite.disabled}>
          <LuUserPlus size={21} />
        </button>
      ) : undefined}
      <CallSettingsButton cameraOn={camera.on} {...settings} />
      <span className="sc-call-controls__divider" aria-hidden="true" />
      <button
        type="button"
        className="sc-call-round sc-call-round--danger"
        onClick={() => {
          torch.release();
          onHangup();
        }}
        title={t('calls.hangup')}
        aria-label={t('calls.hangup')}
      >
        <LuPhoneOff size={22} />
      </button>
    </div>
  );
}
