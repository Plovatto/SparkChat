import { ApiError, toApiError } from '@lib/api/api-error';
import { carriesAudio, SFU_TRACK_KINDS, type SfuApi, type SfuNegotiation, type SfuTrackKind, type SimulcastLayer } from '../api/sfu-api';
import { FALLBACK_STUN } from '../lib/call-controller';
import { receiverCodecCapabilities, SCREEN_AUDIO_MAX_BITRATE, screenEncoding, senderParameters, setTunedLocalDescription } from '../lib/peer-session';
import type { FrameMediaKind } from './frame-cipher';
import type { FrameCrypto } from './frame-crypto';
import type { OpenPull, PullItem, PullKey } from './pull-planner';
import { createSerialQueue } from './serial-queue';
import { opusOnly, stripAudioLevel, vp8Only } from './sfu-sdp';
import { AUDIO_SENDER_CAP, CAMERA_PRIORITY, SCREEN_PRIORITY, SMALL_CALL_MAX, cameraEncodings, type CameraEncoding } from './simulcast-layers';
import type { LinkStatus } from './topology-switch';

export interface SfuRemoteTrack {
  userId: string;
  kind: SfuTrackKind;
  mid: string;
  track: MediaStreamTrack;
}

export interface SfuSessionOptions {
  api: SfuApi;
  crypto: FrameCrypto;
  createConnection?: (config: RTCConfiguration) => RTCPeerConnection;
  codecCapabilities?: (kind: 'audio' | 'video') => RTCRtpCodec[];
  onRemoteTrack: (track: SfuRemoteTrack) => void;
  onRemoteTrackClosed: (mid: string) => void;
  onStatus: (status: LinkStatus) => void;
}

interface PullResult {
  opened: OpenPull[];
  missing: PullKey[];
  coverageFull: boolean;
}

interface Publication {
  track: MediaStreamTrack;
  encodings: CameraEncoding[] | undefined;
  transceiver: RTCRtpTransceiver | null;
  closing: boolean;
}

type HeaderExtensions = Array<{ uri: string; direction: string }>;

type HeaderExtensionControls = {
  getHeaderExtensionsToNegotiate?: () => HeaderExtensions;
  setHeaderExtensionsToNegotiate?: (extensions: HeaderExtensions) => void;
};

export const SFU_DISCONNECTED_GRACE_MS = 7_000;

const AUDIO_LEVEL_URI = 'urn:ietf:params:rtp-hdrext:ssrc-audio-level';
function sfuFailed(): ApiError {
  return toApiError({ code: 'groupCall.sfuFailed' }, 'calls.notice.server-error');
}

function mediaKind(kind: SfuTrackKind): FrameMediaKind {
  return carriesAudio(kind) ? 'audio' : 'video';
}

function screenCap() {
  return { ...screenEncoding({ movie: false, relayed: false, degrade: null, width: null, height: null }), priority: SCREEN_PRIORITY };
}

function sendEncodings(kind: SfuTrackKind, camera: CameraEncoding[] | undefined): RTCRtpEncodingParameters[] {
  if (kind === 'audio') {
    return [{ ...AUDIO_SENDER_CAP }];
  }
  if (kind === 'screenAudio') {
    return [{ maxBitrate: SCREEN_AUDIO_MAX_BITRATE, priority: SCREEN_PRIORITY }];
  }
  if (kind === 'screen') {
    const { maxBitrate, scaleResolutionDownBy, priority } = screenCap();
    return [{ maxBitrate, scaleResolutionDownBy, priority }];
  }
  const layers = camera ?? cameraEncodings(SMALL_CALL_MAX, 'none', false);
  return layers.map((layer, index) => (index === 0 ? { ...layer, priority: CAMERA_PRIORITY } : { ...layer }));
}

function excludeAudioLevel(transceiver: RTCRtpTransceiver): void {
  const controls = transceiver as unknown as HeaderExtensionControls;
  const extensions = controls.getHeaderExtensionsToNegotiate?.();
  if (extensions) {
    controls.setHeaderExtensionsToNegotiate?.(extensions.map((extension) => (extension.uri === AUDIO_LEVEL_URI ? { ...extension, direction: 'stopped' } : extension)));
  }
}

async function createLocalOffer(connection: RTCPeerConnection): Promise<string> {
  const { sdp = '' } = await connection.createOffer();
  return setTunedLocalDescription(connection, 'offer', stripAudioLevel(sdp));
}

async function rollback(connection: RTCPeerConnection): Promise<void> {
  if (connection.signalingState === 'have-local-offer') {
    await connection.setLocalDescription({ type: 'rollback' });
  } else if (connection.signalingState === 'have-remote-offer') {
    await connection.setRemoteDescription({ type: 'rollback' });
  }
}

export class SfuSession {
  private readonly options: SfuSessionOptions;
  private readonly queue = createSerialQueue();
  private readonly published = new Map<SfuTrackKind, Publication>();
  private readonly pulls = new Map<string, OpenPull>();
  private connection: RTCPeerConnection | null = null;
  private disconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private status: LinkStatus = 'none';
  private pendingRestarts = 0;
  private closed = false;

  constructor(options: SfuSessionOptions) {
    this.options = options;
  }

  start(): Promise<void> {
    return this.enqueue(async () => {
      this.requireOpen();
      if (this.connection) {
        return;
      }
      await this.openServerSession();
      this.connect();
    });
  }

  publish(kind: SfuTrackKind, track: MediaStreamTrack, encodings?: CameraEncoding[]): Promise<boolean> {
    return this.withConnection(async (connection) => {
      const publication: Publication = { track, encodings, transceiver: null, closing: false };
      const accepted = await this.negotiatePublication(connection, kind, publication);
      if (accepted) {
        this.published.set(kind, publication);
      }
      return accepted;
    });
  }

  replaceTrack(kind: SfuTrackKind, track: MediaStreamTrack): Promise<void> {
    return this.withConnection(async () => {
      const publication = this.published.get(kind);
      if (!publication || publication.closing) {
        return;
      }
      await publication.transceiver?.sender.replaceTrack(track);
      publication.track = track;
    });
  }

  unpublish(kind: SfuTrackKind): Promise<void> {
    return this.withConnection(async (connection) => {
      const publication = this.published.get(kind);
      if (!publication) {
        return;
      }
      publication.closing = true;
      const { transceiver } = publication;
      if (transceiver && transceiver.mid !== null) {
        await transceiver.sender.replaceTrack(null);
        await this.closeTracks(connection, [transceiver.mid], [transceiver]);
        transceiver.stop();
      }
      this.published.delete(kind);
    });
  }

  pull(items: PullItem[]): Promise<PullResult> {
    return this.withConnection(async (connection) => {
      const result: PullResult = { opened: [], missing: [], coverageFull: false };
      if (items.length > 0) {
        await this.pullBatch(connection, items, result);
      }
      return result;
    });
  }

  closePulls(mids: string[]): Promise<void> {
    return this.withConnection(async (connection) => {
      const held = [...new Set(mids)].filter((mid) => this.pulls.has(mid));
      if (held.length > 0) {
        await this.closeHeldPulls(connection, held);
      }
    });
  }

  setLayers(changes: { mid: string; layer: SimulcastLayer }[]): Promise<void> {
    return this.withConnection(async () => {
      const held = changes.filter(({ mid }) => this.pulls.has(mid));
      if (held.length === 0) {
        return;
      }
      await this.options.api.setLayers({ tracks: held });
      for (const { mid, layer } of held) {
        const pull = this.pulls.get(mid);
        if (pull) {
          this.pulls.set(mid, { ...pull, layer });
        }
      }
    });
  }

  setCameraEncodings(encodings: CameraEncoding[]): Promise<void> {
    return this.withConnection(async () => {
      const camera = this.published.get('camera');
      if (!camera) {
        return;
      }
      camera.encodings = encodings;
      const sender = camera.transceiver?.sender;
      if (!sender) {
        return;
      }
      const parameters = sender.getParameters();
      await sender.setParameters({
        ...parameters,
        encodings: parameters.encodings.map((current) => ({ ...current, ...encodings.find((wanted) => wanted.rid === current.rid) })),
      });
    });
  }

  openPulls(): OpenPull[] {
    return Array.from(this.pulls.values(), (pull) => ({ ...pull }));
  }

  restart(): Promise<void> {
    this.pendingRestarts += 1;
    this.options.api.abort();
    return this.enqueue(async () => {
      this.pendingRestarts -= 1;
      this.requireOpen();
      await this.openServerSession();
      this.disconnect();
      this.dropPulls([...this.pulls.keys()]);
      for (const [kind, publication] of this.published) {
        if (publication.closing) {
          this.published.delete(kind);
        } else {
          publication.transceiver = null;
        }
      }
      try {
        await this.republish(this.connect());
      } catch (error) {
        this.disconnect();
        this.report('failed');
        throw error;
      }
    });
  }

  getStats(): Promise<RTCStatsReport> {
    return this.connection ? this.connection.getStats() : Promise.reject(sfuFailed());
  }

  close(): void {
    this.closed = true;
    this.options.api.abort();
    this.disconnect();
    this.published.clear();
    this.pulls.clear();
  }

  private async enqueue<T>(task: () => Promise<T>): Promise<T> {
    let result!: T;
    await this.queue(async () => {
      result = await task();
    });
    return result;
  }

  private withConnection<T>(task: (connection: RTCPeerConnection) => Promise<T>): Promise<T> {
    return this.enqueue(() => {
      if (!this.connection || this.pendingRestarts > 0) {
        throw sfuFailed();
      }
      return task(this.connection);
    });
  }

  private requireOpen(): void {
    if (this.closed) {
      throw sfuFailed();
    }
  }

  private async openServerSession(): Promise<void> {
    await this.options.api.openSession(true);
    this.requireOpen();
  }

  private async whileCurrent<T>(connection: RTCPeerConnection, request: Promise<T>): Promise<T> {
    const response = await request;
    if (connection !== this.connection) {
      throw sfuFailed();
    }
    return response;
  }

  private connect(): RTCPeerConnection {
    const create = this.options.createConnection ?? ((config: RTCConfiguration) => new RTCPeerConnection(config));
    const connection = create({ iceServers: [FALLBACK_STUN], bundlePolicy: 'max-bundle' });
    connection.ontrack = ({ track, receiver, transceiver }) => this.receiveTrack(track, receiver, transceiver.mid);
    connection.onconnectionstatechange = () => this.handleConnectionState(connection.connectionState);
    this.connection = connection;
    this.report('connecting');
    return connection;
  }

  private disconnect(): void {
    this.clearDisconnectTimer();
    const connection = this.connection;
    if (!connection) {
      return;
    }
    this.connection = null;
    connection.ontrack = null;
    connection.onconnectionstatechange = null;
    connection.close();
  }

  private handleConnectionState(state: RTCPeerConnectionState): void {
    if (state === 'disconnected') {
      this.disconnectTimer ??= setTimeout(() => {
        this.disconnectTimer = null;
        this.report('failed');
      }, SFU_DISCONNECTED_GRACE_MS);
      return;
    }
    this.clearDisconnectTimer();
    if (state === 'connecting' || state === 'connected' || state === 'failed') {
      this.report(state);
    }
  }

  private clearDisconnectTimer(): void {
    if (this.disconnectTimer !== null) {
      clearTimeout(this.disconnectTimer);
      this.disconnectTimer = null;
    }
  }

  private report(status: LinkStatus): void {
    if (status !== this.status) {
      this.status = status;
      this.options.onStatus(status);
    }
  }

  private receiveTrack(track: MediaStreamTrack, receiver: RTCRtpReceiver, mid: string | null): void {
    const pull = mid === null ? undefined : this.pulls.get(mid);
    if (!pull) {
      return;
    }
    this.options.crypto.attachReceiver(receiver, mediaKind(pull.kind), pull.userId);
    this.options.onRemoteTrack({ userId: pull.userId, kind: pull.kind, mid: pull.mid, track });
  }

  private async republish(connection: RTCPeerConnection): Promise<void> {
    let rejected = false;
    for (const kind of SFU_TRACK_KINDS) {
      const publication = this.published.get(kind);
      if (publication && !(await this.negotiatePublication(connection, kind, publication))) {
        rejected = true;
      }
    }
    if (rejected) {
      throw sfuFailed();
    }
  }

  private async negotiatePublication(connection: RTCPeerConnection, kind: SfuTrackKind, publication: Publication): Promise<boolean> {
    const transceiver = connection.addTransceiver(publication.track, { direction: 'sendonly', sendEncodings: sendEncodings(kind, publication.encodings) });
    try {
      this.preferCodecs(transceiver, mediaKind(kind));
      excludeAudioLevel(transceiver);
      this.options.crypto.attachSender(transceiver.sender, mediaKind(kind));
      const sdp = await createLocalOffer(connection);
      const { mid } = transceiver;
      if (mid === null) {
        throw sfuFailed();
      }
      const response = await this.whileCurrent(connection, this.options.api.publish({ sessionDescription: { type: 'offer', sdp }, tracks: [{ mid, kind }] }));
      await this.settle(connection, response);
      if (!response.tracks.some((track) => track.mid === mid && track.ok)) {
        transceiver.stop();
        return false;
      }
    } catch (error) {
      await this.abandon(connection, transceiver);
      throw error;
    }
    publication.transceiver = transceiver;
    if (kind === 'screen') {
      await transceiver.sender.setParameters(senderParameters(transceiver.sender.getParameters(), screenCap(), true)).catch(() => undefined);
    }
    return true;
  }

  private preferCodecs(transceiver: RTCRtpTransceiver, kind: FrameMediaKind): void {
    const capabilities = (this.options.codecCapabilities ?? receiverCodecCapabilities)(kind);
    const codecs = kind === 'audio' ? opusOnly(capabilities) : vp8Only(capabilities);
    if (codecs.length > 0) {
      transceiver.setCodecPreferences?.(codecs);
    }
  }

  private async abandon(connection: RTCPeerConnection, transceiver: RTCRtpTransceiver): Promise<void> {
    if (connection !== this.connection) {
      return;
    }
    await rollback(connection);
    transceiver.direction = 'inactive';
    await transceiver.sender.replaceTrack(null);
  }

  private async pullBatch(connection: RTCPeerConnection, items: PullItem[], result: PullResult): Promise<void> {
    let response: Awaited<ReturnType<SfuApi['pull']>>;
    try {
      const tracks = items.map(({ userId, kind, layer }) => ({ userId, kind, ...(layer ? { layer } : {}) }));
      response = await this.whileCurrent(connection, this.options.api.pull({ tracks }));
    } catch (error) {
      const code = error instanceof ApiError ? error.code : undefined;
      if (code === 'groupCall.leaseUnavailable') {
        result.coverageFull = true;
        return;
      }
      if (code === 'groupCall.invalidState' && connection === this.connection) {
        this.report('failed');
      }
      if (code !== 'groupCall.notFound') {
        throw error;
      }
      if (items.length === 1) {
        result.missing.push(...items.map(({ userId, kind }) => ({ userId, kind })));
        return;
      }
      for (const item of items) {
        if (!result.coverageFull) {
          await this.pullBatch(connection, [item], result);
        }
      }
      return;
    }
    const added: string[] = [];
    for (const { userId, kind, mid } of response.tracks) {
      if (mid === null) {
        result.missing.push({ userId, kind });
        continue;
      }
      const requested = items.find((item) => item.userId === userId && item.kind === kind);
      const pull: OpenPull = { userId, kind, mid, layer: requested?.layer ?? null, source: requested?.source ?? null };
      this.pulls.set(mid, pull);
      added.push(mid);
      result.opened.push({ ...pull });
    }
    try {
      await this.rollingBack(connection, () => this.settle(connection, response));
    } catch (error) {
      await this.abandonPulls(connection, added);
      throw error;
    }
  }

  private async abandonPulls(connection: RTCPeerConnection, mids: string[]): Promise<void> {
    if (mids.length === 0 || connection !== this.connection) {
      return;
    }
    this.dropPulls(mids);
    try {
      await this.whileCurrent(connection, this.options.api.close({ mids }));
    } catch {
      if (connection === this.connection) {
        this.report('failed');
      }
    }
  }

  private async closeTracks(connection: RTCPeerConnection, mids: string[], transceivers: RTCRtpTransceiver[], onClosed?: () => void): Promise<void> {
    const previous = transceivers.map((transceiver) => transceiver.direction);
    let accepted = false;
    try {
      await this.rollingBack(connection, async () => {
        for (const transceiver of transceivers) {
          transceiver.direction = 'inactive';
        }
        const offer: RTCSessionDescriptionInit | null = transceivers.length > 0 ? { type: 'offer', sdp: await createLocalOffer(connection) } : null;
        const response = await this.whileCurrent(connection, this.options.api.close({ mids, ...(offer ? { sessionDescription: offer } : {}) }));
        accepted = true;
        onClosed?.();
        await this.settle(connection, response);
      });
    } catch (error) {
      if (!accepted) {
        transceivers.forEach((transceiver, index) => {
          transceiver.direction = previous[index] ?? transceiver.direction;
        });
      }
      throw error;
    }
  }

  private async closeHeldPulls(connection: RTCPeerConnection, mids: string[]): Promise<void> {
    const transceivers = connection.getTransceivers().filter((transceiver) => transceiver.mid !== null && mids.includes(transceiver.mid));
    try {
      await this.closeTracks(connection, mids, transceivers, () => this.dropPulls(mids));
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== 'groupCall.notFound') {
        throw error;
      }
      if (mids.length === 1) {
        this.dropPulls(mids);
        return;
      }
      for (const mid of mids) {
        await this.closeHeldPulls(connection, [mid]);
      }
    }
  }

  private dropPulls(mids: string[]): void {
    for (const mid of mids) {
      this.pulls.delete(mid);
      this.options.onRemoteTrackClosed(mid);
    }
  }

  private async rollingBack(connection: RTCPeerConnection, negotiation: () => Promise<void>): Promise<void> {
    try {
      await negotiation();
    } catch (error) {
      if (connection === this.connection) {
        await rollback(connection);
      }
      throw error;
    }
  }

  private async settle(connection: RTCPeerConnection, { sessionDescription }: SfuNegotiation): Promise<void> {
    if (!sessionDescription) {
      await rollback(connection);
    } else if (sessionDescription.type === 'offer') {
      await this.answer(connection, sessionDescription);
    } else {
      await connection.setRemoteDescription(sessionDescription);
    }
  }

  private async answer(connection: RTCPeerConnection, offer: RTCSessionDescriptionInit): Promise<void> {
    await connection.setRemoteDescription(offer);
    for (const transceiver of connection.getTransceivers()) {
      if (transceiver.direction === 'stopped') {
        continue;
      }
      if (transceiver.mid !== null && this.pulls.has(transceiver.mid)) {
        transceiver.direction = 'recvonly';
      } else if (transceiver.sender.track === null) {
        transceiver.direction = 'inactive';
      }
    }
    const { sdp = '' } = await connection.createAnswer();
    const description: RTCSessionDescriptionInit = { type: 'answer', sdp: stripAudioLevel(sdp) };
    await connection.setLocalDescription(description);
    await this.options.api.renegotiate({ sessionDescription: description });
  }
}
