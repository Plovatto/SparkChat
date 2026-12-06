import { useBackLayer } from '@hooks/useBackLayer';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type PropsWithChildren, type ReactNode } from 'react';
import { isAssistantRoom } from '@features/chat/utils/assistant';
import { getRoomDisplayName } from '@features/rooms';
import { translate } from '@lib/i18n/app-i18n';
import type { SessionAuth } from '@lib/api/session-auth';
import { getCurrentIdentity } from '@lib/e2ee';
import type { CallKind } from '@lib/e2ee/call-crypto';
import { isSocketAuthenticated, useSocket, type RoomSummary } from '@lib/socket';
import { useSpeaking } from './components/call-hooks';
import { CallContext, LocalSpeakingContext, type CallApi, type PeerDisplay } from './call-context';
import { CallAudio } from './components/CallAudio';
import { CallMiniBar } from './components/CallMiniBar';
import { CallNotices } from './components/CallNotices';
import { GroupCallLayer } from './components/GroupCallLayer';
import { createGroupController, groupCallSupport, GroupCallContext, useGroupCallApi, type GroupCallController } from './group';
import { CallScreen } from './components/lazy-call-screen';
import { IncomingCallModal } from './components/IncomingCallModal';
import { CallController, EMPTY_CALL_SNAPSHOT, type CallSocket } from './lib/call-controller';
import { isPrivateRoomWith, resolvePinnedPeer } from './lib/call-peer';
import { clearLegacyCallSettings, devicePrefs, getAudioProcessing, getMovieMode, getShareVolume, micVolume, setAudioProcessing, setMovieMode, setShareVolume, type AudioProcessing } from './lib/call-settings';
import { acquireScreenShare, applyShareConstraints, isMobileDevice, listDevices, preferredMediaAcquirers, stopStream, supportsScreenShare, usesAdvancedNoise, resetKnownDevices } from './lib/media-devices';
import { routeCallOutput } from './lib/audio-output';
import { deviceFallback } from './lib/device-watch';
import { showSelfSpeaking } from './lib/self-speaking';
import { autoplay } from './lib/autoplay';
import { PeerSession } from './lib/peer-session';
import { copyStyles, STREAM_WINDOW_SIZE, streamWindowMode, type DocumentPipHost } from './lib/picture-in-picture';
import { useBackgroundAnchor } from './components/use-background-anchor';
import { needsBackgroundAnchor } from './lib/background-anchor';
import { useCallMediaSession } from './components/use-media-session';
import { StreamWindow } from './components/StreamWindow';
import { createShareAudio } from './lib/share-audio';
import { createVoiceLeveler, primeVoiceContext, releasePrimedVoiceContext } from './lib/voice-leveler';
import { startRingtone, stopRingtone } from './lib/ringtone';
import { createBrowserTabOwnership } from './lib/tab-ownership';
import { acquireWakeLock, releaseWakeLock } from './lib/wake-lock';
import { subscribeNotificationCallActions } from './lib/notification-actions';
import { tabDeviceToken } from './lib/tab-device';
import './styles/calls.css';
import './styles/incoming-call.css';
import './styles/call-bar.css';

interface CallProviderProps {
  rooms: RoomSummary[];
  auth: SessionAuth;
  onScreenCoverChange?: (covering: boolean, uncover: () => void) => void;
}

const noopSubscribe = () => () => undefined;
const noopBack = () => undefined;
const DEVICE_CHANGE_SETTLE_MS = 300;
const emptySnapshot = () => EMPTY_CALL_SNAPSHOT;

function isBlocked(room: RoomSummary): boolean {
  return room.userBlocked || room.isBlockedBy || room.isMutuallyBlocked;
}

export function CallProvider({ rooms, auth, onScreenCoverChange, children }: PropsWithChildren<CallProviderProps>) {
  const { socket } = useSocket();
  const [controller, setController] = useState<CallController | null>(null);
  const [groupController, setGroupController] = useState<GroupCallController | null>(null);
  const oneToOneLiveRef = useRef(false);
  const authRef = useRef(auth);
  authRef.current = auth;
  const [minimized, setMinimized] = useState(false);
  const [streamVolume, setStreamVolume] = useState(1);
  const [sharePreviewHidden, setSharePreviewHidden] = useState(false);
  const [streamWindow, setStreamWindow] = useState<Window | null>(null);
  const remoteRef = useRef<HTMLVideoElement>(null);
  const voiceRef = useRef<HTMLAudioElement>(null);
  const shareAudioRef = useRef<HTMLAudioElement>(null);
  const shareMonitorRef = useRef<HTMLAudioElement>(null);
  const roomsRef = useRef(rooms);
  roomsRef.current = rooms;

  useEffect(() => {
    clearLegacyCallSettings();
  }, []);

  useEffect(() => {
    if (!socket) {
      return;
    }
    const tabs = createBrowserTabOwnership();
    const instance = new CallController({
      socket: socket as unknown as CallSocket,
      getIdentity: getCurrentIdentity,
      resolvePeer: (userId) => resolvePinnedPeer(socket, userId),
      isPrivateRoomWith: (roomId, selfId, peerId) => isPrivateRoomWith(roomsRef.current, roomId, selfId, peerId),
      tabs,
      ...preferredMediaAcquirers(),
      acquireScreen: () => acquireScreenShare(),
      createShareAudio: (track, volume) => createShareAudio(track, volume),
      getShareVolume,
      saveShareVolume: setShareVolume,
      getMovieMode,
      saveMovieMode: setMovieMode,
      applyShareConstraints,
      stopMedia: stopStream,
      createPeerSession: (options) => new PeerSession(options),
      createVoiceLeveler: (track) => createVoiceLeveler(track, micVolume.get(), { denoise: () => usesAdvancedNoise(getAudioProcessing()) }),
      isMobile: isMobileDevice,
      startRingtone,
      stopRingtone,
      acquireWakeLock: () => void acquireWakeLock(),
      releaseWakeLock,
      now: () => Date.now(),
      tabDevice: () => tabDeviceToken(),
      groupCapable: () => groupCallSupport().supported,
      isSocketReady: () => isSocketAuthenticated(socket),
    });
    setController(instance);
    const groupTabs = createBrowserTabOwnership();
    const groupInstance = createGroupController({ socket, getAuth: () => authRef.current, tabs: groupTabs, isOneToOneLive: () => oneToOneLiveRef.current, handOver: (fromCallId) => instance.handOverToGroup(fromCallId) });
    setGroupController(groupInstance);
    return () => {
      instance.dispose();
      tabs.dispose();
      setController(null);
      groupInstance.dispose();
      setGroupController(null);
      groupTabs.dispose();
    };
  }, [socket]);

  useEffect(() => {
    if (!controller || !groupController) {
      return;
    }
    const notifyPageHide = () => {
      controller.notifyPageHide();
      groupController.notifyPageHide();
    };
    window.addEventListener('pagehide', notifyPageHide);
    return () => window.removeEventListener('pagehide', notifyPageHide);
  }, [controller, groupController]);

  useEffect(() => {
    if (!controller) {
      return;
    }
    return micVolume.subscribe(() => controller.setMicVolume(micVolume.get()));
  }, [controller]);

  const snapshot = useSyncExternalStore(controller ? controller.subscribe : noopSubscribe, controller ? controller.getSnapshot : emptySnapshot);
  const phase = snapshot.state.phase;
  oneToOneLiveRef.current = phase !== 'idle' && phase !== 'ended';
  const oneToOneCallId = snapshot.state.callId;
  const oneToOneKind = snapshot.state.kind;
  const oneToOneTarget = useMemo(() => (phase === 'active' && oneToOneCallId && oneToOneKind ? { callId: oneToOneCallId, kind: oneToOneKind } : null), [phase, oneToOneCallId, oneToOneKind]);
  const leaveMinimized = useCallback(() => setMinimized(false), []);
  const roomTitle = useCallback((roomId: string | null) => {
    const room = roomsRef.current.find((candidate) => candidate.id === roomId);
    return room ? getRoomDisplayName(room, getCurrentIdentity()?.userId ?? '') : '';
  }, []);
  const groupApi = useGroupCallApi({ controller: groupController, roomTitle, onEnter: leaveMinimized, oneToOneTarget });
  useEffect(() => {
    if (groupApi.active && phase === 'incoming-ringing') {
      controller?.decline();
    }
  }, [groupApi.active, phase, controller]);
  const { setMinimized: setGroupMinimized } = groupApi;
  useBackLayer(phase !== 'idle' || groupApi.active, noopBack, undefined, true);
  const coversChat = (groupApi.active && !groupApi.minimized) || (!minimized && phase !== 'idle' && phase !== 'incoming-ringing');

  useEffect(() => {
    onScreenCoverChange?.(coversChat, () => {
      setMinimized(true);
      setGroupMinimized(true);
    });
  }, [coversChat, onScreenCoverChange, setGroupMinimized]);

  useEffect(() => {
    if (phase === 'idle' || phase === 'ended') {
      resetKnownDevices();
      releasePrimedVoiceContext();
    }
  }, [phase]);

  useEffect(() => {
    if (phase === 'idle') {
      setMinimized(false);
    }
  }, [phase]);

  const [outputFallback, setOutputFallback] = useState(false);
  const mediaRootRef = useRef<HTMLDivElement>(null);
  const callRunning = phase !== 'idle' && phase !== 'ended';
  const outputRunning = callRunning || groupApi.active;
  const outputRef = useRef('');
  outputRef.current = outputFallback ? '' : devicePrefs.get().audioOutput;

  useEffect(() => {
    if (!outputRunning) {
      return;
    }
    const route = routeCallOutput(mediaRootRef.current ?? document.body, () => outputRef.current);
    const stop = devicePrefs.subscribe(() => {
      outputRef.current = outputFallback ? '' : devicePrefs.get().audioOutput;
      route.refresh();
    });
    return () => {
      stop();
      route.dispose();
    };
  }, [outputRunning, outputFallback]);

  const mediaRunning = phase === 'active' || phase === 'reconnecting';
  const groupPhase = groupApi.snapshot.phase;
  const groupMedia = groupApi.snapshot.media;
  const deviceTarget = mediaRunning ? controller : groupPhase === 'active' || groupPhase === 'reconnecting' ? groupController : null;
  const deviceMediaRef = useRef<{ stream: MediaStream | null; cameraOn: boolean }>({ stream: null, cameraOn: false });
  deviceMediaRef.current = mediaRunning ? { stream: snapshot.localStream, cameraOn: snapshot.cameraOn } : { stream: groupMedia.localStream, cameraOn: groupMedia.cameraOn };

  useEffect(() => {
    if (!deviceTarget || !navigator.mediaDevices?.addEventListener) {
      return;
    }
    let cancelled = false;
    let busy = false;
    let again = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const check = async () => {
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      try {
        const lists = await listDevices();
        if (cancelled) {
          return;
        }
        const { stream, cameraOn } = deviceMediaRef.current;
        const prefs = devicePrefs.get();
        const verdict = deviceFallback(lists, { mic: stream?.getAudioTracks()[0] ?? null, camera: cameraOn ? (stream?.getVideoTracks()[0] ?? null) : null, prefs });
        setOutputFallback(verdict.output !== prefs.audioOutput);
        await Promise.all([verdict.mic ? deviceTarget.switchMicrophone() : null, verdict.camera ? deviceTarget.switchCamera() : null]);
      } finally {
        busy = false;
        if (again && !cancelled) {
          again = false;
          schedule();
        }
      }
    };
    const schedule = () => {
      if (timer !== null) {
        clearTimeout(timer);
      }
      timer = setTimeout(() => {
        timer = null;
        void check();
      }, DEVICE_CHANGE_SETTLE_MS);
    };
    void check();
    navigator.mediaDevices.addEventListener('devicechange', schedule);
    return () => {
      cancelled = true;
      if (timer !== null) {
        clearTimeout(timer);
      }
      navigator.mediaDevices.removeEventListener?.('devicechange', schedule);
    };
  }, [deviceTarget]);

  const rememberFacing = useCallback(() => {
    const facing = deviceMediaRef.current.stream?.getVideoTracks()[0]?.getSettings?.().facingMode;
    if (facing === 'user' || facing === 'environment') {
      devicePrefs.set({ facing });
    }
  }, []);
  const [statusBars, setStatusBars] = useState(0);
  const registerStatusBar = useCallback(() => {
    setStatusBars((count) => count + 1);
    return () => setStatusBars((count) => Math.max(0, count - 1));
  }, []);

  const primePlayback = useCallback(() => {
    autoplay.play(voiceRef.current);
  }, []);

  const primeCallAudio = useCallback(() => {
    primePlayback();
    primeVoiceContext({ denoise: usesAdvancedNoise(getAudioProcessing()) });
  }, [primePlayback]);

  useEffect(() => {
    if (!controller) {
      return;
    }
    return subscribeNotificationCallActions((action) => {
      if (action.type === 'answer') {
        primeCallAudio();
        setMinimized(false);
      }
      controller.handleNotificationAction(action);
      groupController?.handleNotificationAction(action);
    });
  }, [controller, groupController, primeCallAudio]);

  const startCallInRoom = useCallback(
    (roomId: string, kind: CallKind) => {
      const room = roomsRef.current.find((candidate) => candidate.id === roomId);
      const identity = getCurrentIdentity();
      const peerId = room?.participants.find((participant) => participant.id !== identity?.userId)?.id;
      if (!controller || !room || !peerId || room.type !== 'private' || isAssistantRoom(room) || isBlocked(room)) {
        return;
      }
      primeCallAudio();
      setMinimized(false);
      void controller.startCall({ roomId, peerId, kind });
    },
    [controller, primeCallAudio],
  );

  const screenShareSupported = supportsScreenShare();
  const sharedStream = snapshot.remoteScreenOn && snapshot.remoteScreenStream ? snapshot.remoteScreenStream : snapshot.screenSharing ? snapshot.localScreenStream : null;
  const sharedPeerName = roomsRef.current.flatMap((room) => room.participants).find((participant) => participant.id === snapshot.state.peerId)?.nickname ?? '';
  const sharedTitle = snapshot.remoteScreenOn ? translate('calls.share.peerTitle', { name: sharedPeerName }) : translate('calls.share.yourScreen');

  useEffect(() => {
    if (!snapshot.screenSharing && !groupMedia.screenSharing) {
      setSharePreviewHidden(false);
    }
  }, [snapshot.screenSharing, groupMedia.screenSharing]);

  useEffect(() => {
    if (!sharedStream && streamWindow) {
      streamWindow.close();
      setStreamWindow(null);
    }
  }, [sharedStream, streamWindow]);

  const oneToOneSession = phase === 'outgoing-ringing' || phase === 'connecting' || phase === 'active' || phase === 'reconnecting';
  const groupSession = !oneToOneSession && groupApi.active;
  const mediaSessionActive = oneToOneSession || groupApi.active;
  const anchorSupported = needsBackgroundAnchor();
  const reviveAnchor = useBackgroundAnchor(mediaSessionActive);
  const sessionKind = groupSession ? groupApi.snapshot.kind : snapshot.state.kind;
  useCallMediaSession(mediaSessionActive, {
    onResume: anchorSupported ? reviveAnchor : undefined,
    title: (groupSession ? groupApi.roomTitle(groupApi.snapshot.roomId) || translate('calls.group.title') : sharedPeerName) || translate('calls.mediaSession.title'),
    artist: translate(sessionKind === 'video' ? 'calls.mediaSession.video' : 'calls.mediaSession.voice'),
    muted: groupSession ? groupMedia.muted : snapshot.muted,
    onHangup: () => (groupSession ? groupApi.leave() : controller?.hangup()),
    onToggleMicrophone: () => (groupSession ? groupApi.toggleMute() : controller?.toggleMute()),
  });

  const fullscreenStage = useCallback(() => {
    const stage = document.querySelector<HTMLElement>('.sc-call-stage');
    void stage?.requestFullscreen?.().catch(() => undefined);
  }, []);

  const openStreamWindow = useCallback(() => {
    const mode = streamWindowMode();
    if (mode === 'document') {
      const host = (window as Window & { documentPictureInPicture?: DocumentPipHost }).documentPictureInPicture;
      void host
        ?.requestWindow({ ...STREAM_WINDOW_SIZE })
        .then((opened) => {
          copyStyles(document, opened.document);
          opened.addEventListener('pagehide', () => setStreamWindow(null), { once: true });
          setStreamWindow(opened);
        })
        .catch(() => fullscreenStage());
      return;
    }
    if (mode === 'fullscreen') {
      fullscreenStage();
    }
  }, [fullscreenStage]);

  const deviceOwner = groupApi.active ? groupController : controller;
  const api: CallApi = {
    movieMode: snapshot.movieMode,
    shareVolume: snapshot.shareVolume,
    streamVolume,
    setStreamVolume: (volume) => setStreamVolume(Math.max(0, Math.min(1, Number.isFinite(volume) ? volume : 1))),
    sharePreviewHidden,
    setSharePreviewHidden,
    shareHasAudio: snapshot.screenSharing && snapshot.shareAudio,
    remoteShareHasAudio: snapshot.remoteScreenOn && snapshot.remoteScreenAudio,
    remoteShareMovie: snapshot.remoteScreenOn && snapshot.remoteScreenMovie,
    streamWindowAvailable: streamWindowMode() !== null,
    streamWindowOpen: streamWindow !== null,
    openStreamWindow,
    snapshot,
    minimized,
    setMinimized,
    canCall: (room) => (snapshot.enabled && room.type === 'private' && !isAssistantRoom(room) && !isBlocked(room)) || groupApi.canStart(room),
    startCall: (room, kind) => (room.type === 'private' ? startCallInRoom(room.id, kind) : groupApi.start(room.id, kind)),
    startCallInRoom,
    accept: () => {
      primeCallAudio();
      setMinimized(false);
      void controller?.accept();
    },
    decline: () => controller?.decline(),
    silence: () => controller?.silence(),
    hangup: () => controller?.hangup(),
    toggleMute: () => controller?.toggleMute(),
    toggleCamera: () => void controller?.toggleCamera(),
    toggleScreenShare: () => void controller?.toggleScreenShare(),
    setShareVolume: (volume) => controller?.setShareVolume(volume),
    setMovieMode: (movie) => void controller?.setMovieMode(movie),
    canShareScreen: screenShareSupported,
    dismissNotice: () => controller?.dismissNotice(),
    dismissEnded: () => controller?.dismissEnded(),
    endOtherDeviceCall: () => controller?.endOtherDeviceCall(),
    transferHere: () => {
      primePlayback();
      setMinimized(false);
      void controller?.transferHere();
    },
    changeAudioInput: (deviceId) => {
      devicePrefs.set({ audioInput: deviceId });
      void deviceOwner?.switchMicrophone();
    },
    changeVideoInput: (deviceId) => {
      devicePrefs.set({ videoInput: deviceId });
      void deviceOwner?.switchCamera().then(rememberFacing);
    },
    changeAudioOutput: (deviceId) => {
      setOutputFallback(false);
      devicePrefs.set({ audioOutput: deviceId });
    },
    changeAudioProcessing: (patch: Partial<AudioProcessing>) => {
      setAudioProcessing(patch);
      void deviceOwner?.switchMicrophone();
    },
    changeScreenSource: () => void controller?.changeScreenSource(),
    primePlayback,
    hasStatusBar: statusBars > 0,
    registerStatusBar,
    peerDisplay: (peerId): PeerDisplay | null => {
      if (!peerId) {
        return null;
      }
      for (const room of roomsRef.current) {
        const participant = room.participants.find((candidate) => candidate.id === peerId);
        if (participant) {
          return { id: participant.id, name: participant.nickname, avatar: participant.avatar };
        }
      }
      return { id: peerId, name: '', avatar: 0 };
    },
  };

  return (
    <CallContext value={api}>
      <GroupCallContext value={groupApi}>
      <LocalSpeakingScope stream={snapshot.localStream} voiceTrack={snapshot.voiceTrack} enabled={(phase === 'active' || phase === 'reconnecting') && !snapshot.muted} muted={snapshot.muted}>
        {children}
        <div ref={mediaRootRef} style={{ display: 'contents' }}>
          <CallAudio voiceRef={voiceRef} shareRef={shareAudioRef} monitorRef={shareMonitorRef} />
          <CallScreen videoRef={remoteRef} shareAudioRef={shareAudioRef} shareMonitorRef={shareMonitorRef} />
          <CallMiniBar />
          <IncomingCallModal />
          <CallNotices />
          {streamWindow && sharedStream && (
            <StreamWindow
              target={streamWindow}
              stream={sharedStream}
              title={sharedTitle}
              onFullscreen={() => {
                streamWindow.close();
                setStreamWindow(null);
                fullscreenStage();
              }}
            />
          )}
          <GroupCallLayer />
        </div>
      </LocalSpeakingScope>
      </GroupCallContext>
    </CallContext>
  );
}

function LocalSpeakingScope({ stream, voiceTrack, enabled, muted, children }: { stream: MediaStream | null; voiceTrack: MediaStreamTrack | null; enabled: boolean; muted: boolean; children: ReactNode }) {
  const voice = useMemo(() => (voiceTrack ? new MediaStream([voiceTrack]) : null), [voiceTrack]);
  const speaking = showSelfSpeaking(useSpeaking(voice ?? stream, enabled), muted);
  return <LocalSpeakingContext value={speaking}>{children}</LocalSpeakingContext>;
}
