import type { SignalType } from '@lib/e2ee/call-crypto';
import type { PeerSessionFactoryOptions, PeerSessionLike } from '@features/calls/lib/call-controller';

export class FakePeer implements PeerSessionLike {
  started = false;
  closed = false;
  restarts = 0;
  received: Array<{ type: SignalType; payload: Record<string, unknown> }> = [];
  controls: unknown[] = [];
  muted: boolean | null = null;
  videoTrack: unknown = undefined;
  constructor(readonly options: PeerSessionFactoryOptions) {}
  start(): void {
    this.started = true;
  }
  receiveSignal(type: SignalType, payload: Record<string, unknown>): Promise<void> {
    this.received.push({ type, payload });
    return Promise.resolve();
  }
  restartIce(): void {
    this.restarts += 1;
  }
  recoveries: string[] = [];
  recoverIfUnhealthy(reason: string): void {
    this.recoveries.push(reason);
  }
  sendControl(message: unknown): boolean {
    this.controls.push(message);
    return true;
  }
  setMuted(muted: boolean): void {
    this.muted = muted;
  }
  setVideoTrack(track: MediaStreamTrack | null): Promise<void> {
    this.videoTrack = track;
    return Promise.resolve();
  }
  setAudioTrack(): Promise<void> {
    return Promise.resolve();
  }
  shareable = true;
  screenTracks: Array<{ video: unknown; audio: unknown }> = [];
  screenResult = true;
  unstableCalls: boolean[] = [];
  canShareScreen(): boolean {
    return this.shareable;
  }
  screenInfos: unknown[] = [];
  setScreenTracks(video: MediaStreamTrack | null, audio: MediaStreamTrack | null = null, info: unknown = null): Promise<boolean> {
    this.screenTracks.push({ video, audio });
    this.screenInfos.push(info);
    return Promise.resolve(this.screenResult);
  }
  movieCalls: boolean[] = [];
  setMovieMode(movie: boolean): Promise<void> {
    this.movieCalls.push(movie);
    return Promise.resolve();
  }
  updateScreenInfo(info: unknown): boolean {
    this.screenInfos.push(info);
    return true;
  }
  setNetworkUnstable(unstable: boolean): Promise<void> {
    this.unstableCalls.push(unstable);
    return Promise.resolve();
  }
  applyDegrade(): Promise<void> {
    return Promise.resolve();
  }
  loadLevels: number[] = [];
  shareLoadLevels: number[] = [];
  shareFits: number[] = [];
  setLoadLevel(level: number, shareLevel: number = level, shareFit = 0): Promise<void> {
    this.loadLevels.push(level);
    this.shareLoadLevels.push(shareLevel);
    this.shareFits.push(shareFit);
    return Promise.resolve();
  }
  keyFrameRequests = 0;
  requestScreenKeyFrame(): boolean {
    this.keyFrameRequests += 1;
    return true;
  }
  statsReport: Map<string, Record<string, unknown>> = new Map();
  statsCalls = 0;
  getStats(): Promise<RTCStatsReport> {
    this.statsCalls += 1;
    return Promise.resolve(this.statsReport as unknown as RTCStatsReport);
  }
  bandwidthReports: unknown[] = [];
  refreshBandwidth(report?: RTCStatsReport): Promise<void> {
    this.bandwidthReports.push(report);
    return Promise.resolve();
  }
  stallRecoveries = 0;
  recoverStalled(): void {
    this.stallRecoveries += 1;
  }
  signalingResumes = 0;
  resumeSignaling(): void {
    this.signalingResumes += 1;
  }
  iceHealthy = true;
  isIceHealthy(): boolean {
    return this.iceHealthy;
  }
  dropped = 0;
  dropRelayCredentials(): void {
    this.dropped += 1;
  }
  close(): void {
    this.closed = true;
  }
}
