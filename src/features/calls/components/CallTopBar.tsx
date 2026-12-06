import type { HTMLAttributes, ReactNode, Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { LuMinimize2, LuPhone, LuVideo } from 'react-icons/lu';

export interface CallTopBarProps extends Omit<HTMLAttributes<HTMLElement>, 'title'> {
  ref?: Ref<HTMLElement>;
  title: string;
  status: ReactNode;
  live: boolean;
  video: boolean;
  ended: boolean;
  onMinimize: (() => void) | null;
  extra?: ReactNode;
  signal?: ReactNode;
}

export function CallTopBar({ ref, title, status, live, video, ended, onMinimize, extra, signal, ...rest }: CallTopBarProps) {
  const { t } = useTranslation();
  const hiddenStatus = (
    <span className="sc-call-topbar__status sc-call-visually-hidden" aria-live="polite">
      {status}
    </span>
  );
  const showGroup = onMinimize !== null || !ended;
  return (
    <header ref={ref} className="sc-call-topbar sc-call-chrome sc-call-chrome--top" {...rest}>
      {showGroup ? (
        <div className="sc-call-topbar__group sc-call-glass">
          {onMinimize ? (
            <button type="button" className="sc-call-topbar__btn" onClick={onMinimize} title={t('calls.minimize')} aria-label={t('calls.minimize')}>
              <LuMinimize2 size={20} />
            </button>
          ) : undefined}
          {ended ? (
            hiddenStatus
          ) : (
            <div className="sc-call-topbar__meta">
              <span className="sc-call-topbar__name">{title}</span>
              {extra}
              <span className="sc-call-topbar__dot" data-live={live} aria-hidden="true" />
              <span className="sc-call-topbar__status" aria-live="polite">
                {video ? <LuVideo size={13} aria-hidden="true" /> : <LuPhone size={13} aria-hidden="true" />}
                <span>{status}</span>
              </span>
            </div>
          )}
        </div>
      ) : (
        hiddenStatus
      )}
      {signal && !ended ? <div className="sc-call-topbar__group sc-call-glass sc-call-topbar__quality">{signal}</div> : undefined}
    </header>
  );
}
