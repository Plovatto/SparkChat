import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { isAssistantRoom } from '@features/chat/utils/assistant';
import type { RoomSummary } from '@lib/socket';
import { devicePrefs } from '../lib/call-settings';
import { isMobileDevice } from '../lib/media-devices';
import { EMPTY_GROUP_SNAPSHOT, type GroupCallController, type GroupInviteTarget } from './group-call-controller';
import { isGroupCallRoom, MAX_GROUP_CALL_PARTICIPANTS, type GroupCallApi } from './group-call-context';

const noopSubscribe = () => () => undefined;
const emptySnapshot = () => EMPTY_GROUP_SNAPSHOT;

interface ParityControls {
  flipCamera?: () => Promise<unknown>;
  changeScreenSource?: () => Promise<unknown>;
}

type ParityController = GroupCallController & ParityControls;

export function isScreenBusy(result: unknown): boolean {
  if (result === 'busy') {
    return true;
  }
  return typeof result === 'object' && result !== null && 'reason' in result && result.reason === 'busy';
}

function flipByPreference(controller: GroupCallController, stream: MediaStream | null): Promise<void> {
  const current = stream?.getVideoTracks()[0]?.getSettings?.().facingMode ?? devicePrefs.get().facing;
  devicePrefs.set({ facing: current === 'environment' ? 'user' : 'environment', videoInput: '' });
  return controller.switchCamera();
}

interface Options {
  controller: GroupCallController | null;
  roomTitle: (roomId: string | null) => string;
  onEnter: () => void;
  oneToOneTarget: GroupInviteTarget | null;
}

export function useGroupCallApi({ controller, roomTitle, onEnter, oneToOneTarget }: Options): GroupCallApi {
  const snapshot = useSyncExternalStore(controller ? controller.subscribe : noopSubscribe, controller ? controller.getSnapshot : emptySnapshot);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [minimized, setMinimizedState] = useState(false);
  const [screenBusy, setScreenBusy] = useState(false);
  const { phase, callId, kind, origin, participants, groupsEnabled, available, supported } = snapshot;
  const inGroup = phase === 'active' || phase === 'reconnecting';
  const inviteTarget = useMemo<GroupInviteTarget | null>(() => {
    if (inGroup && origin === 'private' && callId && kind && participants.length < MAX_GROUP_CALL_PARTICIPANTS) {
      return { callId, kind };
    }
    return !inGroup && phase === 'idle' && groupsEnabled && available && supported ? oneToOneTarget : null;
  }, [inGroup, phase, origin, callId, kind, participants.length, groupsEnabled, available, supported, oneToOneTarget]);
  const closeInvite = useCallback(() => {
    setInviteOpen(false);
    controller?.clearInvites();
  }, [controller]);
  useEffect(() => {
    if (inviteOpen && !inviteTarget) {
      closeInvite();
    }
  }, [inviteOpen, inviteTarget, closeInvite]);
  useEffect(() => {
    if (phase !== 'active' && phase !== 'reconnecting') {
      setMinimizedState(false);
      setScreenBusy(false);
    }
  }, [phase]);
  return useMemo<GroupCallApi>(() => {
    const { media } = snapshot;
    const parity: ParityController | null = controller;
    return {
      snapshot,
      active: snapshot.phase === 'joining' || snapshot.phase === 'active' || snapshot.phase === 'reconnecting',
      canStart: (room: RoomSummary) => snapshot.groupsEnabled && snapshot.available && snapshot.supported && !isAssistantRoom(room) && isGroupCallRoom(room),
      roomTitle,
      start: (roomId, kind) => {
        onEnter();
        setMinimizedState(false);
        void controller?.start({ roomId, kind });
      },
      join: (callId) => {
        onEnter();
        setMinimizedState(false);
        void controller?.join(callId);
      },
      decline: (callId) => controller?.decline(callId),
      leave: () => controller?.leave(),
      toggleMute: () => controller?.setMuted(!media.muted),
      toggleCamera: () => void controller?.setCamera(!media.cameraOn),
      toggleScreen: () => {
        if (!controller) {
          return;
        }
        if (!media.screenSharing && media.remotes.some((remote) => remote.screen !== null)) {
          setScreenBusy(true);
          return;
        }
        void controller.setScreen(!media.screenSharing).then((result: unknown) => {
          if (isScreenBusy(result)) {
            setScreenBusy(true);
          }
        });
      },
      setMovieMode: (movie) => void controller?.setMovieMode(movie),
      canFlipCamera: isMobileDevice(),
      flipCamera: () => {
        if (parity) {
          void (parity.flipCamera ? parity.flipCamera() : flipByPreference(parity, media.localStream));
        }
      },
      canChangeScreenSource: typeof parity?.changeScreenSource === 'function',
      changeScreenSource: () => void parity?.changeScreenSource?.(),
      screenBusy,
      dismissScreenBusy: () => setScreenBusy(false),
      setPreferredLayer: (userId, layer) => controller?.setPreferredLayer(userId, layer),
      dismiss: () => controller?.dismiss(),
      inviteTarget,
      inviteOpen,
      openInvite: () => {
        if (inviteTarget) {
          controller?.requestCandidates(inviteTarget.callId);
          setInviteOpen(true);
        }
      },
      closeInvite,
      invite: (userId) => {
        if (inviteTarget) {
          void controller?.invite(inviteTarget, userId);
        }
      },
      minimized,
      setMinimized: setMinimizedState,
    };
  }, [controller, snapshot, roomTitle, onEnter, inviteTarget, inviteOpen, closeInvite, minimized, screenBusy]);
}
