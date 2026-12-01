import { GroupCallNotices } from './GroupCallNotices';
import { GroupCallScreen } from './GroupCallScreen';
import { GroupIncomingCall } from './GroupIncomingCall';

export function GroupCallLayer() {
  return (
    <>
      <GroupCallScreen />
      <GroupIncomingCall />
      <GroupCallNotices />
    </>
  );
}
