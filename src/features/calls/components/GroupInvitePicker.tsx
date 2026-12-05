import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { LuCheck, LuPhoneCall, LuRotateCcw, LuSearch, LuUserPlus, LuX } from 'react-icons/lu';
import { Modal } from '@components/common/Modal';
import { Avatar } from '@features/profile-photos/components/Avatar';
import { translateErrorPayload } from '@lib/api/api-error';
import type { GroupCallInviteOutcomeWire } from '@lib/socket/socket-events';
import { useCall } from '../call-context';
import { useGroupCall } from '../group';
import '../styles/group-call.css';

const SEARCH_THRESHOLD = 6;
const MAX_STAGGERED_ROWS = 8;
const INVITE_LAYER = 10100;
const TITLE_ID = 'sc-group-invite-title';

function staggerStyle(index: number): CSSProperties {
  return { '--sc-invite-i': index } as CSSProperties;
}

function normalize(value: string): string {
  return value.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
}

function InviteAction({ outcome, name, onInvite }: { outcome: GroupCallInviteOutcomeWire | undefined; name: string; onInvite: () => void }) {
  const { t } = useTranslation();
  if (outcome === 'accepted') {
    return (
      <span className="sc-group-invite__state" data-outcome="accepted">
        <LuCheck size={14} strokeWidth={3} aria-hidden="true" />
        {t('calls.group.invite.outcome.accepted')}
      </span>
    );
  }
  if (outcome === 'ringing') {
    return (
      <span className="sc-group-invite__state" data-outcome="ringing" role="status">
        <LuPhoneCall size={14} aria-hidden="true" className="sc-group-invite__ring" />
        {t('calls.group.invite.outcome.ringing')}
      </span>
    );
  }
  const retry = outcome === 'declined' || outcome === 'expired';
  return (
    <button type="button" className="sc-group-invite__send" data-retry={retry} onClick={onInvite} aria-label={t('calls.group.invite.send', { name })}>
      {retry ? <LuRotateCcw size={14} aria-hidden="true" /> : <LuUserPlus size={14} aria-hidden="true" />}
      <span>{t(retry ? 'calls.group.invite.retry' : 'calls.group.invite.action')}</span>
    </button>
  );
}

export function GroupInvitePicker() {
  const { t } = useTranslation();
  const group = useGroupCall();
  const call = useCall();
  const [query, setQuery] = useState('');
  const closeRef = useRef<HTMLButtonElement>(null);
  const { inviteOpen, closeInvite } = group;

  useEffect(() => {
    if (!inviteOpen) {
      return;
    }
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeRef.current?.focus({ preventScroll: true });
    return () => {
      trigger?.focus({ preventScroll: true });
    };
  }, [inviteOpen]);
  const { candidates, invites, inviteError, inviteErrors } = group.snapshot;
  const bannerError = inviteError && Object.keys(inviteErrors).length === 0 ? inviteError : null;

  const people = useMemo(
    () => (candidates?.userIds ?? []).map((userId) => ({ userId, display: call.peerDisplay(userId) })),
    [candidates, call],
  );
  const needle = normalize(query.trim());
  const visible = needle ? people.filter((person) => normalize(person.display?.name ?? '').includes(needle)) : people;

  const close = () => {
    setQuery('');
    closeInvite();
  };

  const header = (
    <div className="sc-group-invite__head">
      <span className="sc-group-invite__icon" aria-hidden="true">
        <LuUserPlus size={17} />
      </span>
      <div className="sc-group-invite__heading">
        <h2 id={TITLE_ID} className="sc-group-invite__title">{t('calls.group.invite.title')}</h2>
        <p className="sc-group-invite__subtitle">{t('calls.group.invite.subtitle')}</p>
      </div>
      <button ref={closeRef} type="button" onClick={close} title={t('common.close')} aria-label={t('common.close')} className="sc-icon-btn sc-icon-btn--header sc-group-invite__close">
        <LuX size={17} />
      </button>
    </div>
  );

  return (
    <Modal
      isOpen={inviteOpen}
      onClose={close}
      header={header}
      maxWidth="420px"
      zIndex={INVITE_LAYER}
      labelledBy={TITLE_ID}
      panelClassName="sc-group-invite-panel"
      bodyStyle={{ padding: 0, scrollbarGutter: 'auto', display: 'flex', flexDirection: 'column', minHeight: 0 }}
    >
      <div className="sc-group-invite">
        {bannerError && (
          <p role="alert" className="sc-group-invite__error">
            {translateErrorPayload({ code: bannerError }, 'calls.group.invite.failed')}
          </p>
        )}

        {people.length > SEARCH_THRESHOLD && (
          <label className="sc-group-invite__search">
            <LuSearch className="sc-group-invite__search-icon" aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t('calls.group.invite.search')}
              aria-label={t('calls.group.invite.search')}
              className="sc-group-invite__search-input"
              autoComplete="off"
              spellCheck={false}
            />
          </label>
        )}

        {candidates === null ? (
          <ul className="sc-group-invite__list" role="status" aria-label={t('calls.group.invite.loading')}>
            {[0, 1, 2].map((index) => (
              <li key={`skeleton-${index}`} className="sc-group-invite__row sc-group-invite__row--skeleton" aria-hidden="true">
                <span className="sc-group-invite__skeleton-avatar" />
                <span className="sc-group-invite__skeleton-line" />
              </li>
            ))}
          </ul>
        ) : people.length === 0 ? (
          <div className="sc-group-invite__empty">
            <span className="sc-group-invite__empty-icon" aria-hidden="true">
              <LuUserPlus size={22} />
            </span>
            <p>{t('calls.group.invite.empty')}</p>
          </div>
        ) : visible.length === 0 ? (
          <div className="sc-group-invite__empty">
            <p>{t('calls.group.invite.noResults')}</p>
          </div>
        ) : (
          <ul className="sc-group-invite__list">
            {visible.map(({ userId, display }, index) => {
              const name = display?.name ?? '';
              const outcome: GroupCallInviteOutcomeWire | undefined = invites[userId];
              const error = inviteErrors[userId];
              return (
                <li key={userId} className="sc-group-invite__row sc-group-invite-enter" data-outcome={outcome} style={staggerStyle(Math.min(index, MAX_STAGGERED_ROWS))}>
                  <Avatar userId={userId} avatarIndex={display?.avatar} tone="soft" size={40} iconSize={18} />
                  <div className="sc-group-invite__text">
                    <span className="sc-group-invite__name">{name}</span>
                    {error ? (
                      <span role="alert" className="sc-group-invite__detail sc-group-invite__detail--error">
                        {translateErrorPayload({ code: error }, 'calls.group.invite.failed')}
                      </span>
                    ) : (outcome === 'declined' || outcome === 'expired') ? (
                      <span className="sc-group-invite__detail">{t(`calls.group.invite.outcome.${outcome}`)}</span>
                    ) : undefined}
                  </div>
                  <InviteAction outcome={outcome} name={name} onInvite={() => group.invite(userId)} />
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </Modal>
  );
}
