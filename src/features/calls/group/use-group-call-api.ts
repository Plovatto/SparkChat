import { useMemo, useSyncExternalStore } from 'react';
import { isAssistantRoom } from '@features/chat/utils/assistant';
import type { RoomSummary } from '@lib/socket';
import { EMPTY_GROUP_SNAPSHOT, type GroupCallController } from './group-call-controller';
import { isGroupCallRoom, type GroupCallApi } from './group-call-context';

const noopSubscribe = () => () => undefined;
const emptySnapshot = () => EMPTY_GROUP_SNAPSHOT;

interface Options {
  controller: GroupCallController | null;
  roomTitle: (roomId: string | null) => string;
  onEnter: () => void;
}

export function useGroupCallApi({ controller, roomTitle, onEnter }: Options): GroupCallApi {
  const snapshot = useSyncExternalStore(controller ? controller.subscribe : noopSubscribe, controller ? controller.getSnapshot : emptySnapshot);
  return useMemo<GroupCallApi>(() => {
    const { media } = snapshot;
    return {
      snapshot,
      active: snapshot.phase === 'joining' || snapshot.phase === 'active' || snapshot.phase === 'reconnecting',
      canStart: (room: RoomSummary) => snapshot.groupsEnabled && snapshot.supported && !isAssistantRoom(room) && isGroupCallRoom(room),
      roomTitle,
      start: (roomId, kind) => {
        onEnter();
        void controller?.start({ roomId, kind });
      },
      join: (callId) => {
        onEnter();
        void controller?.join(callId);
      },
      decline: (callId) => controller?.decline(callId),
      leave: () => controller?.leave(),
      toggleMute: () => controller?.setMuted(!media.muted),
      toggleCamera: () => void controller?.setCamera(!media.cameraOn),
      toggleScreen: () => void controller?.setScreen(!media.screenSharing),
      setPreferredLayer: (userId, layer) => controller?.setPreferredLayer(userId, layer),
      dismiss: () => controller?.dismiss(),
    };
  }, [controller, snapshot, roomTitle, onEnter]);
}
