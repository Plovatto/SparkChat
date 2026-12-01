import { useEffect, useRef } from 'react';
import { LuCircleAlert, LuX } from 'react-icons/lu';
import { translate } from '@lib/i18n/app-i18n';
import { translateErrorPayload } from '@lib/api/api-error';
import { useGroupCall } from '../group';
import '../styles/group-call.css';

const NOTICE_TIMEOUT_MS = 7000;

export function GroupCallNotices() {
  const group = useGroupCall();
  const { notice, phase } = group.snapshot;
  const dismissRef = useRef(group.dismiss);
  dismissRef.current = group.dismiss;
  const { dismiss } = group;

  useEffect(() => {
    if (!notice || phase !== 'idle') {
      return;
    }
    const timer = setTimeout(() => dismissRef.current(), NOTICE_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [notice, phase]);

  if (!notice || phase !== 'idle') {
    return null;
  }
  const text = notice.kind === 'server-error' && notice.code ? translateErrorPayload({ code: notice.code }, 'calls.group.notice.server-error') : translate(`calls.group.notice.${notice.kind}`);
  return (
    <div className="sc-group-toast" role="alert">
      <LuCircleAlert size={18} aria-hidden="true" />
      <span>{text}</span>
      <button type="button" className="sc-group-toast__close" onClick={dismiss} aria-label={translate('calls.group.dismiss')}>
        <LuX size={16} aria-hidden="true" />
      </button>
    </div>
  );
}
