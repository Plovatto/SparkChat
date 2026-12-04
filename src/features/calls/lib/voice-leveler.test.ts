import { afterEach, describe, expect, it } from 'vitest';
import { trackedContextCount } from './audio-keepalive';
import {
  COMPRESSOR,
  HIGHPASS_HZ,
  LIMITER,
  OUTPUT_TRIM_DB,
  clampMicVolume,
  createVoiceLeveler,
  dbToGain,
  micGain,
  primeVoiceContext,
  releasePrimedVoiceContext,
  takeVoiceContext,
  type VoiceContextLike,
  type VoiceNodeLike,
} from './voice-leveler';

interface Param {
  value: number;
  targets: number[];
  setTargetAtTime: (next: number) => void;
}

interface FakeNode extends VoiceNodeLike {
  name: string;
  targets: FakeNode[];
  disconnected: number;
  [key: string]: unknown;
}

function param(value = 0): Param {
  const created: Param = { value, targets: [], setTargetAtTime: (next) => void created.targets.push(next) };
  return created;
}

function fakeContext(state = 'running') {
  const output = { kind: 'audio', enabled: true, stopped: false, stop() { this.stopped = true; } };
  const nodes: FakeNode[] = [];
  const sources: Array<{ node: FakeNode; stream: MediaStream }> = [];
  let compressors = 0;
  const node = (name: string, extra: Record<string, unknown> = {}): FakeNode => {
    const created: FakeNode = {
      name,
      targets: [],
      disconnected: 0,
      connect(target) {
        created.targets.push(target as FakeNode);
        return target;
      },
      disconnect() {
        created.disconnected += 1;
      },
      ...extra,
    };
    nodes.push(created);
    return created;
  };
  const calls = { closed: 0, resumed: 0, suspended: 0 };
  const raw: Record<string, unknown> = {
    state,
    currentTime: 3,
    createMediaStreamSource: (stream: MediaStream) => {
      const created = node(`source${sources.length}`);
      sources.push({ node: created, stream });
      return created;
    },
    createBiquadFilter: () => node('highpass', { type: 'lowpass', frequency: param(), Q: param() }),
    createDynamicsCompressor: () => {
      compressors += 1;
      return node(compressors === 1 ? 'compressor' : 'limiter', { threshold: param(), knee: param(), ratio: param(), attack: param(), release: param() });
    },
    createGain: () => node(nodes.some((candidate) => candidate.name === 'makeup') ? 'trim' : 'makeup', { gain: param(1) }),
    createMediaStreamDestination: () => node('destination', { stream: { getAudioTracks: () => [output] } }),
    resume: () => {
      calls.resumed += 1;
      return Promise.resolve();
    },
    suspend: () => {
      calls.suspended += 1;
      return Promise.resolve();
    },
    close: () => {
      calls.closed += 1;
      return Promise.resolve();
    },
  };
  const find = (name: string): FakeNode => {
    const found = nodes.find((candidate) => candidate.name === name);
    if (!found) {
      throw new Error(`missing ${name}`);
    }
    return found;
  };
  const paramOf = (name: string, key: string): Param => find(name)[key] as Param;
  return { context: raw as unknown as VoiceContextLike, raw, output, nodes, sources, calls, find, paramOf };
}

const mic = { kind: 'audio', id: 'mic' } as unknown as MediaStreamTrack;

function health() {
  const watch: { onChange: (healthy: boolean) => void; stopped: number } = { onChange: () => undefined, stopped: 0 };
  const watchHealth = (_context: VoiceContextLike, onChange: (healthy: boolean) => void) => {
    watch.onChange = onChange;
    return () => void (watch.stopped += 1);
  };
  return { watch, watchHealth };
}
const createStream = (tracks: MediaStreamTrack[]) => ({ tracks, getAudioTracks: () => tracks, getVideoTracks: () => [] }) as unknown as MediaStream;
const tracksOf = (stream: MediaStream | undefined) => (stream as unknown as { tracks: unknown[] } | undefined)?.tracks;

afterEach(() => {
  takeVoiceContext(() => null);
});

describe('gain mapping', () => {
  it('converts decibels to linear gain', () => {
    expect(dbToGain(0)).toBe(1);
    expect(dbToGain(6)).toBeCloseTo(1.995, 3);
    expect(dbToGain(-6)).toBeCloseTo(0.501, 3);
  });

  it('keeps the microphone volume between 50% and 200% and defaults to 100%', () => {
    expect(clampMicVolume(0.1)).toBe(0.5);
    expect(clampMicVolume(3)).toBe(2);
    expect(clampMicVolume(1.25)).toBe(1.25);
    expect(clampMicVolume(Number.NaN)).toBe(1);
    expect(clampMicVolume('loud')).toBe(1);
  });

  it('maps 100% to the calibrated +6 dB makeup gain', () => {
    expect(micGain(1)).toBeCloseTo(dbToGain(6), 6);
    expect(micGain(0.5)).toBeCloseTo(dbToGain(6) / 2, 6);
    expect(micGain(2)).toBeCloseTo(dbToGain(6) * 2, 6);
    expect(micGain(0.5)).toBeCloseTo(1, 2);
    expect(micGain(9)).toBe(micGain(2));
  });
});

describe('createVoiceLeveler', () => {
  it('wires source, high-pass, compressor, makeup gain, limiter and destination in order', () => {
    const fake = fakeContext();
    const leveler = createVoiceLeveler(mic, 1, { createContext: () => fake.context, createStream });

    expect(leveler.processed).toBe(true);
    expect(leveler.track).toBe(fake.output);
    const chain = ['source0', 'highpass', 'compressor', 'makeup', 'limiter', 'trim', 'destination'];
    chain.slice(0, -1).forEach((name, index) => {
      expect(fake.find(name).targets.map((target) => target.name)).toEqual([chain[index + 1]]);
    });
    expect(tracksOf(fake.sources[0]?.stream)).toEqual([mic]);
  });

  it('configures the filter, compressor, gain and limiter with the calibrated values', () => {
    const fake = fakeContext();
    createVoiceLeveler(mic, 1, { createContext: () => fake.context, createStream });

    expect(fake.find('highpass').type).toBe('highpass');
    expect(fake.paramOf('highpass', 'frequency').value).toBe(HIGHPASS_HZ);
    for (const key of ['threshold', 'knee', 'ratio', 'attack', 'release'] as const) {
      expect(fake.paramOf('compressor', key).value).toBe(COMPRESSOR[key]);
      expect(fake.paramOf('limiter', key).value).toBe(LIMITER[key]);
    }
    expect(fake.paramOf('makeup', 'gain').value).toBeCloseTo(dbToGain(6), 6);
    expect(fake.paramOf('trim', 'gain').value).toBeCloseTo(dbToGain(OUTPUT_TRIM_DB), 6);
  });

  it('applies volume changes smoothly to the makeup gain', () => {
    const fake = fakeContext();
    const leveler = createVoiceLeveler(mic, 1, { createContext: () => fake.context, createStream });

    leveler.setVolume(2);

    expect(fake.paramOf('makeup', 'gain').targets).toEqual([micGain(2)]);
  });

  it('mutes by disabling the output track without stopping it', () => {
    const fake = fakeContext();
    const leveler = createVoiceLeveler(mic, 1, { createContext: () => fake.context, createStream });

    leveler.setMuted(true);
    expect(fake.output.enabled).toBe(false);
    expect(fake.output.stopped).toBe(false);
    leveler.setMuted(false);
    expect(fake.output.enabled).toBe(true);
  });

  it('rebuilds only the source when the microphone changes', () => {
    const fake = fakeContext();
    const leveler = createVoiceLeveler(mic, 1, { createContext: () => fake.context, createStream });
    const next = { kind: 'audio', id: 'next' } as unknown as MediaStreamTrack;

    expect(leveler.setInput(next)).toBe(fake.output);

    expect(fake.find('source0').disconnected).toBe(1);
    expect(fake.find('source1').targets.map((target) => target.name)).toEqual(['highpass']);
    expect(tracksOf(fake.sources[1]?.stream)).toEqual([next]);
    expect(fake.find('highpass').disconnected).toBe(0);
  });

  it('builds the send stream from the leveled track plus the camera', () => {
    const fake = fakeContext();
    const leveler = createVoiceLeveler(mic, 1, { createContext: () => fake.context, createStream });
    const camera = { kind: 'video' };
    const base = { getVideoTracks: () => [camera] } as unknown as MediaStream;

    expect(tracksOf(leveler.sendStream(base))).toEqual([fake.output, camera]);
  });

  it('closes the graph, the output and the context once', () => {
    const fake = fakeContext();
    const leveler = createVoiceLeveler(mic, 1, { createContext: () => fake.context, createStream });

    leveler.close();
    leveler.close();
    leveler.setVolume(2);

    expect(fake.calls.closed).toBe(1);
    expect(fake.output.stopped).toBe(true);
    expect(fake.nodes.every((node) => node.disconnected === 1)).toBe(true);
    expect(fake.paramOf('makeup', 'gain').targets).toEqual([]);
  });

  it('falls back to the raw track without WebAudio', () => {
    const leveler = createVoiceLeveler(mic, 1, { createContext: () => null, createStream });

    expect(leveler.processed).toBe(false);
    expect(leveler.track).toBe(mic);
    const base = createStream([mic]);
    expect(leveler.sendStream(base)).toBe(base);
  });

  it('falls back to the raw track when the context is not running', () => {
    const fake = fakeContext('suspended');
    const leveler = createVoiceLeveler(mic, 1, { createContext: () => fake.context, createStream });

    expect(leveler.processed).toBe(false);
    expect(leveler.track).toBe(mic);
    expect(fake.calls.closed).toBe(1);
  });

  it('sends the raw microphone while the graph is stalled and the leveled voice once it recovers', () => {
    const fake = fakeContext();
    const { watch, watchHealth } = health();
    const leveler = createVoiceLeveler(mic, 1, { createContext: () => fake.context, createStream, watchHealth });
    const sent: MediaStreamTrack[] = [];
    leveler.onTrackChange?.((track) => void sent.push(track));

    watch.onChange(false);
    watch.onChange(false);
    expect(leveler.track).toBe(mic);
    expect(tracksOf(leveler.sendStream(createStream([])))).toEqual([mic]);
    const next = { kind: 'audio', id: 'next' } as unknown as MediaStreamTrack;
    expect(leveler.setInput(next)).toBe(next);

    watch.onChange(true);
    expect(leveler.track).toBe(fake.output);
    expect(sent).toEqual([mic, fake.output]);
  });

  it('keeps the context running and stops watching it on close', () => {
    const fake = fakeContext();
    const { watch, watchHealth } = health();
    const before = trackedContextCount();
    const leveler = createVoiceLeveler(mic, 1, { createContext: () => fake.context, createStream, watchHealth });
    const sent: MediaStreamTrack[] = [];
    leveler.onTrackChange?.((track) => void sent.push(track));
    expect(trackedContextCount()).toBe(before + 1);

    leveler.close();
    watch.onChange(false);
    expect(trackedContextCount()).toBe(before);
    expect(watch.stopped).toBe(1);
    expect(sent).toEqual([]);
  });

  it('falls back when the graph cannot be built', () => {
    const fake = fakeContext();
    fake.raw.createDynamicsCompressor = () => {
      throw new Error('unsupported');
    };
    const leveler = createVoiceLeveler(mic, 1, { createContext: () => fake.context, createStream });

    expect(leveler.processed).toBe(false);
    expect(fake.calls.closed).toBe(1);
  });
});

describe('primeVoiceContext', () => {
  it('creates and resumes a context from the user gesture and hands it over once', () => {
    const fake = fakeContext('suspended');
    let created = 0;
    const create = () => {
      created += 1;
      return fake.context;
    };

    const prepared: unknown[] = [];
    const prepare = (context: VoiceContextLike) => {
      prepared.push(context);
      return Promise.resolve(null);
    };
    primeVoiceContext({ create, prepare });
    primeVoiceContext({ create, prepare, denoise: true });

    expect(created).toBe(1);
    expect(prepared).toEqual([fake.context]);
    expect(fake.calls.resumed).toBe(2);
    expect(takeVoiceContext(() => null)).toBe(fake.context);
    expect(takeVoiceContext(() => null)).toBeNull();
  });

  it('closes a primed context that no call adopted', () => {
    const fake = fakeContext('suspended');
    primeVoiceContext({ create: () => fake.context, prepare: () => Promise.resolve(null) });

    releasePrimedVoiceContext();
    releasePrimedVoiceContext();

    expect(fake.calls.closed).toBe(1);
    expect(takeVoiceContext(() => null)).toBeNull();
  });

  it('leaves an adopted context alone', () => {
    const fake = fakeContext('running');
    primeVoiceContext({ create: () => fake.context, prepare: () => Promise.resolve(null) });
    expect(takeVoiceContext(() => null)).toBe(fake.context);

    releasePrimedVoiceContext();

    expect(fake.calls.closed).toBe(0);
  });
});

describe('ML noise suppression in the leveler', () => {
  function denoiseNode() {
    const posted: unknown[] = [];
    const created = {
      name: 'denoise',
      targets: [] as string[],
      disconnected: 0,
      posted,
      connect(target: { name: string }) {
        created.targets.push(target.name);
      },
      disconnect() {
        created.disconnected += 1;
      },
      port: { postMessage: (message: unknown) => void posted.push(message), onmessage: null as ((event: MessageEvent<{ type?: string }>) => void) | null },
    };
    return created;
  }

  function micTrack(id: string, browser: 'honors' | 'ignores' | 'rejects' = 'honors') {
    const applied: MediaTrackConstraints[] = [];
    let suppressing = false;
    const track = {
      kind: 'audio',
      id,
      applied,
      getConstraints: () => ({ echoCancellation: true, noiseSuppression: false }),
      getSettings: () => ({ noiseSuppression: suppressing }),
      applyConstraints: (constraints: MediaTrackConstraints) => {
        applied.push(constraints);
        if (browser === 'rejects') {
          return Promise.reject(new Error('OverconstrainedError'));
        }
        if (browser === 'honors') {
          suppressing = constraints.noiseSuppression === true;
        }
        return Promise.resolve();
      },
    };
    return track;
  }

  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  it('inserts the denoiser between the microphone and the high-pass once it is ready', async () => {
    const fake = fakeContext();
    const node = denoiseNode();
    createVoiceLeveler(mic, 1, { createContext: () => fake.context, createStream, denoise: () => true, prepareDenoiser: () => Promise.resolve(() => node as never) });

    expect(fake.find('source0').targets.map((target) => target.name)).toEqual(['highpass']);
    await flush();

    expect(node.targets).toEqual(['highpass']);
    expect(fake.find('source0').targets.at(-1)?.name).toBe('denoise');
  });

  it('removes the denoiser and switches the browser suppression back on when the worklet fails', async () => {
    const fake = fakeContext();
    const node = denoiseNode();
    const raw = micTrack('raw');
    createVoiceLeveler(raw as unknown as MediaStreamTrack, 1, { createContext: () => fake.context, createStream, denoise: () => true, prepareDenoiser: () => Promise.resolve(() => node as never) });
    await flush();

    node.port.onmessage?.({ data: { type: 'failed' } } as MessageEvent<{ type?: string }>);

    expect(node.posted).toEqual([{ type: 'stop' }]);
    expect(fake.find('source0').targets.at(-1)?.name).toBe('highpass');
    expect(raw.applied).toEqual([{ echoCancellation: true, noiseSuppression: true }]);
  });

  it('uses the browser suppression when the model cannot be loaded', async () => {
    const fake = fakeContext();
    const raw = micTrack('raw');
    createVoiceLeveler(raw as unknown as MediaStreamTrack, 1, { createContext: () => fake.context, createStream, denoise: () => true, prepareDenoiser: () => Promise.resolve(null) });
    await flush();

    expect(raw.applied).toEqual([{ echoCancellation: true, noiseSuppression: true }]);
    expect(fake.find('source0').targets.map((target) => target.name)).toEqual(['highpass']);
  });

  it('follows the switch when the microphone is reopened and stops the denoiser on close', async () => {
    const fake = fakeContext();
    const node = denoiseNode();
    let wanted = true;
    const leveler = createVoiceLeveler(mic, 1, { createContext: () => fake.context, createStream, denoise: () => wanted, prepareDenoiser: () => Promise.resolve(() => node as never) });
    await flush();

    wanted = false;
    leveler.setInput({ kind: 'audio', id: 'plain' } as unknown as MediaStreamTrack);
    expect(node.posted).toEqual([{ type: 'stop' }]);
    expect(fake.find('source1').targets.map((target) => target.name)).toEqual(['highpass']);

    const second = denoiseNode();
    const other = fakeContext();
    const closing = createVoiceLeveler(mic, 1, { createContext: () => other.context, createStream, denoise: () => true, prepareDenoiser: () => Promise.resolve(() => second as never) });
    await flush();
    closing.close();
    expect(second.posted).toEqual([{ type: 'stop' }]);
    expect(second.disconnected).toBe(1);
  });

  it('drops the model for the browser suppression while the machine is strained and brings it back afterwards', async () => {
    const fake = fakeContext();
    const first = denoiseNode();
    const second = denoiseNode();
    const nodes = [first, second];
    const raw = micTrack('raw');
    const leveler = createVoiceLeveler(raw as unknown as MediaStreamTrack, 1, { createContext: () => fake.context, createStream, denoise: () => true, prepareDenoiser: () => Promise.resolve(() => nodes.shift() as never) });
    await flush();
    expect(fake.find('source0').targets.at(-1)?.name).toBe('denoise');

    leveler.setLight(true);
    expect(first.posted).toEqual([]);
    expect(fake.find('source0').targets.at(-1)?.name).toBe('denoise');
    await flush();
    expect(first.posted).toEqual([{ type: 'stop' }]);
    expect(fake.find('source0').targets.at(-1)?.name).toBe('highpass');
    expect(raw.applied.at(-1)).toEqual({ echoCancellation: true, noiseSuppression: true });

    leveler.setLight(true);
    expect(raw.applied).toHaveLength(1);

    leveler.setLight(false);
    await flush();
    expect(second.targets).toEqual(['highpass']);
    expect(fake.find('source0').targets.at(-1)?.name).toBe('denoise');
    expect(raw.applied.at(-1)).toEqual({ echoCancellation: true, noiseSuppression: false });
  });

  it.each(['ignores', 'rejects'] as const)('keeps the model filtering the voice while light when the browser %s its own suppression', async (browser) => {
    const fake = fakeContext();
    const node = denoiseNode();
    const raw = micTrack('raw', browser);
    const leveler = createVoiceLeveler(raw as unknown as MediaStreamTrack, 1, { createContext: () => fake.context, createStream, denoise: () => true, prepareDenoiser: () => Promise.resolve(() => node as never) });
    await flush();

    leveler.setLight(true);
    await flush();

    expect(node.posted).toEqual([]);
    expect(fake.find('source0').targets.at(-1)?.name).toBe('denoise');
    expect(raw.applied[0]).toEqual({ echoCancellation: true, noiseSuppression: true });
    expect(raw.applied.at(-1)).toEqual({ echoCancellation: true, noiseSuppression: false });
  });

  it('leaves the pending browser suppression alone when the model finishes loading during strain', async () => {
    const fake = fakeContext();
    const node = denoiseNode();
    const raw = micTrack('raw');
    const leveler = createVoiceLeveler(raw as unknown as MediaStreamTrack, 1, { createContext: () => fake.context, createStream, denoise: () => true, prepareDenoiser: () => Promise.resolve(() => node as never) });
    leveler.setLight(true);
    await flush();

    expect(raw.applied).toEqual([{ echoCancellation: true, noiseSuppression: true }]);
    expect(fake.find('source0').targets.at(-1)?.name).toBe('highpass');
  });

  it('switches the unconfirmed browser suppression back off while the model is still loading', async () => {
    const fake = fakeContext();
    const node = denoiseNode();
    const raw = micTrack('raw', 'ignores');
    let load: (factory: () => never) => void = () => undefined;
    const leveler = createVoiceLeveler(raw as unknown as MediaStreamTrack, 1, { createContext: () => fake.context, createStream, denoise: () => true, prepareDenoiser: () => new Promise((resolve) => (load = resolve)) });

    leveler.setLight(true);
    await flush();
    expect(raw.applied.at(-1)).toEqual({ echoCancellation: true, noiseSuppression: false });

    load(() => node as never);
    await flush();
    expect(fake.find('source0').targets.at(-1)?.name).toBe('denoise');
  });

  it('keeps the model when the strain ends before the browser confirms its suppression', async () => {
    const fake = fakeContext();
    const node = denoiseNode();
    const raw = micTrack('raw');
    const leveler = createVoiceLeveler(raw as unknown as MediaStreamTrack, 1, { createContext: () => fake.context, createStream, denoise: () => true, prepareDenoiser: () => Promise.resolve(() => node as never) });
    await flush();

    leveler.setLight(true);
    leveler.setLight(false);
    await flush();

    expect(node.posted).toEqual([]);
    expect(fake.find('source0').targets.at(-1)?.name).toBe('denoise');
    expect(raw.applied.at(-1)).toEqual({ echoCancellation: true, noiseSuppression: false });
  });

  it('keeps the leveling graph running while light so the voice keeps its loudness', () => {
    const fake = fakeContext();
    const leveler = createVoiceLeveler(mic, 1, { createContext: () => fake.context, createStream, denoise: () => false });
    leveler.setLight(true);
    leveler.setLight(false);
    expect(fake.calls.suspended).toBe(0);
    expect(fake.find('source0').targets.at(-1)?.name).toBe('highpass');
  });

  it('stays light when the microphone is reopened during strain', async () => {
    const fake = fakeContext();
    const node = denoiseNode();
    const leveler = createVoiceLeveler(mic, 1, { createContext: () => fake.context, createStream, denoise: () => true, prepareDenoiser: () => Promise.resolve(() => node as never) });
    await flush();
    leveler.setLight(true);
    const next = micTrack('next');
    leveler.setInput(next as unknown as MediaStreamTrack);
    await flush();
    expect(fake.find('source1').targets.at(-1)?.name).toBe('highpass');
    expect(next.applied).toEqual([{ echoCancellation: true, noiseSuppression: true }]);

    const ignoring = micTrack('ignoring', 'ignores');
    leveler.setInput(ignoring as unknown as MediaStreamTrack);
    await flush();
    expect(fake.find('source2').targets.at(-1)?.name).toBe('denoise');
  });

  it('hands the noise suppression to the browser while the graph is stalled and takes it back on recovery', async () => {
    const fake = fakeContext();
    const first = denoiseNode();
    const second = denoiseNode();
    const nodes = [first, second];
    const raw = micTrack('raw');
    const { watch, watchHealth } = health();
    createVoiceLeveler(raw as unknown as MediaStreamTrack, 1, { createContext: () => fake.context, createStream, denoise: () => true, prepareDenoiser: () => Promise.resolve(() => nodes.shift() as never), watchHealth });
    await flush();

    watch.onChange(false);
    await flush();
    expect(first.posted).toEqual([{ type: 'stop' }]);
    expect(raw.applied.at(-1)).toEqual({ echoCancellation: true, noiseSuppression: true });

    watch.onChange(true);
    await flush();
    expect(second.targets).toEqual(['highpass']);
    expect(raw.applied.at(-1)).toEqual({ echoCancellation: true, noiseSuppression: false });
  });

  it('stays on the browser suppression after recovering while the machine is still strained', async () => {
    const fake = fakeContext();
    const node = denoiseNode();
    const raw = micTrack('raw');
    const { watch, watchHealth } = health();
    const leveler = createVoiceLeveler(raw as unknown as MediaStreamTrack, 1, { createContext: () => fake.context, createStream, denoise: () => true, prepareDenoiser: () => Promise.resolve(() => node as never), watchHealth });
    await flush();

    watch.onChange(false);
    leveler.setLight(true);
    leveler.setLight(false);
    leveler.setLight(true);
    await flush();
    watch.onChange(true);
    await flush();
    expect(fake.find('source0').targets.at(-1)?.name).toBe('highpass');
    expect(raw.applied.at(-1)).toEqual({ echoCancellation: true, noiseSuppression: true });
  });

  it('ignores the strain switch without WebAudio', () => {
    const raw = micTrack('raw');
    const leveler = createVoiceLeveler(raw as unknown as MediaStreamTrack, 1, { createContext: () => null, createStream, denoise: () => true });
    leveler.setLight(true);
    leveler.setLight(false);
    expect(raw.applied).toEqual([{ echoCancellation: true, noiseSuppression: true }]);
  });

  it('switches the browser suppression back on when WebAudio cannot run', () => {
    const raw = micTrack('raw');
    const leveler = createVoiceLeveler(raw as unknown as MediaStreamTrack, 1, { createContext: () => null, createStream, denoise: () => true });

    expect(leveler.processed).toBe(false);
    expect(raw.applied).toEqual([{ echoCancellation: true, noiseSuppression: true }]);
  });
});
