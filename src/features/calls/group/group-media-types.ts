import type { CallKind } from '@lib/e2ee/call-crypto';
import type { CurrentIdentity } from '@lib/e2ee/current-identity';
import type { SessionAuth } from '@lib/api/session-auth';
import type { GroupCallIceServersResult, GroupCallKeyPayload } from '@lib/socket/socket-events';
import type { SfuApi, SimulcastLayer } from '../api/sfu-api';
import type { monitorSpeaking } from '../lib/audio-level';
import type { HandedOverCall, PeerSessionFactoryOptions, PeerSessionLike } from '../lib/call-controller';
import type { PeerLookup } from '../lib/call-peer';
import type { QualityBars } from '../lib/call-stats';
import type { GroupMediaState } from '../lib/media-state';
import type { ShareSurfaceKind } from '../lib/share-surface';
import type { DirectLinkOptions } from './direct-link';
import type { FrameCrypto } from './frame-crypto';
import type { GroupCallServerState } from './group-call-state';
import type { DirectLinkLike } from './group-direct-route';
import type { GroupMediaFailure, LocalMediaDeps } from './group-local-media';
import type { SfuSessionLike } from './group-sfu-route';
import type { SfuSessionOptions } from './sfu-session';
import type { MediaRoute } from './topology-switch';

export type GroupEngineEvent = 'group-call:signal' | 'group-call:keys' | 'group-call:topology-ready' | 'group-call:ice-servers' | 'group-call:sync';

export interface GroupEngineIo {
  emit: (event: GroupEngineEvent, payload: object) => void;
  requestIceServers: () => Promise<GroupCallIceServersResult | null>;
}

export interface GroupRemoteShare {
  screenAudio: MediaStream | null;
  screenPaused: boolean;
  screenSurface: ShareSurfaceKind | null;
  screenLabel: string | null;
  screenMovie: boolean;
}

export interface GroupRemoteMedia extends GroupRemoteShare {
  userId: string;
  audio: MediaStream | null;
  camera: MediaStream | null;
  screen: MediaStream | null;
  speaking: boolean;
  decrypting: boolean;
}

export type ScreenShareResult = 'sharing' | 'stopped' | 'busy' | 'cancelled' | 'failed';

export interface GroupMediaSnapshot {
  localStream: MediaStream | null;
  screenStream: MediaStream | null;
  muted: boolean;
  cameraOn: boolean;
  screenSharing: boolean;
  screenPaused: boolean;
  movieMode: boolean;
  route: MediaRoute;
  remotes: GroupRemoteMedia[];
  quality: QualityBars | null;
  unstable: boolean;
  selfSpeaking: boolean;
  failure: GroupMediaFailure | null;
}

export interface GroupMediaStartInput {
  callId: string;
  selfId: string;
  kind: CallKind;
  handover: HandedOverCall | null;
}

export interface GroupMediaEngine {
  start(input: GroupMediaStartInput): Promise<void>;
  applyState(state: GroupCallServerState): void;
  receiveKeys(payload: GroupCallKeyPayload): void;
  receiveSignal(from: string, envelope: string): void;
  setMuted(muted: boolean): void;
  setCamera(on: boolean): Promise<boolean>;
  setScreen(on: boolean): Promise<ScreenShareResult>;
  changeScreenSource(): Promise<ScreenShareResult>;
  setMovieMode(on: boolean): Promise<boolean>;
  switchMicrophone(): Promise<void>;
  switchCamera(): Promise<void>;
  setPreferredLayer(userId: string, layer: SimulcastLayer): void;
  resume(reason: 'online' | 'resync'): void;
  mediaState(): GroupMediaState;
  relayed(): boolean | null;
  getSnapshot(): GroupMediaSnapshot;
  subscribe(listener: () => void): () => void;
  onUntrusted(listener: (userId: string) => void): () => void;
  stop(): void;
}

export interface GroupMediaEngineDeps extends LocalMediaDeps {
  io: GroupEngineIo;
  getIdentity: () => CurrentIdentity | null;
  getAuth: () => SessionAuth | null;
  tabDevice: () => string;
  resolvePeer: (userId: string) => Promise<PeerLookup>;
  createFrameCrypto: () => Promise<FrameCrypto>;
  createSfuSession: (options: SfuSessionOptions) => SfuSessionLike;
  createDirectLink: (options: DirectLinkOptions) => DirectLinkLike;
  createPeerSession: (options: PeerSessionFactoryOptions) => PeerSessionLike;
  createSfuApi: (callId: string) => SfuApi;
  monitorSpeaking: typeof monitorSpeaking;
  isMobile: () => boolean;
  isPageHidden: () => boolean;
  now: () => number;
}
