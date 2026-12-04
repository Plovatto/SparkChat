import { afterEach, describe, expect, it, vi } from 'vitest';
import type { postSignedJson } from '@lib/api/session-auth';
import { createSfuApi, SFU_REQUEST_TIMEOUT_MS, type SfuApi } from './sfu-api';

vi.mock('@config/env', () => ({ env: { apiUrl: 'https://api.test' } }));
vi.mock('@lib/i18n/app-i18n', () => ({ translate: (key: string) => key, hasTranslation: () => false }));

const AUTH = { userId: 'user-1', sessionToken: 'token' };
const CALL_ID = 'call-1';
const DEVICE = 'device-1';
const BASE = `/api/group-calls/${CALL_ID}/sfu`;
const OFFER: RTCSessionDescriptionInit = { type: 'offer', sdp: 'v=0' };
const ANSWER: RTCSessionDescriptionInit = { type: 'answer', sdp: 'v=0' };
const ONE_PULL: Parameters<SfuApi['pull']>[0] = { tracks: [{ userId: 'bob', kind: 'camera', layer: 'low' }] };
const PULLED = { requiresImmediateRenegotiation: true, sessionDescription: OFFER, tracks: [{ userId: 'bob', kind: 'camera', mid: '3' }] };

function build() {
  const post = vi.fn<typeof postSignedJson>();
  const api = createSfuApi({ auth: AUTH, callId: CALL_ID, device: DEVICE, post });
  const respond = (status: number, body?: unknown) => {
    post.mockImplementation(() => Promise.resolve(new Response(body === undefined ? null : JSON.stringify(body), { status })));
  };
  return { api, post, respond };
}

function mids(count: number): string[] {
  return Array.from({ length: count }, (_, index) => String(index));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('sfu api requests', () => {
  it('posts each route with the device and the call id in the path', async () => {
    const { api, post, respond } = build();
    respond(200, PULLED);

    await api.pull(ONE_PULL);

    expect(post).toHaveBeenCalledWith(AUTH, `${BASE}/pull`, { tracks: [{ userId: 'bob', kind: 'camera', layer: 'low' }], device: DEVICE }, expect.any(AbortSignal));
  });

  it('opens a session and sends restart only when given', async () => {
    const { api, post, respond } = build();
    respond(200, { sessionId: 'session-1' });

    await expect(api.openSession()).resolves.toEqual({ sessionId: 'session-1' });
    await api.openSession(true);

    expect(post.mock.calls[0]?.slice(1, 3)).toStrictEqual([`${BASE}/session`, { device: DEVICE }]);
    expect(post.mock.calls[1]?.slice(1, 3)).toStrictEqual([`${BASE}/session`, { restart: true, device: DEVICE }]);
  });

  it('publishes tracks and returns each result with the answer', async () => {
    const { api, post, respond } = build();
    const result = { requiresImmediateRenegotiation: false, sessionDescription: ANSWER, tracks: [{ mid: '0', kind: 'audio', ok: true }] };
    respond(200, result);

    await expect(api.publish({ sessionDescription: OFFER, tracks: [{ mid: '0', kind: 'audio' }] })).resolves.toEqual(result);

    expect(post).toHaveBeenCalledWith(AUTH, `${BASE}/publish`, { sessionDescription: OFFER, tracks: [{ mid: '0', kind: 'audio' }], device: DEVICE }, expect.any(AbortSignal));
  });

  it('returns pulled tracks, including the ones without a mid', async () => {
    const { api, respond } = build();
    const result = { ...PULLED, tracks: [{ userId: 'bob', kind: 'screen', mid: null }] };
    respond(200, result);

    await expect(api.pull(ONE_PULL)).resolves.toEqual(result);
  });

  it('closes tracks with and without an offer', async () => {
    const { api, post, respond } = build();
    respond(200, { requiresImmediateRenegotiation: false });

    await expect(api.close({ mids: ['0'] })).resolves.toEqual({ requiresImmediateRenegotiation: false });
    await api.close({ mids: ['1'], sessionDescription: OFFER });

    expect(post.mock.calls[0]?.slice(1, 3)).toStrictEqual([`${BASE}/close`, { mids: ['0'], device: DEVICE }]);
    expect(post.mock.calls[1]?.slice(1, 3)).toStrictEqual([`${BASE}/close`, { mids: ['1'], sessionDescription: OFFER, device: DEVICE }]);
  });

  it('expects no content from renegotiate and layers', async () => {
    const { api, post, respond } = build();
    respond(204);

    await expect(api.renegotiate({ sessionDescription: ANSWER })).resolves.toBeUndefined();
    await expect(api.setLayers({ tracks: [{ mid: '3', layer: 'high' }] })).resolves.toBeUndefined();

    expect(post.mock.calls[0]?.slice(1, 3)).toStrictEqual([`${BASE}/renegotiate`, { sessionDescription: ANSWER, device: DEVICE }]);
    expect(post.mock.calls[1]?.slice(1, 3)).toStrictEqual([`${BASE}/layers`, { tracks: [{ mid: '3', layer: 'high' }], device: DEVICE }]);
  });

  it('sends a signed json post by default', async () => {
    const fetchSpy = vi.fn<typeof fetch>(() => Promise.resolve(new Response(JSON.stringify({ sessionId: 'session-1' }))));
    vi.stubGlobal('fetch', fetchSpy);

    await createSfuApi({ auth: AUTH, callId: CALL_ID, device: DEVICE }).openSession();

    const [url, init] = fetchSpy.mock.calls[0] ?? [];
    expect(url).toBe(`https://api.test${BASE}/session`);
    expect(init?.method).toBe('POST');
    expect(init?.body).toBe(JSON.stringify({ device: DEVICE }));
    const headers = new Headers(init?.headers);
    expect(headers.get('Content-Type')).toBe('application/json');
    expect(headers.get('Authorization')).toBe('Bearer user-1:token');
  });
});

describe('sfu api cancellation', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function hanging(post: ReturnType<typeof build>['post']): AbortSignal[] {
    const signals: AbortSignal[] = [];
    post.mockImplementation((_auth, _path, _body, signal) => {
      if (signal) {
        signals.push(signal);
      }
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    });
    return signals;
  }

  it('aborts the requests in flight and keeps working for the next ones', async () => {
    const { api, post, respond } = build();
    const signals = hanging(post);

    const pending = api.openSession(true);
    api.abort();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(signals[0]?.aborted).toBe(true);
    respond(200, { sessionId: 'session-2' });
    await expect(api.openSession()).resolves.toEqual({ sessionId: 'session-2' });
    expect(post.mock.calls[1]?.[3]?.aborted).toBe(false);
  });

  it('gives up on a request the server never answers', async () => {
    vi.useFakeTimers();
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((delay) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), delay);
      return controller.signal;
    });
    const { api, post } = build();
    const signals = hanging(post);

    const pending = api.renegotiate({ sessionDescription: ANSWER });
    const failed = expect(pending).rejects.toBeDefined();
    await vi.advanceTimersByTimeAsync(SFU_REQUEST_TIMEOUT_MS);

    await failed;
    expect(signals[0]?.aborted).toBe(true);
  });
});

describe('sfu api guards', () => {
  const invalid: [string, (api: SfuApi) => Promise<unknown>][] = [
    ['publish without tracks', (api) => api.publish({ sessionDescription: OFFER, tracks: [] })],
    ['publish with 4 tracks', (api) => api.publish({ sessionDescription: OFFER, tracks: mids(4).map((mid) => ({ mid, kind: 'audio' })) })],
    ['pull without tracks', (api) => api.pull({ tracks: [] })],
    ['pull with 17 tracks', (api) => api.pull({ tracks: mids(17).map((userId) => ({ userId, kind: 'audio' })) })],
    ['layers without tracks', (api) => api.setLayers({ tracks: [] })],
    ['layers with 17 tracks', (api) => api.setLayers({ tracks: mids(17).map((mid) => ({ mid, layer: 'low' })) })],
    ['close without mids', (api) => api.close({ mids: [] })],
    ['close with 65 mids', (api) => api.close({ mids: mids(65) })],
    ['close with repeated mids', (api) => api.close({ mids: ['1', '1'] })],
  ];

  it.each(invalid)('rejects %s without a request', async (_name, run) => {
    const { api, post } = build();

    await expect(run(api)).rejects.toMatchObject({ code: 'validation.invalidPayload', fallbackKey: 'calls.notice.server-error' });
    expect(post).not.toHaveBeenCalled();
  });

  it('accepts the largest batches', async () => {
    const { api, post, respond } = build();
    respond(200, { requiresImmediateRenegotiation: false });

    await api.close({ mids: mids(64) });
    respond(204);
    await api.setLayers({ tracks: mids(16).map((mid) => ({ mid, layer: 'low' })) });

    expect(post).toHaveBeenCalledTimes(2);
  });
});

describe('sfu api failures', () => {
  it('throws an ApiError with the server code', async () => {
    const { api, respond } = build();
    respond(409, { code: 'groupCall.leaseUnavailable' });

    await expect(api.pull(ONE_PULL)).rejects.toMatchObject({ name: 'ApiError', code: 'groupCall.leaseUnavailable', fallbackKey: 'calls.notice.server-error' });
  });

  it('falls back to the call notice when the error body is not json', async () => {
    const { api, post } = build();
    post.mockResolvedValue(new Response('boom', { status: 502 }));

    await expect(api.renegotiate({ sessionDescription: ANSWER })).rejects.toMatchObject({ name: 'ApiError', message: 'calls.notice.server-error' });
  });

  const malformed: [string, number, unknown, (api: SfuApi) => Promise<unknown>][] = [
    ['a session without an id', 200, {}, (api) => api.openSession()],
    ['a body that is not an object', 200, 'ok', (api) => api.openSession()],
    ['pull tracks that are not a list', 200, { tracks: 'x' }, (api) => api.pull(ONE_PULL)],
    ['a pull without the renegotiation flag', 200, { tracks: [] }, (api) => api.pull(ONE_PULL)],
    ['a pulled track with an unknown kind', 200, { ...PULLED, tracks: [{ userId: 'bob', kind: 'video', mid: '1' }] }, (api) => api.pull(ONE_PULL)],
    ['a pulled track without a mid field', 200, { ...PULLED, tracks: [{ userId: 'bob', kind: 'audio' }] }, (api) => api.pull(ONE_PULL)],
    ['a description without sdp', 200, { ...PULLED, sessionDescription: { type: 'offer' } }, (api) => api.pull(ONE_PULL)],
    ['a published track without a result', 200, { requiresImmediateRenegotiation: false, tracks: [{ mid: '0', kind: 'audio' }] }, (api) => api.publish({ sessionDescription: OFFER, tracks: [{ mid: '0', kind: 'audio' }] })],
    ['a close with an unknown description type', 200, { requiresImmediateRenegotiation: false, sessionDescription: { type: 'rollback', sdp: 'v=0' } }, (api) => api.close({ mids: ['0'] })],
    ['content where renegotiate expects none', 200, {}, (api) => api.renegotiate({ sessionDescription: ANSWER })],
    ['content where layers expects none', 200, {}, (api) => api.setLayers({ tracks: [{ mid: '0', layer: 'low' }] })],
  ];

  it.each(malformed)('rejects %s', async (_name, status, body, run) => {
    const { api, respond } = build();
    respond(status, body);

    await expect(run(api)).rejects.toMatchObject({ code: 'groupCall.sfuFailed', fallbackKey: 'calls.notice.server-error' });
  });
});
