import { GroupCallBar } from './GroupCallBar';
import { GroupCallNotices } from './GroupCallNotices';
import { GroupCallScreen } from './GroupCallScreen';
import { GroupIncomingCall } from './GroupIncomingCall';
import { GroupInvitePicker } from './GroupInvitePicker';

export function GroupCallLayer() {
  return (
    <>
      <GroupCallScreen />
      <GroupCallBar />
      <GroupIncomingCall />
      <GroupInvitePicker />
      <GroupCallNotices />
    </>
  );
}
