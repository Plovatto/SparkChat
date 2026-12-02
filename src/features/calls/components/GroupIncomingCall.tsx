import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { LuPhone, LuPhoneOff, LuUsers, LuVideo } from 'react-icons/lu';
import { Avatar } from '@features/profile-photos/components/Avatar';
import { useCall } from '../call-context';
import { useGroupCall } from '../group';
import { startRingtone, stopRingtone } from '../lib/ringtone';
import '../styles/group-call.css';

export function GroupIncomingCall() {
  const { t } = useTranslation();
  const group = useGroupCall();
  const call = useCall();
  const { incoming } = group.snapshot;
  const busy = group.active || call.snapshot.state.phase !== 'idle';
  const ringing = incoming.length > 0 && !busy;
  const next = ringing ? incoming[0] : null;
  const oneToOneIdle = useRef(true);
  const answerRef = useRef<HTMLButtonElement>(null);
  const declineId = next?.callId ?? null;
  const declineRef = useRef(group.decline);
  declineRef.current = group.decline;
  oneToOneIdle.current = call.snapshot.state.phase === 'idle';

  useEffect(() => {
    if (!ringing) {
      return;
    }
    startRingtone('incoming');
    return () => {
      if (!oneToOneIdle.current) {
        return;
      }
      stopRingtone();
    };
  }, [ringing]);

  useEffect(() => {
    if (!declineId) {
      return;
    }
    answerRef.current?.focus({ preventScroll: true });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault();
        declineRef.current(declineId);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [declineId]);

  if (!next) {
    return null;
  }
  const caller = call.peerDisplay(next.invitedBy);
  const title = group.roomTitle(next.roomId) || caller?.name || t('calls.group.title');
  const KindIcon = next.kind === 'video' ? LuVideo : LuPhone;
  return (
    <div role="alertdialog" aria-labelledby="sc-group-ring-title" className="sc-ring-card sc-group-ring" data-state="open" data-kind={next.kind}>
      <span className="sc-ring-card__tint" aria-hidden="true" />
      <div className="sc-ring-card__head">
        <span className="sc-ring-card__halo">
          <Avatar userId={next.invitedBy} avatarIndex={caller?.avatar} size={52} iconSize={24} className="sc-ring-card__avatar" style={{ width: undefined, height: undefined }} />
        </span>
        <div className="sc-ring-card__text">
          <span className="sc-ring-card__kind">
            <LuUsers size={13} aria-hidden="true" />
            <span>{t(`calls.group.incoming.${next.kind}`)}</span>
          </span>
          <h2 id="sc-group-ring-title" className="sc-ring-card__name" title={title}>
            {title}
          </h2>
          <span className="sc-ring-card__status" aria-live="polite">
            {caller?.name ? t('calls.group.invitedBy', { name: caller.name }) : t('calls.status.ringing')}
          </span>
        </div>
      </div>
      <div className="sc-ring-card__actions">
        <button type="button" className="sc-ring-card__btn sc-ring-card__btn--decline" onClick={() => group.decline(next.callId)}>
          <LuPhoneOff size={18} aria-hidden="true" />
          <span>{t('calls.decline')}</span>
        </button>
        <button
          ref={answerRef}
          type="button"
          className="sc-ring-card__btn sc-ring-card__btn--answer"
          onClick={() => {
            call.primePlayback();
            group.join(next.callId);
          }}
        >
          <KindIcon size={18} aria-hidden="true" className="sc-ring-card__ring-icon" />
          <span>{t('calls.answer')}</span>
        </button>
      </div>
    </div>
  );
}
