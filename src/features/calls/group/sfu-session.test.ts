import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toApiError } from '@lib/api/api-error';
import { FakeSfuConnection, type FakeTransceiver } from '../../../test/fake-rtc';
import type { SfuApi, SfuTrackKind } from '../api/sfu-api';
import { FALLBACK_STUN } from '../lib/call-controller';
import { SCREEN_AUDIO_MAX_BITRATE, SCREEN_MAX_BITRATE } from '../lib/peer-session';
import type { FrameCrypto } from './frame-crypto';
import { SFU_DISCONNECTED_GRACE_MS, SfuSession, type SfuRemoteTrack } from './sfu-session';
import { AUDIO_SENDER_CAP, cameraEncodings } from './simulcast-layers';
import type { LinkStatus } from './topology-switch';

vi.mock('@config/env', () => ({ env: { apiUrl: 'https://api.test' } }));
vi.mock('@lib/i18n/app-i18n', () => ({ translate: (key: string) => key, hasTranslation: () => false }));

type PullResponse = Awaited<ReturnType<SfuApi['pull']>>;
type PullItem = Parameters<SfuApi['pull']>[0]['tracks'][number];

const ANSWER: RTCSessionDescriptionInit = { type: 'answer', sdp: 'v=0\r\n' };
const AUDIO_LEVEL = 'ssrc-audio-level';

const bobAudio: PullItem = { userId: 'bob', kind: 'audio' };
const carolCamera: PullItem = { userId: 'carol', kind: 'camera', layer: 'high' };
const daveAudio: PullItem = { userId: 'dave', kind: 'audio' };

function remoteOffer(...sections: Array<{ mid: string; kind: 'audio' | 'video'; direction?: string }>): RTCSessionDescriptionInit {
  const lines = sections.flatMap(({ mid, kind, direction = 'sendonly' }) => [`m=${kind} 9 UDP/TLS/RTP/SAVPF 111`, `a=mid:${mid}`, `a=${direction}`]);
  return { type: 'offer', sdp: ['v=0', ...lines, ''].join('\r\n') };
}

function pulled(tracks: PullResponse['tracks']): PullResponse {
  const sections = tracks.flatMap(({ mid, kind }) => (mid === null ? [] : [{ mid, kind: kind === 'audio' ? ('audio' as const) : ('video' as const) }]));
  return sections.length > 0
    ? { requiresImmediateRenegotiation: true, sessionDescription: remoteOffer(...sections), tracks }
    : { requiresImmediateRenegotiation: false, tracks };
}

const bobAudioOk = pulled([{ userId: 'bob', kind: 'audio', mid: '3' }]);

function apiError(code: string) {
  return toApiError({ code }, 'calls.notice.server-error');
}

function codec(mimeType: string): RTCRtpCodec {
  return { mimeType, clockRate: 90_000 };
}

const CAPABILITIES = {
  audio: ['audio/red', 'audio/PCMU', 'audio/opus'].map(codec),
  video: ['video/H264', 'video/VP8', 'video/rtx'].map(codec),
};

function mediaTrack(kind: 'audio' | 'video'): MediaStreamTrack {
  return { kind } as unknown as MediaStreamTrack;
}

const mic = mediaTrack('audio');
const cam = mediaTrack('video');
const screen = mediaTrack('video');

function closeRequests(api: ReturnType<typeof createApi>) {
  return api.close.mock.calls.map(([request]) => ({
    mids: request.mids,
    type: request.sessionDescription?.type,
    audioLevel: request.sessionDescription?.sdp?.includes(AUDIO_LEVEL),
  }));
}

function createApi(log: string[]) {
  return {
    openSession: vi.fn<SfuApi['openSession']>(() => Promise.resolve({ sessionId: 'session-1' })),
    publish: vi.fn<SfuApi['publish']>(({ tracks }) => {
      log.push('api.publish');
      return Promise.resolve({ sessionDescription: ANSWER, requiresImmediateRenegotiation: false, tracks: tracks.map((track) => ({ ...track, ok: true })) });
    }),
    pull: vi.fn<SfuApi['pull']>(() => {
      log.push('api.pull');
      return Promise.resolve(bobAudioOk);
    }),
    renegotiate: vi.fn<SfuApi['renegotiate']>(() => {
      log.push('api.renegotiate');
      return Promise.resolve();
    }),
    close: vi.fn<SfuApi['close']>(() => {
      log.push('api.close');
      return Promise.resolve({ sessionDescription: ANSWER, requiresImmediateRenegotiation: false });
    }),
    setLayers: vi.fn<SfuApi['setLayers']>(() => Promise.resolve()),
    abort: vi.fn<SfuApi['abort']>(),
  };
}

function createCrypto(log: string[], connections: FakeSfuConnection[]) {
  const receivers: Array<[string | null, string, string]> = [];
  const senders: Array<[unknown, string]> = [];
  const crypto: FrameCrypto = {
    attachSender: (sender, kind) => {
      log.push(`attachSender:${kind}`);
      senders.push([sender, kind]);
    },
    attachReceiver: (receiver, kind, senderId) => {
      log.push(`attachReceiver:${senderId}`);
      const transceiver = connections.at(-1)?.transceivers.find((candidate) => candidate.receiver === (receiver as unknown));
      receivers.push([transceiver?.mid ?? null, kind, senderId]);
    },
    setSendKey: () => undefined,
    addReceiveKey: () => undefined,
    forgetSender: () => undefined,
    onEvent: () => () => undefined,
    dispose: () => undefined,
  };
  return { crypto, receivers, senders };
}

function build() {
  const log: string[] = [];
  const connections: FakeSfuConnection[] = [];
  const statuses: LinkStatus[] = [];
  const remoteTracks: SfuRemoteTrack[] = [];
  const closedMids: string[] = [];
  const api = createApi(log);
  const { crypto, receivers, senders } = createCrypto(log, connections);
  const createConnection = vi.fn((config: RTCConfiguration) => {
    const connection = new FakeSfuConnection({ ...config }, log);
    connections.push(connection);
    return connection as unknown as RTCPeerConnection;
  });
  const session = new SfuSession({
    api,
    crypto,
    createConnection,
    codecCapabilities: (kind) => CAPABILITIES[kind],
    onRemoteTrack: (track) => {
      log.push(`remoteTrack:${track.userId}`);
      remoteTracks.push(track);
    },
    onRemoteTrackClosed: (mid) => closedMids.push(mid),
    onStatus: (status) => statuses.push(status),
  });
  const pc = () => {
    const connection = connections.at(-1);
    if (!connection) {
      throw new Error('no connection');
    }
    return connection;
  };
  const transceiver = (index: number): FakeTransceiver => {
    const found = pc().transceivers[index];
    if (!found) {
      throw new Error(`no transceiver ${index}`);
    }
    return found;
  };
  return { session, api, log, connections, statuses, remoteTracks, closedMids, receivers, senders, createConnection, pc, transceiver };
}

async function started() {
  const context = build();
  await context.session.start();
  context.log.length = 0;
  return context;
}

function publishedSdp(api: ReturnType<typeof createApi>, call = 0): string {
  return api.publish.mock.calls[call]?.[0].sessionDescription.sdp ?? '';
}

function publishedKinds(api: ReturnType<typeof createApi>): SfuTrackKind[] {
  return api.publish.mock.calls.flatMap(([input]) => input.tracks.map((track) => track.kind));
}

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('sfu session start', () => {
  it('opens a fresh server session and one bundled connection', async () => {
    const { session, api, createConnection } = build();

    await session.start();
    await session.start();

    expect(api.openSession.mock.calls).toEqual([[true]]);
    expect(createConnection.mock.calls).toEqual([[{ iceServers: [FALLBACK_STUN], bundlePolicy: 'max-bundle' }]]);
  });

  it('refuses to negotiate before the session is open', async () => {
    const { session, api } = build();

    await expect(session.publish('audio', mic)).rejects.toMatchObject({ code: 'groupCall.sfuFailed', fallbackKey: 'calls.notice.server-error' });
    await expect(session.getStats()).rejects.toMatchObject({ code: 'groupCall.sfuFailed' });
    expect(api.publish).not.toHaveBeenCalled();
  });
});

describe('sfu session publish', () => {
  it('publishes camera with h/l simulcast, VP8 only and the transform attached before the offer', async () => {
    const { session, api, log, transceiver } = await started();

    await expect(session.publish('camera', cam, cameraEncodings(3, 'none', false))).resolves.toBe(true);

    expect(transceiver(0).direction).toBe('sendonly');
    expect(transceiver(0).sendEncodings.map((encoding) => encoding.rid)).toEqual(['h', 'l']);
    expect(transceiver(0).codecs?.map((entry) => entry.mimeType)).toEqual(['video/VP8']);
    expect(log).toEqual(['attachSender:video', 'createOffer', 'setLocalDescription', 'api.publish', 'setRemoteDescription']);
    expect(api.publish.mock.calls[0]?.[0].tracks).toEqual([{ mid: '0', kind: 'camera' }]);
    expect(publishedSdp(api)).not.toContain(AUDIO_LEVEL);
  });

  it('keeps a paused high layer in the camera encodings', async () => {
    const { session, transceiver } = await started();

    await session.publish('camera', cam, cameraEncodings(5, 'video-low', false));

    expect(transceiver(0).sendEncodings).toMatchObject([
      { rid: 'h', active: false, scaleResolutionDownBy: 2 },
      { rid: 'l', active: true, scaleResolutionDownBy: 4 },
    ]);
  });

  it('sends and applies the offer without the audio level extension and with tuned voice parameters', async () => {
    const { session, api, pc } = await started();

    await session.publish('audio', mic);

    expect(publishedSdp(api)).not.toContain(AUDIO_LEVEL);
    expect(publishedSdp(api)).toContain('urn:ietf:params:rtp-hdrext:sdes:mid');
    expect(publishedSdp(api)).toContain('useinbandfec=1');
    expect(pc().localDescriptions.map((description) => description.sdp)).toEqual([publishedSdp(api)]);
  });

  it('falls back to the untuned offer when the browser refuses the tuned one', async () => {
    const { session, api, pc } = await started();
    vi.spyOn(pc(), 'setLocalDescription').mockImplementationOnce(() => Promise.reject(new Error('refused')));

    await session.publish('audio', mic);

    expect(publishedSdp(api)).not.toContain('useinbandfec=1');
    expect(publishedSdp(api)).not.toContain(AUDIO_LEVEL);
  });

  it('puts Opus first and caps the microphone with high priority', async () => {
    const { session, transceiver, senders } = await started();

    await session.publish('audio', mic);

    expect(transceiver(0).codecs?.[0]?.mimeType).toBe('audio/opus');
    expect(transceiver(0).sendEncodings).toEqual([AUDIO_SENDER_CAP]);
    expect(senders).toEqual([[transceiver(0).sender, 'audio']]);
  });

  it('stops negotiating the audio level extension where the browser allows it', async () => {
    const { session, pc } = await started();
    const setExtensions = vi.fn();
    const addTransceiver = pc().addTransceiver.bind(pc());
    vi.spyOn(pc(), 'addTransceiver').mockImplementation((source, init) =>
      Object.assign(addTransceiver(source, init), {
        getHeaderExtensionsToNegotiate: () => [
          { uri: 'urn:ietf:params:rtp-hdrext:ssrc-audio-level', direction: 'sendrecv' },
          { uri: 'urn:ietf:params:rtp-hdrext:sdes:mid', direction: 'sendrecv' },
        ],
        setHeaderExtensionsToNegotiate: setExtensions,
      }),
    );

    await session.publish('audio', mic);

    expect(setExtensions).toHaveBeenCalledWith([
      { uri: 'urn:ietf:params:rtp-hdrext:ssrc-audio-level', direction: 'stopped' },
      { uri: 'urn:ietf:params:rtp-hdrext:sdes:mid', direction: 'sendrecv' },
    ]);
  });

  it('publishes the screen as one capped layer that keeps its resolution', async () => {
    const { session, transceiver } = await started();

    await session.publish('screen', screen);

    expect(transceiver(0).sendEncodings).toEqual([{ maxBitrate: SCREEN_MAX_BITRATE, scaleResolutionDownBy: 1, priority: 'medium' }]);
    expect(transceiver(0).codecs?.map((entry) => entry.mimeType)).toEqual(['video/VP8']);
    expect(transceiver(0).sender.getParameters().degradationPreference).toBe('maintain-resolution');
  });

  it('publishes the screen audio as encrypted Opus with the screen audio cap', async () => {
    const { session, transceiver, senders } = await started();

    await expect(session.publish('screenAudio', mic)).resolves.toBe(true);

    expect(transceiver(0).codecs?.[0]?.mimeType).toBe('audio/opus');
    expect(transceiver(0).sendEncodings).toEqual([{ maxBitrate: SCREEN_AUDIO_MAX_BITRATE, priority: 'medium' }]);
    expect(senders).toEqual([[transceiver(0).sender, 'audio']]);
  });

  it('stops the transceiver and reports a track the server rejected', async () => {
    const { session, api, transceiver } = await started();
    api.publish.mockResolvedValueOnce({ sessionDescription: ANSWER, requiresImmediateRenegotiation: false, tracks: [{ mid: '0', kind: 'camera', ok: false }] });

    await expect(session.publish('camera', cam)).resolves.toBe(false);

    expect(transceiver(0).stopped).toBe(true);
  });

  it('rolls the offer back and silences the transceiver when publishing fails', async () => {
    const { session, api, log, pc, transceiver } = await started();
    api.publish.mockRejectedValueOnce(apiError('groupCall.screenBusy'));

    await expect(session.publish('screen', screen)).rejects.toMatchObject({ code: 'groupCall.screenBusy' });

    expect(log.at(-1)).toBe('rollback');
    expect(pc().signalingState).toBe('stable');
    expect(transceiver(0).direction).toBe('inactive');
    expect(transceiver(0).sender.track).toBeNull();
    await expect(session.publish('audio', mic)).resolves.toBe(true);
  });

  it('replaces the published track on the same sender', async () => {
    const { session, api, transceiver } = await started();
    const other = mediaTrack('audio');
    await session.publish('audio', mic);

    await session.replaceTrack('audio', other);
    await session.replaceTrack('camera', cam);

    expect(transceiver(0).sender.track).toBe(other);
    expect(api.publish).toHaveBeenCalledTimes(1);
  });

  it('changes simulcast scale without renegotiating', async () => {
    const { session, api, log, transceiver } = await started();
    await session.publish('camera', cam, cameraEncodings(3, 'none', false));
    log.length = 0;

    await session.setCameraEncodings(cameraEncodings(5, 'video-low', false));

    expect(transceiver(0).sender.parameterCalls).toHaveLength(1);
    expect(transceiver(0).sender.getParameters().encodings).toMatchObject([
      { rid: 'h', scaleResolutionDownBy: 2, active: false },
      { rid: 'l', scaleResolutionDownBy: 4, active: true },
    ]);
    expect(api.publish).toHaveBeenCalledTimes(1);
    expect(log).toEqual([]);
  });
});

describe('sfu session pull', () => {
  it('maps pulled mids to senders before tracks fire and decrypts with that sender id', async () => {
    const { session, api, log, receivers, remoteTracks } = await started();
    api.pull.mockResolvedValue(pulled([{ userId: 'bob', kind: 'audio', mid: '3' }, { userId: 'carol', kind: 'camera', mid: null }]));

    const result = await session.pull([bobAudio, carolCamera]);

    expect(receivers).toEqual([['3', 'audio', 'bob']]);
    expect(remoteTracks).toEqual([{ userId: 'bob', kind: 'audio', mid: '3', track: { kind: 'audio' } }]);
    expect(api.renegotiate.mock.calls.map(([request]) => request.sessionDescription.type)).toEqual(['answer']);
    expect(result.missing).toEqual([{ userId: 'carol', kind: 'camera' }]);
    expect(result.opened).toEqual([{ userId: 'bob', kind: 'audio', mid: '3', layer: null, source: null }]);
    expect(result.coverageFull).toBe(false);
    expect(session.openPulls()).toEqual(result.opened);
    expect(log).toEqual(['setRemoteDescription', 'attachReceiver:bob', 'remoteTrack:bob', 'createAnswer', 'setLocalDescription', 'api.renegotiate']);
  });

  it('decrypts camera and screen pulls as video and remembers the camera layer', async () => {
    const { session, api, receivers } = await started();
    api.pull.mockResolvedValueOnce(pulled([{ userId: 'carol', kind: 'camera', mid: '4' }, { userId: 'bob', kind: 'screen', mid: '5' }]));

    const result = await session.pull([carolCamera, { userId: 'bob', kind: 'screen' }]);

    expect(receivers).toEqual([['4', 'video', 'carol'], ['5', 'video', 'bob']]);
    expect(result.opened.map((pull) => pull.layer)).toEqual(['high', null]);
  });

  it('strips the audio level extension from answers too', async () => {
    const { session, api, pc } = await started();

    await session.pull([bobAudio]);

    const answer = api.renegotiate.mock.calls[0]?.[0].sessionDescription;
    expect(answer?.sdp).not.toContain(AUDIO_LEVEL);
    expect(pc().localDescriptions.at(-1)).toEqual(answer);
  });

  it('asks for nothing when there is nothing to pull', async () => {
    const { session, api } = await started();

    await expect(session.pull([])).resolves.toEqual({ opened: [], missing: [], coverageFull: false });

    expect(api.pull).not.toHaveBeenCalled();
  });

  it('retries a 404 batch item by item and reports full coverage without retrying', async () => {
    const { session, api } = await started();
    api.pull.mockRejectedValueOnce(apiError('groupCall.notFound')).mockResolvedValueOnce(bobAudioOk).mockRejectedValueOnce(apiError('groupCall.notFound'));

    expect(await session.pull([bobAudio, carolCamera])).toMatchObject({
      opened: [expect.objectContaining({ userId: 'bob' })],
      missing: [{ userId: 'carol', kind: 'camera' }],
    });
    expect(api.pull.mock.calls.map(([input]) => input.tracks)).toEqual([[bobAudio, carolCamera], [bobAudio], [carolCamera]]);

    api.pull.mockRejectedValueOnce(apiError('groupCall.leaseUnavailable'));
    expect(await session.pull([daveAudio])).toMatchObject({ coverageFull: true, missing: [] });
    expect(api.pull).toHaveBeenCalledTimes(4);
  });

  it('reports a single unknown track as missing without asking twice', async () => {
    const { session, api } = await started();
    api.pull.mockRejectedValueOnce(apiError('groupCall.notFound'));

    await expect(session.pull([carolCamera])).resolves.toEqual({ opened: [], missing: [{ userId: 'carol', kind: 'camera' }], coverageFull: false });

    expect(api.pull).toHaveBeenCalledTimes(1);
  });

  it('stops the item by item retry once coverage is full', async () => {
    const { session, api } = await started();
    api.pull.mockRejectedValueOnce(apiError('groupCall.notFound')).mockRejectedValueOnce(apiError('groupCall.leaseUnavailable'));

    await expect(session.pull([bobAudio, daveAudio])).resolves.toEqual({ opened: [], missing: [], coverageFull: true });

    expect(api.pull).toHaveBeenCalledTimes(2);
  });

  it('passes other errors on', async () => {
    const { session, api, statuses } = await started();
    api.pull.mockRejectedValueOnce(apiError('groupCall.sfuFailed'));

    await expect(session.pull([bobAudio])).rejects.toMatchObject({ code: 'groupCall.sfuFailed' });
    expect(statuses).toEqual(['connecting']);
  });

  it('reports failed so the session restarts when the server holds a pull it does not know', async () => {
    const { session, api, statuses } = await started();
    api.pull.mockRejectedValueOnce(apiError('groupCall.invalidState'));

    await expect(session.pull([bobAudio])).rejects.toMatchObject({ code: 'groupCall.invalidState' });
    expect(statuses.at(-1)).toBe('failed');
  });

  it('remembers the published source of each pull without sending it', async () => {
    const { session, api } = await started();

    const result = await session.pull([{ ...bobAudio, source: 'audio-b1' }]);

    expect(api.pull.mock.calls[0]?.[0]).toEqual({ tracks: [bobAudio] });
    expect(result.opened).toEqual([{ userId: 'bob', kind: 'audio', mid: '3', layer: null, source: 'audio-b1' }]);
  });

  it('answers sections it neither pulled nor published as inactive', async () => {
    const { session, api, pc } = await started();
    await session.publish('camera', cam);
    api.pull.mockResolvedValueOnce({
      requiresImmediateRenegotiation: true,
      sessionDescription: remoteOffer({ mid: '3', kind: 'audio' }, { mid: '5', kind: 'audio' }),
      tracks: [{ userId: 'bob', kind: 'audio', mid: '3' }],
    });

    await session.pull([bobAudio]);

    expect(pc().transceivers.map((transceiver) => [transceiver.mid, transceiver.direction])).toEqual([
      ['0', 'sendonly'],
      ['3', 'recvonly'],
      ['5', 'inactive'],
    ]);
  });

  it('rolls a remote offer back when it cannot be answered and closes the pulls it added on the server', async () => {
    const { session, api, log, pc, closedMids, statuses } = await started();
    vi.spyOn(pc(), 'createAnswer').mockRejectedValueOnce(new Error('no answer'));

    await expect(session.pull([bobAudio])).rejects.toThrow('no answer');

    expect(log).toContain('rollback');
    expect(pc().signalingState).toBe('stable');
    expect(session.openPulls()).toEqual([]);
    expect(closedMids).toEqual(['3']);
    expect(api.close).toHaveBeenCalledWith({ mids: ['3'] });
    expect(statuses).toEqual(['connecting']);
  });

  it('reports failed when the server keeps the pulls it could not answer', async () => {
    const { session, api, pc, statuses } = await started();
    vi.spyOn(pc(), 'createAnswer').mockRejectedValueOnce(new Error('no answer'));
    api.close.mockRejectedValueOnce(apiError('groupCall.sfuFailed'));

    await expect(session.pull([bobAudio])).rejects.toThrow('no answer');

    expect(session.openPulls()).toEqual([]);
    expect(statuses.at(-1)).toBe('failed');
  });

  it('serialises negotiations', async () => {
    const { session, api, log } = await started();
    const answer = deferred<Awaited<ReturnType<SfuApi['publish']>>>();
    api.publish.mockImplementationOnce(() => {
      log.push('api.publish');
      return answer.promise;
    });

    const both = Promise.all([session.publish('audio', mic), session.pull([bobAudio])]);
    await vi.waitFor(() => expect(log).toContain('api.publish'));
    expect(api.pull).not.toHaveBeenCalled();
    answer.resolve({ sessionDescription: ANSWER, requiresImmediateRenegotiation: false, tracks: [{ mid: '0', kind: 'audio', ok: true }] });
    await both;

    expect(log.indexOf('api.pull')).toBeGreaterThan(log.indexOf('setRemoteDescription'));
  });
});

describe('sfu session close of tracks', () => {
  it('unpublishes by silencing the transceiver and closing it with a new offer', async () => {
    const { session, api, log, transceiver, pc } = await started();
    await session.publish('camera', cam);
    log.length = 0;

    await session.unpublish('camera');
    await session.unpublish('camera');

    expect(transceiver(0).stopped).toBe(true);
    expect(transceiver(0).sender.track).toBeNull();
    expect(closeRequests(api)).toEqual([{ mids: ['0'], type: 'offer', audioLevel: false }]);
    expect(log).toEqual(['createOffer', 'setLocalDescription', 'api.close', 'setRemoteDescription']);
    expect(pc().signalingState).toBe('stable');
  });

  it('can retry an unpublish the server did not take', async () => {
    const { session, api, pc } = await started();
    await session.publish('screen', screen);
    api.close.mockRejectedValueOnce(apiError('groupCall.sfuFailed'));

    await expect(session.unpublish('screen')).rejects.toMatchObject({ code: 'groupCall.sfuFailed' });
    expect(pc().signalingState).toBe('stable');
    await session.unpublish('screen');

    expect(api.close).toHaveBeenCalledTimes(2);
  });

  it('closes pulls, reports each one and ignores mids it does not hold', async () => {
    const { session, api, closedMids, transceiver } = await started();
    await session.pull([bobAudio]);

    await session.closePulls(['3', '3', '9']);
    await session.closePulls(['3']);

    expect(transceiver(0).direction).toBe('inactive');
    expect(closeRequests(api).map(({ mids, type }) => ({ mids, type }))).toEqual([{ mids: ['3'], type: 'offer' }]);
    expect(closedMids).toEqual(['3']);
    expect(session.openPulls()).toEqual([]);
  });

  it('closes a pull without an offer when it has no transceiver and answers the server offer', async () => {
    const { session, api, log, closedMids } = await started();
    api.pull.mockResolvedValueOnce({ requiresImmediateRenegotiation: false, tracks: [{ userId: 'bob', kind: 'audio', mid: '7' }] });
    await session.pull([bobAudio]);
    api.close.mockResolvedValueOnce({ requiresImmediateRenegotiation: true, sessionDescription: remoteOffer({ mid: '7', kind: 'audio', direction: 'inactive' }) });
    log.length = 0;

    await session.closePulls(['7']);

    expect(api.close).toHaveBeenCalledWith({ mids: ['7'] });
    expect(log).toEqual(['setRemoteDescription', 'createAnswer', 'setLocalDescription', 'api.renegotiate']);
    expect(closedMids).toEqual(['7']);
  });

  it('keeps a pull open when closing it fails', async () => {
    const { session, api, closedMids, pc } = await started();
    await session.pull([bobAudio]);
    api.close.mockRejectedValueOnce(apiError('groupCall.sfuFailed'));

    await expect(session.closePulls(['3'])).rejects.toMatchObject({ code: 'groupCall.sfuFailed' });

    expect(pc().signalingState).toBe('stable');
    expect(closedMids).toEqual([]);
    expect(session.openPulls().map((pull) => pull.mid)).toEqual(['3']);
  });

  it('restores the previous directions when the server refuses a close', async () => {
    const { session, api, pc } = await started();
    await session.publish('camera', cam);
    await session.pull([bobAudio]);
    api.close.mockRejectedValue(apiError('groupCall.sfuFailed'));

    await expect(session.closePulls(['3'])).rejects.toMatchObject({ code: 'groupCall.sfuFailed' });
    await expect(session.unpublish('camera')).rejects.toMatchObject({ code: 'groupCall.sfuFailed' });

    expect(pc().transceivers.map((transceiver) => [transceiver.mid, transceiver.direction])).toEqual([
      ['0', 'sendonly'],
      ['3', 'recvonly'],
    ]);
  });

  it('closes one by one after a 404 and drops the pulls the server already closed', async () => {
    const { session, api, closedMids, pc } = await started();
    api.pull.mockResolvedValueOnce(pulled([{ userId: 'bob', kind: 'audio', mid: '3' }, { userId: 'carol', kind: 'camera', mid: '4' }]));
    await session.pull([bobAudio, carolCamera]);
    api.close
      .mockRejectedValueOnce(apiError('groupCall.notFound'))
      .mockResolvedValueOnce({ sessionDescription: ANSWER, requiresImmediateRenegotiation: false })
      .mockRejectedValueOnce(apiError('groupCall.notFound'));

    await session.closePulls(['3', '4']);

    expect(api.close.mock.calls.map(([input]) => input.mids)).toEqual([['3', '4'], ['3'], ['4']]);
    expect(closedMids).toEqual(['3', '4']);
    expect(session.openPulls()).toEqual([]);
    expect(pc().signalingState).toBe('stable');
  });

  it('keeps the pulls when one by one closing fails for another reason', async () => {
    const { session, api, closedMids } = await started();
    api.pull.mockResolvedValueOnce(pulled([{ userId: 'bob', kind: 'audio', mid: '3' }, { userId: 'carol', kind: 'camera', mid: '4' }]));
    await session.pull([bobAudio, carolCamera]);
    api.close.mockRejectedValueOnce(apiError('groupCall.notFound')).mockRejectedValueOnce(apiError('groupCall.sfuFailed'));

    await expect(session.closePulls(['3', '4'])).rejects.toMatchObject({ code: 'groupCall.sfuFailed' });

    expect(closedMids).toEqual([]);
    expect(session.openPulls().map((pull) => pull.mid)).toEqual(['3', '4']);
  });

  it('receives again on a reused mid', async () => {
    const { session, api, receivers, transceiver } = await started();
    await session.pull([bobAudio]);
    api.close.mockImplementationOnce(() => Promise.resolve({ requiresImmediateRenegotiation: true, sessionDescription: remoteOffer({ mid: '3', kind: 'audio', direction: 'inactive' }) }));
    await session.closePulls(['3']);
    api.pull.mockResolvedValueOnce(pulled([{ userId: 'dave', kind: 'audio', mid: '3' }]));

    await session.pull([daveAudio]);

    expect(transceiver(0).direction).toBe('recvonly');
    expect(receivers.at(-1)).toEqual(['3', 'audio', 'dave']);
  });

  it('changes layers of the pulls it holds', async () => {
    const { session, api } = await started();
    api.pull.mockResolvedValueOnce(pulled([{ userId: 'carol', kind: 'camera', mid: '4' }]));
    await session.pull([carolCamera]);

    await session.setLayers([{ mid: '4', layer: 'low' }, { mid: '9', layer: 'low' }]);
    await session.setLayers([{ mid: '9', layer: 'high' }]);

    expect(api.setLayers.mock.calls).toEqual([[{ tracks: [{ mid: '4', layer: 'low' }] }]]);
    expect(session.openPulls()).toEqual([{ userId: 'carol', kind: 'camera', mid: '4', layer: 'low', source: null }]);
  });
});

describe('sfu session status', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('follows the connection state without repeating itself', async () => {
    const { pc, statuses } = await started();

    pc().setConnectionState('connecting');
    pc().setConnectionState('connected');
    pc().setConnectionState('failed');

    expect(statuses).toEqual(['connecting', 'connected', 'failed']);
  });

  it('tolerates a short disconnect', async () => {
    const { pc, statuses } = await started();
    pc().setConnectionState('connected');

    pc().setConnectionState('disconnected');
    vi.advanceTimersByTime(SFU_DISCONNECTED_GRACE_MS - 1);
    pc().setConnectionState('connected');
    vi.advanceTimersByTime(SFU_DISCONNECTED_GRACE_MS);

    expect(statuses).toEqual(['connecting', 'connected']);
  });

  it('reports failed after a long disconnect', async () => {
    const { pc, statuses } = await started();
    pc().setConnectionState('connected');

    pc().setConnectionState('disconnected');
    vi.advanceTimersByTime(SFU_DISCONNECTED_GRACE_MS - 1);
    expect(statuses.at(-1)).toBe('connected');
    vi.advanceTimersByTime(1);

    expect(statuses.at(-1)).toBe('failed');
  });
});

describe('sfu session restart', () => {
  it('opens a new session and connection, republishes the current tracks and drops old pulls', async () => {
    const { session, api, connections, closedMids, statuses, transceiver } = await started();
    const newMic = mediaTrack('audio');
    await session.publish('audio', mic);
    await session.publish('camera', cam, cameraEncodings(3, 'none', false));
    await session.publish('screen', screen);
    await session.unpublish('screen');
    await session.replaceTrack('audio', newMic);
    await session.setCameraEncodings(cameraEncodings(5, 'none', false));
    api.pull.mockResolvedValueOnce(pulled([{ userId: 'bob', kind: 'audio', mid: '8' }]));
    await session.pull([bobAudio]);
    connections[0]?.setConnectionState('failed');
    api.publish.mockClear();

    await session.restart();

    expect(api.openSession.mock.calls).toEqual([[true], [true]]);
    expect(connections).toHaveLength(2);
    expect(connections[0]?.closed).toBe(true);
    expect(publishedKinds(api)).toEqual(['audio', 'camera']);
    expect(transceiver(0).sender.track).toBe(newMic);
    expect(transceiver(1).sendEncodings).toMatchObject([{ rid: 'h', scaleResolutionDownBy: 2 }, { rid: 'l', scaleResolutionDownBy: 4 }]);
    expect(closedMids).toEqual(['8']);
    expect(session.openPulls()).toEqual([]);
    expect(statuses).toEqual(['connecting', 'failed', 'connecting']);
  });

  it('ignores events from the connection it replaced', async () => {
    const { session, connections, statuses, receivers } = await started();
    await session.publish('audio', mic);

    await session.restart();
    connections[0]?.setConnectionState('failed');
    connections[0]?.fireTrack('0', { kind: 'audio' });

    expect(statuses).toEqual(['connecting']);
    expect(receivers).toEqual([]);
  });

  it('keeps the current connection when the server refuses the restart', async () => {
    const { session, api, connections, closedMids } = await started();
    await session.pull([bobAudio]);
    api.openSession.mockRejectedValueOnce(apiError('rateLimit.api'));

    await expect(session.restart()).rejects.toMatchObject({ code: 'rateLimit.api' });

    expect(connections).toHaveLength(1);
    expect(connections[0]?.closed).toBe(false);
    expect(closedMids).toEqual([]);
    expect(session.openPulls()).toHaveLength(1);
  });

  it('keeps unpublished tracks for the next restart when republishing fails', async () => {
    const { session, api } = await started();
    await session.publish('audio', mic);
    await session.publish('camera', cam);
    api.publish.mockClear();
    api.publish.mockRejectedValueOnce(apiError('groupCall.sfuFailed'));

    await expect(session.restart()).rejects.toMatchObject({ code: 'groupCall.sfuFailed' });
    api.publish.mockClear();
    await session.restart();

    expect(publishedKinds(api)).toEqual(['audio', 'camera']);
  });

  it('closes the half-built connection and reports failed when republishing fails after the server session opened', async () => {
    const { session, api, connections, statuses } = await started();
    await session.publish('audio', mic);
    api.publish.mockClear();
    api.publish.mockRejectedValueOnce(apiError('groupCall.sfuFailed'));

    await expect(session.restart()).rejects.toMatchObject({ code: 'groupCall.sfuFailed' });

    expect(connections).toHaveLength(2);
    expect(connections[0]?.closed).toBe(true);
    expect(connections[1]?.closed).toBe(true);
    expect(statuses.at(-1)).toBe('failed');
    await session.restart();
    expect(connections).toHaveLength(3);
  });

  it('fails when the server rejects a republished track, after trying the others', async () => {
    const { session, api } = await started();
    await session.publish('audio', mic);
    await session.publish('camera', cam);
    api.publish.mockClear();
    api.publish.mockResolvedValueOnce({ sessionDescription: ANSWER, requiresImmediateRenegotiation: false, tracks: [{ mid: '0', kind: 'audio', ok: false }] });

    await expect(session.restart()).rejects.toMatchObject({ code: 'groupCall.sfuFailed' });

    expect(publishedKinds(api)).toEqual(['audio', 'camera']);
  });

  it('aborts the request in flight and fails the work queued before it', async () => {
    const { session, api, connections } = await started();
    const pulling = deferred<PullResponse>();
    api.pull.mockReturnValueOnce(pulling.promise);
    api.abort.mockImplementationOnce(() => pulling.resolve(bobAudioOk));

    const pull = session.pull([bobAudio]);
    await vi.waitFor(() => expect(api.pull).toHaveBeenCalled());
    const layers = session.setLayers([{ mid: '3', layer: 'low' }]);
    const restart = session.restart();

    await expect(layers).rejects.toMatchObject({ code: 'groupCall.sfuFailed' });
    await pull;
    await restart;
    expect(api.abort).toHaveBeenCalledTimes(1);
    expect(api.setLayers).not.toHaveBeenCalled();
    expect(connections).toHaveLength(2);
  });

  it('opens the connection when the first start failed', async () => {
    const { session, api, connections } = build();
    api.openSession.mockRejectedValueOnce(apiError('groupCall.sfuFailed'));
    await expect(session.start()).rejects.toMatchObject({ code: 'groupCall.sfuFailed' });

    await session.restart();

    expect(connections).toHaveLength(1);
    await expect(session.publish('audio', mic)).resolves.toBe(true);
  });
});

describe('sfu session close', () => {
  it('returns the connection stats', async () => {
    const { session, pc } = await started();
    pc().stats.set('pair', { type: 'candidate-pair' });

    await expect(session.getStats()).resolves.toBe(pc().stats);
  });

  it('closes the connection, stops reporting and refuses further work', async () => {
    vi.useFakeTimers();
    const { session, api, pc, statuses, closedMids, createConnection } = await started();
    await session.pull([bobAudio]);
    pc().setConnectionState('disconnected');

    session.close();
    vi.advanceTimersByTime(SFU_DISCONNECTED_GRACE_MS);
    vi.useRealTimers();

    expect(api.abort).toHaveBeenCalled();

    expect(pc().closed).toBe(true);
    expect(statuses).toEqual(['connecting']);
    expect(closedMids).toEqual([]);
    expect(session.openPulls()).toEqual([]);
    await expect(session.publish('audio', mic)).rejects.toMatchObject({ code: 'groupCall.sfuFailed' });
    await expect(session.restart()).rejects.toMatchObject({ code: 'groupCall.sfuFailed' });
    await expect(session.start()).rejects.toMatchObject({ code: 'groupCall.sfuFailed' });
    expect(createConnection).toHaveBeenCalledTimes(1);
    expect(api.openSession).toHaveBeenCalledTimes(1);
  });

  it('drops the answer to a request that was pending when it closed', async () => {
    const { session, api, remoteTracks, closedMids } = await started();
    await session.pull([bobAudio]);
    const closing = deferred<Awaited<ReturnType<SfuApi['close']>>>();
    api.close.mockReturnValueOnce(closing.promise);

    const close = session.closePulls(['3']);
    await vi.waitFor(() => expect(api.close).toHaveBeenCalled());
    session.close();
    closing.resolve({ sessionDescription: ANSWER, requiresImmediateRenegotiation: false });

    await expect(close).rejects.toMatchObject({ code: 'groupCall.sfuFailed' });
    expect(closedMids).toEqual([]);
    expect(remoteTracks).toHaveLength(1);
  });

  it('keeps no pull that was answered after it closed', async () => {
    const { session, api, remoteTracks } = await started();
    const pulling = deferred<PullResponse>();
    api.pull.mockReturnValueOnce(pulling.promise);

    const pull = session.pull([bobAudio]);
    await vi.waitFor(() => expect(api.pull).toHaveBeenCalled());
    session.close();
    pulling.resolve(bobAudioOk);

    await expect(pull).rejects.toMatchObject({ code: 'groupCall.sfuFailed' });
    expect(session.openPulls()).toEqual([]);
    expect(remoteTracks).toEqual([]);
  });

  it('does not open a connection when closed while the session request is pending', async () => {
    const { session, api, createConnection } = build();
    const opening = deferred<{ sessionId: string }>();
    api.openSession.mockReturnValueOnce(opening.promise);

    const start = session.start();
    await vi.waitFor(() => expect(api.openSession).toHaveBeenCalled());
    session.close();
    opening.resolve({ sessionId: 'session-1' });

    await expect(start).rejects.toMatchObject({ code: 'groupCall.sfuFailed' });
    expect(createConnection).not.toHaveBeenCalled();
  });
});
