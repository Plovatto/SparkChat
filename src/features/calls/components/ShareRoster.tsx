import { useEffect, useId, useRef, type CSSProperties, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { LuAudioLines, LuLoaderCircle, LuMic, LuMicOff, LuScreenShare, LuX } from 'react-icons/lu';
import { MOTION_DURATION_MS, usePresence } from '@features/motion';
import { useEscapeKey } from '@hooks/useEscapeKey';
import { useOutsidePointerDown } from '@hooks/useOutsidePointerDown';
import { StageAvatar, type StagePerson } from './StageAvatar';

export interface ShareRosterProps {
  id: string;
  open: boolean;
  people: readonly StagePerson[];
  focusedId: string | null;
  insideRef: RefObject<HTMLElement | null>;
  onSelect: (id: string) => void;
  onClose: () => void;
}

export function ShareRoster({ id, open, people, focusedId, insideRef, onSelect, onClose }: ShareRosterProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const { isPresent, isExiting } = usePresence(open, MOTION_DURATION_MS.normal);
  useEscapeKey(open, onClose);
  useOutsidePointerDown(open, [panelRef, insideRef], onClose);

  useEffect(() => {
    if (!open) {
      return;
    }
    returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeRef.current?.focus({ preventScroll: true });
    return () => {
      const panel = panelRef.current;
      const active = document.activeElement;
      if (active === null || active === document.body || (panel !== null && panel.contains(active))) {
        returnFocusRef.current?.focus({ preventScroll: true });
      }
    };
  }, [open]);

  if (!open && !isPresent) {
    return null;
  }

  return (
    <div ref={panelRef} id={id} className="sc-stage-roster" data-exiting={isExiting || undefined} role="dialog" aria-modal="false" aria-labelledby={titleId}>
      <div className="sc-stage-roster__head">
        <h3 id={titleId} className="sc-stage-roster__title">
          {t('calls.share.roster.title')}
          <span className="sc-stage-roster__total">{people.length}</span>
        </h3>
        <button ref={closeRef} type="button" className="sc-stage-icon sc-stage-roster__close" onClick={onClose} title={t('calls.share.roster.close')} aria-label={t('calls.share.roster.close')}>
          <LuX size={18} />
        </button>
      </div>
      <ul className="sc-stage-roster__list">
        {people.map((person, index) => {
          const name = person.self ? t('calls.you') : person.name;
          const micLabel = person.muted ? t('calls.mutedBadge') : person.speaking ? t('calls.share.roster.speaking') : t('calls.share.roster.micOn');
          return (
            <li key={person.id} style={{ '--row-index': index } as CSSProperties}>
              <button
                type="button"
                className={`sc-stage-roster__row${person.speaking ? ' is-speaking' : ''}`}
                aria-current={person.id === focusedId ? 'true' : undefined}
                aria-label={`${name} · ${micLabel}`}
                onClick={() => onSelect(person.id)}
              >
                <span className={`sc-stage-roster__avatar${person.speaking ? ' sc-call-speaking' : ''}`}>
                  <StageAvatar person={person} size={36} className="sc-stage-roster__face" />
                </span>
                <span className="sc-stage-roster__name">
                  <span>{name}</span>
                  {person.sharer ? (
                    <span className="sc-stage-roster__tag">
                      <LuScreenShare size={12} aria-hidden="true" />
                      {t('calls.share.roster.presenting')}
                    </span>
                  ) : person.waiting ? (
                    <span className="sc-stage-roster__tag">
                      <LuLoaderCircle size={12} className="sc-call-spin" aria-hidden="true" />
                      {person.waiting}
                    </span>
                  ) : undefined}
                </span>
                <span className="sc-stage-roster__mic" data-state={person.muted ? 'muted' : person.speaking ? 'speaking' : 'on'} aria-hidden="true">
                  {person.muted ? <LuMicOff size={16} /> : person.speaking ? <LuAudioLines size={16} /> : <LuMic size={16} />}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
