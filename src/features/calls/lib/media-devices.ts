import type { CallKind } from '@lib/e2ee/call-crypto';
import { DEFAULT_AUDIO_PROCESSING, devicePrefs, getAudioProcessing, type AudioProcessing } from './call-settings';
import { supportsAdvancedNoise } from './denoiser';
import { isAndroidBrowser } from './platform';

export interface MediaSelection {
  audioProcessing?: AudioProcessing | undefined;
  audioInputId?: string | undefined;
  videoInputId?: string | undefined;
  facing?: CameraFacing | undefined;
}

export interface LocalMedia {
  stream: MediaStream;
  cameraFailed: boolean;
}

export interface DeviceLists {
  audioInputs: MediaDeviceInfo[];
  videoInputs: MediaDeviceInfo[];
  audioOutputs: MediaDeviceInfo[];
}

export function supportsVoiceIsolation(): boolean {
  try {
    return Boolean((navigator.mediaDevices?.getSupportedConstraints?.() as Record<string, unknown> | undefined)?.voiceIsolation);
  } catch {
    return false;
  }
}

export function usesAdvancedNoise(processing: AudioProcessing, advanced: boolean = supportsAdvancedNoise()): boolean {
  return processing.noiseSuppression && advanced;
}

export function requiresEchoCancellation(android: boolean = isAndroidBrowser()): boolean {
  return android;
}

export function audioProcessingConstraints(processing: AudioProcessing, advanced: boolean = supportsAdvancedNoise(), forceEcho: boolean = requiresEchoCancellation()): MediaTrackConstraints {
  return {
    echoCancellation: processing.echoCancellation || forceEcho,
    noiseSuppression: processing.noiseSuppression && !advanced,
    autoGainControl: processing.autoGainControl,
    ...(processing.voiceIsolation && supportsVoiceIsolation() ? ({ voiceIsolation: true } as MediaTrackConstraints) : {}),
  };
}

export function audioConstraints(deviceId?: string, processing: AudioProcessing = DEFAULT_AUDIO_PROCESSING): MediaTrackConstraints {
  return {
    ...audioProcessingConstraints(processing),
    channelCount: 1,
    ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
  };
}

export type CameraFacing = 'user' | 'environment';

export function videoConstraints(mobile: boolean, deviceId?: string, facing: CameraFacing = 'user'): MediaTrackConstraints {
  return {
    width: { ideal: mobile ? 640 : 1280 },
    height: { ideal: mobile ? 480 : 720 },
    frameRate: { ideal: 30 },
    ...(mobile && !deviceId ? { facingMode: facing } : {}),
    ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
  };
}

type GetUserMedia = (constraints: MediaStreamConstraints) => Promise<MediaStream>;

const browserGetUserMedia: GetUserMedia = (constraints) => navigator.mediaDevices.getUserMedia(constraints);

function isMissingDevice(error: unknown): boolean {
  const name = error instanceof Error ? error.name : '';
  return name === 'OverconstrainedError' || name === 'NotFoundError';
}

export async function acquireDeviceTrack(build: (deviceId?: string) => MediaStreamConstraints, deviceId: string | undefined, getUserMedia: GetUserMedia = browserGetUserMedia): Promise<MediaStreamTrack | null> {
  const attempts = deviceId ? [deviceId, undefined] : [undefined];
  for (const attempt of attempts) {
    try {
      const stream = await getUserMedia(build(attempt));
      const [track, ...extra] = stream.getTracks();
      for (const other of extra) {
        other.stop();
      }
      if (track) {
        return track;
      }
    } catch (error) {
      if (!isMissingDevice(error)) {
        return null;
      }
    }
  }
  return null;
}

export function isMobileDevice(): boolean {
  if (typeof navigator === 'undefined') {
    return false;
  }
  const hint = (navigator as Navigator & { userAgentData?: { mobile?: boolean } }).userAgentData?.mobile;
  return hint ?? /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
}

export function prepareIosAudioSession(): void {
  const session = (navigator as Navigator & { audioSession?: { type: string } }).audioSession;
  if (session) {
    try {
      session.type = 'play-and-record';
    } catch {
      return;
    }
  }
}

async function withDeviceFallback(open: (selection: MediaSelection) => Promise<MediaStream>, selection: MediaSelection): Promise<MediaStream> {
  try {
    return await open(selection);
  } catch (error) {
    if ((selection.audioInputId || selection.videoInputId) && isMissingDevice(error)) {
      return open({ ...selection, audioInputId: undefined, videoInputId: undefined });
    }
    throw error;
  }
}

export async function acquireLocalMedia(
  kind: CallKind,
  selection: MediaSelection = {},
  getUserMedia: (constraints: MediaStreamConstraints) => Promise<MediaStream> = (constraints) => navigator.mediaDevices.getUserMedia(constraints),
  mobile: boolean = isMobileDevice(),
): Promise<LocalMedia> {
  prepareIosAudioSession();
  const audioOnly = (current: MediaSelection) => getUserMedia({ audio: audioConstraints(current.audioInputId, current.audioProcessing), video: false });
  if (kind === 'voice') {
    return { stream: await withDeviceFallback(audioOnly, selection), cameraFailed: false };
  }
  try {
    const stream = await withDeviceFallback(
      (current) =>
        getUserMedia({
          audio: audioConstraints(current.audioInputId, current.audioProcessing),
          video: videoConstraints(mobile, current.videoInputId, current.facing),
        }),
      selection,
    );
    return { stream, cameraFailed: false };
  } catch {
    return { stream: await withDeviceFallback(audioOnly, selection), cameraFailed: true };
  }
}

export function acquireCameraTrack(selection: MediaSelection = {}, mobile: boolean = isMobileDevice(), getUserMedia: GetUserMedia = browserGetUserMedia): Promise<MediaStreamTrack | null> {
  return acquireDeviceTrack((deviceId) => ({ video: videoConstraints(mobile, deviceId, selection.facing) }), selection.videoInputId, getUserMedia);
}

export function acquireMicrophoneTrack(selection: MediaSelection = {}, getUserMedia: GetUserMedia = browserGetUserMedia): Promise<MediaStreamTrack | null> {
  return acquireDeviceTrack((deviceId) => ({ audio: audioConstraints(deviceId, selection.audioProcessing) }), selection.audioInputId, getUserMedia);
}

export interface MediaAcquirers {
  acquireMedia: (kind: CallKind) => Promise<LocalMedia>;
  acquireCamera: () => Promise<MediaStreamTrack | null>;
  acquireMicrophone: () => Promise<MediaStreamTrack | null>;
}

export function preferredMediaAcquirers(): MediaAcquirers {
  return {
    acquireMedia: (kind) => {
      const prefs = devicePrefs.get();
      return acquireLocalMedia(kind, { audioProcessing: getAudioProcessing(), audioInputId: prefs.audioInput || undefined, videoInputId: prefs.videoInput || undefined, facing: prefs.facing });
    },
    acquireCamera: () => {
      const prefs = devicePrefs.get();
      return acquireCameraTrack({ videoInputId: prefs.videoInput || undefined, facing: prefs.facing });
    },
    acquireMicrophone: () => acquireMicrophoneTrack({ audioInputId: devicePrefs.get().audioInput || undefined, audioProcessing: getAudioProcessing() }),
  };
}

export function stopStream(stream: MediaStream | null): void {
  for (const track of stream?.getTracks() ?? []) {
    track.stop();
  }
}

type Enumerate = () => Promise<MediaDeviceInfo[]>;

const browserEnumerate: Enumerate = () => navigator.mediaDevices.enumerateDevices();

export async function listDevices(enumerate: Enumerate = browserEnumerate): Promise<DeviceLists> {
  try {
    const devices = await enumerate();
    return {
      audioInputs: devices.filter((device) => device.kind === 'audioinput'),
      videoInputs: devices.filter((device) => device.kind === 'videoinput'),
      audioOutputs: devices.filter((device) => device.kind === 'audiooutput'),
    };
  } catch {
    return { audioInputs: [], videoInputs: [], audioOutputs: [] };
  }
}

export interface DisplayMediaHost {
  getDisplayMedia?: (options?: DisplayMediaStreamOptions) => Promise<MediaStream>;
}

function displayHost(): DisplayMediaHost | undefined {
  return typeof navigator === 'undefined' ? undefined : (navigator.mediaDevices);
}

export function supportsScreenShare(host: DisplayMediaHost | undefined = displayHost()): boolean {
  return typeof host?.getDisplayMedia === 'function';
}

export function screenShareOptions(): DisplayMediaStreamOptions {
  return {
    video: { frameRate: { ideal: 15, max: 30 } },
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, suppressLocalAudioPlayback: true, restrictOwnAudio: true } as MediaTrackConstraints,
    selfBrowserSurface: 'exclude',
    surfaceSwitching: 'include',
    systemAudio: 'include',
    monitorTypeSurfaces: 'include',
  } as DisplayMediaStreamOptions;
}

export async function acquireScreenShare(host: DisplayMediaHost | undefined = displayHost()): Promise<MediaStream | null> {
  if (!host?.getDisplayMedia) {
    return null;
  }
  try {
    const stream = await host.getDisplayMedia(screenShareOptions());
    if (stream.getVideoTracks().length === 0) {
      stopStream(stream);
      return null;
    }
    return stream;
  } catch {
    return null;
  }
}

export function shareVideoConstraints(movie: boolean): MediaTrackConstraints {
  return movie ? { frameRate: { ideal: 30, max: 30 }, width: { max: 3840 }, height: { max: 2160 } } : { frameRate: { ideal: 15, max: 30 } };
}

export const SHARE_AUDIO_CONSTRAINTS: MediaTrackConstraints = { echoCancellation: false, noiseSuppression: false, autoGainControl: false, suppressLocalAudioPlayback: true } as MediaTrackConstraints;

export async function applyShareConstraints(stream: MediaStream, movie: boolean): Promise<void> {
  for (const track of stream.getVideoTracks()) {
    await track.applyConstraints(shareVideoConstraints(movie)).catch(() => undefined);
  }
  for (const track of stream.getAudioTracks()) {
    await track.applyConstraints(SHARE_AUDIO_CONSTRAINTS).catch(() => undefined);
  }
}

let lastKnownDevices: DeviceLists | null = null;

function totalDevices(lists: DeviceLists): number {
  return lists.audioInputs.length + lists.videoInputs.length + lists.audioOutputs.length;
}

export function mergeActiveDevices(lists: DeviceLists, tracks: readonly MediaStreamTrack[]): DeviceLists {
  const merged: DeviceLists = { audioInputs: [...lists.audioInputs], videoInputs: [...lists.videoInputs], audioOutputs: [...lists.audioOutputs] };
  for (const track of tracks) {
    if (track.readyState === 'ended' || (track.kind !== 'audio' && track.kind !== 'video')) {
      continue;
    }
    const deviceId = track.getSettings?.().deviceId ?? '';
    const target = track.kind === 'audio' ? merged.audioInputs : merged.videoInputs;
    if (deviceId === '' || target.some((device) => device.deviceId === deviceId)) {
      continue;
    }
    target.push({ deviceId, groupId: '', kind: track.kind === 'audio' ? 'audioinput' : 'videoinput', label: track.label, toJSON: () => ({}) });
  }
  return merged;
}

export interface ReliableListOptions {
  activeTracks?: readonly MediaStreamTrack[];
  enumerate?: Enumerate;
  wait?: (ms: number) => Promise<void>;
}

export const DEVICE_RETRY_MS = 600;

export async function listDevicesReliably({ activeTracks = [], enumerate = browserEnumerate, wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }: ReliableListOptions = {}): Promise<DeviceLists> {
  let lists = await listDevices(enumerate);
  if (totalDevices(lists) === 0) {
    await wait(DEVICE_RETRY_MS);
    lists = await listDevices(enumerate);
  }
  const merged = mergeActiveDevices(lists, activeTracks);
  if (totalDevices(merged) === 0 && lastKnownDevices) {
    return lastKnownDevices;
  }
  if (totalDevices(merged) > 0) {
    lastKnownDevices = merged;
  }
  return merged;
}

export function resetKnownDevices(): void {
  lastKnownDevices = null;
}
