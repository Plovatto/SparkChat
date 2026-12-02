import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { LuUserPlus, LuX } from 'react-icons/lu';
import { Avatar } from '@features/profile-photos/components/Avatar';
import { translate } from '@lib/i18n/app-i18n';
import { translateErrorPayload } from '@lib/api/api-error';
import { trapTabFocus } from '@lib/dom/trap-tab-focus';
import { useCall } from '../call-context';
import { useGroupCall } from '../group';
import '../styles/group-call.css';

const PENDING_OUTCOMES = new Set(['ringing', 'accepted']);

export function GroupInvitePicker() {
  const { t } = useTranslation();
  const group = useGroupCall();
  const call = useCall();
  const closeRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const { inviteOpen, closeInvite } = group;

  useEffect(() => {
    if (!inviteOpen) {
      return;
    }
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeRef.current?.focus({ preventScroll: true });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault();
        closeInvite();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      trigger?.focus({ preventScroll: true });
    };
  }, [inviteOpen, closeInvite]);

  if (!inviteOpen) {
    return null;
  }
  const { candidates, invites, inviteError } = group.snapshot;
  return (
    <div className="sc-group-invite-backdrop" onClick={closeInvite}>
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="sc-group-invite-title" className="sc-group-invite" onClick={(event) => event.stopPropagation()} onKeyDown={(event) => trapTabFocus(event, dialogRef.current)}>
        <div className="sc-group-invite__head">
          <h2 id="sc-group-invite-title" className="sc-group-invite__title">
            {t('calls.group.invite.title')}
          </h2>
          <button ref={closeRef} type="button" className="sc-group-toast__close" onClick={closeInvite} aria-label={t('calls.group.close')}>
            <LuX size={18} aria-hidden="true" />
          </button>
        </div>
        {inviteError && (
          <p role="alert" className="sc-group-invite__error">
            {translateErrorPayload({ code: inviteError }, 'calls.group.invite.failed')}
          </p>
        )}
        {candidates === null ? (
          <p className="sc-group-invite__empty" role="status">
            {t('calls.group.invite.loading')}
          </p>
        ) : candidates.userIds.length === 0 ? (
          <p className="sc-group-invite__empty">{t('calls.group.invite.empty')}</p>
        ) : (
          <ul className="sc-group-invite__list">
            {candidates.userIds.map((userId) => {
              const person = call.peerDisplay(userId);
              const outcome = invites[userId];
              const pending = outcome !== undefined && PENDING_OUTCOMES.has(outcome);
              return (
                <li key={userId} className="sc-group-invite__row">
                  <Avatar userId={userId} avatarIndex={person?.avatar} size={40} iconSize={20} style={{ width: undefined, height: undefined }} />
                  <span className="sc-group-invite__name">{person?.name ?? ''}</span>
                  {outcome && <span className="sc-group-invite__outcome">{translate(`calls.group.invite.outcome.${outcome}`)}</span>}
                  <button type="button" className="sc-group-invite__send" onClick={() => group.invite(userId)} disabled={pending} aria-label={t('calls.group.invite.send', { name: person?.name ?? '' })}>
                    <LuUserPlus size={16} aria-hidden="true" />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
