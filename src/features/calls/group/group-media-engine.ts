import type { GroupCallKeyPayload, GroupDegradeWire } from '@lib/socket/socket-events';
import type { SimulcastLayer } from '../api/sfu-api';
import { toIceServers, type HandedOverCall, type PeerSessionLike } from '../lib/call-controller';
import { STATS_INTERVAL_MS, type QualityBars } from '../lib/call-stats';
import type { GroupMediaState } from '../lib/media-state';
import type { DegradeStep, IceRefresh } from '../lib/peer-session';
import type { FrameCrypto } from './frame-crypto';
import type { FrameCryptoEvent } from './frame-transform';
import { otherParticipants, type GroupCallServerState } from './group-call-state';
import { DirectRoute, type DirectPairing, type DirectRouteHooks } from './group-direct-route';
import { createKeyExchange } from './group-key-exchange';
import type { GroupKeyManager } from './group-keys';
import { GroupLocalMedia, type DeviceKind, type GroupMediaFailure } from './group-local-media';
import { DecryptWatch, LinkMeter, SpeakingMeters } from './group-media-meters';
import type { GroupMediaEngine, GroupMediaEngineDeps, GroupMediaSnapshot, GroupMediaStartInput, GroupRemoteMedia, GroupRemoteShare, ScreenShareResult } from './group-media-types';
import { GroupPulls, type PullTarget } from './group-pulls';
import { SfuRoute, type EncodingPlan, type SfuStreams } from './group-sfu-route';
import { PullHealth } from './pull-health';
import { pullRetryDelay } from './pull-planner';
import { createSerialQueue } from './serial-queue';
import { cameraEncodings } from './simulcast-layers';
import { DIRECT_LINGER_MS, planTopology, SFU_CUTOVER_TIMEOUT_MS, type MediaRoute, type TopologyAction, type TopologyInputs } from './topology-switch';

export type { DirectLinkLike } from './group-direct-route';
export type { GroupMediaFailure } from './group-local-media';
export type * from './group-media-types';
export type { SfuSessionLike } from './group-sfu-route';

const EMPTY_SNAPSHOT: GroupMediaSnapshot = {
  localStream: null,
  screenStream: null,
  muted: false,
  cameraOn: false,
  screenSharing: false,
  screenPaused: false,
  movieMode: false,
  route: null,
  remotes: [],
  quality: null,
  unstable: false,
  selfSpeaking: false,
  failure: null,
};

export const NO_SHARE: GroupRemoteShare = { screenAudio: null, screenPaused: false, screenSurface: null, screenLabel: null, screenMovie: false };
const NO_STREAMS: SfuStreams = { audio: null, camera: null, screen: null, screenAudio: null };

const MAX_DEFERRED = 64;
const MAX_EARLY_SIGNALS = 32;
const MAX_PLAN_ROUNDS = 4;

export const KEY_SYNC_INTERVAL_MS = 5_000;

interface ActiveCall {
  callId: string;
  selfId: string;
  kind: GroupMediaStartInput['kind'];
  handover: HandedOverCall | null;
  crypto: FrameCrypto;
  keys: GroupKeyManager;
  detachCrypto: () => void;
  state: GroupCallServerState | null;
  sfu: SfuRoute | null;
  direct: DirectRoute | null;
  directAttempts: number;
  route: MediaRoute;
  readySent: 'direct' | 'sfu' | null;
  sfuMediaFrom: Set<string>;
  cutover: ReturnType<typeof setTimeout> | null;
  cutoverExpired: boolean;
  linger: ReturnType<typeof setTimeout> | null;
  lingerExpired: boolean;
  keySyncAt: number | null;
  early: Map<string, string[]>;
  untrusted: Set<string>;
}

function directDegrade(degrade: GroupDegradeWire | undefined): DegradeStep | null {
  return degrade === 'video-low' ? 'video-360' : null;
}

function receivingVideo(stream: MediaStream | null): boolean {
  return stream?.getVideoTracks().some((track) => track.readyState === 'live' && !track.muted) ?? false;
}

function shownVideo(flag: boolean | undefined, stream: MediaStream | null): MediaStream | null {
  return (flag ?? receivingVideo(stream)) ? stream : null;
}

function screenOwner(state: GroupCallServerState, selfId: string): string | null {
  return otherParticipants(state, selfId).find((participant) => participant.media?.screen)?.userId ?? null;
}

function connectedSession(route: DirectRoute | null): PeerSessionLike | null {
  return route?.status === 'connected' ? route.session() : null;
}

function sfuShareResult(sfu: SfuRoute, video: MediaStreamTrack): ScreenShareResult {
  if (sfu.sends('screen', video)) {
    return 'sharing';
  }
  return sfu.refusal('screen', video) === 'groupCall.screenBusy' ? 'busy' : 'failed';
}

class GroupMediaRunner implements GroupMediaEngine {
  private readonly deps: GroupMediaEngineDeps;
  private readonly listeners = new Set<() => void>();
  private readonly untrustedListeners = new Set<(userId: string) => void>();
  private readonly preferred = new Map<string, SimulcastLayer>();
  private readonly meter = new LinkMeter();
  private readonly media: GroupLocalMedia;
  private readonly speaking: SpeakingMeters;
  private readonly decrypt: DecryptWatch;
  private readonly pulls: GroupPulls;
  private readonly pullHealth = new PullHealth();
  private readonly deviceChanges = createSerialQueue();
  private microphoneSwitch: Promise<void> | null = null;
  private call: ActiveCall | null = null;
  private deferred: Array<() => void> | null = null;
  private generation = 0;
  private failure: GroupMediaFailure | null = null;
  private quality: QualityBars | null = null;
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private planning = false;
  private replanRequested = false;
  private sentScreenInfo: string | null = null;
  private snapshot: GroupMediaSnapshot = EMPTY_SNAPSHOT;

  constructor(deps: GroupMediaEngineDeps) {
    this.deps = deps;
    this.media = new GroupLocalMedia(deps, {
      onScreenEnded: () => void this.setScreen(false),
      onScreenPaused: () => {
        this.pushScreenInfo();
        this.changed();
      },
      onDeviceEnded: (kind) => void this.replaceDevice(kind),
    });
    this.speaking = new SpeakingMeters(deps.monitorSpeaking, () => this.changed());
    this.decrypt = new DecryptWatch(() => deps.now(), () => this.changed(), () => this.requestKeySync());
    this.pulls = new GroupPulls(() => this.pullTarget());
  }

  async start(input: GroupMediaStartInput): Promise<void> {
    this.stop();
    const generation = this.generation;
    this.deferred = [];
    let crypto: FrameCrypto;
    try {
      crypto = await this.deps.createFrameCrypto();
    } catch (error) {
      if (generation === this.generation) {
        this.deferred = null;
      }
      input.handover?.release();
      throw error;
    }
    if (generation !== this.generation) {
      crypto.dispose();
      input.handover?.release();
      return;
    }
    const taken = await this.media.take(input.kind, input.handover);
    if (generation !== this.generation) {
      crypto.dispose();
      this.media.discard(taken);
      input.handover?.release();
      return;
    }
    this.call = this.openCall(input, crypto);
    this.media.adopt(taken);
    this.failure = taken.failure;
    this.speaking.watch(taken.stream);
    this.statsTimer = setInterval(() => {
      void this.sampleStats();
      this.pushScreenInfo();
    }, STATS_INTERVAL_MS);
    const deferred = this.deferred ?? [];
    this.deferred = null;
    this.changed();
    for (const run of deferred) {
      run();
    }
  }

  applyState(state: GroupCallServerState): void {
    if (this.defer(() => this.applyState(state))) {
      return;
    }
    const call = this.call;
    if (!call || state.callId !== call.callId || (call.state && state.epoch < call.state.epoch)) {
      return;
    }
    const previous = call.state;
    call.state = state;
    void call.keys.applyState(state).catch(() => undefined);
    if (previous?.topology !== state.topology) {
      call.readySent = null;
      this.clearCutover(call);
      this.clearLinger(call);
    }
    this.forgetDeparted(call, state);
    if (previous && previous.degrade !== state.degrade) {
      void call.direct?.session()?.applyDegrade(directDegrade(state.degrade)).catch(() => undefined);
    }
    this.plan(call);
    call.sfu?.applyEncodings();
    this.pulls.refresh();
    this.changed();
  }

  receiveKeys(payload: GroupCallKeyPayload): void {
    if (!this.defer(() => this.receiveKeys(payload))) {
      void this.call?.keys.receive(payload).catch(() => undefined);
    }
  }

  receiveSignal(from: string, envelope: string): void {
    if (this.defer(() => this.receiveSignal(from, envelope))) {
      return;
    }
    const call = this.call;
    if (!call) {
      return;
    }
    if (call.direct?.peerId === from) {
      call.direct.receive(envelope);
      return;
    }
    const known = call.state ? otherParticipants(call.state, call.selfId).some(({ userId }) => userId === from) : call.early.size < MAX_DEFERRED;
    if (known) {
      call.early.set(from, [...(call.early.get(from) ?? []), envelope].slice(-MAX_EARLY_SIGNALS));
    }
  }

  setMuted(muted: boolean): void {
    this.media.setMuted(muted);
    this.call?.direct?.session()?.setMuted(muted);
    this.changed();
  }

  async setCamera(on: boolean): Promise<boolean> {
    const call = this.call;
    const stream = this.media.stream;
    if (!call || !stream) {
      return false;
    }
    if (!on) {
      this.media.removeCamera();
      this.changed();
      await this.afterLocalChange(call, (session) => session.setVideoTrack(null));
      return true;
    }
    if (this.media.cameraOn) {
      return true;
    }
    const track = await this.media.acquireCamera();
    if (!track || this.call !== call || this.media.stream !== stream || this.media.cameraOn) {
      track?.stop();
      return false;
    }
    this.media.addCamera(track);
    this.changed();
    await this.afterLocalChange(call, (session) => session.setVideoTrack(track));
    return true;
  }

  async setScreen(on: boolean): Promise<ScreenShareResult> {
    const call = this.call;
    if (!call) {
      return on ? 'failed' : 'stopped';
    }
    if (!on) {
      if (this.media.dropScreen()) {
        this.sentScreenInfo = null;
        this.changed();
        await this.afterLocalChange(call, (session) => session.setScreenTracks(null));
      }
      return 'stopped';
    }
    if (this.media.screen) {
      return 'sharing';
    }
    if (this.othersShare(call)) {
      return 'busy';
    }
    const stream = await this.media.acquireScreen(this.media.movieMode && call.route === 'direct');
    const video = stream?.getVideoTracks()[0];
    if (!stream || !video) {
      this.deps.stopMedia(stream);
      return 'cancelled';
    }
    const refused = this.call !== call ? 'failed' : this.media.screen ? 'sharing' : this.othersShare(call) ? 'busy' : null;
    if (refused) {
      this.deps.stopMedia(stream);
      return refused;
    }
    this.media.adoptScreen(stream);
    return this.publishScreen(call, stream, video);
  }

  async changeScreenSource(): Promise<ScreenShareResult> {
    const call = this.call;
    const current = this.media.screen;
    if (!call || !current) {
      return 'stopped';
    }
    const stream = await this.media.acquireScreen(this.media.movieMode && call.route === 'direct');
    const video = stream?.getVideoTracks()[0];
    if (!stream || !video) {
      this.deps.stopMedia(stream);
      return 'cancelled';
    }
    if (this.call !== call || this.media.screen !== current) {
      this.deps.stopMedia(stream);
      return 'failed';
    }
    this.media.replaceScreen(stream);
    return this.publishScreen(call, stream, video);
  }

  async setMovieMode(on: boolean): Promise<boolean> {
    const call = this.call;
    if (!call || (on && call.route !== 'direct')) {
      return false;
    }
    this.media.movieMode = on;
    this.changed();
    await this.applyMovie(call, on);
    return true;
  }

  switchMicrophone(): Promise<void> {
    if (this.microphoneSwitch && this.media.track('audio')?.readyState !== 'live') {
      return this.microphoneSwitch;
    }
    const running = this.replaceMicrophone();
    this.microphoneSwitch = running;
    const settled = () => {
      if (this.microphoneSwitch === running) {
        this.microphoneSwitch = null;
      }
    };
    running.then(settled, settled);
    return running;
  }

  private replaceMicrophone(): Promise<void> {
    return this.deviceChanges(async () => {
      const call = this.call;
      const stream = this.media.stream;
      if (!call || !stream) {
        return;
      }
      const track = await this.media.acquireMicrophone();
      if (!track || this.call !== call || this.media.stream !== stream) {
        track?.stop();
        return;
      }
      this.media.replaceMicrophone(track);
      this.changed();
      await this.afterLocalChange(call, (session) => session.setAudioTrack(track));
    });
  }

  switchCamera(): Promise<void> {
    return this.deviceChanges(async () => {
      const call = this.call;
      const stream = this.media.stream;
      const previous = this.media.track('camera');
      if (!call || !stream || !previous) {
        return;
      }
      let track = await this.media.acquireCamera();
      if (!track && previous.readyState === 'ended' && this.call === call) {
        track = await this.media.acquireCamera();
      }
      if (this.call !== call || this.media.stream !== stream || this.media.track('camera') !== previous) {
        track?.stop();
        return;
      }
      if (!track) {
        if (previous.readyState === 'ended') {
          this.media.removeCamera();
          this.changed();
          await this.afterLocalChange(call, (session) => session.setVideoTrack(null));
        }
        return;
      }
      this.media.replaceCamera(track);
      this.changed();
      await this.afterLocalChange(call, (session) => session.setVideoTrack(track));
    });
  }

  setPreferredLayer(userId: string, layer: SimulcastLayer): void {
    this.preferred.set(userId, layer);
    this.pulls.replan();
  }

  resume(reason: 'online' | 'resync'): void {
    const call = this.call;
    if (!call) {
      return;
    }
    this.pulls.refresh();
    call.direct?.linkSession()?.recoverIfUnhealthy(reason);
    if (call.sfu?.status === 'failed') {
      call.sfu.recover(true);
    }
  }

  mediaState(): GroupMediaState {
    return this.media.state();
  }

  relayed(): boolean | null {
    const session = this.call?.route === 'direct' ? this.call.direct?.session() : null;
    return session?.isIceHealthy() ? this.meter.relayed : null;
  }

  getSnapshot(): GroupMediaSnapshot {
    return this.snapshot;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  onUntrusted(listener: (userId: string) => void): () => void {
    this.untrustedListeners.add(listener);
    return () => void this.untrustedListeners.delete(listener);
  }

  stop(): void {
    this.generation += 1;
    this.deferred = null;
    const call = this.call;
    this.call = null;
    if (this.statsTimer !== null) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
    this.pulls.reset();
    this.pullHealth.reset();
    if (call) {
      this.teardown(call);
    }
    this.speaking.stop();
    this.decrypt.stop();
    this.meter.reset();
    this.media.reset();
    this.failure = null;
    this.quality = null;
    this.sentScreenInfo = null;
    this.preferred.clear();
    if (this.snapshot !== EMPTY_SNAPSHOT) {
      this.snapshot = EMPTY_SNAPSHOT;
      this.notify();
    }
  }

  private defer(run: () => void): boolean {
    if (!this.deferred) {
      return false;
    }
    if (this.deferred.length < MAX_DEFERRED) {
      this.deferred.push(run);
    }
    return true;
  }

  private openCall(input: GroupMediaStartInput, crypto: FrameCrypto): ActiveCall {
    const handed = input.handover?.peerSession ? input.handover : null;
    const call: ActiveCall = {
      callId: input.callId,
      selfId: input.selfId,
      kind: input.kind,
      handover: handed ? null : input.handover,
      crypto,
      keys: createKeyExchange({
        callId: input.callId,
        selfId: input.selfId,
        sink: crypto,
        getIdentity: () => this.deps.getIdentity(),
        resolvePeer: (userId) => this.deps.resolvePeer(userId),
        send: (payload) => this.deps.io.emit('group-call:keys', payload),
        now: () => this.deps.now(),
        onUntrusted: (userId) => this.reportUntrusted(userId),
      }),
      detachCrypto: () => undefined,
      state: null,
      sfu: null,
      direct: null,
      directAttempts: 0,
      route: null,
      readySent: null,
      sfuMediaFrom: new Set(),
      cutover: null,
      cutoverExpired: false,
      linger: null,
      lingerExpired: false,
      keySyncAt: null,
      early: new Map(),
      untrusted: new Set(),
    };
    call.detachCrypto = crypto.onEvent((event) => this.onFrameEvent(call, event));
    if (handed) {
      call.direct = new DirectRoute(handed.peerId, this.directHooks(call), [], handed);
      call.direct.connect();
    }
    return call;
  }

  private replaceDevice(kind: DeviceKind): Promise<void> {
    return kind === 'audio' ? this.switchMicrophone() : this.switchCamera();
  }

  private requestKeySync(): void {
    const call = this.call;
    if (!call) {
      return;
    }
    const now = this.deps.now();
    if (call.keySyncAt !== null && now - call.keySyncAt < KEY_SYNC_INTERVAL_MS) {
      return;
    }
    call.keySyncAt = now;
    this.deps.io.emit('group-call:sync', { device: this.deps.tabDevice() });
  }

  private reportUntrusted(userId: string): void {
    const call = this.call;
    if (!call || call.untrusted.has(userId)) {
      return;
    }
    call.untrusted.add(userId);
    for (const listener of this.untrustedListeners) {
      listener(userId);
    }
  }

  private forgetDeparted(call: ActiveCall, state: GroupCallServerState): void {
    const present = new Set(state.participants.map(({ userId }) => userId));
    for (const userId of [...call.sfuMediaFrom, ...call.early.keys()]) {
      if (!present.has(userId)) {
        this.decrypt.forget(userId);
        call.sfuMediaFrom.delete(userId);
        call.early.delete(userId);
      }
    }
  }

  private plan(call: ActiveCall): void {
    if (this.call !== call || !call.state) {
      return;
    }
    if (this.planning) {
      this.replanRequested = true;
      return;
    }
    this.planning = true;
    try {
      for (let round = 0; round < MAX_PLAN_ROUNDS; round += 1) {
        this.replanRequested = false;
        for (const action of planTopology(this.topologyInputs(call, call.state))) {
          this.apply(call, action);
        }
        if (!this.replanRequested) {
          break;
        }
      }
    } finally {
      this.planning = false;
    }
  }

  private topologyInputs(call: ActiveCall, state: GroupCallServerState): TopologyInputs {
    const others = otherParticipants(state, call.selfId);
    return {
      topology: state.topology,
      others: others.map(({ userId }) => userId),
      liveOthers: others.filter(({ live }) => live).map(({ userId }) => userId),
      sfu: call.sfu?.status ?? 'none',
      sfuMediaFrom: call.sfuMediaFrom,
      direct: call.direct?.status ?? 'none',
      directPeer: call.direct?.peerId ?? null,
      route: call.route,
      readySent: call.readySent,
      cutoverExpired: call.cutoverExpired,
      directLingerExpired: call.lingerExpired,
    };
  }

  private apply(call: ActiveCall, action: TopologyAction): void {
    switch (action.type) {
      case 'open-sfu':
        this.openSfu(call);
        return;
      case 'close-sfu':
        this.closeSfu(call);
        return;
      case 'open-direct':
        this.openDirect(call, action.peerId);
        return;
      case 'close-direct':
        this.closeDirect(call);
        return;
      case 'route':
        this.setRoute(call, action.route);
        return;
      case 'ready':
        call.readySent = action.topology;
        this.deps.io.emit('group-call:topology-ready', { callId: call.callId, topology: action.topology });
        return;
      case 'arm-cutover':
        this.armCutover(call);
        return;
      case 'linger-direct':
        this.armLinger(call);
    }
  }

  private armLinger(call: ActiveCall): void {
    if (call.linger !== null || call.lingerExpired) {
      return;
    }
    call.linger = setTimeout(() => {
      call.linger = null;
      call.lingerExpired = true;
      this.plan(call);
    }, DIRECT_LINGER_MS);
  }

  private clearLinger(call: ActiveCall): void {
    if (call.linger !== null) {
      clearTimeout(call.linger);
      call.linger = null;
    }
    call.lingerExpired = false;
  }

  private armCutover(call: ActiveCall): void {
    if (call.cutover !== null || call.cutoverExpired) {
      return;
    }
    call.cutover = setTimeout(() => {
      call.cutover = null;
      call.cutoverExpired = true;
      this.plan(call);
    }, SFU_CUTOVER_TIMEOUT_MS);
  }

  private clearCutover(call: ActiveCall): void {
    if (call.cutover !== null) {
      clearTimeout(call.cutover);
      call.cutover = null;
    }
    call.cutoverExpired = false;
  }

  private setRoute(call: ActiveCall, route: MediaRoute): void {
    call.route = route;
    this.meter.reset();
    if (route !== 'direct') {
      this.dropMovie(call);
    }
    this.changed();
  }

  private dropMovie(call: ActiveCall): void {
    if (this.media.movieMode) {
      this.media.movieMode = false;
      void this.applyMovie(call, false);
    }
  }

  private async applyMovie(call: ActiveCall, movie: boolean): Promise<void> {
    await Promise.all([this.media.applyMovie(movie), call.direct?.session()?.setMovieMode(movie).catch(() => undefined)]);
    this.pushScreenInfo();
  }

  private onFrameEvent(call: ActiveCall, event: FrameCryptoEvent): void {
    if (this.call !== call) {
      return;
    }
    if (event.type === 'decrypt-failed') {
      this.decrypt.failed(event.senderId);
    } else if (!call.sfuMediaFrom.has(event.senderId)) {
      call.sfuMediaFrom.add(event.senderId);
      this.plan(call);
    }
  }

  private openSfu(call: ActiveCall): void {
    if (call.sfu) {
      call.sfu.recover(false);
      return;
    }
    if (!this.deps.getAuth()) {
      this.setFailure('sfu-failed');
      return;
    }
    const api = this.deps.createSfuApi(call.callId);
    const route = new SfuRoute((events) => this.deps.createSfuSession({ api, crypto: call.crypto, ...events }), {
      speaking: this.speaking,
      localTrack: (kind) => this.media.track(kind),
      encodings: () => this.encodingPlan(call),
      onStatus: () => {
        this.plan(call);
        this.changed();
      },
      onOpened: () => this.pulls.replan(),
      onRestarted: () => {
        this.pulls.reset();
        this.clearFailure('sfu-failed');
        this.plan(call);
        this.changed();
      },
      onFailure: () => this.setFailure('sfu-failed'),
      onChange: () => this.changed(),
      onStale: (mid) => this.pulls.markStale([mid]),
    });
    call.sfu = route;
    route.start();
  }

  private closeSfu(call: ActiveCall): void {
    const route = call.sfu;
    if (!route) {
      return;
    }
    call.sfu = null;
    route.close();
    call.sfuMediaFrom.clear();
    this.clearCutover(call);
    this.pulls.reset();
    this.pullHealth.reset();
    this.clearFailure('sfu-failed');
    this.changed();
  }

  private encodingPlan(call: ActiveCall): EncodingPlan {
    const count = call.state?.participants.length ?? 0;
    const degrade = call.state?.degrade ?? 'none';
    const uplink = this.meter.uplinkUnstable;
    return { key: `${count}:${degrade}:${uplink}`, encodings: cameraEncodings(count, degrade, uplink) };
  }

  private pullTarget(): PullTarget {
    const call = this.call;
    const state = call?.state;
    if (!call || !state || !call.sfu?.opened) {
      return null;
    }
    return {
      session: call.sfu.session,
      context: {
        selfId: call.selfId,
        participants: state.participants,
        screenOwner: screenOwner(state, call.selfId),
        preferred: this.preferred,
        forceLow: state.degrade === 'video-low' || (call.route === 'sfu' && this.meter.downlinkUnstable),
      },
    };
  }

  private directHooks(call: ActiveCall): DirectRouteHooks {
    return {
      speaking: this.speaking,
      pair: (peerId) => this.pair(peerId),
      createLink: (peerId, { identity, peer }, events) =>
        this.deps.createDirectLink({
          callId: call.callId,
          selfId: call.selfId,
          peerId,
          kind: call.kind,
          mobile: this.deps.isMobile(),
          identity,
          peer,
          localStream: this.media.stream,
          degrade: directDegrade(call.state?.degrade),
          sendEnvelope: (envelope) => this.deps.io.emit('group-call:signal', { callId: call.callId, to: peerId, envelope }),
          requestIceServers: () => this.requestIce(call),
          createPeerSession: this.deps.createPeerSession,
          ...events,
        }),
      onStatus: (route) => this.directStatus(call, route),
      onCaps: (route) => this.directCaps(call, route),
      onChange: () => this.changed(),
    };
  }

  private async pair(peerId: string): Promise<DirectPairing | null> {
    const resolved = await this.deps.resolvePeer(peerId);
    if ('error' in resolved) {
      if (resolved.error === 'key-changed') {
        this.reportUntrusted(peerId);
      }
      return null;
    }
    const identity = this.deps.getIdentity();
    return identity ? { identity, peer: resolved.peer } : null;
  }

  private openDirect(call: ActiveCall, peerId: string): void {
    const existing = call.direct;
    if (existing?.status === 'failed' && existing.peerId === peerId) {
      call.directAttempts += 1;
      existing.retryAfter(pullRetryDelay(call.directAttempts), () => {
        if (call.direct === existing && existing.status === 'failed') {
          this.closeDirect(call);
          this.plan(call);
        }
      });
      return;
    }
    if (existing) {
      return;
    }
    const route = new DirectRoute(peerId, this.directHooks(call), call.early.get(peerId));
    call.early.delete(peerId);
    call.direct = route;
    route.connect();
  }

  private directStatus(call: ActiveCall, route: DirectRoute): void {
    if (this.call !== call || call.direct !== route) {
      return;
    }
    const session = route.linkSession();
    if (route.status === 'connected' && session) {
      call.directAttempts = 0;
      this.syncDirect(session);
    }
    this.plan(call);
    this.changed();
  }

  private directCaps(call: ActiveCall, route: DirectRoute): void {
    const session = route.status === 'connected' ? route.linkSession() : null;
    if (this.call === call && call.direct === route && session?.canShareScreen() && this.media.screen) {
      void this.sendScreen(session);
    }
  }

  private syncDirect(session: PeerSessionLike): void {
    session.setMuted(this.media.muted);
    const audio = this.media.track('audio');
    void Promise.all([
      audio ? session.setAudioTrack(audio) : undefined,
      session.setVideoTrack(this.media.track('camera')),
      this.media.screen ? this.sendScreen(session) : undefined,
    ]).catch(() => undefined);
  }

  private async sendScreen(session: PeerSessionLike): Promise<boolean> {
    const info = this.media.screenInfo();
    const sent = await session.setScreenTracks(this.media.track('screen'), this.media.track('screenAudio'), info).catch(() => false);
    if (sent) {
      this.sentScreenInfo = JSON.stringify(info);
    }
    return sent;
  }

  private pushScreenInfo(): void {
    const info = this.media.screenInfo();
    const key = JSON.stringify(info);
    if (!info || key === this.sentScreenInfo) {
      return;
    }
    if (connectedSession(this.call?.direct ?? null)?.updateScreenInfo(info)) {
      this.sentScreenInfo = key;
    }
  }

  private closeDirect(call: ActiveCall): void {
    const route = call.direct;
    if (!route) {
      return;
    }
    this.dropMovie(call);
    call.direct = null;
    route.close();
    this.clearLinger(call);
    this.changed();
  }

  private async requestIce(call: ActiveCall): Promise<IceRefresh | null> {
    const result = await this.deps.io.requestIceServers().catch(() => null);
    if (!result || this.call !== call || result.callId !== call.callId) {
      return null;
    }
    return { iceServers: toIceServers(result), degrade: directDegrade(result.degrade) };
  }

  private othersShare(call: ActiveCall): boolean {
    return call.state !== null && screenOwner(call.state, call.selfId) !== null;
  }

  private async publishScreen(call: ActiveCall, stream: MediaStream, video: MediaStreamTrack): Promise<ScreenShareResult> {
    this.changed();
    const result = await this.shareScreen(call, video);
    if (result !== 'sharing' && this.media.screen === stream) {
      await this.setScreen(false);
    }
    return result;
  }

  private async shareScreen(call: ActiveCall, video: MediaStreamTrack): Promise<ScreenShareResult> {
    const sfu = call.sfu;
    const direct = connectedSession(call.direct);
    const [onSfu, onDirect] = await Promise.all([
      sfu?.opened ? sfu.sync().then(() => sfuShareResult(sfu, video), () => 'failed' as const) : ('sharing' as const),
      direct ? this.sendScreen(direct) : true,
    ]);
    if (onSfu !== 'sharing') {
      return onSfu;
    }
    return onDirect ? 'sharing' : 'failed';
  }

  private async afterLocalChange(call: ActiveCall, toDirect: (session: PeerSessionLike) => Promise<unknown>): Promise<void> {
    const sfu = call.sfu;
    const direct = connectedSession(call.direct);
    await Promise.all([sfu?.opened ? sfu.sync().catch(() => undefined) : undefined, direct ? toDirect(direct).catch(() => undefined) : undefined]);
  }

  private async sampleStats(): Promise<void> {
    const call = this.call;
    if (!call) {
      return;
    }
    const route = call.route;
    const direct = route === 'direct' ? (call.direct?.session() ?? null) : null;
    const sfu = route === 'sfu' && call.sfu?.opened ? call.sfu : null;
    const report = await (direct ?? sfu?.session)?.getStats().catch(() => null);
    if (!report || this.call !== call || call.route !== route) {
      return;
    }
    const before = { unstable: this.meter.unstable, downlink: this.meter.downlinkUnstable };
    const reading = this.meter.read(report, this.deps.isPageHidden(), this.deps.now());
    if (direct && reading.unstable !== before.unstable) {
      void direct.setNetworkUnstable(reading.unstable).catch(() => undefined);
    }
    sfu?.applyEncodings();
    if (sfu) {
      this.pulls.markStale(this.pullHealth.read(report, sfu.remoteTracks(), this.deps.now()));
    }
    if (sfu && reading.downlinkUnstable !== before.downlink) {
      this.pulls.replan();
    }
    if (reading.quality !== this.quality || reading.unstable !== before.unstable) {
      this.quality = reading.quality;
      this.changed();
    }
  }

  private setFailure(failure: GroupMediaFailure): void {
    if (this.failure !== failure) {
      this.failure = failure;
      this.changed();
    }
  }

  private clearFailure(failure: GroupMediaFailure): void {
    if (this.failure === failure) {
      this.failure = null;
    }
  }

  private teardown(call: ActiveCall): void {
    call.sfu?.close();
    call.sfu = null;
    call.direct?.close();
    call.direct = null;
    this.clearCutover(call);
    this.clearLinger(call);
    call.detachCrypto();
    call.keys.reset();
    call.crypto.dispose();
    call.handover?.release();
    call.handover = null;
  }

  private remotes(call: ActiveCall): GroupRemoteMedia[] {
    if (!call.state) {
      return [];
    }
    return otherParticipants(call.state, call.selfId).map(({ userId, media }) => {
      const direct = call.direct;
      if (call.route === 'direct' && direct?.peerId === userId) {
        const audio = direct.remote;
        const camera = audio && audio.getVideoTracks().length > 0 ? shownVideo(media?.camera, audio) : null;
        const screen = shownVideo(media?.screen, direct.screen);
        const share = screen ? direct.remoteShare() : NO_SHARE;
        return { userId, audio, camera, screen, ...share, speaking: this.speaking.isSpeaking(audio), decrypting: true };
      }
      const streams = call.sfu?.streams(userId) ?? NO_STREAMS;
      const screen = shownVideo(media?.screen, streams.screen);
      return {
        userId,
        audio: streams.audio,
        camera: shownVideo(media?.camera, streams.camera),
        screen,
        ...NO_SHARE,
        screenAudio: screen ? streams.screenAudio : null,
        speaking: this.speaking.isSpeaking(streams.audio),
        decrypting: this.decrypt.decrypting(userId),
      };
    });
  }

  private changed(): void {
    const call = this.call;
    if (!call) {
      return;
    }
    const { stream, screen, muted, cameraOn, movieMode, screenPaused } = this.media;
    this.snapshot = {
      localStream: stream,
      screenStream: screen,
      muted,
      cameraOn,
      screenSharing: screen !== null,
      screenPaused: screen !== null && screenPaused,
      movieMode,
      route: call.route,
      remotes: this.remotes(call),
      quality: this.quality,
      unstable: this.meter.unstable,
      selfSpeaking: this.speaking.isSpeaking(stream),
      failure: this.failure,
    };
    this.notify();
  }

  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}

export function createGroupMediaEngine(deps: GroupMediaEngineDeps): GroupMediaEngine {
  return new GroupMediaRunner(deps);
}
