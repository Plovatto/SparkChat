import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { LuPhone, LuVideo } from 'react-icons/lu';
import { Avatar } from '@features/profile-photos/components/Avatar';
import type { RoomSummary } from '@lib/socket';
import { useOptionalCall } from '../call-context';
import { useGroupCall } from '../group';
import { blocksNewCall } from '../state/call-machine';
import { LiveBarFrame } from './LiveBar';

const VISIBLE_FACES = 3;
const FACE_SIZE_PX = 22;

interface RoomCallBannerProps {
  room: RoomSummary;
}

export function RoomCallBanner({ room }: RoomCallBannerProps) {
  const { t } = useTranslation();
  const group = useGroupCall();
  const call = useOptionalCall();
  const live = group.roomCall(room.id);
  const inThisCall = live !== null && group.active && group.snapshot.callId === live.callId;
  const busy = group.active || (call !== null && blocksNewCall(call.snapshot.state, room.id));
  const lastLive = useRef(live);
  if (live) {
    lastLive.current = live;
  }
  const shown = live ?? lastLive.current;
  const people = shown?.participants ?? [];
  const full = shown?.full ?? false;
  const joinLabel = t('calls.group.room.joinTitle');

  const faces = people.slice(0, VISIBLE_FACES).map((userId) => {
    const member = room.participants.find((participant) => participant.id === userId);
    return (
      <span key={userId} className="sc-livebar__face" title={member?.nickname}>
        <Avatar userId={userId} avatarIndex={member?.avatar} size={FACE_SIZE_PX} iconSize={11} photoTrigger="nested" />
      </span>
    );
  });

  const actions =
    shown && !full ? (
      <button type="button" className="sc-livebar__join" disabled={busy} onClick={() => group.join(shown.callId, shown.kind)} aria-label={joinLabel} title={busy ? t('calls.alreadyInCall') : joinLabel}>
        {t('calls.group.room.join')}
      </button>
    ) : null;

  return (
    <LiveBarFrame
      visible={live !== null && !inThisCall}
      attached
      content={{
        name: full ? t('calls.group.room.titleFull') : t('calls.group.room.title'),
        meta: (
          <span className="sc-livebar__crowd">
            <span className="sc-livebar__faces" aria-hidden="true">
              {faces}
            </span>
            <span className="sc-livebar__people">{t('calls.group.count', { count: people.length })}</span>
          </span>
        ),
        connected: true,
        Icon: shown?.kind === 'video' ? LuVideo : LuPhone,
      }}
      actions={actions}
    />
  );
}
