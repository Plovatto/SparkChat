import { useTranslation } from 'react-i18next';
import { LuMaximize2, LuMic, LuMicOff, LuPhoneOff, LuUsers } from 'react-icons/lu';
import { useGroupCall } from '../group';
import { speakingClass } from '../lib/self-speaking';
import '../styles/group-call.css';

export function GroupCallBar() {
  const { t } = useTranslation();
  const group = useGroupCall();
  if (!group.active || !group.minimized) {
    return null;
  }
  const { media } = group.snapshot;
  const title = group.roomTitle(group.snapshot.roomId) || t('calls.group.title');
  const muteLabel = media.muted ? t('calls.unmute') : t('calls.mute');
  const speaking = media.selfSpeaking && !media.muted;
  return (
    <div className="sc-group-bar" role="status">
      <button type="button" className="sc-group-bar__main" onClick={() => group.setMinimized(false)} aria-label={t('calls.group.return')}>
        <LuUsers size={16} aria-hidden="true" />
        <span className="sc-group-bar__title">{title}</span>
        <span className="sc-group-bar__count">{t('calls.group.count', { count: group.snapshot.participants.length })}</span>
        <LuMaximize2 size={14} aria-hidden="true" />
      </button>
      <button
        type="button"
        className={speakingClass('sc-group-bar__mute', speaking)}
        data-muted={media.muted}
        onClick={group.toggleMute}
        title={speaking ? `${muteLabel} · ${t('calls.micPickingUp')}` : muteLabel}
        aria-label={muteLabel}
        aria-pressed={media.muted}
      >
        {media.muted ? <LuMicOff size={16} aria-hidden="true" /> : <LuMic size={16} aria-hidden="true" />}
      </button>
      <button type="button" className="sc-group-bar__leave" onClick={group.leave} title={t('calls.hangup')} aria-label={t('calls.hangup')}>
        <LuPhoneOff size={16} aria-hidden="true" />
      </button>
    </div>
  );
}
