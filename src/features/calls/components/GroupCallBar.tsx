import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { LuUsers } from 'react-icons/lu';
import { useOptionalCall } from '../call-context';
import { useGroupCall } from '../group';
import { LiveBar } from './LiveBar';

interface GroupCallBarProps {
  attached?: boolean;
}

export function GroupCallBar({ attached = false }: GroupCallBarProps) {
  const { t } = useTranslation();
  const group = useGroupCall();
  const call = useOptionalCall();
  const registerStatusBar = call?.registerStatusBar;
  const hasStatusBar = call?.hasStatusBar ?? false;
  const visible = group.active && group.minimized && (attached || !hasStatusBar);

  useEffect(() => {
    if (!attached || !registerStatusBar) {
      return;
    }
    return registerStatusBar();
  }, [attached, registerStatusBar]);

  const { media } = group.snapshot;
  const title = group.roomTitle(group.snapshot.roomId) || t('calls.group.title');
  const muteLabel = media.muted ? t('calls.unmute') : t('calls.mute');

  return (
    <LiveBar
      visible={visible}
      attached={attached}
      content={{ name: title, meta: t('calls.group.count', { count: group.snapshot.participants.length }), connected: group.snapshot.phase === 'active', Icon: LuUsers }}
      muted={media.muted}
      speaking={media.selfSpeaking && !media.muted}
      muteLabel={muteLabel}
      speakingMuteLabel={`${muteLabel} · ${t('calls.micPickingUp')}`}
      expandLabel={t('calls.group.return')}
      hangupLabel={t('calls.hangup')}
      onExpand={() => group.setMinimized(false)}
      onToggleMute={group.toggleMute}
      onHangup={group.leave}
    />
  );
}
