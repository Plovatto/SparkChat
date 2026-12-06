import type { RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { useCall, useLocalSpeaking } from '../call-context';
import { useGroupCall } from '../group';
import { CallControlBar } from './CallControlBar';
import type { BroadcastSettings } from './DevicePicker';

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
  const shareBlocked = !snapshot.canShareScreen || snapshot.degrade === 'audio-only-relay';
  const shareLabel = snapshot.screenSharing ? t('calls.share.stop') : shareBlocked ? t('calls.share.unavailable') : t('calls.share.start');

  return (
    <CallControlBar
      label={t('calls.settings')}
      mic={{ muted: snapshot.muted, speaking: localSpeaking, onToggle: call.toggleMute }}
      camera={{ on: snapshot.cameraOn, disabled: !connected, onToggle: call.toggleCamera, track: snapshot.localStream?.getVideoTracks()[0] ?? null }}
      flip={null}
      share={
        call.canShareScreen
          ? { on: snapshot.screenSharing, label: shareLabel, disabled: !connected || (!snapshot.screenSharing && shareBlocked), onToggle: call.toggleScreenShare }
          : null
      }
      invite={group.inviteTarget ? { disabled: !connected, onPress: group.openInvite } : null}
      settings={{ supportsOutput, onAudioOutput, infoRef, broadcast, onPanelChange }}
      onHangup={call.hangup}
    />
  );
}
