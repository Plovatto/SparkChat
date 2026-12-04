import type { SessionAuth } from '@lib/api/session-auth';
import { getCurrentIdentity } from '@lib/e2ee';
import type { AppSocket } from '@lib/socket';
import { createSfuApi } from '../api/sfu-api';
import { monitorSpeaking } from '../lib/audio-level';
import type { CallSocket, HandedOverCall } from '../lib/call-controller';
import { lookupPinnedPeer, resolvePinnedPeer } from '../lib/call-peer';
import { devicePrefs, getAudioProcessing } from '../lib/call-settings';
import { acquireCameraTrack, acquireLocalMedia, acquireMicrophoneTrack, acquireScreenShare, applyShareConstraints, isMobileDevice, stopStream } from '../lib/media-devices';
import { PeerSession } from '../lib/peer-session';
import type { TabOwnership } from '../lib/tab-ownership';
import { tabDeviceToken } from '../lib/tab-device';
import { acquireWakeLock, releaseWakeLock } from '../lib/wake-lock';
import { DirectLink } from './direct-link';
import { createFrameCrypto } from './frame-crypto';
import { GroupCallController } from './group-call-controller';
import { createGroupMediaEngine } from './group-media-engine';
import { groupCallSupport } from './group-support';
import { SfuSession } from './sfu-session';

export interface GroupControllerHost {
  socket: AppSocket;
  getAuth: () => SessionAuth;
  tabs: TabOwnership;
  isOneToOneLive: () => boolean;
  handOver: (fromCallId: string) => HandedOverCall | null;
}

export function createGroupController({ socket, getAuth, tabs, isOneToOneLive, handOver }: GroupControllerHost): GroupCallController {
  return new GroupCallController({
    socket: socket as unknown as CallSocket,
    getIdentity: getCurrentIdentity,
    tabs,
    tabDevice: tabDeviceToken,
    support: () => groupCallSupport(),
    isOneToOneLive,
    resolvePeer: (userId) => resolvePinnedPeer(socket, userId),
    handOver,
    createEngine: (io) =>
      createGroupMediaEngine({
        io,
        getIdentity: getCurrentIdentity,
        getAuth,
        tabDevice: tabDeviceToken,
        resolvePeer: (userId) => lookupPinnedPeer(socket, userId),
        createFrameCrypto: () => createFrameCrypto(),
        createSfuSession: (options) => new SfuSession(options),
        createDirectLink: (options) => new DirectLink(options),
        createPeerSession: (options) => new PeerSession(options),
        createSfuApi: (callId) => createSfuApi({ auth: getAuth(), callId, device: tabDeviceToken() }),
        monitorSpeaking,
        isMobile: isMobileDevice,
        isPageHidden: () => document.hidden,
        now: () => Date.now(),
        acquireMedia: (kind) => {
          const prefs = devicePrefs.get();
          return acquireLocalMedia(kind, { audioProcessing: getAudioProcessing(), audioInputId: prefs.audioInput || undefined, videoInputId: prefs.videoInput || undefined, facing: prefs.facing });
        },
        acquireCamera: () => {
          const prefs = devicePrefs.get();
          return acquireCameraTrack({ videoInputId: prefs.videoInput || undefined, facing: prefs.facing });
        },
        acquireMicrophone: () => acquireMicrophoneTrack({ audioInputId: devicePrefs.get().audioInput || undefined, audioProcessing: getAudioProcessing() }),
        acquireScreen: () => acquireScreenShare(),
        applyShareConstraints,
        stopMedia: stopStream,
      }),
    acquireWakeLock: () => void acquireWakeLock(),
    releaseWakeLock,
    now: () => Date.now(),
  });
}
