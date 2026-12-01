import type { CallKind } from '@lib/e2ee/call-crypto';
import type { CurrentIdentity } from '@lib/e2ee/current-identity';
import type { SessionAuth } from '@lib/api/session-auth';
import type { GroupCallIceServersResult, GroupCallKeyPayload } from '@lib/socket/socket-events';
import type { SfuApi, SimulcastLayer } from '../api/sfu-api';
import type { monitorSpeaking } from '../lib/audio-level';
import type { HandedOverCall, PeerSessionFactoryOptions, PeerSessionLike, ResolvedPeer } from '../lib/call-controller';
import type { QualityBars } from '../lib/call-stats';
import type { LocalMedia } from '../lib/media-devices';
import type { GroupMediaState } from '../lib/media-state';
import type { DirectLink, DirectLinkOptions } from './direct-link';
import type { FrameCrypto } from './frame-crypto';
import type { GroupCallServerState } from './group-call-state';
import type { SfuSession, SfuSessionOptions } from './sfu-session';
import type { MediaRoute } from './topology-switch';

export type GroupEngineEvent = 'group-call:signal' | 'group-call:keys' | 'group-call:topology-ready' | 'group-call:ice-servers';

export interface GroupEngineIo {
  emit: (event: GroupEngineEvent, payload: object) => void;
  requestIceServers: () => Promise<GroupCallIceServersResult | null>;
}

export interface GroupRemoteMedia {
  userId: string;
  audio: MediaStream | null;
  camera: MediaStream | null;
  screen: MediaStream | null;
  speaking: boolean;
  decrypting: boolean;
}

export type GroupMediaFailure = 'sfu-failed' | 'media-denied';

export interface GroupMediaSnapshot {
  localStream: MediaStream | null;
  screenStream: MediaStream | null;
  muted: boolean;
  cameraOn: boolean;
  screenSharing: boolean;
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
  receiveIceServers(result: GroupCallIceServersResult): void;
  resendKeys(): void;
  setMuted(muted: boolean): void;
  setCamera(on: boolean): Promise<boolean>;
  setScreen(on: boolean): Promise<boolean>;
  setMovieMode(on: boolean): Promise<boolean>;
  setPreferredLayer(userId: string, layer: SimulcastLayer): void;
  resume(reason: 'online' | 'resync'): void;
  mediaState(): GroupMediaState;
  relayed(): boolean | null;
  getSnapshot(): GroupMediaSnapshot;
  subscribe(listener: () => void): () => void;
  onUntrusted(listener: (userId: string) => void): () => void;
  stop(): void;
}

export type SfuSessionLike = Pick<
  SfuSession,
  'start' | 'publish' | 'replaceTrack' | 'unpublish' | 'pull' | 'closePulls' | 'setLayers' | 'setCameraEncodings' | 'openPulls' | 'restart' | 'getStats' | 'close'
>;

export type DirectLinkLike = Pick<DirectLink, 'start' | 'receive' | 'session' | 'close'>;

export interface GroupMediaEngineDeps {
  io: GroupEngineIo;
  getIdentity: () => CurrentIdentity | null;
  getAuth: () => SessionAuth | null;
  tabDevice: () => string;
  resolvePeer: (userId: string) => Promise<ResolvedPeer>;
  acquireMedia: (kind: CallKind) => Promise<LocalMedia>;
  acquireCamera: () => Promise<MediaStreamTrack | null>;
  acquireScreen: () => Promise<MediaStream | null>;
  applyShareConstraints: (stream: MediaStream, movie: boolean) => Promise<void>;
  stopMedia: (stream: MediaStream | null) => void;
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
