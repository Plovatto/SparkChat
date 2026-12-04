import { isRecord, toApiError, type ApiError } from '@lib/api/api-error';
import { postSignedJson, type SessionAuth } from '@lib/api/session-auth';

export type SfuTrackKind = 'audio' | 'camera' | 'screen' | 'screenAudio';
export type SimulcastLayer = 'high' | 'low';

export const SFU_TRACK_KINDS: readonly SfuTrackKind[] = ['audio', 'camera', 'screen', 'screenAudio'];

export function carriesAudio(kind: SfuTrackKind): boolean {
  return kind === 'audio' || kind === 'screenAudio';
}

export interface SfuNegotiation {
  sessionDescription?: RTCSessionDescriptionInit;
  requiresImmediateRenegotiation: boolean;
}

interface PublishedTrack {
  mid: string;
  kind: SfuTrackKind;
  ok: boolean;
}

interface PulledTrack {
  userId: string;
  kind: SfuTrackKind;
  mid: string | null;
}

export interface SfuApi {
  openSession(restart?: true): Promise<{ sessionId: string }>;
  publish(input: { sessionDescription: RTCSessionDescriptionInit; tracks: { mid: string; kind: SfuTrackKind }[] }): Promise<SfuNegotiation & { tracks: PublishedTrack[] }>;
  pull(input: { tracks: { userId: string; kind: SfuTrackKind; layer?: SimulcastLayer }[] }): Promise<SfuNegotiation & { tracks: PulledTrack[] }>;
  renegotiate(input: { sessionDescription: RTCSessionDescriptionInit }): Promise<void>;
  close(input: { mids: string[]; sessionDescription?: RTCSessionDescriptionInit }): Promise<SfuNegotiation>;
  setLayers(input: { tracks: { mid: string; layer: SimulcastLayer }[] }): Promise<void>;
  abort(): void;
}

type SfuOperation = 'session' | 'publish' | 'pull' | 'renegotiate' | 'close' | 'layers';
type Reader<T> = (data: Record<string, unknown>) => T | null;

export const SFU_REQUEST_TIMEOUT_MS = 8_000;

const FAILURE_KEY = 'calls.notice.server-error';
const MAX_PUBLISH_TRACKS = 3;
const MAX_BATCH_TRACKS = 16;
const MAX_CLOSE_MIDS = 64;

function sfuError(code: 'validation.invalidPayload' | 'groupCall.sfuFailed'): ApiError {
  return toApiError({ code }, FAILURE_KEY);
}

function requireBatch(size: number, max: number): void {
  if (size < 1 || size > max) {
    throw sfuError('validation.invalidPayload');
  }
}

function requestSignal(session: AbortSignal): AbortSignal {
  if (typeof AbortSignal.any === 'function' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.any([session, AbortSignal.timeout(SFU_REQUEST_TIMEOUT_MS)]);
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, SFU_REQUEST_TIMEOUT_MS);
  session.addEventListener('abort', abort, { once: true });
  controller.signal.addEventListener(
    'abort',
    () => {
      clearTimeout(timer);
      session.removeEventListener('abort', abort);
    },
    { once: true },
  );
  if (session.aborted) {
    abort();
  }
  return controller.signal;
}

function isTrackKind(value: unknown): value is SfuTrackKind {
  return SFU_TRACK_KINDS.some((kind) => kind === value);
}

function readList<T>(value: unknown, read: Reader<T>): T[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const items: T[] = [];
  for (const entry of value) {
    const item = isRecord(entry) ? read(entry) : null;
    if (item === null) {
      return null;
    }
    items.push(item);
  }
  return items;
}

const readSession: Reader<{ sessionId: string }> = ({ sessionId }) => (typeof sessionId === 'string' && sessionId ? { sessionId } : null);

const readDescription: Reader<RTCSessionDescriptionInit> = ({ type, sdp }) =>
  (type === 'offer' || type === 'answer') && typeof sdp === 'string' && sdp ? { type, sdp } : null;

const readNegotiation: Reader<SfuNegotiation> = ({ sessionDescription, requiresImmediateRenegotiation }) => {
  if (typeof requiresImmediateRenegotiation !== 'boolean') {
    return null;
  }
  if (sessionDescription === undefined) {
    return { requiresImmediateRenegotiation };
  }
  const description = isRecord(sessionDescription) ? readDescription(sessionDescription) : null;
  return description ? { sessionDescription: description, requiresImmediateRenegotiation } : null;
};

const readPublishedTrack: Reader<PublishedTrack> = ({ mid, kind, ok }) =>
  typeof mid === 'string' && isTrackKind(kind) && typeof ok === 'boolean' ? { mid, kind, ok } : null;

const readPulledTrack: Reader<PulledTrack> = ({ userId, kind, mid }) =>
  typeof userId === 'string' && isTrackKind(kind) && (typeof mid === 'string' || mid === null) ? { userId, kind, mid } : null;

function withTracks<T>(readTrack: Reader<T>): Reader<SfuNegotiation & { tracks: T[] }> {
  return (data) => {
    const negotiation = readNegotiation(data);
    const tracks = readList(data.tracks, readTrack);
    return negotiation && tracks ? { ...negotiation, tracks } : null;
  };
}

export function createSfuApi({
  auth,
  callId,
  device,
  post = postSignedJson,
}: {
  auth: SessionAuth;
  callId: string;
  device: string;
  post?: typeof postSignedJson;
}): SfuApi {
  let session = new AbortController();

  async function send(operation: SfuOperation, input: object): Promise<Response> {
    const response = await post(auth, `/api/group-calls/${callId}/sfu/${operation}`, { ...input, device }, requestSignal(session.signal));
    if (!response.ok) {
      throw toApiError(await response.json().catch(() => null), FAILURE_KEY);
    }
    return response;
  }

  async function query<T>(operation: SfuOperation, input: object, read: Reader<T>): Promise<T> {
    const response = await send(operation, input);
    const data: unknown = await response.json().catch(() => null);
    const result = isRecord(data) ? read(data) : null;
    if (result === null) {
      throw sfuError('groupCall.sfuFailed');
    }
    return result;
  }

  async function command(operation: SfuOperation, input: object): Promise<void> {
    const response = await send(operation, input);
    if (response.status !== 204) {
      throw sfuError('groupCall.sfuFailed');
    }
  }

  return {
    openSession: (restart) => query('session', restart ? { restart } : {}, readSession),
    async publish(input) {
      requireBatch(input.tracks.length, MAX_PUBLISH_TRACKS);
      return query('publish', input, withTracks(readPublishedTrack));
    },
    async pull(input) {
      requireBatch(input.tracks.length, MAX_BATCH_TRACKS);
      return query('pull', input, withTracks(readPulledTrack));
    },
    renegotiate: (input) => command('renegotiate', input),
    async close(input) {
      requireBatch(input.mids.length, MAX_CLOSE_MIDS);
      if (new Set(input.mids).size !== input.mids.length) {
        throw sfuError('validation.invalidPayload');
      }
      return query('close', input, readNegotiation);
    },
    async setLayers(input) {
      requireBatch(input.tracks.length, MAX_BATCH_TRACKS);
      return command('layers', input);
    },
    abort() {
      session.abort();
      session = new AbortController();
    },
  };
}
