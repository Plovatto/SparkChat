import { keepAudioContextRunning, watchContextHealth } from './audio-keepalive';
import { DENOISE_SAMPLE_RATE } from './denoise-frames';
import { prepareDenoiser, type DenoiseContextLike, type DenoiseFactory, type DenoiseNodeLike } from './denoiser';

export const MAKEUP_GAIN_DB = 6;
export const MIC_VOLUME_MIN = 0.5;
export const MIC_VOLUME_MAX = 2;
export const HIGHPASS_HZ = 80;
export const GAIN_SMOOTHING_S = 0.05;
export const OUTPUT_TRIM_DB = -1.2;
export const VOICE_STALL_MS = 1_500;
export const VOICE_RECOVER_MS = 3_000;

export const COMPRESSOR = { threshold: -26, knee: 12, ratio: 3.5, attack: 0.003, release: 0.25 } as const;
export const LIMITER = { threshold: -2, knee: 0, ratio: 20, attack: 0.001, release: 0.1 } as const;

interface ParamLike {
  value: number;
  setTargetAtTime?: (value: number, start: number, constant: number) => unknown;
}

export interface VoiceNodeLike {
  connect: (node: VoiceNodeLike) => unknown;
  disconnect: () => void;
}

export interface BiquadLike extends VoiceNodeLike {
  type: string;
  frequency: ParamLike;
  Q: ParamLike;
}

export interface CompressorLike extends VoiceNodeLike {
  threshold: ParamLike;
  knee: ParamLike;
  ratio: ParamLike;
  attack: ParamLike;
  release: ParamLike;
}

export interface GainNodeLike extends VoiceNodeLike {
  gain: ParamLike;
}

export interface DestinationLike extends VoiceNodeLike {
  stream: MediaStream;
}

export interface VoiceContextLike extends DenoiseContextLike {
  state?: string;
  currentTime?: number;
  createMediaStreamSource: (stream: MediaStream) => VoiceNodeLike;
  createBiquadFilter: () => BiquadLike;
  createDynamicsCompressor: () => CompressorLike;
  createGain: () => GainNodeLike;
  createMediaStreamDestination: () => DestinationLike;
  resume?: () => Promise<void>;
  suspend?: () => Promise<void>;
  close: () => Promise<void>;
  addEventListener?: (type: 'statechange', listener: () => void) => void;
  removeEventListener?: (type: 'statechange', listener: () => void) => void;
}

export interface VoiceLeveler {
  track: MediaStreamTrack;
  processed: boolean;
  sendStream: (base: MediaStream) => MediaStream;
  setInput: (track: MediaStreamTrack) => MediaStreamTrack;
  setVolume: (volume: number) => void;
  setMuted: (muted: boolean) => void;
  setLight: (light: boolean) => void;
  onTrackChange?: (listener: (track: MediaStreamTrack) => void) => () => void;
  close: () => void;
}

export interface VoiceLevelerDeps {
  createContext: () => VoiceContextLike | null;
  createStream: (tracks: MediaStreamTrack[]) => MediaStream;
  denoise: () => boolean;
  prepareDenoiser: (context: VoiceContextLike) => Promise<DenoiseFactory | null>;
  watchHealth: (context: VoiceContextLike, onChange: (healthy: boolean) => void) => () => void;
}

export function dbToGain(db: number): number {
  return Math.pow(10, db / 20);
}

export function clampMicVolume(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(MIC_VOLUME_MAX, Math.max(MIC_VOLUME_MIN, value)) : 1;
}

export function micGain(volume: number): number {
  return dbToGain(MAKEUP_GAIN_DB) * clampMicVolume(volume);
}

function browserContext(): VoiceContextLike | null {
  const Context = typeof window === 'undefined' ? undefined : (window.AudioContext ?? (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext);
  if (!Context) {
    return null;
  }
  try {
    return new Context({ latencyHint: 'balanced', sampleRate: DENOISE_SAMPLE_RATE }) as unknown as VoiceContextLike;
  } catch {
    try {
      return new Context({ latencyHint: 'balanced' }) as unknown as VoiceContextLike;
    } catch {
      return null;
    }
  }
}

let primed: VoiceContextLike | null = null;

export interface PrimeOptions {
  denoise?: boolean;
  create?: () => VoiceContextLike | null;
  prepare?: (context: VoiceContextLike) => Promise<DenoiseFactory | null>;
}

export function primeVoiceContext({ denoise = false, create = browserContext, prepare = prepareDenoiser }: PrimeOptions = {}): void {
  if (!primed || primed.state === 'closed') {
    primed = create();
  }
  if (primed && primed.state !== 'running') {
    void primed.resume?.().catch(() => undefined);
  }
  if (primed && denoise) {
    void prepare(primed);
  }
}

export function releasePrimedVoiceContext(): void {
  const context = primed;
  primed = null;
  if (context && context.state !== 'closed') {
    try {
      void Promise.resolve(context.close()).catch(() => undefined);
    } catch {
      return;
    }
  }
}

export function takeVoiceContext(create: () => VoiceContextLike | null = browserContext): VoiceContextLike | null {
  const context = primed && primed.state !== 'closed' ? primed : create();
  primed = null;
  return context;
}

const defaultDeps: VoiceLevelerDeps = {
  createContext: () => takeVoiceContext(),
  createStream: (tracks) => new MediaStream(tracks),
  denoise: () => false,
  prepareDenoiser: (context) => prepareDenoiser(context),
  watchHealth: (context, onChange) => watchContextHealth(context, { stallMs: VOICE_STALL_MS, recoverMs: VOICE_RECOVER_MS, onChange }),
};

export async function setBrowserNoiseSuppression(track: MediaStreamTrack, on: boolean): Promise<boolean> {
  try {
    await track.applyConstraints({ ...track.getConstraints(), noiseSuppression: on });
    return track.getSettings?.().noiseSuppression === on;
  } catch {
    return false;
  }
}

export function enableBrowserNoiseSuppression(track: MediaStreamTrack): void {
  void setBrowserNoiseSuppression(track, true);
}

function setParam(param: ParamLike, value: number): void {
  param.value = value;
}

function configure(node: CompressorLike, settings: typeof COMPRESSOR | typeof LIMITER): void {
  setParam(node.threshold, settings.threshold);
  setParam(node.knee, settings.knee);
  setParam(node.ratio, settings.ratio);
  setParam(node.attack, settings.attack);
  setParam(node.release, settings.release);
}

function disconnect(node: VoiceNodeLike): void {
  try {
    node.disconnect();
  } catch {
    return;
  }
}

function passthrough(input: MediaStreamTrack, denoise: () => boolean): VoiceLeveler {
  let current = input;
  if (denoise()) {
    enableBrowserNoiseSuppression(input);
  }
  return {
    get track() {
      return current;
    },
    processed: false,
    sendStream: (base) => base,
    setInput: (track) => {
      current = track;
      if (denoise()) {
        enableBrowserNoiseSuppression(track);
      }
      return track;
    },
    setVolume: () => undefined,
    setMuted: () => undefined,
    setLight: () => undefined,
    close: () => undefined,
  };
}

export function createVoiceLeveler(input: MediaStreamTrack, volume: number, deps: Partial<VoiceLevelerDeps> = {}): VoiceLeveler {
  const resolved = { ...defaultDeps, ...deps };
  const context = resolved.createContext();
  if (!context) {
    return passthrough(input, resolved.denoise);
  }
  if (context.state !== 'running') {
    void context.close().catch(() => undefined);
    return passthrough(input, resolved.denoise);
  }
  try {
    const highpass = context.createBiquadFilter();
    highpass.type = 'highpass';
    setParam(highpass.frequency, HIGHPASS_HZ);
    setParam(highpass.Q, Math.SQRT1_2);
    const compressor = context.createDynamicsCompressor();
    configure(compressor, COMPRESSOR);
    const makeup = context.createGain();
    setParam(makeup.gain, micGain(volume));
    const limiter = context.createDynamicsCompressor();
    configure(limiter, LIMITER);
    const trim = context.createGain();
    setParam(trim.gain, dbToGain(OUTPUT_TRIM_DB));
    const destination = context.createMediaStreamDestination();
    const output = destination.stream.getAudioTracks()[0];
    if (!output) {
      throw new Error('no output');
    }
    highpass.connect(compressor);
    compressor.connect(makeup);
    makeup.connect(limiter);
    limiter.connect(trim);
    trim.connect(destination);
    let current = input;
    let source = context.createMediaStreamSource(resolved.createStream([input]));
    let denoiser: DenoiseNodeLike | null = null;
    let loading = false;
    let closed = false;
    let light = false;
    let handedOff = false;
    let handoff = 0;
    let browserSuppressing = false;
    let routed: unknown = null;
    const route = () => {
      const target = denoiser ?? highpass;
      if (routed === target) {
        return;
      }
      if (routed) {
        disconnect(source);
      }
      source.connect(target as VoiceNodeLike);
      routed = target;
    };
    const dropDenoiser = () => {
      if (!denoiser) {
        return;
      }
      denoiser.port.onmessage = null;
      denoiser.port.postMessage({ type: 'stop' });
      disconnect(denoiser as unknown as VoiceNodeLike);
      denoiser = null;
    };
    const attachDenoiser = (factory: DenoiseFactory | null) => {
      loading = false;
      if (closed || !resolved.denoise() || denoiser || handedOff) {
        return;
      }
      let node: DenoiseNodeLike;
      try {
        if (!factory) {
          throw new Error('denoiser unavailable');
        }
        node = factory();
        node.connect(highpass as never);
      } catch {
        enableBrowserNoiseSuppression(current);
        return;
      }
      denoiser = node;
      if (browserSuppressing && !light) {
        void setBrowserNoiseSuppression(current, false);
        browserSuppressing = false;
      }
      node.port.onmessage = (event) => {
        if (event.data.type === 'failed' && denoiser === node) {
          dropDenoiser();
          route();
          enableBrowserNoiseSuppression(current);
        }
      };
      route();
    };
    const syncDenoise = () => {
      if (!resolved.denoise() || handedOff) {
        dropDenoiser();
      } else if (!denoiser && !loading) {
        loading = true;
        void resolved.prepareDenoiser(context).then(attachDenoiser, () => attachDenoiser(null));
      }
      route();
    };
    syncDenoise();
    const handOffToBrowser = () => {
      const track = current;
      const attempt = ++handoff;
      browserSuppressing = true;
      void setBrowserNoiseSuppression(track, true).then((confirmed) => {
        if (closed || attempt !== handoff) {
          return;
        }
        if (confirmed) {
          handedOff = true;
          syncDenoise();
          return;
        }
        browserSuppressing = false;
        void setBrowserNoiseSuppression(track, false);
      });
    };
    const takeBack = () => {
      handoff += 1;
      handedOff = false;
      if (browserSuppressing && (denoiser || !resolved.denoise())) {
        void setBrowserNoiseSuppression(current, false);
        browserSuppressing = false;
      }
      syncDenoise();
    };
    let stalled = false;
    const listeners = new Set<(track: MediaStreamTrack) => void>();
    const active = () => (stalled ? current : output);
    const onHealth = (healthy: boolean) => {
      if (closed || stalled === !healthy) {
        return;
      }
      stalled = !healthy;
      if (stalled && resolved.denoise()) {
        handOffToBrowser();
      } else if (!stalled && !light) {
        takeBack();
      }
      const track = active();
      for (const listener of listeners) {
        listener(track);
      }
    };
    const releaseContext = keepAudioContextRunning(context);
    const stopWatching = resolved.watchHealth(context, onHealth);
    return {
      get track() {
        return active();
      },
      processed: true,
      sendStream: (base) => resolved.createStream([active(), ...base.getVideoTracks()]),
      setInput: (track) => {
        if (closed) {
          return output;
        }
        disconnect(source);
        current = track;
        source = context.createMediaStreamSource(resolved.createStream([track]));
        routed = null;
        handoff += 1;
        handedOff = false;
        browserSuppressing = false;
        syncDenoise();
        if ((light || stalled) && resolved.denoise()) {
          handOffToBrowser();
        }
        return active();
      },
      setVolume: (next) => {
        if (closed) {
          return;
        }
        const target = micGain(next);
        if (makeup.gain.setTargetAtTime && typeof context.currentTime === 'number') {
          makeup.gain.setTargetAtTime(target, context.currentTime, GAIN_SMOOTHING_S);
        } else {
          setParam(makeup.gain, target);
        }
      },
      setMuted: (muted) => {
        output.enabled = !muted;
      },
      onTrackChange: (listener) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
      setLight: (next) => {
        if (closed || next === light) {
          return;
        }
        light = next;
        if (!light) {
          if (!stalled) {
            takeBack();
          }
        } else if (resolved.denoise()) {
          handOffToBrowser();
        }
      },
      close: () => {
        if (closed) {
          return;
        }
        closed = true;
        stopWatching();
        releaseContext();
        listeners.clear();
        dropDenoiser();
        for (const node of [source, highpass, compressor, makeup, limiter, trim, destination]) {
          disconnect(node);
        }
        output.stop();
        void context.close().catch(() => undefined);
      },
    };
  } catch {
    void context.close().catch(() => undefined);
    return passthrough(input, resolved.denoise);
  }
}
