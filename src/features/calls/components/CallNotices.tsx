import { useEffect, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { IconType } from 'react-icons';
import { LuAppWindow, LuArrowRightLeft, LuCircleAlert, LuGripVertical, LuMonitorPause, LuShieldAlert, LuSmartphone, LuX } from 'react-icons/lu';
import { useDraggablePosition } from '@hooks/useDraggablePosition';
import { translate } from '@lib/i18n/app-i18n';
import { translateErrorPayload } from '@lib/api/api-error';
import { useCall } from '../call-context';
import { useGroupCall } from '../group';
import { isMounted } from '../lib/presence';
import { usePresence } from './use-presence';
import '../styles/call-notices.css';

const NOTICE_TIMEOUT_MS = 7000;
const OTHER_DEVICE_ID = 'other-device';
const POSITION_STORAGE_KEY = 'chatCallNoticePosition';

type ToastTone = 'info' | 'danger' | 'warning';

interface Toast {
  id: string;
  tone: ToastTone;
  role: 'status' | 'alert';
  icon: IconType;
  title?: string;
  text: string;
  onClose?: () => void;
  actions?: ReactNode;
}

export function CallNotices() {
  const { t } = useTranslation();
  const call = useCall();
  const { notice, otherTab, state } = call.snapshot;
  const { dismissNotice } = call;
  const group = useGroupCall();
  const idle = state.phase === 'idle' && !group.active;
  const groupIdle = group.snapshot.phase === 'idle' && group.snapshot.notice === null;
  const deviceSwitch = !idle
    ? null
    : call.snapshot.otherDevice
      ? { transferHere: call.transferHere, end: call.endOtherDeviceCall, transferring: call.snapshot.transferring }
      : group.snapshot.otherDevice && groupIdle
        ? { transferHere: group.transferHere, end: group.endOtherDeviceCall, transferring: false }
        : null;

  useEffect(() => {
    if (!notice) {
      return;
    }
    const timer = setTimeout(dismissNotice, NOTICE_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [notice, dismissNotice]);

  let toast: Toast | null = null;
  if (notice) {
    const text =
      notice.kind === 'server-error' && notice.code
        ? translateErrorPayload({ code: notice.code }, 'calls.notice.server-error')
        : translate(`calls.notice.${notice.kind}`);
    const transferred = notice.kind === 'transferred';
    const keyChanged = notice.kind === 'key-changed';
    toast = {
      id: `notice-${notice.kind}-${notice.code ?? ''}`,
      tone: transferred ? 'info' : keyChanged ? 'warning' : 'danger',
      role: transferred ? 'status' : 'alert',
      icon: transferred ? LuArrowRightLeft : keyChanged ? LuShieldAlert : LuCircleAlert,
      title: keyChanged ? t('calls.keyChangedTitle') : undefined,
      text,
      onClose: dismissNotice,
    };
  } else if (call.minimized && call.snapshot.screenSharing && call.snapshot.screenPaused) {
    toast = { id: 'paused', tone: 'warning', role: 'status', icon: LuMonitorPause, text: t('calls.share.pausedSharer') };
  } else if (deviceSwitch) {
    toast = {
      id: OTHER_DEVICE_ID,
      tone: 'info',
      role: 'status',
      icon: LuSmartphone,
      title: t('calls.otherDevice'),
      text: t('calls.otherDeviceHint'),
      actions: (
        <>
          <button type="button" className="sc-call-toast__action sc-call-toast__action--primary" onClick={deviceSwitch.transferHere} disabled={deviceSwitch.transferring}>
            <LuArrowRightLeft size={16} aria-hidden="true" />
            <span>{t('calls.transferHere')}</span>
          </button>
          <button type="button" className="sc-call-toast__action sc-call-toast__action--danger" onClick={deviceSwitch.end}>
            <span>{t('calls.otherDeviceEnd')}</span>
          </button>
        </>
      ),
    };
  } else if (otherTab && state.phase === 'idle') {
    toast = { id: 'other-tab', tone: 'info', role: 'status', icon: LuAppWindow, title: t('calls.otherTab'), text: t('calls.otherTabHint') };
  }

  const stage = usePresence(toast !== null, 360, 200);
  const lastRef = useRef<Toast | null>(null);
  if (toast) {
    lastRef.current = toast;
  }
  const shown = toast ?? lastRef.current;
  const movable = shown?.id === OTHER_DEVICE_ID;
  const drag = useDraggablePosition(POSITION_STORAGE_KEY, movable);
  if (!isMounted(stage) || !shown) {
    return null;
  }
  const Icon = shown.icon;
  const overCall = state.phase !== 'idle' && !call.minimized;

  return (
    <>
      {movable && <div ref={drag.areaRef} className="sc-call-toast-bounds" aria-hidden="true" />}
      <div
        ref={drag.elementRef}
        className="sc-call-toast-region"
        data-over-call={overCall && !movable}
        data-movable={movable || undefined}
        data-motion={drag.motion ?? undefined}
        style={drag.style}
        {...drag.dragProps}
      >
        <div
          key={shown.id}
          role={shown.role}
          className={`sc-call-toast${shown.actions ? ' sc-call-toast--actions' : ''}${movable ? ' sc-call-toast--movable' : ''}`}
          data-tone={shown.tone}
          data-state={toast ? stage : 'exiting'}
        >
          <span className="sc-call-toast__icon" aria-hidden="true">
            <Icon size={18} />
          </span>
          <div className="sc-call-toast__body">
            {shown.title && <strong className="sc-call-toast__title">{shown.title}</strong>}
            <span className="sc-call-toast__text">{shown.text}</span>
          </div>
          {movable && (
            <button type="button" className="sc-call-toast__grip" aria-label={t('calls.otherDeviceMove')} title={t('calls.otherDeviceMove')} {...drag.handleProps}>
              <LuGripVertical size={16} aria-hidden="true" />
            </button>
          )}
          {shown.onClose && (
            <button type="button" onClick={shown.onClose} className="sc-call-toast__close" aria-label={t('calls.close')} title={t('calls.close')}>
              <LuX size={16} aria-hidden="true" />
            </button>
          )}
          {shown.actions && <div className="sc-call-toast__actions">{shown.actions}</div>}
        </div>
      </div>
    </>
  );
}
