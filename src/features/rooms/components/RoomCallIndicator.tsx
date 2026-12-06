import { useTranslation } from 'react-i18next';
import { LuPhone, LuVideo } from 'react-icons/lu';
import { useGroupCall } from '@features/calls';
import '../styles/room-call-preview.css';

interface RoomCallIndicatorProps {
  roomId: string;
}

export function RoomCallIndicator({ roomId }: RoomCallIndicatorProps) {
  const { t } = useTranslation();
  const live = useGroupCall().roomCall(roomId);
  if (!live) {
    return null;
  }
  const label = t('calls.group.room.title');
  const Icon = live.kind === 'video' ? LuVideo : LuPhone;
  return (
    <span className="sc-call-preview" data-tone="success" role="img" aria-label={label} title={label} style={{ display: 'inline-flex', flexShrink: 0 }}>
      <span className="sc-call-preview__glyph" aria-hidden="true">
        <Icon />
      </span>
    </span>
  );
}
