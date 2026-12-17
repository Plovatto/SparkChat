import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CallRole, SignalType } from '@lib/e2ee/call-crypto';
import {
  AUDIO_MAX_BITRATE,
  AUDIO_UNSTABLE_HOLD_MS,
  AUDIO_UNSTABLE_JITTER_TARGET_MS,
  NETWORK_CHANGE_RECOVER_MS,
  CONNECT_RESTART_DELAY_MS,
  FAILED_RELAY_AFTER_MS,
  INITIAL_RELAY_FALLBACK_MS,
  KEEPALIVE_INTERVAL_MS,
  RELAY_PROBE_BACKOFF_MS,
  RELAY_PROBE_INTERVAL_MS,
  RELAY_PROBE_SETTLE_MS,
  RELAY_PROBE_STABLE_MS,
  relayProbeDelay,
  cameraVideoCodecs,
  iceUfrag,
  withoutCandidates,
  directServers,
  hasRelay,
  restartUsesRelay,
  retryDelay,
  CONTROL_CHANNEL_ID,
  CONTROL_CHANNEL_LABEL,
  CREDENTIAL_REFRESH_MS,
  DISCONNECTED_RESTART_DELAY_MS,
  DTLS_VERIFY_TIMEOUT_MS,
  VIDEO_MIN_ADAPTIVE_BITRATE,
  MAX_REMOTE_CANDIDATES,
  PeerSession,
  SCREEN_DEGRADED_MAX_BITRATE,
  SCREEN_MAX_BITRATE,
  VIDEO_DEGRADED_MAX_BITRATE,
  VIDEO_MAX_BITRATE,
  VIDEO_UNSTABLE_MAX_BITRATE,
  extractSdpFingerprints,
  parseControlMessage,
  preferredAudioCodecs,
  sanitizeScreenLabel,
  screenControl,
  screenEncoding,
  directMovieBitrate,
  tuneAudioSdp,
  MOVIE_4K_MAX_BITRATE,
  MOVIE_1440_MAX_BITRATE,
  MOVIE_1080_MAX_BITRATE,
  MOVIE_RELAY_MAX_BITRATE,
  MOVIE_DEGRADED_MAX_BITRATE,
  MOVIE_AUDIO_MAX_BITRATE,
  screenAudioCodecs,
  screenVideoCodecs,
  senderParameters,
  type ControlMessage,
  type DegradeStep,
  type IceRefresh,
  type PeerSessionOptions,
} from './peer-session';
import { FakeConnection, FakeTransceiver, LOCAL_FP } from '../../../test/fake-rtc';

const REMOTE_FP = 'BB:BB:BB';
const HOST = 'candidate:1 1 udp 2122260223 192.168.1.5 5000 typ host';
const RELAY = 'candidate:2 1 udp 41885439 203.0.113.9 6000 typ relay raddr 0.0.0.0 rport 0';

interface Harness {
  session: PeerSession;
  connection: FakeConnection;
  signals: Array<{ type: SignalType; payload: Record<string, unknown> }>;
  fatals: string[];
  statuses: string[];
  controls: ControlMessage[];
  degrades: Array<DegradeStep | null>;
  streams: MediaStream[];
}

const TURN_SERVERS = [{ urls: ['stun:stun.example:3478', 'turn:turn.example:3478?transport=udp'], username: 'u', credential: 'c' }];

function localStream(kinds: string[]) {
  const tracks = kinds.map((kind) => ({ kind, enabled: true }));
  return {
    getTracks: () => tracks,
    getAudioTracks: () => tracks.filter((track) => track.kind === 'audio'),
    getVideoTracks: () => tracks.filter((track) => track.kind === 'video'),
  } as unknown as MediaStream;
}

function withoutDeps(overrides: Partial<PeerSessionOptions>): Partial<PeerSessionOptions> {
  const copy = { ...overrides };
  delete copy.deps;
  return copy;
}

function build(role: CallRole, overrides: Partial<PeerSessionOptions> = {}, hashed = REMOTE_FP): Harness {
  let connection!: FakeConnection;
  const harness = { signals: [], fatals: [], statuses: [], controls: [], degrades: [], streams: [] } as unknown as Harness;
  const session = new PeerSession({
    role,
    kind: 'video',
    mobile: false,
    iceServers: TURN_SERVERS,
    localStream: localStream(['audio', 'video']),
    sendSignal: (type, payload) => harness.signals.push({ type, payload }),
    onConnection: (status) => harness.statuses.push(status),
    onFatal: (detail) => harness.fatals.push(detail),
    onRemoteStream: (stream) => harness.streams.push(stream),
    onControl: (message) => harness.controls.push(message),
    onDegrade: (step) => harness.degrades.push(step),
    deps: {
      createConnection: (config) => {
        connection = new FakeConnection(config as unknown as Record<string, unknown>);
        return connection as unknown as RTCPeerConnection;
      },
      hashCertificate: () => Promise.resolve(hashed),
      createStream: () => ({ addTrack: () => undefined }) as unknown as MediaStream,
      ...overrides.deps,
    },
    ...withoutDeps(overrides),
  });
  harness.session = session;
  harness.connection = connection;
  return harness;
}

function peerCaps(h: Harness, screen = true): void {
  h.connection.channels[0]?.onmessage?.({ data: JSON.stringify({ t: 'caps', screen }) });
}

function relayed(connection: FakeConnection): void {
  connection.stats.set('pair', { type: 'candidate-pair', nominated: true, state: 'succeeded', localCandidateId: 'local' });
  connection.stats.set('local', { type: 'local-candidate', candidateType: 'relay' });
}

function remoteDescription(type: 'offer' | 'answer', fingerprint = REMOTE_FP) {
  return {
    description: { type, sdp: `v=0\r\na=fingerprint:sha-256 ${fingerprint}\r\n` },
    fingerprints: [`sha-256 ${fingerprint}`],
  };
}

function candidatePayload(candidate: string) {
  return { candidate: { candidate, sdpMid: '0', sdpMLineIndex: 0 } };
}

async function verify(h: Harness): Promise<void> {
  await h.session.receiveSignal('answer', remoteDescription('answer'));
  h.connection.setIce('connected');
  h.connection.setDtls('connected');
  await settle();
}

async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('helpers', () => {
  it('extracts normalized fingerprints from an sdp', () => {
    expect(extractSdpFingerprints('a=fingerprint:SHA-256 aa:bb\r\nx\r\na=fingerprint:sha-256 aa:bb\r\n')).toEqual(['sha-256 AA:BB']);
  });

  it('parses only well formed control messages', () => {
    expect(parseControlMessage('{"t":"hangup"}')).toEqual({ t: 'hangup' });
    expect(parseControlMessage('{"t":"mute","on":true}')).toEqual({ t: 'mute', on: true });
    expect(parseControlMessage('{"t":"camera","on":false}')).toEqual({ t: 'camera', on: false });
    expect(parseControlMessage('{"t":"screen","on":true}')).toEqual({ t: 'screen', on: true });
    expect(parseControlMessage('{"t":"caps","screen":true}')).toEqual({ t: 'caps', screen: true });
    expect(parseControlMessage('{"t":"caps","screen":"yes"}')).toBeNull();
    for (const raw of ['', 'x', '{"t":"mute"}', '{"t":"screen"}', '{"t":"screen","on":1}', '{"t":"mute","on":"yes"}', '{"t":"other"}', '[]', 5, `{"t":"hangup","pad":"${'a'.repeat(300)}"}`]) {
      expect(parseControlMessage(raw)).toBeNull();
    }
  });

  it('strips gathered candidates from an sdp and reads its ice ufrag', () => {
    const sdp = 'v=0\r\na=ice-ufrag:abcd\r\na=candidate:1 1 udp 1 10.0.0.1 5000 typ host\r\na=end-of-candidates\r\na=mid:0\r\n';

    expect(withoutCandidates(sdp)).toBe('v=0\r\na=ice-ufrag:abcd\r\na=mid:0\r\n');
    expect(withoutCandidates('v=0\na=candidate:1 x\n')).toBe('v=0\n');
    expect(iceUfrag(sdp)).toBe('abcd');
    expect(iceUfrag('v=0\r\n')).toBeNull();
  });
});

describe('caller negotiation', () => {
  it('builds a bundled, rtcp-mux connection and creates the control channel before the offer', async () => {
    const h = build('caller');
    h.session.start();
    await settle();

    expect(h.connection.configuration).toMatchObject({
      bundlePolicy: 'max-bundle',
      rtcpMuxPolicy: 'require',
      iceCandidatePoolSize: 1,
      iceTransportPolicy: 'all',
    });
    expect(h.connection.channels).toHaveLength(1);
    expect(h.connection.channels[0]).toMatchObject({ label: CONTROL_CHANNEL_LABEL, init: { negotiated: true, id: CONTROL_CHANNEL_ID } });
    expect(h.connection.transceivers.map((transceiver) => transceiver.receiver.track.kind)).toEqual(['audio', 'video', 'video', 'audio']);
    expect(h.signals).toHaveLength(1);
    expect(h.signals[0]?.type).toBe('offer');
    expect(h.signals[0]?.payload.fingerprints).toEqual([`sha-256 ${LOCAL_FP}`]);
  });

  it('does not create the connection transceivers or signals before start', () => {
    const h = build('caller');

    expect(h.connection.transceivers).toHaveLength(0);
    expect(h.signals).toHaveLength(0);
  });

  it('applies the answer, then the queued candidates in order', async () => {
    const h = build('caller');
    h.session.start();
    await settle();

    await h.session.receiveSignal('candidate', candidatePayload(HOST));
    await h.session.receiveSignal('candidate', candidatePayload(RELAY));
    expect(h.connection.added).toHaveLength(0);

    await h.session.receiveSignal('answer', remoteDescription('answer'));

    expect(h.connection.added.map((candidate) => candidate.candidate)).toEqual([HOST, RELAY]);
    await h.session.receiveSignal('candidate', candidatePayload(HOST));
    expect(h.connection.added).toHaveLength(3);
  });

  it('forwards local candidates and the end marker', () => {
    const h = build('caller');
    h.session.start();
    h.connection.onicecandidate?.({ candidate: { candidate: HOST, sdpMid: '0', sdpMLineIndex: 0, usernameFragment: 'f' } });
    h.connection.onicecandidate?.({ candidate: null });

    expect(h.signals.map((signal) => signal.type)).toEqual(['candidate', 'end-of-candidates']);
  });

  it('ignores a colliding offer because the caller is impolite', async () => {
    const h = build('caller');
    h.session.start();
    await settle();

    await h.session.receiveSignal('offer', remoteDescription('offer'));

    expect(h.connection.remoteDescription).toBeNull();
    expect(h.signals.filter((signal) => signal.type === 'answer')).toHaveLength(0);
  });

  it('rejects descriptions whose fingerprint is not in the sdp', async () => {
    const h = build('caller');
    h.session.start();
    await settle();

    await h.session.receiveSignal('answer', { ...remoteDescription('answer'), fingerprints: ['sha-256 CC:CC:CC'] });

    expect(h.fatals).toEqual(['fingerprint-mismatch']);
    expect(h.connection.remoteDescription).toBeNull();
  });

  it('rejects malformed descriptions and a wrong description type', async () => {
    const h = build('caller');
    h.session.start();
    await settle();

    await h.session.receiveSignal('answer', { description: 'nope', fingerprints: [] });
    await h.session.receiveSignal('answer', remoteDescription('offer'));

    expect(h.fatals).toEqual(['invalid-description', 'invalid-description']);
  });
});

describe('callee negotiation', () => {
  it('does nothing until the offer arrives, then answers with its tracks and control channel', async () => {
    const h = build('callee');
    h.session.start();
    await settle();
    expect(h.signals).toHaveLength(0);
    expect(h.connection.channels).toHaveLength(0);

    h.connection.transceivers.push(new FakeTransceiver('audio', null), new FakeTransceiver('video', null));
    await h.session.receiveSignal('offer', remoteDescription('offer'));

    expect(h.signals.map((signal) => signal.type)).toEqual(['answer']);
    expect(h.signals[0]?.payload.fingerprints).toEqual([`sha-256 ${LOCAL_FP}`]);
    expect(h.connection.channels).toHaveLength(1);
    expect(h.connection.transceivers.every((transceiver) => transceiver.direction === 'sendrecv')).toBe(true);
    expect(h.connection.transceivers.every((transceiver) => transceiver.sender.track === null)).toBe(true);

    h.connection.setIce('connected');
    h.connection.setDtls('connected');
    await settle();

    expect(h.connection.transceivers.every((transceiver) => transceiver.sender.track !== null)).toBe(true);
  });

  it('yields to a colliding offer (polite) by accepting it', async () => {
    const h = build('callee');
    h.session.start();
    h.connection.signalingState = 'have-local-offer';

    await h.session.receiveSignal('offer', remoteDescription('offer'));

    expect(h.connection.remoteDescription?.type).toBe('offer');
    expect(h.signals.map((signal) => signal.type)).toEqual(['answer']);
  });

  it('processes signals strictly in order', async () => {
    const h = build('callee');
    h.session.start();

    void h.session.receiveSignal('candidate', candidatePayload(RELAY));
    void h.session.receiveSignal('offer', remoteDescription('offer'));
    await settle();

    expect(h.connection.added.map((candidate) => candidate.candidate)).toEqual([RELAY]);
    expect(h.signals.map((signal) => signal.type)).toEqual(['answer']);
  });
});

describe('normal ice policy', () => {
  it('always uses the normal transport policy and forwards every candidate type in both directions', async () => {
    const h = build('caller');
    h.session.start();
    await settle();

    expect(h.connection.configuration.iceTransportPolicy).toBe('all');
    h.connection.onicecandidate?.({ candidate: { candidate: HOST, sdpMid: '0', sdpMLineIndex: 0 } });
    h.connection.onicecandidate?.({ candidate: { candidate: RELAY, sdpMid: '0', sdpMLineIndex: 0 } });
    expect(h.signals.filter((signal) => signal.type === 'candidate')).toHaveLength(2);

    await h.session.receiveSignal('answer', remoteDescription('answer'));
    await h.session.receiveSignal('candidate', candidatePayload(HOST));
    await h.session.receiveSignal('candidate', candidatePayload(RELAY));
    expect(h.connection.added.map((candidate) => candidate.candidate)).toEqual([HOST, RELAY]);
  });

  it('starts without a relay server instead of failing', () => {
    const h = build('caller', { iceServers: [{ urls: 'stun:stun.example:3478' }] });
    h.session.start();

    expect(h.fatals).toEqual([]);
    expect(h.connection.transceivers.length).toBeGreaterThan(0);
  });
});

describe('candidate hygiene', () => {
  it('drops oversized, malformed and excess remote candidates', async () => {
    const h = build('caller');
    h.session.start();
    await settle();
    await h.session.receiveSignal('answer', remoteDescription('answer'));

    await h.session.receiveSignal('candidate', candidatePayload(HOST));
    await h.session.receiveSignal('candidate', { candidate: 'x' });
    await h.session.receiveSignal('candidate', { candidate: { candidate: 'a'.repeat(3000) } });
    await h.session.receiveSignal('candidate', { candidate: { candidate: '' } });
    expect(h.connection.added).toHaveLength(1);

    for (let index = 0; index < MAX_REMOTE_CANDIDATES + 10; index += 1) {
      await h.session.receiveSignal('candidate', candidatePayload(HOST));
    }
    expect(h.connection.added.length).toBeLessThanOrEqual(MAX_REMOTE_CANDIDATES);
  });

  async function exhaustCandidates(h: Harness): Promise<void> {
    for (let index = 0; index < MAX_REMOTE_CANDIDATES; index += 1) {
      await h.session.receiveSignal('candidate', candidatePayload(HOST));
    }
    const before = h.connection.added.length;
    await h.session.receiveSignal('candidate', candidatePayload(HOST));
    expect(h.connection.added).toHaveLength(before);
  }

  it('keeps the remote candidate cap across bare ice-restart signals so they cannot lift it', async () => {
    const h = build('caller');
    h.session.start();
    await settle();
    await h.session.receiveSignal('answer', remoteDescription('answer'));
    await exhaustCandidates(h);

    await h.session.receiveSignal('ice-restart', {});
    const before = h.connection.added.length;
    await h.session.receiveSignal('candidate', candidatePayload(RELAY));

    expect(h.connection.added).toHaveLength(before);
  });

  it('accepts a fresh batch of remote candidates when the remote ice credentials change', async () => {
    const h = build('callee');
    h.session.start();
    const offer = (ufrag: string) => ({
      description: { type: 'offer', sdp: `v=0\r\na=ice-ufrag:${ufrag}\r\na=fingerprint:sha-256 ${REMOTE_FP}\r\n` },
      fingerprints: [`sha-256 ${REMOTE_FP}`],
    });
    await h.session.receiveSignal('offer', offer('first'));
    await exhaustCandidates(h);

    await h.session.receiveSignal('offer', offer('first'));
    const same = h.connection.added.length;
    await h.session.receiveSignal('candidate', candidatePayload(HOST));
    expect(h.connection.added).toHaveLength(same);

    await h.session.receiveSignal('offer', offer('second'));
    await h.session.receiveSignal('candidate', candidatePayload(RELAY));
    expect(h.connection.added).toHaveLength(same + 1);
  });
});

describe('ice restart', () => {
  it('restarts immediately on failed and notifies the peer', async () => {
    const h = build('caller');
    h.session.start();
    await settle();

    h.connection.setIce('failed');

    expect(h.connection.restartCalls).toBe(1);
    expect(h.signals.some((signal) => signal.type === 'ice-restart')).toBe(true);
    expect(h.statuses).toEqual(['interrupted']);
  });

  it('waits 2.5 seconds on disconnected and cancels when it recovers', async () => {
    const h = build('caller');
    h.session.start();
    await settle();

    h.connection.setIce('disconnected');
    await vi.advanceTimersByTimeAsync(DISCONNECTED_RESTART_DELAY_MS - 1);
    expect(h.connection.restartCalls).toBe(0);
    h.connection.setIce('connected');
    await vi.advanceTimersByTimeAsync(DISCONNECTED_RESTART_DELAY_MS * 2);
    expect(h.connection.restartCalls).toBe(0);

    h.connection.setIce('disconnected');
    await vi.advanceTimersByTimeAsync(DISCONNECTED_RESTART_DELAY_MS);
    expect(h.connection.restartCalls).toBe(1);
  });

  it('does not report an interruption for a brief disconnect that recovers on its own', async () => {
    const h = build('caller');
    h.session.start();
    await settle();
    h.connection.setIce('connected');

    for (let blip = 0; blip < 5; blip += 1) {
      h.connection.setIce('disconnected');
      await vi.advanceTimersByTimeAsync(DISCONNECTED_RESTART_DELAY_MS - 500);
      h.connection.setIce('connected');
      await vi.advanceTimersByTimeAsync(10_000);
    }

    expect(h.statuses).not.toContain('interrupted');
    expect(h.connection.restartCalls).toBe(0);
  });

  it('reports the interruption once the disconnect outlasts the grace period', async () => {
    const h = build('caller');
    h.session.start();
    await settle();
    h.connection.setIce('connected');

    h.connection.setIce('disconnected');
    await vi.advanceTimersByTimeAsync(DISCONNECTED_RESTART_DELAY_MS - 1);
    expect(h.statuses).not.toContain('interrupted');
    await vi.advanceTimersByTimeAsync(1);

    expect(h.statuses).toContain('interrupted');
    expect(h.connection.restartCalls).toBe(1);
  });

  it('offers the relay from the first attempt and restarts when nothing connects within 8 seconds', async () => {
    const h = build('caller');
    h.session.start();
    await settle();
    expect(h.connection.configuration.iceServers).toEqual(TURN_SERVERS);
    expect(h.connection.configuration.iceTransportPolicy).toBe('all');

    await vi.advanceTimersByTimeAsync(INITIAL_RELAY_FALLBACK_MS - 1);
    expect(h.connection.restartCalls).toBe(0);
    await vi.advanceTimersByTimeAsync(1);

    expect(h.connection.restartCalls).toBe(1);
    expect(JSON.stringify(h.connection.configuration.iceServers)).toContain('turn:');
  });

  it('starts with the direct servers only when the server sent no relay', () => {
    const h = build('caller', { iceServers: [{ urls: 'stun:stun.example:3478' }] });

    expect(h.connection.configuration.iceServers).toEqual([{ urls: ['stun:stun.example:3478'] }]);
  });

  it('does not restart on the connect timer once connected', async () => {
    const h = build('caller');
    h.session.start();
    await settle();
    h.connection.setIce('connected');

    await vi.advanceTimersByTimeAsync(CONNECT_RESTART_DELAY_MS * 2);

    expect(h.connection.restartCalls).toBe(0);
  });

  it('throttles repeated restart requests and honours explicit restarts', async () => {
    const h = build('caller');
    h.session.start();
    await settle();

    h.session.restartIce();
    h.session.restartIce();
    expect(h.connection.restartCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    h.session.restartIce();
    expect(h.connection.restartCalls).toBe(2);
  });
});

describe('dtls fingerprint check', () => {
  async function negotiated(hashed = REMOTE_FP) {
    const h = build('caller', {}, hashed);
    h.session.start();
    await settle();
    await h.session.receiveSignal('answer', remoteDescription('answer'));
    return h;
  }

  it('defers the check when ICE connects before the remote description is applied', async () => {
    const h = build('caller');
    h.session.start();
    await settle();

    h.connection.setIce('connected');
    h.connection.setDtls('connected');
    await settle();
    expect(h.fatals).toEqual([]);

    await h.session.receiveSignal('answer', remoteDescription('answer'));
    await settle();
    expect(h.fatals).toEqual([]);
  });

  it('waits for the dtls transport to connect, then accepts a matching certificate', async () => {
    const h = await negotiated();
    h.connection.setIce('connected');
    await settle();
    expect(h.fatals).toEqual([]);

    h.connection.setDtls('connected');
    await settle();

    expect(h.fatals).toEqual([]);
    expect(h.statuses).toEqual(['connected']);
  });

  it('verifies once the answer arrives after dtls already connected', async () => {
    const h = build('caller', {}, 'DD:DD:DD');
    h.session.start();
    await settle();
    h.connection.setIce('connected');
    h.connection.setDtls('connected');
    await settle();
    expect(h.fatals).toEqual([]);

    await h.session.receiveSignal('answer', remoteDescription('answer'));
    await settle();

    expect(h.fatals).toEqual(['fingerprint-mismatch']);
  });

  it('ends the call when the certificate does not match the signaled fingerprint', async () => {
    const h = await negotiated('DD:DD:DD');
    h.connection.setIce('connected');
    h.connection.setDtls('connected');
    await settle();

    expect(h.fatals).toEqual(['fingerprint-mismatch']);
  });

  it('treats a connected dtls transport without certificates as a failure', async () => {
    const h = await negotiated();
    h.connection.remoteCertificates = [];
    h.connection.setIce('connected');
    h.connection.setDtls('connected');
    await settle();

    expect(h.fatals).toEqual(['fingerprint-mismatch']);
  });

  it('falls back to the authenticated remote description fingerprints when the browser cannot expose certificates', async () => {
    const h = await negotiated();
    (h.connection.transport as { getRemoteCertificates?: unknown }).getRemoteCertificates = undefined;
    h.connection.setIce('connected');
    h.connection.setDtls('connected');
    await settle();

    expect(h.fatals).toEqual([]);
    expect(h.statuses).toEqual(['connected']);
  });

  it('still fails closed without certificate support when the remote description does not carry the signaled fingerprint', async () => {
    const h = await negotiated();
    (h.connection.transport as { getRemoteCertificates?: unknown }).getRemoteCertificates = undefined;
    h.connection.remoteDescription = { type: 'answer', sdp: ['v=0', 'a=fingerprint:sha-256 EE:EE:EE', ''].join(String.fromCharCode(13, 10)) };
    h.connection.setIce('connected');
    h.connection.setDtls('connected');
    await settle();

    expect(h.fatals).toEqual(['fingerprint-mismatch']);
  });

  it('rejects a remote description that carries an extra fingerprint nobody authenticated', async () => {
    const h = await negotiated();
    (h.connection.transport as { getRemoteCertificates?: unknown }).getRemoteCertificates = undefined;
    h.connection.remoteDescription = { type: 'answer', sdp: ['v=0', 'a=fingerprint:sha-256 ' + REMOTE_FP, 'a=fingerprint:sha-256 EE:EE:EE', ''].join(String.fromCharCode(13, 10)) };
    h.connection.setIce('connected');
    h.connection.setDtls('connected');
    await settle();

    expect(h.fatals).toEqual(['fingerprint-mismatch']);
  });

  it('also verifies when the connection state becomes connected', async () => {
    const h = await negotiated('DD:DD:DD');
    h.connection.transport.state = 'connected';
    h.connection.connectionState = 'connected';
    h.connection.onconnectionstatechange?.();
    await settle();

    expect(h.fatals).toEqual(['fingerprint-mismatch']);
  });
});

describe('dtls fail closed', () => {
  async function negotiated(hashed = REMOTE_FP) {
    const h = build('caller', {}, hashed);
    h.session.start();
    await settle();
    await h.session.receiveSignal('answer', remoteDescription('answer'));
    return h;
  }

  it('fails when no signaled fingerprints are known once the remote description exists', async () => {
    const h = await negotiated();
    (h.session as unknown as { remoteFingerprints: string[] }).remoteFingerprints = [];

    h.connection.setIce('connected');
    await settle();

    expect(h.fatals).toEqual(['fingerprint-mismatch']);
  });

  it('waits for the dtls transport instead of ending the call when it cannot be located yet', async () => {
    const h = await negotiated();
    h.connection.hasTransport = false;

    h.connection.setIce('connected');
    await settle();
    await vi.advanceTimersByTimeAsync(DTLS_VERIFY_TIMEOUT_MS);
    expect(h.fatals).toEqual([]);
    expect(h.statuses).toEqual([]);

    h.connection.hasTransport = true;
    h.connection.setDtls('connected');
    await vi.advanceTimersByTimeAsync(DTLS_VERIFY_TIMEOUT_MS);
    expect(h.fatals).toEqual([]);
    expect(h.statuses).toContain('connected');
  });

  it('keeps waiting instead of reporting a false security failure when the dtls handshake is slow', async () => {
    const h = await negotiated();
    h.connection.ontrack?.({ streams: [{ id: 'remote' } as unknown as MediaStream], track: {} });
    h.connection.setIce('connected');
    await vi.advanceTimersByTimeAsync(DTLS_VERIFY_TIMEOUT_MS * 3);

    expect(h.fatals).toEqual([]);
    expect(h.streams).toEqual([]);

    h.connection.setDtls('connected');
    await settle();
    expect(h.fatals).toEqual([]);
    expect(h.statuses).toContain('connected');
  });

  it('clears the watchdog after a successful verification and on close', async () => {
    const h = await negotiated();
    h.connection.setIce('connected');
    h.connection.setDtls('connected');
    await settle();
    await vi.advanceTimersByTimeAsync(DTLS_VERIFY_TIMEOUT_MS * 2);
    expect(h.fatals).toEqual([]);

    const other = await negotiated();
    other.connection.setIce('connected');
    other.session.close();
    await vi.advanceTimersByTimeAsync(DTLS_VERIFY_TIMEOUT_MS * 2);
    expect(other.fatals).toEqual([]);
  });

  it('holds remote media back until the certificate is verified, then delivers it once', async () => {
    const h = await negotiated();
    const stream = { id: 'remote' } as unknown as MediaStream;

    h.connection.ontrack?.({ streams: [stream], track: {} });
    h.connection.setIce('connected');
    await settle();
    expect(h.streams).toEqual([]);

    h.connection.setDtls('connected');
    await settle();
    expect(h.streams).toEqual([stream]);

    h.connection.ontrack?.({ streams: [stream], track: {} });
    expect(h.streams).toEqual([stream, stream]);
  });

  it('never delivers remote media when verification fails', async () => {
    const h = await negotiated('DD:DD:DD');
    h.connection.ontrack?.({ streams: [{ id: 'remote' } as unknown as MediaStream], track: {} });

    h.connection.setIce('connected');
    h.connection.setDtls('connected');
    await settle();

    expect(h.fatals).toEqual(['fingerprint-mismatch']);
    expect(h.streams).toEqual([]);
  });
});

describe('privacy before verification', () => {
  it('sends no local media and reports no connection until the certificate is verified', async () => {
    const h = build('caller');
    h.session.start();
    await settle();
    await h.session.receiveSignal('answer', remoteDescription('answer'));

    h.connection.setIce('connected');
    await settle();
    expect(h.statuses).toEqual([]);
    expect(h.connection.transceivers.every((transceiver) => transceiver.sender.track === null)).toBe(true);

    h.connection.setDtls('connected');
    await settle();

    expect(h.statuses).toEqual(['connected']);
    expect(h.connection.transceivers.map((transceiver) => transceiver.sender.track !== null)).toEqual([true, true, false, false]);
  });

  it('never attaches local media when verification fails', async () => {
    const h = build('caller', {}, 'DD:DD:DD');
    h.session.start();
    await settle();
    await h.session.receiveSignal('answer', remoteDescription('answer'));
    h.connection.setIce('connected');
    h.connection.setDtls('connected');
    await settle();

    expect(h.statuses).toEqual([]);
    expect(h.connection.transceivers.every((transceiver) => transceiver.sender.track === null)).toBe(true);
  });

  it('keeps every remote stream received before verification and delivers them all', async () => {
    const h = build('caller');
    h.session.start();
    await settle();
    const first = { id: 'one' } as unknown as MediaStream;
    const second = { id: 'two' } as unknown as MediaStream;
    h.connection.ontrack?.({ streams: [first], track: {} });
    h.connection.ontrack?.({ streams: [second], track: {} });

    await verify(h);

    expect(h.streams).toEqual([first, second]);
  });
});

describe('local media attach', () => {
  it('retries a failed replaceTrack once and succeeds', async () => {
    const h = build('caller');
    h.session.start();
    await settle();
    h.connection.transceivers[0]!.sender.failReplaces = 1;

    await verify(h);

    expect(h.fatals).toEqual([]);
    expect(h.connection.transceivers[0]!.sender.track).not.toBeNull();
  });

  it('fails visibly when replaceTrack fails twice', async () => {
    const h = build('caller');
    h.session.start();
    await settle();
    h.connection.transceivers[0]!.sender.failReplaces = 2;

    await verify(h);

    expect(h.fatals).toEqual(['media-attach-failed']);
  });
});

describe('control channel', () => {
  it('delivers valid messages, ignores invalid ones and sends only when open', async () => {
    const h = build('caller');
    h.session.start();
    await settle();
    const channel = h.connection.channels[0]!;

    channel.onmessage?.({ data: '{"t":"hangup"}' });
    channel.onmessage?.({ data: '{"t":"screen","on":true}' });
    expect(h.controls).toEqual([]);
    await verify(h);
    expect(h.controls).toEqual([{ t: 'screen', on: true }]);
    h.controls.length = 0;
    channel.onmessage?.({ data: '{"t":"screen","on":true}' });
    expect(h.controls).toEqual([{ t: 'screen', on: true }]);
    h.controls.length = 0;
    channel.onmessage?.({ data: '{"t":"hangup"}' });
    channel.onmessage?.({ data: 'junk' });
    expect(h.controls).toEqual([{ t: 'hangup' }]);

    expect(h.session.sendControl({ t: 'mute', on: true })).toBe(true);
    expect(channel.sent[0]).toBe('{"t":"caps","screen":true}');
    expect(channel.sent.at(-1)).toBe('{"t":"mute","on":true}');
    channel.readyState = 'connecting';
    expect(h.session.sendControl({ t: 'hangup' })).toBe(false);
  });

  it('sends hangup but no mute or camera state before verification', async () => {
    const h = build('caller');
    h.session.start();
    await settle();
    const channel = h.connection.channels[0]!;

    expect(h.session.sendControl({ t: 'mute', on: true })).toBe(false);
    expect(h.session.sendControl({ t: 'camera', on: true })).toBe(false);
    expect(h.session.sendControl({ t: 'screen', on: true })).toBe(false);
    expect(h.session.sendControl({ t: 'hangup' })).toBe(true);
    expect(channel.sent).toEqual(['{"t":"hangup"}']);
  });

  it('mutes the local audio and tells the peer', async () => {
    const stream = localStream(['audio', 'video']);
    const h = build('caller', { localStream: stream });
    h.session.start();
    await settle();
    await verify(h);

    h.session.setMuted(true);

    expect(stream.getAudioTracks()[0]?.enabled).toBe(false);
    expect(h.connection.channels[0]?.sent.at(-1)).toBe('{"t":"mute","on":true}');
  });
});

describe('bitrate caps and degrade', () => {
  async function connected(options: Partial<PeerSessionOptions> = {}) {
    const h = build('caller', options);
    h.session.start();
    await settle();
    await verify(h);
    return h;
  }

  function bitrate(h: Harness, kind: string): unknown {
    return h.connection.transceivers.find((transceiver) => transceiver.receiver.track.kind === kind)?.sender.parameters.encodings[0]?.maxBitrate;
  }

  it('fits the camera into the measured uplink and gives the quality back when the link recovers', async () => {
    const h = await connected();
    const uplink = (bps: number) =>
      h.connection.stats.set('pair', { type: 'candidate-pair', nominated: true, state: 'succeeded', localCandidateId: 'local', availableOutgoingBitrate: bps });

    uplink(500_000);
    await h.session.refreshBandwidth();
    expect(bitrate(h, 'video')).toBe(Math.floor(500_000 * 0.75) - AUDIO_MAX_BITRATE);

    uplink(520_000);
    await h.session.refreshBandwidth();
    expect(bitrate(h, 'video')).toBe(Math.floor(500_000 * 0.75) - AUDIO_MAX_BITRATE);

    uplink(4_000_000);
    await h.session.refreshBandwidth();
    expect(bitrate(h, 'video')).toBe(VIDEO_MAX_BITRATE);
  });

  it('never squeezes the camera below a usable floor on a very slow uplink', async () => {
    const h = await connected();
    h.connection.stats.set('pair', { type: 'candidate-pair', nominated: true, state: 'succeeded', localCandidateId: 'local', availableOutgoingBitrate: 60_000 });
    await h.session.refreshBandwidth();

    expect(bitrate(h, 'video')).toBe(VIDEO_MIN_ADAPTIVE_BITRATE);
  });

  it('caps audio at 32 kbps and video at 1.5 Mbps', async () => {
    const h = await connected();

    expect(bitrate(h, 'audio')).toBe(AUDIO_MAX_BITRATE);
    expect(bitrate(h, 'video')).toBe(VIDEO_MAX_BITRATE);
  });

  it('lowers the video cap and halves the resolution for video-360', async () => {
    const h = await connected({ degrade: 'video-360' });

    expect(bitrate(h, 'video')).toBe(VIDEO_DEGRADED_MAX_BITRATE);
    expect(h.connection.transceivers[1]?.sender.parameters.encodings[0]?.scaleResolutionDownBy).toBe(2);
    expect(h.degrades).toContain('video-360');
  });

  it('drops video for audio-only-relay when the call is relayed', async () => {
    const h = build('caller', { degrade: 'audio-only-relay' });
    relayed(h.connection);
    h.session.start();
    await settle();
    await verify(h);

    expect(h.connection.transceivers[1]?.sender.track).toBeNull();
    expect(h.degrades).toContain('audio-only-relay');
  });

  it('clears the degrade once the call is no longer relayed so screen sharing comes back', async () => {
    const h = build('caller', { degrade: 'audio-only-relay' });
    relayed(h.connection);
    h.session.start();
    await settle();
    await verify(h);
    expect(h.degrades.at(-1)).toBe('audio-only-relay');

    h.connection.stats.clear();
    h.connection.setIce('completed');
    await settle();

    expect(h.degrades.at(-1)).toBeNull();
  });

  it('reports that the camera was not sent while audio-only-relay applies on a relayed path', async () => {
    const h = build('caller', { degrade: 'audio-only-relay' });
    relayed(h.connection);
    h.session.start();
    await settle();
    await verify(h);

    expect(await h.session.setVideoTrack({ kind: 'video' } as unknown as MediaStreamTrack)).toBe(false);
    expect(await h.session.setVideoTrack(null)).toBe(true);
  });

  it('keeps video for audio-only-relay when the path is direct', async () => {
    const h = await connected({ degrade: 'audio-only-relay' });

    expect(h.connection.transceivers[1]?.sender.track).not.toBeNull();
  });

  it('replaces the video track without renegotiating', async () => {
    const h = await connected({ localStream: localStream(['audio']) });
    const offers = h.signals.filter((signal) => signal.type === 'offer').length;

    await h.session.setVideoTrack({ kind: 'video' } as unknown as MediaStreamTrack);

    expect(h.connection.transceivers[1]?.sender.track).not.toBeNull();
    expect(h.signals.filter((signal) => signal.type === 'offer')).toHaveLength(offers);
  });
});

describe('credential refresh', () => {
  it('refreshes ice servers every 40 minutes with setConfiguration and keeps refreshing', async () => {
    const fresh = [{ urls: 'turn:fresh.example:3478', username: 'n', credential: 'k' }];
    const refresh = vi.fn().mockResolvedValue({ iceServers: fresh });
    const h = build('caller', { refreshIceServers: refresh });
    h.session.start();
    await settle();

    await vi.advanceTimersByTimeAsync(CREDENTIAL_REFRESH_MS - 1);
    expect(refresh).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(h.connection.configuration.iceServers).toEqual(fresh);
    expect(h.connection.configuration.bundlePolicy).toBe('max-bundle');

    await vi.advanceTimersByTimeAsync(CREDENTIAL_REFRESH_MS);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('stops refreshing for good when the call closes while a refresh is in flight', async () => {
    let release: (value: null) => void = () => undefined;
    const refresh = vi.fn(() => new Promise<null>((resolve) => (release = resolve)));
    const h = build('caller', { refreshIceServers: refresh });
    h.session.start();
    await settle();
    await vi.advanceTimersByTimeAsync(CREDENTIAL_REFRESH_MS);
    expect(refresh).toHaveBeenCalledTimes(1);

    h.session.close();
    release(null);
    await settle();
    await vi.advanceTimersByTimeAsync(CREDENTIAL_REFRESH_MS * 3);

    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('refreshes six times over a four hour call without restarting ice', async () => {
    const fresh = [{ urls: 'turn:fresh.example:3478', username: 'n', credential: 'k' }];
    const refresh = vi.fn().mockResolvedValue({ iceServers: fresh });
    const h = build('caller', { refreshIceServers: refresh });
    h.session.start();
    await settle();
    h.connection.setIce('connected');
    const restarts = h.connection.restartCalls;

    await vi.advanceTimersByTimeAsync(4 * 60 * 60 * 1000);

    expect(CREDENTIAL_REFRESH_MS).toBe(40 * 60 * 1000);
    expect(refresh).toHaveBeenCalledTimes(6);
    expect(h.connection.restartCalls).toBe(restarts);
  });

  it('moves a relayed call onto each new credential with one ice restart, so the allocation never outlives its credential', async () => {
    const fresh = (credential: string) => ({ iceServers: [{ urls: 'turn:fresh.example:3478', username: 'n', credential }] });
    const refresh = vi.fn().mockResolvedValueOnce(fresh('k1')).mockResolvedValueOnce(fresh('k2'));
    const h = build('caller', { refreshIceServers: refresh, canProbeDirect: () => false });
    relayed(h.connection);
    h.session.start();
    await settle();
    h.connection.setIce('connected');
    const restarts = h.connection.restartCalls;

    await vi.advanceTimersByTimeAsync(CREDENTIAL_REFRESH_MS);
    await settle();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(h.connection.restartCalls).toBe(restarts + 1);
    expect(h.signals.filter((signal) => signal.type === 'ice-restart')).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(CREDENTIAL_REFRESH_MS);
    await settle();
    expect(h.connection.restartCalls).toBe(restarts + 2);
  });

  it('keeps a relayed call on its route when the refresh returns the credential it already uses', async () => {
    const refresh = vi.fn().mockResolvedValue({ iceServers: TURN_SERVERS });
    const h = build('caller', { refreshIceServers: refresh, canProbeDirect: () => false });
    relayed(h.connection);
    h.session.start();
    await settle();
    h.connection.setIce('connected');
    const restarts = h.connection.restartCalls;

    await vi.advanceTimersByTimeAsync(CREDENTIAL_REFRESH_MS * 2);
    await settle();

    expect(refresh).toHaveBeenCalledTimes(2);
    expect(h.connection.restartCalls).toBe(restarts);
  });

  it('does not restart a relayed call when the refresh brings nothing', async () => {
    const refresh = vi.fn().mockResolvedValue(null);
    const h = build('caller', { refreshIceServers: refresh, canProbeDirect: () => false });
    relayed(h.connection);
    h.session.start();
    await settle();
    h.connection.setIce('connected');
    const restarts = h.connection.restartCalls;

    await vi.advanceTimersByTimeAsync(CREDENTIAL_REFRESH_MS);
    await settle();

    expect(h.connection.restartCalls).toBe(restarts);
  });

  it('keeps refreshing after the server refuses one', async () => {
    const fresh = [{ urls: 'turn:fresh.example:3478', username: 'n', credential: 'k' }];
    const refresh = vi.fn().mockResolvedValueOnce(null).mockResolvedValue({ iceServers: fresh });
    const h = build('caller', { refreshIceServers: refresh });
    h.session.start();
    await settle();

    await vi.advanceTimersByTimeAsync(CREDENTIAL_REFRESH_MS * 2);

    expect(refresh).toHaveBeenCalledTimes(2);
    expect(h.connection.configuration.iceServers).toEqual(fresh);
  });

  it('does not ask for relay credentials again while the server dropped them for a direct route', async () => {
    const refresh = vi.fn().mockResolvedValue({ iceServers: [{ urls: 'turn:fresh.example:3478', username: 'n', credential: 'k' }] });
    const h = build('caller', { refreshIceServers: refresh });
    h.session.start();
    await settle();
    h.connection.setIce('connected');
    h.session.dropRelayCredentials();

    await vi.advanceTimersByTimeAsync(CREDENTIAL_REFRESH_MS * 3);

    expect(refresh).not.toHaveBeenCalled();
  });

  it('restarts at once and again after fetching fresh relay credentials once they were dropped', async () => {
    const fresh = [{ urls: 'stun:stun.example:3478' }, { urls: 'turn:fresh.example:3478', username: 'n2', credential: 'k2' }];
    const refresh = vi.fn().mockResolvedValue({ iceServers: fresh });
    const h = build('caller', { refreshIceServers: refresh });
    h.session.start();
    await settle();
    await verify(h);
    h.session.dropRelayCredentials();
    h.connection.setIce('failed');

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(h.connection.restartCalls).toBe(1);
    await settle();
    expect(h.connection.configuration.iceServers).toEqual(fresh);
    expect(h.connection.restartCalls).toBe(2);

    h.connection.setIce('connected');
    await settle();
    h.connection.setIce('failed');
    expect(h.connection.restartCalls).toBe(3);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('starts one relay refresh for several recoveries and restarts once after it', async () => {
    let release: (value: IceRefresh) => void = () => undefined;
    const fresh = [{ urls: 'turn:fresh.example:3478', username: 'n6', credential: 'k6' }];
    const refresh = vi.fn(() => new Promise<IceRefresh>((resolve) => (release = resolve)));
    const h = build('caller', { refreshIceServers: refresh });
    h.session.start();
    await settle();
    await verify(h);
    h.session.dropRelayCredentials();

    h.connection.setIce('failed');
    await vi.advanceTimersByTimeAsync(retryDelay(1));
    expect(h.connection.restartCalls).toBe(2);
    expect(refresh).toHaveBeenCalledTimes(1);

    release({ iceServers: fresh });
    await settle();

    expect(h.connection.restartCalls).toBe(3);
    expect(h.connection.configuration.iceServers).toEqual(fresh);
  });

  it('skips the second restart when the route recovered while the credentials were fetched', async () => {
    let release: (value: IceRefresh) => void = () => undefined;
    const refresh = vi.fn(() => new Promise<IceRefresh>((resolve) => (release = resolve)));
    const h = build('caller', { refreshIceServers: refresh });
    h.session.start();
    await settle();
    await verify(h);
    h.session.dropRelayCredentials();

    h.connection.setIce('failed');
    h.connection.setIce('connected');
    release({ iceServers: TURN_SERVERS });
    await settle();

    expect(h.connection.restartCalls).toBe(1);
  });

  it('treats relay credentials past their expiry like dropped ones', async () => {
    const fresh = [{ urls: 'turn:fresh.example:3478', username: 'n4', credential: 'k4' }];
    const refresh = vi.fn().mockResolvedValue({ iceServers: fresh, expiresAt: Date.now() + CREDENTIAL_REFRESH_MS * 2 });
    const h = build('caller', { refreshIceServers: refresh, iceExpiresAt: Date.now() + 5_000 });
    h.session.start();
    await settle();
    await verify(h);

    h.connection.setIce('failed');
    expect(refresh).not.toHaveBeenCalled();
    h.connection.setIce('connected');
    await settle();
    await vi.advanceTimersByTimeAsync(5_000);
    h.connection.setIce('failed');
    expect(refresh).toHaveBeenCalledTimes(1);
    await settle();
    expect(h.connection.configuration.iceServers).toEqual(fresh);

    h.connection.setIce('connected');
    await settle();
    h.connection.setIce('failed');
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('asks for relay credentials again on the next recovery attempt when fetching them after a drop failed', async () => {
    const fresh = [{ urls: 'stun:stun.example:3478' }, { urls: 'turn:fresh.example:3478', username: 'n3', credential: 'k3' }];
    const refresh = vi.fn().mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('network')).mockResolvedValue({ iceServers: fresh });
    const h = build('caller', { refreshIceServers: refresh });
    h.session.start();
    await settle();
    await verify(h);
    h.session.dropRelayCredentials();
    h.connection.setIce('failed');

    await vi.advanceTimersByTimeAsync(120_000);

    expect(refresh).toHaveBeenCalledTimes(3);
    expect(h.connection.configuration.iceServers).toEqual(fresh);
  });

  it('restarts once without waiting when the relay credentials cannot be refreshed', async () => {
    const h = build('caller');
    h.session.start();
    await settle();
    await verify(h);
    h.session.dropRelayCredentials();

    h.connection.setIce('failed');
    await settle();

    expect(h.connection.restartCalls).toBe(1);
  });

  it('survives a failed refresh', async () => {
    const refresh = vi.fn().mockRejectedValue(new Error('network'));
    const h = build('caller', { refreshIceServers: refresh });
    h.session.start();

    await vi.advanceTimersByTimeAsync(CREDENTIAL_REFRESH_MS * 2);

    expect(refresh).toHaveBeenCalledTimes(2);
  });
});

describe('close', () => {
  it('stops timers, closes the connection and ignores later signals', async () => {
    const h = build('caller', { refreshIceServers: vi.fn() });
    h.session.start();
    await settle();

    h.session.close();
    await vi.advanceTimersByTimeAsync(CREDENTIAL_REFRESH_MS * 2);
    await h.session.receiveSignal('answer', remoteDescription('answer'));
    h.connection.onicecandidate?.({ candidate: { candidate: RELAY } });

    expect(h.connection.closed).toBe(true);
    expect(h.connection.restartCalls).toBe(0);
    expect(h.connection.remoteDescription).toBeNull();
    expect(h.signals.filter((signal) => signal.type === 'candidate')).toHaveLength(0);
  });
});

const AUDIO_CODECS = [
  { mimeType: 'audio/opus', clockRate: 48000, channels: 2, sdpFmtpLine: 'minptime=10;useinbandfec=1' },
  { mimeType: 'audio/red', clockRate: 48000, channels: 2 },
  { mimeType: 'audio/G722', clockRate: 8000 },
  { mimeType: 'audio/PCMU', clockRate: 8000 },
];

const VIDEO_CODECS = [
  { mimeType: 'video/VP8', clockRate: 90000 },
  { mimeType: 'video/rtx', clockRate: 90000 },
  { mimeType: 'video/VP9', clockRate: 90000, sdpFmtpLine: 'profile-id=0' },
  { mimeType: 'video/VP9', clockRate: 90000, sdpFmtpLine: 'profile-id=2' },
  { mimeType: 'video/H264', clockRate: 90000, sdpFmtpLine: 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f' },
  { mimeType: 'video/H264', clockRate: 90000, sdpFmtpLine: 'level-asymmetry-allowed=1;packetization-mode=0;profile-level-id=42e01f' },
  { mimeType: 'video/H264', clockRate: 90000, sdpFmtpLine: 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640034' },
  { mimeType: 'video/AV1', clockRate: 90000 },
  { mimeType: 'video/H265', clockRate: 90000 },
  { mimeType: 'video/red', clockRate: 90000 },
  { mimeType: 'video/ulpfec', clockRate: 90000 },
];

function capabilities(kind: 'audio' | 'video'): RTCRtpCodec[] {
  return (kind === 'audio' ? AUDIO_CODECS : VIDEO_CODECS);
}

function track(kind: string) {
  return { kind, contentHint: '' } as unknown as MediaStreamTrack;
}

function recordingStream() {
  const tracks: unknown[] = [];
  return { id: '', tracks, addTrack: (added: unknown) => tracks.push(added) } as unknown as MediaStream & { tracks: unknown[] };
}

describe('codec preferences', () => {
  it('prefers opus red, then opus, then everything else', () => {
    expect(preferredAudioCodecs(capabilities('audio')).map((codec) => codec.mimeType)).toEqual(['audio/red', 'audio/opus', 'audio/G722', 'audio/PCMU']);
  });

  it('keeps opus first without red and changes nothing when opus is missing', () => {
    const withoutRed = capabilities('audio').filter((codec) => codec.mimeType !== 'audio/red');
    expect(preferredAudioCodecs(withoutRed).map((codec) => codec.mimeType)).toEqual(['audio/opus', 'audio/G722', 'audio/PCMU']);
    expect(preferredAudioCodecs(capabilities('audio').filter((codec) => codec.mimeType !== 'audio/opus'))).toEqual([]);
  });

  it('keeps only compact codecs for the screen so the offer stays inside the signal size limit', () => {
    expect(screenVideoCodecs(capabilities('video')).map((codec) => `${codec.mimeType} ${codec.sdpFmtpLine ?? ''}`.trim())).toEqual([
      'video/VP9 profile-id=0',
      'video/AV1',
      'video/VP8',
      'video/H264 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f',
      'video/rtx',
    ]);
    expect(screenVideoCodecs(capabilities('video').filter((codec) => !['video/VP8', 'video/VP9', 'video/H264'].includes(codec.mimeType)))).toEqual([]);
    expect(screenAudioCodecs(capabilities('audio')).map((codec) => codec.mimeType)).toEqual(['audio/opus']);
  });

  it('receives the screen only as vp8 on a phone and keeps the full order when vp8 is missing', () => {
    expect(screenVideoCodecs(capabilities('video'), true).map((codec) => codec.mimeType)).toEqual(['video/VP8', 'video/rtx']);
    const withoutVp8 = capabilities('video').filter((codec) => codec.mimeType !== 'video/VP8');
    expect(screenVideoCodecs(withoutVp8, true)).toEqual(screenVideoCodecs(withoutVp8));
  });

  it('keeps a compact camera subset in the browser order plus the repair codecs, so a resent offer stays small', () => {
    expect(cameraVideoCodecs(capabilities('video')).map((codec) => `${codec.mimeType} ${codec.sdpFmtpLine ?? ''}`.trim())).toEqual([
      'video/VP8',
      'video/VP9 profile-id=0',
      'video/H264 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f',
      'video/AV1',
      'video/rtx',
      'video/red',
      'video/ulpfec',
    ]);
    expect(cameraVideoCodecs(capabilities('video').filter((codec) => !['video/VP8', 'video/VP9', 'video/H264'].includes(codec.mimeType)))).toEqual([]);
  });

  it('applies the preferences on the caller transceivers before the offer', async () => {
    const h = build('caller', { deps: { codecCapabilities: capabilities } });
    h.session.start();
    await settle();

    const [audio, camera, screen, screenAudio] = h.connection.transceivers;
    expect(audio?.codecs?.map((codec) => codec.mimeType).slice(0, 2)).toEqual(['audio/red', 'audio/opus']);
    expect(camera?.codecs?.map((codec) => codec.mimeType)).toEqual(['video/VP8', 'video/VP9', 'video/H264', 'video/AV1', 'video/rtx', 'video/red', 'video/ulpfec']);
    expect(screen?.codecs?.map((codec) => codec.mimeType)).toEqual(['video/VP9', 'video/AV1', 'video/VP8', 'video/H264', 'video/rtx']);
    expect(screenAudio?.codecs?.map((codec) => codec.mimeType)).toEqual(['audio/opus']);
  });

  it('applies the preferences on the callee before answering', async () => {
    const h = build('callee', { deps: { codecCapabilities: capabilities } });
    h.session.start();
    h.connection.transceivers.push(new FakeTransceiver('audio', null), new FakeTransceiver('video', null), new FakeTransceiver('video', null), new FakeTransceiver('audio', null));
    for (const transceiver of h.connection.transceivers) {
      transceiver.direction = 'recvonly';
    }

    await h.session.receiveSignal('offer', remoteDescription('offer'));

    expect(h.connection.transceivers.every((transceiver) => transceiver.direction === 'sendrecv')).toBe(true);
    expect(h.connection.transceivers[0]?.codecs?.[0]?.mimeType).toBe('audio/red');
    expect(h.connection.transceivers[1]?.codecs?.[0]?.mimeType).toBe('video/VP8');
    expect(h.connection.transceivers[2]?.codecs?.map((codec) => codec.mimeType)).toEqual(['video/VP9', 'video/AV1', 'video/VP8', 'video/H264', 'video/rtx']);
    expect(h.signals.map((signal) => signal.type)).toEqual(['answer']);
  });

  it('keeps working when the browser has no codec capabilities', async () => {
    const h = build('caller', { deps: { codecCapabilities: () => [] } });
    h.session.start();
    await settle();

    expect(h.connection.transceivers.every((transceiver) => transceiver.codecs === null)).toBe(true);
    expect(h.signals[0]?.type).toBe('offer');
  });
});

describe('screen share transport', () => {
  async function verifiedCaller(options: Partial<PeerSessionOptions> = {}) {
    const h = build('caller', options);
    h.session.start();
    await settle();
    await verify(h);
    peerCaps(h);
    return h;
  }

  it('refuses to send the screen before the certificate is verified', async () => {
    const h = build('caller');
    h.session.start();
    await settle();
    await h.session.receiveSignal('answer', remoteDescription('answer'));
    h.connection.setIce('connected');
    await settle();

    expect(h.session.canShareScreen()).toBe(false);
    expect(await h.session.setScreenTracks(track('video'), track('audio'))).toBe(false);
    expect(h.connection.transceivers[2]?.sender.track).toBeNull();
    expect(h.connection.transceivers[3]?.sender.track).toBeNull();
    expect(h.connection.channels[0]?.sent).toEqual([]);
  });

  it('starts and stops sharing with replaceTrack on the screen transceivers without renegotiating', async () => {
    const h = await verifiedCaller();
    const offers = h.signals.filter((signal) => signal.type === 'offer').length;
    const video = track('video');
    const audio = track('audio');

    expect(h.session.canShareScreen()).toBe(true);
    expect(await h.session.setScreenTracks(video, audio)).toBe(true);

    expect(h.connection.transceivers[2]?.sender.track).toBe(video);
    expect(h.connection.transceivers[3]?.sender.track).toBe(audio);
    expect(video.contentHint).toBe('detail');
    expect(h.connection.transceivers[1]?.sender.track).toEqual({ kind: 'video', enabled: true });
    expect(h.connection.channels[0]?.sent.at(-1)).toBe('{"t":"screen","on":true}');

    expect(await h.session.setScreenTracks(null)).toBe(true);

    expect(h.connection.transceivers[2]?.sender.track).toBeNull();
    expect(h.connection.transceivers[3]?.sender.track).toBeNull();
    expect(h.connection.channels[0]?.sent.at(-1)).toBe('{"t":"screen","on":false}');
    expect(h.signals.filter((signal) => signal.type === 'offer')).toHaveLength(offers);
  });

  it('caps the screen at about 2.5 Mbps keeping resolution and lowers it for video-360', async () => {
    const h = await verifiedCaller();
    await h.session.setScreenTracks(track('video'));

    const screen = h.connection.transceivers[2]!.sender.parameters;
    expect(screen.encodings[0]?.maxBitrate).toBe(SCREEN_MAX_BITRATE);
    expect(screen.degradationPreference).toBe('maintain-resolution');
    expect(h.connection.transceivers[1]!.sender.parameters.degradationPreference).toBe('maintain-framerate');

    await h.session.applyDegrade('video-360');
    expect(h.connection.transceivers[2]!.sender.parameters.encodings[0]?.maxBitrate).toBe(SCREEN_DEGRADED_MAX_BITRATE);
  });

  it('marks the voice sender as high priority and keeps the 32 kbps cap', async () => {
    const h = await verifiedCaller();

    expect(h.connection.transceivers[0]!.sender.parameters.encodings[0]).toMatchObject({ maxBitrate: AUDIO_MAX_BITRATE, priority: 'high', networkPriority: 'high' });
  });

  it('still applies the bitrate caps when the browser rejects priority or degradation preference', async () => {
    const h = build('caller');
    h.session.start();
    await settle();
    for (const transceiver of h.connection.transceivers) {
      transceiver.sender.rejectExtended = true;
    }
    await verify(h);

    expect(h.connection.transceivers[0]!.sender.parameters.encodings[0]?.maxBitrate).toBe(AUDIO_MAX_BITRATE);
    expect(h.connection.transceivers[0]!.sender.parameters.encodings[0]).not.toHaveProperty('priority');
    expect(h.connection.transceivers[1]!.sender.parameters.encodings[0]?.maxBitrate).toBe(VIDEO_MAX_BITRATE);
  });

  it('stops an active share and refuses new ones when audio-only-relay applies on a relayed path', async () => {
    const h = build('caller');
    h.session.start();
    await settle();
    await verify(h);
    peerCaps(h);
    await h.session.setScreenTracks(track('video'), track('audio'));
    relayed(h.connection);

    await h.session.applyDegrade('audio-only-relay');

    expect(h.connection.transceivers[2]?.sender.track).toBeNull();
    expect(h.connection.transceivers[3]?.sender.track).toBeNull();
    expect(h.connection.channels[0]?.sent).toContain('{"t":"screen","on":false}');
    expect(h.degrades).toContain('audio-only-relay');
    expect(await h.session.setScreenTracks(track('video'))).toBe(false);
    expect(h.connection.transceivers[2]?.sender.track).toBeNull();
  });

  it('cannot share when the other side offered only audio and camera', async () => {
    const h = build('callee');
    h.session.start();
    h.connection.transceivers.push(new FakeTransceiver('audio', null), new FakeTransceiver('video', null));
    await h.session.receiveSignal('offer', remoteDescription('offer'));
    h.connection.setIce('connected');
    h.connection.setDtls('connected');
    await settle();

    expect(h.session.canShareScreen()).toBe(false);
    expect(await h.session.setScreenTracks(track('video'))).toBe(false);
  });

  it('lowers the camera while the network is unstable and restores it afterwards', async () => {
    const h = await verifiedCaller();

    await h.session.setNetworkUnstable(true);
    expect(h.connection.transceivers[1]!.sender.parameters.encodings[0]).toMatchObject({ maxBitrate: VIDEO_UNSTABLE_MAX_BITRATE, scaleResolutionDownBy: 2 });

    await h.session.setNetworkUnstable(false);
    expect(h.connection.transceivers[1]!.sender.parameters.encodings[0]).toMatchObject({ maxBitrate: VIDEO_MAX_BITRATE, scaleResolutionDownBy: 1 });
  });

  it('lets the camera trade frame rate for resolution while the network is unstable and keeps the frame rate afterwards', async () => {
    const h = await verifiedCaller();
    const camera = () => h.connection.transceivers[1]!.sender.parameters.degradationPreference;
    expect(camera()).toBe('maintain-framerate');

    await h.session.setNetworkUnstable(true);
    expect(camera()).toBe('balanced');

    await h.session.setNetworkUnstable(false);
    expect(camera()).toBe('maintain-framerate');
  });

  it('buffers the incoming voice longer while the network is unstable and restores the browser default at least 30 seconds later', async () => {
    const h = await verifiedCaller();
    const voice = h.connection.transceivers[0]!.receiver;
    const screenAudio = h.connection.transceivers[3]!.receiver;

    await h.session.setNetworkUnstable(true);
    expect(voice.jitterBufferTarget).toBe(AUDIO_UNSTABLE_JITTER_TARGET_MS);
    expect(screenAudio.jitterBufferTarget).toBeNull();

    await vi.advanceTimersByTimeAsync(10_000);
    await h.session.setNetworkUnstable(false);
    expect(voice.jitterBufferTarget).toBe(AUDIO_UNSTABLE_JITTER_TARGET_MS);
    await vi.advanceTimersByTimeAsync(AUDIO_UNSTABLE_HOLD_MS - 10_000 - 1);
    expect(voice.jitterBufferTarget).toBe(AUDIO_UNSTABLE_JITTER_TARGET_MS);
    await vi.advanceTimersByTimeAsync(1);
    expect(voice.jitterBufferTarget).toBeNull();

    await vi.advanceTimersByTimeAsync(AUDIO_UNSTABLE_HOLD_MS);
    await h.session.setNetworkUnstable(true);
    await h.session.setNetworkUnstable(false);
    await vi.advanceTimersByTimeAsync(AUDIO_UNSTABLE_HOLD_MS - 1);
    await h.session.setNetworkUnstable(true);
    await vi.advanceTimersByTimeAsync(AUDIO_UNSTABLE_HOLD_MS);
    expect(voice.jitterBufferTarget).toBe(AUDIO_UNSTABLE_JITTER_TARGET_MS);
  });

  it('restores the browser voice buffer at once when the network calmed after the hold', async () => {
    const h = await verifiedCaller();
    const voice = h.connection.transceivers[0]!.receiver;

    await h.session.setNetworkUnstable(true);
    await vi.advanceTimersByTimeAsync(AUDIO_UNSTABLE_HOLD_MS);
    await h.session.setNetworkUnstable(false);

    expect(voice.jitterBufferTarget).toBeNull();
  });

  it('leaves the voice receiver alone where the browser has no jitter buffer target', async () => {
    const h = await verifiedCaller();
    const voice = h.connection.transceivers[0]!.receiver;
    delete voice.jitterBufferTarget;

    await h.session.setNetworkUnstable(true);

    expect(voice).not.toHaveProperty('jitterBufferTarget');
  });

  it('routes the remote screen tracks to their own stream and holds them until verification', async () => {
    const screenStream = recordingStream();
    const cameraStream = recordingStream();
    const screens: MediaStream[] = [];
    const created = [cameraStream, screenStream];
    const h = build('caller', {
      onRemoteScreen: (stream) => screens.push(stream),
      deps: { createStream: () => created.shift() as MediaStream },
    });
    h.session.start();
    await settle();
    await h.session.receiveSignal('answer', remoteDescription('answer'));
    const [audio, camera, screen, screenAudio] = h.connection.transceivers;
    h.connection.ontrack?.({ streams: [], track: audio!.receiver.track, transceiver: audio });
    h.connection.ontrack?.({ streams: [], track: camera!.receiver.track, transceiver: camera });
    h.connection.ontrack?.({ streams: [], track: screen!.receiver.track, transceiver: screen });
    h.connection.ontrack?.({ streams: [], track: screenAudio!.receiver.track, transceiver: screenAudio });
    h.connection.setIce('connected');
    await settle();

    expect(screens).toEqual([]);
    expect(h.streams).toEqual([]);

    h.connection.setDtls('connected');
    await settle();

    expect(h.streams).toEqual([cameraStream]);
    expect(cameraStream.tracks).toEqual([audio!.receiver.track, camera!.receiver.track]);
    expect(screens).toEqual([screenStream]);
    expect(screenStream.tracks).toEqual([screen!.receiver.track, screenAudio!.receiver.track]);
  });

  it('never exposes the remote screen when verification fails', async () => {
    const screens: MediaStream[] = [];
    const h = build('caller', { onRemoteScreen: (stream) => screens.push(stream) }, 'DD:DD:DD');
    h.session.start();
    await settle();
    await h.session.receiveSignal('answer', remoteDescription('answer'));
    const screen = h.connection.transceivers[2]!;
    h.connection.ontrack?.({ streams: [], track: screen.receiver.track, transceiver: screen });
    h.connection.setIce('connected');
    h.connection.setDtls('connected');
    await settle();

    expect(h.fatals).toEqual(['fingerprint-mismatch']);
    expect(screens).toEqual([]);
  });

  it('builds sender parameters with and without the optional fields', () => {
    const base = { transactionId: 't', encodings: [{ active: true }], codecs: [], headerExtensions: [], rtcp: {} } as unknown as RTCRtpSendParameters;
    expect(senderParameters(base, { maxBitrate: 1, priority: 'high', degradationPreference: 'maintain-resolution' }, true)).toMatchObject({
      degradationPreference: 'maintain-resolution',
      encodings: [{ active: true, maxBitrate: 1, priority: 'high', networkPriority: 'high' }],
    });
    const plain = senderParameters(base, { maxBitrate: 1, priority: 'high', degradationPreference: 'maintain-resolution' }, false);
    expect(plain).not.toHaveProperty('degradationPreference');
    expect(plain.encodings[0]).toEqual({ active: true, maxBitrate: 1 });
    expect(base.encodings[0]).toEqual({ active: true });
  });
});

describe('screen share capabilities', () => {
  async function verifiedWithoutCaps() {
    const h = build('caller');
    h.session.start();
    await settle();
    await verify(h);
    return h;
  }

  it('announces its own screen capability and media state only after verification', async () => {
    const stream = localStream(['audio', 'video']);
    const h = build('caller', { localStream: stream });
    h.session.start();
    await settle();
    expect(h.connection.channels[0]?.sent).toEqual([]);

    await verify(h);
    await settle();

    const sent = h.connection.channels[0]?.sent ?? [];
    expect(sent[0]).toBe('{"t":"caps","screen":true}');
    expect(sent.at(-2)).toBe('{"t":"camera","on":true}');
    expect(sent.at(-1)).toBe('{"t":"mute","on":false}');
  });

  it('announces the camera as off when the call has no camera track', async () => {
    const h = build('caller', { localStream: localStream(['audio']) });
    h.session.start();
    await settle();
    await verify(h);
    await settle();

    expect(h.connection.channels[0]?.sent.at(-2)).toBe('{"t":"camera","on":false}');
  });

  it('re-sends the current camera state when the control channel reopens', async () => {
    const stream = localStream(['audio', 'video']);
    const h = build('caller', { localStream: stream });
    h.session.start();
    await settle();
    await verify(h);
    await settle();
    const channel = h.connection.channels[0] as unknown as { onopen?: () => void; sent: string[] };
    channel.sent.length = 0;

    channel.onopen?.();

    expect(channel.sent).toEqual(['{"t":"caps","screen":true}', '{"t":"camera","on":true}', '{"t":"mute","on":false}']);
  });

  it('announces again when the control channel opens after verification', async () => {
    const h = await verifiedWithoutCaps();
    const channel = h.connection.channels[0] as unknown as { onopen?: () => void; sent: string[] };
    channel.onopen?.();
    expect(channel.sent.filter((message) => message.includes('caps'))).toHaveLength(2);
  });

  it('never attaches screen tracks toward a peer that has not announced screen support', async () => {
    const h = await verifiedWithoutCaps();

    expect(h.session.canShareScreen()).toBe(false);
    expect(await h.session.setScreenTracks(track('video'), track('audio'))).toBe(false);
    expect(h.connection.transceivers[2]?.sender.track).toBeNull();
    expect(h.connection.transceivers[3]?.sender.track).toBeNull();

    peerCaps(h, false);
    expect(h.session.canShareScreen()).toBe(false);

    peerCaps(h);
    expect(h.session.canShareScreen()).toBe(true);
    expect(h.controls).toContainEqual({ t: 'caps', screen: true });
    expect(await h.session.setScreenTracks(track('video'))).toBe(true);
  });

  it('holds capability messages received before verification and applies them once verified', async () => {
    const h = build('caller');
    h.session.start();
    await settle();
    peerCaps(h);
    expect(h.session.canShareScreen()).toBe(false);
    expect(h.controls).toEqual([]);

    await verify(h);

    expect(h.session.canShareScreen()).toBe(true);
    expect(h.controls).toContainEqual({ t: 'caps', screen: true });
  });

  it('never delivers early messages when verification fails', async () => {
    const h = build('caller');
    h.session.start();
    await settle();
    const channel = h.connection.channels[0]!;
    channel.onmessage?.({ data: '{"t":"camera","on":true}' });
    channel.onmessage?.({ data: '{"t":"hangup"}' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.controls).toEqual([]);
  });

  it('applies a camera change made before verification once the local tracks are attached', async () => {
    const stream = localStream(['audio']);
    const h = build('caller', { localStream: stream });
    h.session.start();
    await settle();
    const camera = track('video');
    await h.session.setVideoTrack(camera);
    expect(h.connection.transceivers[1]?.sender.track).toBeNull();

    await verify(h);
    await settle();

    expect(h.connection.transceivers[1]?.sender.track).toBe(camera);
    expect(h.connection.channels[0]?.sent).toContain('{"t":"camera","on":true}');
  });
});

describe('screen share info', () => {
  it('accepts the old screen message shape and the new one with surface and label', () => {
    expect(parseControlMessage('{"t":"screen","on":true}')).toEqual({ t: 'screen', on: true });
    expect(parseControlMessage('{"t":"screen","on":true,"surface":"window","label":"Docs"}')).toEqual({ t: 'screen', on: true, surface: 'window', label: 'Docs' });
  });

  it('drops invalid surfaces, non string labels and info on stop', () => {
    expect(parseControlMessage('{"t":"screen","on":true,"surface":"desk","label":5}')).toEqual({ t: 'screen', on: true });
    expect(parseControlMessage('{"t":"screen","on":false,"surface":"window","label":"x"}')).toEqual({ t: 'screen', on: false });
  });

  it('carries the paused flag only as a boolean on an active screen message', () => {
    expect(parseControlMessage('{"t":"screen","on":true,"paused":true}')).toEqual({ t: 'screen', on: true, paused: true });
    expect(parseControlMessage('{"t":"screen","on":true,"paused":false}')).toEqual({ t: 'screen', on: true, paused: false });
    expect(parseControlMessage('{"t":"screen","on":true,"paused":"yes"}')).toEqual({ t: 'screen', on: true });
    expect(parseControlMessage('{"t":"screen","on":true,"paused":1}')).toEqual({ t: 'screen', on: true });
    expect(parseControlMessage('{"t":"screen","on":false,"paused":true}')).toEqual({ t: 'screen', on: false });
    expect(screenControl(true, { surface: 'window', label: null, paused: true })).toEqual({ t: 'screen', on: true, surface: 'window', paused: true });
    expect(screenControl(true, { surface: 'window', label: null, paused: false })).toEqual({ t: 'screen', on: true, surface: 'window', paused: false });
    expect(screenControl(true, { surface: 'window', label: null })).toEqual({ t: 'screen', on: true, surface: 'window' });
    expect(screenControl(false, { surface: 'window', label: null, paused: true })).toEqual({ t: 'screen', on: false });
  });

  it('strips control and bidi characters and caps the label at 80 characters', () => {
    expect(sanitizeScreenLabel('  a\u0000b\u202ec\n ')).toBe('abc');
    expect(sanitizeScreenLabel('x'.repeat(200))).toHaveLength(80);
    expect(sanitizeScreenLabel('\u0007')).toBeNull();
    expect(sanitizeScreenLabel({})).toBeNull();
    expect(parseControlMessage(JSON.stringify({ t: 'screen', on: true, label: '<b>' + 'y'.repeat(120) }))).toMatchObject({ label: '<b>' + 'y'.repeat(77) });
  });

  it('builds messages that always fit the control size limit', () => {
    const message = screenControl(true, { surface: 'browser', label: '"\\'.repeat(60) });
    expect(JSON.stringify(message).length).toBeLessThanOrEqual(256);
    expect(parseControlMessage(JSON.stringify(message))).toEqual(message);
    expect(screenControl(false, { surface: 'browser', label: 'x' })).toEqual({ t: 'screen', on: false });
    expect(screenControl(true, { surface: 'monitor', label: null })).toEqual({ t: 'screen', on: true, surface: 'monitor' });
  });

  it('sends the surface with the start message and re-sends it only while sharing', async () => {
    const h = build('caller');
    h.session.start();
    await settle();
    await verify(h);
    h.connection.channels[0]?.onmessage?.({ data: '{"t":"caps","screen":true}' });
    const channel = h.connection.channels[0]!;

    expect(h.session.updateScreenInfo({ surface: 'window', label: 'A' })).toBe(false);
    await h.session.setScreenTracks({ kind: 'video', contentHint: '' } as unknown as MediaStreamTrack, null, { surface: 'browser', label: 'Tab' });
    expect(channel.sent.at(-1)).toBe('{"t":"screen","on":true,"surface":"browser","label":"Tab"}');

    expect(h.session.updateScreenInfo({ surface: 'window', label: 'Editor' })).toBe(true);
    expect(channel.sent.at(-1)).toBe('{"t":"screen","on":true,"surface":"window","label":"Editor"}');

    await h.session.setScreenTracks(null);
    expect(channel.sent.at(-1)).toBe('{"t":"screen","on":false}');
  });
});

describe('review hardening for screen info', () => {
  it('strips invisible format characters from labels', () => {
    expect(sanitizeScreenLabel('a\u200eb\u200fc\u061cd\u200be\u2060f\ufeffg\u{e0041}h')).toBe('abcdefgh');
  });

  it('carries a validated audio flag only while sharing', () => {
    expect(parseControlMessage('{"t":"screen","on":true,"audio":true}')).toEqual({ t: 'screen', on: true, audio: true });
    expect(parseControlMessage('{"t":"screen","on":true,"audio":"yes"}')).toEqual({ t: 'screen', on: true });
    expect(parseControlMessage('{"t":"screen","on":false,"audio":true}')).toEqual({ t: 'screen', on: false });
    expect(screenControl(true, { surface: 'window', label: null, audio: false })).toEqual({ t: 'screen', on: true, surface: 'window', audio: false });
  });
});

describe('movie mode encodings', () => {
  it('keeps the sharp text profile when movie mode is off', () => {
    expect(screenEncoding({ movie: false, relayed: false, degrade: null, width: 3840, height: 2160 })).toEqual({ maxBitrate: SCREEN_MAX_BITRATE, scaleResolutionDownBy: 1, degradationPreference: 'maintain-resolution' });
  });

  it('picks the direct bitrate from the source resolution without capping it', () => {
    expect(screenEncoding({ movie: true, relayed: false, degrade: null, width: 3840, height: 2160 })).toEqual({ maxBitrate: MOVIE_4K_MAX_BITRATE, scaleResolutionDownBy: 1, maxFramerate: 30, degradationPreference: 'maintain-framerate' });
    expect(directMovieBitrate(2560, 1440)).toBe(MOVIE_1440_MAX_BITRATE);
    expect(directMovieBitrate(1920, 1080)).toBe(MOVIE_1080_MAX_BITRATE);
    expect(directMovieBitrate(null, null)).toBe(MOVIE_1080_MAX_BITRATE);
  });

  it('allows 60 fps only for a high frame rate source when the uplink estimate covers the bitrate', () => {
    expect(screenEncoding({ movie: true, relayed: false, degrade: null, width: 1920, height: 1080, frameRate: 60, uplinkBps: 9_000_000 }).maxFramerate).toBe(60);
    expect(screenEncoding({ movie: true, relayed: false, degrade: null, width: 1920, height: 1080, frameRate: 60, uplinkBps: 3_000_000 }).maxFramerate).toBe(30);
    expect(screenEncoding({ movie: true, relayed: false, degrade: null, width: 1920, height: 1080, frameRate: 60, uplinkBps: null }).maxFramerate).toBe(30);
  });

  it('caps a relayed movie share at 1080p and 4 Mbps', () => {
    expect(screenEncoding({ movie: true, relayed: true, degrade: null, width: 3840, height: 2160 })).toEqual({ maxBitrate: MOVIE_RELAY_MAX_BITRATE, scaleResolutionDownBy: 2, maxFramerate: 30, degradationPreference: 'maintain-framerate' });
  });

  it('lets the server video-360 step win over everything', () => {
    expect(screenEncoding({ movie: true, relayed: false, degrade: 'video-360', width: 2560, height: 1440 })).toEqual({ maxBitrate: MOVIE_DEGRADED_MAX_BITRATE, scaleResolutionDownBy: 2, maxFramerate: 30, degradationPreference: 'maintain-framerate' });
    expect(screenEncoding({ movie: false, relayed: false, degrade: 'video-360', width: 2560, height: 1440 }).maxBitrate).toBe(SCREEN_DEGRADED_MAX_BITRATE);
  });

  it('applies the movie profile live and restores the text profile', async () => {
    const h = build('caller');
    h.session.start();
    await settle();
    await verify(h);
    h.connection.channels[0]?.onmessage?.({ data: '{"t":"caps","screen":true}' });
    const video = { kind: 'video', contentHint: '', getSettings: () => ({ width: 3840, height: 2160 }) } as unknown as MediaStreamTrack;
    await h.session.setScreenTracks(video, null);

    await h.session.setMovieMode(true);
    expect(video.contentHint).toBe('motion');
    expect(h.connection.transceivers[2]!.sender.parameters.encodings[0]).toMatchObject({ maxBitrate: MOVIE_4K_MAX_BITRATE, maxFramerate: 30 });
    expect(h.connection.transceivers[2]!.sender.parameters.degradationPreference).toBe('maintain-framerate');
    expect(h.connection.transceivers[3]!.sender.parameters.encodings[0]?.maxBitrate).toBe(MOVIE_AUDIO_MAX_BITRATE);

    await h.session.setMovieMode(false);
    expect(video.contentHint).toBe('detail');
    expect(h.connection.transceivers[2]!.sender.parameters.encodings[0]).toMatchObject({ maxBitrate: SCREEN_MAX_BITRATE, maxFramerate: 15, scaleResolutionDownBy: 2 });
    expect(h.connection.transceivers[2]!.sender.parameters.degradationPreference).toBe('maintain-resolution');
  });

  it('keeps the movie profile at full quality whatever the app load level', async () => {
    const h = build('caller');
    h.session.start();
    await settle();
    await verify(h);
    h.connection.channels[0]?.onmessage?.({ data: '{"t":"caps","screen":true}' });
    const video = { kind: 'video', contentHint: '', getSettings: () => ({ width: 3840, height: 2160 }) } as unknown as MediaStreamTrack;
    await h.session.setScreenTracks(video, null);
    await h.session.setMovieMode(true);

    await h.session.setLoadLevel(3);
    expect(h.connection.transceivers[2]!.sender.parameters.encodings[0]).toMatchObject({ maxBitrate: MOVIE_4K_MAX_BITRATE, maxFramerate: 30, scaleResolutionDownBy: 1 });
  });
});

describe('cpu load adaptation', () => {
  async function sharing() {
    const h = build('caller');
    h.session.start();
    await settle();
    await verify(h);
    h.connection.channels[0]?.onmessage?.({ data: '{"t":"caps","screen":true}' });
    const video = { kind: 'video', contentHint: '', getSettings: () => ({ width: 1920, height: 1080 }) } as unknown as MediaStreamTrack;
    await h.session.setScreenTracks(video, null);
    return h;
  }

  it('lowers the screen frame rate first and the resolution later as its own load level grows, then recovers', async () => {
    const h = await sharing();
    const screen = () => h.connection.transceivers[2]!.sender.parameters.encodings[0];
    expect(screen()).toMatchObject({ maxFramerate: 15, scaleResolutionDownBy: 1 });
    await h.session.setLoadLevel(1);
    expect(screen()).toMatchObject({ maxFramerate: 8, scaleResolutionDownBy: 1 });
    await h.session.setLoadLevel(3);
    expect(screen()).toMatchObject({ maxFramerate: 3, scaleResolutionDownBy: 1.5 });
    await h.session.setLoadLevel(0);
    expect(screen()).toMatchObject({ maxFramerate: 15, scaleResolutionDownBy: 1, maxBitrate: SCREEN_MAX_BITRATE });
  });

  it('keeps the full screen share while only the camera steps down for a load the encoder does not feel', async () => {
    const h = await sharing();
    await h.session.setLoadLevel(3, 0);
    expect(h.connection.transceivers[2]!.sender.parameters.encodings[0]).toMatchObject({ maxFramerate: 15, scaleResolutionDownBy: 1, maxBitrate: SCREEN_MAX_BITRATE });
    expect(h.connection.transceivers[1]!.sender.parameters.encodings[0]).toMatchObject({ maxFramerate: 12, scaleResolutionDownBy: 3 });
  });

  it('shrinks the plain share for the fit step and restores it when the fit clears', async () => {
    const h = await sharing();
    const screen = () => h.connection.transceivers[2]!.sender.parameters.encodings[0];
    await h.session.setLoadLevel(0, 0, 1);
    expect(screen()).toMatchObject({ maxFramerate: 15, scaleResolutionDownBy: 1.5 });
    await h.session.setLoadLevel(0, 0, 2);
    expect(screen()).toMatchObject({ maxFramerate: 15, scaleResolutionDownBy: 2 });
    await h.session.setLoadLevel(0, 0, 0);
    expect(screen()).toMatchObject({ maxFramerate: 15, scaleResolutionDownBy: 1, maxBitrate: SCREEN_MAX_BITRATE });
  });

  it('keeps the movie profile whatever the fit step', async () => {
    const h = await sharing();
    await h.session.setMovieMode(true);
    await h.session.setLoadLevel(0, 0, 2);
    expect(h.connection.transceivers[2]!.sender.parameters.encodings[0]).toMatchObject({ scaleResolutionDownBy: 1 });
  });

  it('keeps voice at high priority whatever the load', async () => {
    const h = await sharing();
    await h.session.setLoadLevel(3);
    expect(h.connection.transceivers[0]!.sender.parameters.encodings[0]).toMatchObject({ priority: 'high', networkPriority: 'high' });
  });

  it('lets an unstable network trade resolution for frame rate so the share keeps moving', async () => {
    const h = await sharing();
    await h.session.setNetworkUnstable(true);
    expect(h.connection.transceivers[2]!.sender.parameters.degradationPreference).toBe('balanced');
    expect(h.connection.transceivers[2]!.sender.parameters.encodings[0]!.maxBitrate).toBeLessThanOrEqual(1_000_000);
  });

  it('restarts the screen encoder with a fresh key frame when the viewer reports a frozen share', async () => {
    const h = await sharing();
    const sender = h.connection.transceivers[2]!.sender;
    const seen: boolean[] = [];
    const original = sender.setParameters.bind(sender);
    sender.setParameters = async (parameters) => {
      seen.push(parameters.encodings[0]?.active !== false);
      return original(parameters);
    };
    h.connection.channels[0]?.onmessage?.({ data: '{"t":"keyframe"}' });
    await settle();
    expect(seen).toEqual([false, true]);
    expect(sender.parameters.encodings[0]?.active).toBe(true);
    h.connection.channels[0]?.onmessage?.({ data: '{"t":"keyframe"}' });
    await settle();
    expect(seen).toHaveLength(2);
  });

  it('retries turning the screen encoder back on and never leaves it off after a caps update', async () => {
    const h = await sharing();
    const sender = h.connection.transceivers[2]!.sender;
    const original = sender.setParameters.bind(sender);
    let failures = 1;
    sender.setParameters = async (parameters) => {
      if (parameters.encodings[0]?.active === true && failures > 0) {
        failures -= 1;
        throw new Error('stale transaction');
      }
      return original(parameters);
    };
    h.connection.channels[0]?.onmessage?.({ data: '{"t":"keyframe"}' });
    await settle();
    expect(sender.parameters.encodings[0]?.active).toBe(true);
    sender.parameters.encodings[0]!.active = false;
    await h.session.setLoadLevel(2);
    expect(sender.parameters.encodings[0]?.active).toBe(true);
  });

  it('asks the sharer for a key frame over the control channel', async () => {
    const h = await sharing();
    const sent: string[] = [];
    const channel = h.connection.channels[0]!;
    const send = channel.send.bind(channel);
    channel.send = (data: string) => {
      sent.push(data);
      send(data);
    };
    expect(h.session.requestScreenKeyFrame()).toBe(true);
    expect(sent).toContain('{"t":"keyframe"}');
  });
});

describe('audio sdp tuning', () => {
  const VOICE_FMTP = `a=fmtp:111 minptime=10;useinbandfec=1;usedtx=0;maxaveragebitrate=${AUDIO_MAX_BITRATE}`;
  const sdp = [
    'v=0',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111 63',
    'a=mid:0',
    'a=rtpmap:111 opus/48000/2',
    'a=fmtp:111 minptime=10;useinbandfec=1',
    'm=video 9 UDP/TLS/RTP/SAVPF 96',
    'a=mid:1',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111',
    'a=mid:3',
    'a=rtpmap:111 opus/48000/2',
    'a=fmtp:111 minptime=10;useinbandfec=1',
    '',
  ].join('\r\n');

  it('enables high quality stereo only on the second audio section', () => {
    const munged = tuneAudioSdp(sdp);
    const share = munged.split('m=audio').slice(1)[1];
    expect(share).toContain('a=fmtp:111 minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1;maxaveragebitrate=192000;cbr=0;usedtx=0\r\n');
    expect(munged.replace(/;stereo=1;sprop-stereo=1;maxaveragebitrate=192000;cbr=0;usedtx=0/, '').replace(VOICE_FMTP, 'a=fmtp:111 minptime=10;useinbandfec=1')).toBe(sdp);
  });

  it('asks for in-band fec, continuous transmission and a voice bitrate on the voice section', () => {
    const voice = tuneAudioSdp(sdp).split('m=audio').slice(1)[0];
    expect(voice).toContain(`${VOICE_FMTP}\r\n`);
    expect(VOICE_FMTP).toBe(`a=fmtp:111 minptime=10;useinbandfec=1;usedtx=0;maxaveragebitrate=${AUDIO_MAX_BITRATE}`);
  });

  it('overrides a disabled fec on the voice section and leaves the red fmtp alone', () => {
    const red = sdp.replace('a=fmtp:111 minptime=10;useinbandfec=1\r\nm=video', 'a=fmtp:111 minptime=10;useinbandfec=0;usedtx=1\r\na=rtpmap:63 red/48000/2\r\na=fmtp:63 111/111\r\nm=video');
    const voice = tuneAudioSdp(red).split('m=audio').slice(1)[0];
    expect(voice).toContain(`${VOICE_FMTP}\r\n`);
    expect(voice).toContain('a=fmtp:63 111/111\r\n');
    expect(tuneAudioSdp(tuneAudioSdp(red))).toBe(tuneAudioSdp(red));
  });

  it('adds an fmtp line when missing, keeps existing values and is idempotent', () => {
    const bare = sdp.replace('a=fmtp:111 minptime=10;useinbandfec=1\r\n\r\n', '\r\n').split('m=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:3\r\na=rtpmap:111 opus/48000/2\r\na=fmtp:111 minptime=10;useinbandfec=1').join('m=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:3\r\na=rtpmap:111 opus/48000/2');
    expect(tuneAudioSdp(bare)).toContain('a=rtpmap:111 opus/48000/2\r\na=fmtp:111 stereo=1;sprop-stereo=1;maxaveragebitrate=192000;cbr=0;usedtx=0');
    const once = tuneAudioSdp(sdp);
    expect(tuneAudioSdp(once)).toBe(once);
    expect(tuneAudioSdp('v=0\r\nm=audio 9 X 0\r\na=rtpmap:0 PCMU/8000\r\n')).toBe('v=0\r\nm=audio 9 X 0\r\na=rtpmap:0 PCMU/8000\r\n');
  });

  it('keeps the dtls fingerprint lines untouched', () => {
    const withFingerprint = `v=0\r\na=fingerprint:sha-256 AA:BB\r\n${sdp.slice(5)}`;
    expect(extractSdpFingerprints(tuneAudioSdp(withFingerprint))).toEqual(['sha-256 AA:BB']);
  });
});

describe('screen message movie flag', () => {
  it('accepts a boolean movie flag only while sharing', () => {
    expect(parseControlMessage('{"t":"screen","on":true,"movie":true}')).toEqual({ t: 'screen', on: true, movie: true });
    expect(parseControlMessage('{"t":"screen","on":true,"movie":1}')).toEqual({ t: 'screen', on: true });
    expect(parseControlMessage('{"t":"screen","on":false,"movie":true}')).toEqual({ t: 'screen', on: false });
    expect(screenControl(true, { surface: 'browser', label: null, movie: true })).toEqual({ t: 'screen', on: true, surface: 'browser', movie: true });
  });
});

describe('local description munging', () => {
  it('sets the offer with share audio stereo enabled and sends the same description', async () => {
    const h = build('caller');
    const offer = 'v=0\r\na=fingerprint:sha-256 AA:AA:AA\r\nm=audio 9 X 111\r\na=rtpmap:111 opus/48000/2\r\nm=audio 9 X 111\r\na=rtpmap:111 opus/48000/2\r\n';
    const applied: Array<{ type: RTCSdpType; sdp: string } | undefined> = [];
    const connection = h.connection as unknown as Record<string, unknown>;
    connection.createOffer = () => Promise.resolve({ type: 'offer', sdp: offer });
    connection.setLocalDescription = (description?: { type: RTCSdpType; sdp: string }) => {
      applied.push(description);
      h.connection.localDescription = description ?? null;
      h.connection.signalingState = 'have-local-offer';
      return Promise.resolve();
    };
    h.session.start();
    await settle();

    expect(applied[0]?.sdp).toBe(tuneAudioSdp(offer));
    expect(applied[0]?.sdp).toContain('stereo=1');
    expect((h.signals[0]?.payload.description as { sdp: string }).sdp).toBe(applied[0]?.sdp);
    expect(h.signals[0]?.payload.fingerprints).toEqual(['sha-256 AA:AA:AA']);
  });

  it('falls back to the untouched offer when the browser rejects the tuned one', async () => {
    const h = build('caller');
    const offer = 'v=0\r\na=fingerprint:sha-256 AA:AA:AA\r\nm=audio 9 X 111\r\na=rtpmap:111 opus/48000/2\r\n';
    const applied: string[] = [];
    const connection = h.connection as unknown as Record<string, unknown>;
    connection.createOffer = () => Promise.resolve({ type: 'offer', sdp: offer });
    connection.setLocalDescription = (description: { type: RTCSdpType; sdp: string }) => {
      applied.push(description.sdp);
      if (description.sdp !== offer) {
        return Promise.reject(new Error('rejected'));
      }
      h.connection.localDescription = description;
      h.connection.signalingState = 'have-local-offer';
      return Promise.resolve();
    };
    h.session.start();
    await settle();

    expect(applied).toEqual([tuneAudioSdp(offer), offer]);
    expect((h.signals[0]?.payload.description as { sdp: string }).sdp).toBe(offer);
  });
});

describe('connection recovery', () => {
  async function verifiedCall(options: Partial<PeerSessionOptions> = {}) {
    const restarts: Array<{ reason: string; relay: boolean }> = [];
    const h = build('caller', { onRestart: (reason, relay) => restarts.push({ reason, relay }), ...options });
    h.session.start();
    await settle();
    await verify(h);
    return { h, restarts };
  }

  const relayInConfig = (h: Harness) => JSON.stringify(h.connection.configuration.iceServers).includes('turn:');

  it('separates direct servers from relay servers', () => {
    expect(directServers([{ urls: ['stun:a', 'turn:b', 'turns:c'] }, { urls: 'turn:d' }])).toEqual([{ urls: ['stun:a'] }]);
    expect(hasRelay([{ urls: 'stun:a' }])).toBe(false);
    expect(hasRelay([{ urls: ['stun:a', 'turns:b'] }])).toBe(true);
  });

  it('uses the relay after the first connection, or after two direct attempts or 10 seconds of failure', () => {
    expect(restartUsesRelay(0, 0, 1_000)).toBe(false);
    expect(restartUsesRelay(1, 0, 9_999)).toBe(false);
    expect(restartUsesRelay(2, 0, 1_000)).toBe(true);
    expect(restartUsesRelay(0, 0, FAILED_RELAY_AFTER_MS)).toBe(true);
    expect(restartUsesRelay(0, 0, 1_000, true)).toBe(true);
    expect([1, 2, 3, 4, 5, 9].map(retryDelay)).toEqual([3_000, 5_000, 8_000, 13_000, 15_000, 15_000]);
  });

  it('waits on disconnected and keeps the relay in every restart with backoff', async () => {
    const { h, restarts } = await verifiedCall();
    h.connection.setIce('disconnected');
    await vi.advanceTimersByTimeAsync(DISCONNECTED_RESTART_DELAY_MS);
    expect(restarts).toEqual([{ reason: 'disconnected', relay: true }]);
    expect(relayInConfig(h)).toBe(true);

    await vi.advanceTimersByTimeAsync(retryDelay(1));
    expect(restarts.at(-1)).toEqual({ reason: 'retry', relay: true });
    await vi.advanceTimersByTimeAsync(retryDelay(2));
    expect(restarts.at(-1)).toEqual({ reason: 'retry', relay: true });
    expect(restarts).toHaveLength(3);
    expect(relayInConfig(h)).toBe(true);
    expect(h.statuses).toContain('interrupted');
  });

  it('stops retrying and resets the attempts once connected again', async () => {
    const { h, restarts } = await verifiedCall();
    h.connection.setIce('failed');
    expect(restarts).toEqual([{ reason: 'failed', relay: true }]);
    h.connection.setIce('connected');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(restarts).toHaveLength(1);

    h.connection.setIce('failed');
    expect(restarts.at(-1)).toEqual({ reason: 'failed', relay: true });
  });

  it('only recovers on online or resync when ICE is actually unhealthy', async () => {
    const { h, restarts } = await verifiedCall();
    h.session.recoverIfUnhealthy('resync');
    h.session.recoverIfUnhealthy('online');
    expect(restarts).toEqual([]);
    expect(h.connection.restartCalls).toBe(0);

    h.connection.iceConnectionState = 'disconnected';
    h.session.recoverIfUnhealthy('online');
    expect(restarts).toEqual([{ reason: 'online', relay: true }]);
  });

  it('never restarts on online or resync while the first connection is still checking', async () => {
    const restarts: string[] = [];
    const h = build('caller', { onRestart: (reason) => restarts.push(reason) });
    h.session.start();
    await settle();
    h.connection.setIce('checking');

    h.session.recoverIfUnhealthy('resync');
    h.session.recoverIfUnhealthy('online');
    expect(restarts).toEqual([]);

    await vi.advanceTimersByTimeAsync(INITIAL_RELAY_FALLBACK_MS);
    expect(restarts).toEqual(['connect-timeout']);
  });

  it('never restarts on online or resync inside the disconnected grace period', async () => {
    const { h, restarts } = await verifiedCall();
    h.connection.setIce('disconnected');

    h.session.recoverIfUnhealthy('resync');
    h.session.recoverIfUnhealthy('online');
    expect(restarts).toEqual([]);

    h.connection.setIce('connected');
    await vi.advanceTimersByTimeAsync(DISCONNECTED_RESTART_DELAY_MS * 2);
    expect(restarts).toEqual([]);
    expect(h.connection.restartCalls).toBe(0);
  });

  it('restarts a connected route that stopped delivering media, once per stall', async () => {
    const { h, restarts } = await verifiedCall();

    h.session.recoverStalled();
    expect(restarts).toEqual([{ reason: 'stalled', relay: true }]);
    expect(h.connection.restartCalls).toBe(1);
    expect(h.statuses).not.toContain('interrupted');

    h.connection.setIce('disconnected');
    h.session.recoverStalled();
    h.connection.setIce('failed');
    h.session.recoverStalled();
    expect(restarts.filter((entry) => entry.reason === 'stalled')).toHaveLength(1);
  });

  it('restarts a stalled route at once and refreshes dropped relay credentials alongside', async () => {
    const fresh = [{ urls: 'turn:fresh.example:3478', username: 'n5', credential: 'k5' }];
    const refresh = vi.fn().mockResolvedValue({ iceServers: fresh });
    const { h } = await verifiedCall({ refreshIceServers: refresh });
    h.session.dropRelayCredentials();

    h.session.recoverStalled();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(h.connection.restartCalls).toBe(1);
    await settle();

    expect(h.connection.configuration.iceServers).toEqual(fresh);
    expect(h.connection.restartCalls).toBe(1);
  });

  it('resends a pending offer without candidates when signaling resumes, even on a healthy route', async () => {
    const { h, restarts } = await verifiedCall();
    h.connection.signalingState = 'have-local-offer';
    h.connection.localDescription = { type: 'offer', sdp: `v=0\r\na=fingerprint:sha-256 ${LOCAL_FP}\r\na=${HOST}\r\n` };
    const offers = () => h.signals.filter((signal) => signal.type === 'offer');
    const before = offers().length;

    h.session.resumeSignaling();

    expect(offers()).toHaveLength(before + 1);
    expect(offers().at(-1)!.payload.description).toEqual({ type: 'offer', sdp: `v=0\r\na=fingerprint:sha-256 ${LOCAL_FP}\r\n` });
    expect(h.connection.restartCalls).toBe(0);
    expect(restarts).toEqual([]);
  });

  it('restarts ICE when signaling resumes on a broken route with no offer pending, and does nothing on a healthy one', async () => {
    const { h } = await verifiedCall();
    h.session.resumeSignaling();
    expect(h.connection.restartCalls).toBe(0);

    h.connection.iceConnectionState = 'disconnected';
    h.session.resumeSignaling();
    expect(h.connection.restartCalls).toBe(1);
  });

  it('sends the pending offer again when the first one was lost before the call ever connected', async () => {
    const h = build('caller');
    h.session.start();
    await settle();
    await vi.advanceTimersByTimeAsync(0);
    const offers = () => h.signals.filter((signal) => signal.type === 'offer').length;
    const sent = offers();
    expect(h.connection.signalingState).toBe('have-local-offer');

    h.session.recoverIfUnhealthy('resync');
    await settle();

    expect(offers()).toBe(sent + 1);
  });

  it('resends the pending offer without the gathered candidates so it stays inside the signal size limit', async () => {
    const h = build('caller');
    h.session.start();
    await settle();
    h.connection.localDescription = { type: 'offer', sdp: `v=0\r\na=fingerprint:sha-256 ${LOCAL_FP}\r\na=${HOST}\r\na=${RELAY}\r\na=end-of-candidates\r\n` };

    h.session.recoverIfUnhealthy('resync');

    const resent = h.signals.filter((signal) => signal.type === 'offer').at(-1)!.payload;
    expect(resent.description).toEqual({ type: 'offer', sdp: `v=0\r\na=fingerprint:sha-256 ${LOCAL_FP}\r\n` });
    expect(resent.fingerprints).toEqual([`sha-256 ${LOCAL_FP}`]);
  });

  it('ignores an oversized description once connected instead of ending the call, and still rejects one before', async () => {
    const oversized = (type: 'offer' | 'answer') => ({
      description: { type, sdp: `v=0\r\na=fingerprint:sha-256 ${REMOTE_FP}\r\n${'a=x\r\n'.repeat(4_000)}` },
      fingerprints: [`sha-256 ${REMOTE_FP}`],
    });
    const { h } = await verifiedCall();
    await h.session.receiveSignal('offer', oversized('offer'));
    expect(h.fatals).toEqual([]);

    const early = build('caller');
    early.session.start();
    await settle();
    await early.session.receiveSignal('answer', oversized('answer'));
    expect(early.fatals).toEqual(['invalid-description']);
  });

  it('keeps resending the pending offer on the retry ladder while the first connection never comes up', async () => {
    const h = build('caller');
    h.session.start();
    await settle();
    const offers = () => h.signals.filter((signal) => signal.type === 'offer').length;
    const sent = offers();

    await vi.advanceTimersByTimeAsync(60_000);

    expect(offers()).toBeGreaterThan(sent + 2);
  });

  it('never makes the callee negotiate or restart before the first offer arrived, so a late offer still applies', async () => {
    const h = build('callee');
    h.session.start();
    await settle();
    await vi.advanceTimersByTimeAsync(60_000);
    h.connection.onnegotiationneeded?.();
    await settle();

    expect(h.signals.filter((signal) => signal.type === 'offer')).toHaveLength(0);
    expect(h.connection.restartCalls).toBe(0);

    await h.session.receiveSignal('offer', remoteDescription('offer'));
    await settle();
    expect(h.signals.filter((signal) => signal.type === 'answer')).toHaveLength(1);
  });

  it('keeps a direct route alive with a control ping every 5 seconds after verification', async () => {
    const h = build('caller');
    h.session.start();
    await settle();
    await vi.advanceTimersByTimeAsync(KEEPALIVE_INTERVAL_MS * 2);
    expect(h.connection.channels[0]?.sent).toEqual([]);

    await verify(h);
    const before = h.connection.channels[0]!.sent.length;
    await vi.advanceTimersByTimeAsync(KEEPALIVE_INTERVAL_MS * 2);
    expect(h.connection.channels[0]!.sent.slice(before)).toEqual(['{"t":"ping"}', '{"t":"ping"}']);
  });

  it('swallows pings from the peer', async () => {
    const { h } = await verifiedCall();
    h.connection.channels[0]?.onmessage?.({ data: '{"t":"ping"}' });
    expect(h.controls).toEqual([]);
    expect(parseControlMessage('{"t":"ping"}')).toEqual({ t: 'ping' });
  });

  it('probes back to a direct route a minute after relaying, only when the call allows it', async () => {
    let allowed = false;
    const { h, restarts } = await verifiedCall({ canProbeDirect: () => allowed });
    h.connection.setIce('disconnected');
    await vi.advanceTimersByTimeAsync(DISCONNECTED_RESTART_DELAY_MS + retryDelay(1) + retryDelay(2));
    expect(relayInConfig(h)).toBe(true);
    relayed(h.connection);
    h.connection.setIce('connected');
    await settle();
    const count = restarts.length;

    await vi.advanceTimersByTimeAsync(RELAY_PROBE_INTERVAL_MS);
    expect(restarts).toHaveLength(count);
    allowed = true;
    await vi.advanceTimersByTimeAsync(RELAY_PROBE_INTERVAL_MS);
    expect(restarts.at(-1)).toEqual({ reason: 'probe', relay: true });

    h.connection.stats.clear();
    h.connection.setIce('connected');
    await settle();
    const afterDirect = restarts.length;
    await vi.advanceTimersByTimeAsync(RELAY_PROBE_INTERVAL_MS * 2);
    expect(restarts).toHaveLength(afterDirect);
  });

  it('restarts ICE shortly after a network change when the route stops receiving without ICE noticing', async () => {
    const { h, restarts } = await verifiedCall();
    h.connection.stats.set('pair', { type: 'candidate-pair', nominated: true, state: 'succeeded', localCandidateId: 'local', bytesReceived: 5_000 });

    h.session.recoverIfUnhealthy('online');
    await vi.advanceTimersByTimeAsync(NETWORK_CHANGE_RECOVER_MS - 1);
    expect(restarts).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);

    expect(restarts).toEqual([{ reason: 'online', relay: true }]);
    expect(h.connection.restartCalls).toBe(1);
  });

  it('leaves a route that keeps receiving after a network change alone', async () => {
    const { h, restarts } = await verifiedCall();
    const pair = { type: 'candidate-pair', nominated: true, state: 'succeeded', localCandidateId: 'local', bytesReceived: 5_000 };
    h.connection.stats.set('pair', pair);

    h.session.recoverIfUnhealthy('online');
    h.session.recoverIfUnhealthy('online');
    await settle();
    pair.bytesReceived = 9_000;
    await vi.advanceTimersByTimeAsync(NETWORK_CHANGE_RECOVER_MS * 2);

    expect(restarts).toEqual([]);
  });

  it('leaves the call alone when the browser already moved to another route after a network change', async () => {
    const { h, restarts } = await verifiedCall();
    h.connection.stats.set('pair', { id: 'old', type: 'candidate-pair', nominated: true, state: 'succeeded', localCandidateId: 'local', bytesReceived: 5_000 });

    h.session.recoverIfUnhealthy('online');
    await settle();
    h.connection.stats.set('pair', { id: 'new', type: 'candidate-pair', nominated: true, state: 'succeeded', localCandidateId: 'local', bytesReceived: 100 });
    await vi.advanceTimersByTimeAsync(NETWORK_CHANGE_RECOVER_MS);

    expect(restarts).toEqual([]);
  });

  it('keeps the first network change check when change events keep arriving', async () => {
    const { h, restarts } = await verifiedCall();
    h.connection.stats.set('pair', { type: 'candidate-pair', nominated: true, state: 'succeeded', localCandidateId: 'local', bytesReceived: 5_000 });

    h.session.recoverIfUnhealthy('online');
    await vi.advanceTimersByTimeAsync(NETWORK_CHANGE_RECOVER_MS - 1_000);
    h.session.recoverIfUnhealthy('online');
    await vi.advanceTimersByTimeAsync(1_000);

    expect(restarts).toEqual([{ reason: 'online', relay: true }]);
  });

  it('drops the network change check when the call closes', async () => {
    const { h, restarts } = await verifiedCall();
    h.connection.stats.set('pair', { type: 'candidate-pair', nominated: true, state: 'succeeded', localCandidateId: 'local', bytesReceived: 5_000 });

    h.session.recoverIfUnhealthy('online');
    h.session.close();
    await vi.advanceTimersByTimeAsync(NETWORK_CHANGE_RECOVER_MS * 2);

    expect(restarts).toEqual([]);
  });

  it('clears every recovery timer on close', async () => {
    const { h, restarts } = await verifiedCall();
    h.connection.setIce('failed');
    h.session.close();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(restarts).toHaveLength(1);
  });
});

describe('recovery review hardening', () => {
  async function verifiedCall(options: Partial<PeerSessionOptions> = {}) {
    const restarts: Array<{ reason: string; relay: boolean }> = [];
    const h = build('caller', { onRestart: (reason, relay) => restarts.push({ reason, relay }), ...options });
    h.session.start();
    await settle();
    await verify(h);
    return { h, restarts };
  }

  it('does not bypass the backoff when failed repeats while a retry is pending', async () => {
    const { h, restarts } = await verifiedCall();
    h.connection.setIce('failed');
    h.connection.setIce('checking');
    h.connection.setIce('failed');
    h.connection.setIce('failed');
    expect(restarts).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(retryDelay(1));
    expect(restarts).toHaveLength(2);
  });

  async function relayedCall() {
    const { h, restarts } = await verifiedCall({ canProbeDirect: () => true });
    relayed(h.connection);
    h.connection.setIce('connected');
    await settle();
    const base = restarts.length;
    return { h, probes: () => restarts.slice(base).filter((entry) => entry.reason === 'probe').length };
  }

  it('backs the relay probe off to 1, 2, 5 and then 15 minutes', () => {
    expect([0, 1, 2, 3, 7].map(relayProbeDelay)).toEqual([60_000, 120_000, 300_000, 900_000, 900_000]);
    expect(RELAY_PROBE_BACKOFF_MS[0]).toBe(RELAY_PROBE_INTERVAL_MS);
  });

  it('keeps probing for a direct route for the whole call with a growing gap, and a network change does not speed it up', async () => {
    const { h, probes } = await relayedCall();

    await vi.advanceTimersByTimeAsync(RELAY_PROBE_BACKOFF_MS[0]!);
    expect(probes()).toBe(1);
    await vi.advanceTimersByTimeAsync(RELAY_PROBE_SETTLE_MS + RELAY_PROBE_BACKOFF_MS[1]! - 1);
    expect(probes()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(probes()).toBe(2);
    await vi.advanceTimersByTimeAsync(RELAY_PROBE_SETTLE_MS + RELAY_PROBE_BACKOFF_MS[2]!);
    expect(probes()).toBe(3);
    await vi.advanceTimersByTimeAsync(RELAY_PROBE_SETTLE_MS + RELAY_PROBE_BACKOFF_MS[3]!);
    expect(probes()).toBe(4);
    await vi.advanceTimersByTimeAsync(RELAY_PROBE_SETTLE_MS + RELAY_PROBE_BACKOFF_MS[3]!);
    expect(probes()).toBe(5);

    h.session.recoverIfUnhealthy('online');
    h.connection.setIce('connected');
    await settle();
    await vi.advanceTimersByTimeAsync(RELAY_PROBE_BACKOFF_MS[0]!);
    expect(probes()).toBe(5);
  });

  it('counts a direct route that fails within three minutes as a failed probe', async () => {
    const { h, probes } = await relayedCall();
    await vi.advanceTimersByTimeAsync(RELAY_PROBE_BACKOFF_MS[0]!);
    expect(probes()).toBe(1);
    h.connection.stats.clear();
    await vi.advanceTimersByTimeAsync(RELAY_PROBE_SETTLE_MS);

    await vi.advanceTimersByTimeAsync(RELAY_PROBE_STABLE_MS / 2);
    h.connection.setIce('failed');
    relayed(h.connection);
    h.connection.setIce('connected');
    await settle();

    await vi.advanceTimersByTimeAsync(RELAY_PROBE_BACKOFF_MS[1]! - 1);
    expect(probes()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(probes()).toBe(2);
  });

  it('forgets the failed probes only after three minutes of a stable direct route', async () => {
    const { h, probes } = await relayedCall();
    await vi.advanceTimersByTimeAsync(RELAY_PROBE_BACKOFF_MS[0]! + RELAY_PROBE_SETTLE_MS + RELAY_PROBE_BACKOFF_MS[1]!);
    expect(probes()).toBe(2);
    h.connection.stats.clear();
    await vi.advanceTimersByTimeAsync(RELAY_PROBE_SETTLE_MS);

    await vi.advanceTimersByTimeAsync(RELAY_PROBE_STABLE_MS);
    relayed(h.connection);
    h.connection.setIce('connected');
    await settle();

    await vi.advanceTimersByTimeAsync(RELAY_PROBE_BACKOFF_MS[0]! - 1);
    expect(probes()).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(probes()).toBe(3);
  });
});
