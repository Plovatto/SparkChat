import { isBase64Url, isCallId, isEphemeralKey, isId, isRecord, openSigned, sealSigned, type CallRole, type PinnedPeer } from './call-crypto';
import type { CurrentIdentity } from './current-identity';
import { getSodium } from './sodium';

const KEY_CONTEXT = 'sparkchat:group-call-key:v1';
const HELLO_CONTEXT = 'sparkchat:group-call-hello:v1';
const MAX_KEY_INDEX = 255;

export const FRAME_KEY_BYTES = 32;
export const MAX_GROUP_KEY_ENVELOPE_LENGTH = 2048;

export interface GroupKeyContent {
  callId: string;
  from: string;
  to: string;
  epoch: number;
  index: number;
  key: Uint8Array;
}

export interface GroupHelloContent {
  callId: string;
  from: string;
  to: string;
  attempt: string;
  reply: string | null;
  ek: string;
}

type SignedGroupKey = Omit<GroupKeyContent, 'key'> & { key: string };

function isCounter(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max;
}

function isFrameKey(value: unknown): value is string {
  return isBase64Url(value, 43, 43);
}

function isAttempt(value: unknown): value is string {
  return isBase64Url(value, 22, 22);
}

function keyFields(body: Record<string, unknown>): string[] | null {
  const { callId, from, to, epoch, index, key } = body;
  if (!isCallId(callId) || !isId(from) || !isId(to)) {
    return null;
  }
  if (!isCounter(epoch, Number.MAX_SAFE_INTEGER) || !isCounter(index, MAX_KEY_INDEX) || !isFrameKey(key)) {
    return null;
  }
  return [callId, from, to, String(epoch), String(index), key];
}

function helloFields(body: Record<string, unknown>): string[] | null {
  const { callId, from, to, attempt, reply, ek } = body;
  if (!isCallId(callId) || !isId(from) || !isId(to)) {
    return null;
  }
  if (!isAttempt(attempt) || (reply !== null && !isAttempt(reply)) || !isEphemeralKey(ek)) {
    return null;
  }
  return [callId, from, to, attempt, reply ?? '', ek];
}

interface OpenGroupInput {
  identity: CurrentIdentity;
  sender: PinnedPeer;
  claimedFrom: string;
  callId: string;
  envelope: unknown;
}

async function openBound<Content extends { callId: string; from: string; to: string }>(
  context: string,
  fieldsOf: (body: Record<string, unknown>) => string[] | null,
  input: OpenGroupInput,
): Promise<Content | null> {
  const body = await openSigned(context, fieldsOf, input.envelope, input.sender, input.identity);
  if (!body) {
    return null;
  }
  const content = body as unknown as Content;
  if (
    content.callId !== input.callId ||
    content.from !== input.claimedFrom ||
    content.from === input.identity.userId ||
    content.to !== input.identity.userId
  ) {
    return null;
  }
  return content;
}

async function sealBound(
  context: string,
  fieldsOf: (body: Record<string, unknown>) => string[] | null,
  content: object,
  invalidMessage: string,
  identity: CurrentIdentity,
  recipientPublicKey: string,
): Promise<string> {
  const body = { v: 1, ...content };
  const fields = fieldsOf(body);
  if (!fields) {
    throw new Error(invalidMessage);
  }
  return sealSigned(context, fields, body, identity, recipientPublicKey);
}

export async function newFrameKey(): Promise<Uint8Array> {
  const sodium = await getSodium();
  return sodium.randombytes_buf(FRAME_KEY_BYTES);
}

export interface SealGroupKeyInput {
  identity: CurrentIdentity;
  recipientPublicKey: string;
  callId: string;
  to: string;
  epoch: number;
  index: number;
  key: Uint8Array;
}

export async function sealGroupKey(input: SealGroupKeyInput): Promise<string> {
  const sodium = await getSodium();
  const content: SignedGroupKey = {
    callId: input.callId,
    from: input.identity.userId,
    to: input.to,
    epoch: input.epoch,
    index: input.index,
    key: sodium.to_base64(input.key),
  };
  return sealBound(KEY_CONTEXT, keyFields, content, 'Invalid group call key.', input.identity, input.recipientPublicKey);
}

export interface OpenGroupKeyInput extends OpenGroupInput {
  epoch: number;
}

export async function openGroupKey(input: OpenGroupKeyInput): Promise<GroupKeyContent | null> {
  if (typeof input.envelope === 'string' && input.envelope.length > MAX_GROUP_KEY_ENVELOPE_LENGTH) {
    return null;
  }
  const content = await openBound<SignedGroupKey>(KEY_CONTEXT, keyFields, input);
  if (!content || content.epoch !== input.epoch) {
    return null;
  }
  const sodium = await getSodium();
  return {
    callId: content.callId,
    from: content.from,
    to: content.to,
    epoch: content.epoch,
    index: content.index,
    key: sodium.from_base64(content.key),
  };
}

export interface SealGroupHelloInput {
  identity: CurrentIdentity;
  recipientPublicKey: string;
  callId: string;
  to: string;
  attempt: string;
  reply: string | null;
  ek: Uint8Array;
}

export async function sealGroupHello(input: SealGroupHelloInput): Promise<string> {
  const sodium = await getSodium();
  const content: GroupHelloContent = {
    callId: input.callId,
    from: input.identity.userId,
    to: input.to,
    attempt: input.attempt,
    reply: input.reply,
    ek: sodium.to_base64(input.ek),
  };
  return sealBound(HELLO_CONTEXT, helloFields, content, 'Invalid group call hello.', input.identity, input.recipientPublicKey);
}

export async function openGroupHello(input: OpenGroupInput): Promise<GroupHelloContent | null> {
  const content = await openBound<GroupHelloContent>(HELLO_CONTEXT, helloFields, input);
  if (!content) {
    return null;
  }
  return {
    callId: content.callId,
    from: content.from,
    to: content.to,
    attempt: content.attempt,
    reply: content.reply,
    ek: content.ek,
  };
}

export function isGroupHello(envelope: string): boolean {
  try {
    const parsed: unknown = JSON.parse(envelope);
    return isRecord(parsed) && typeof parsed.sig === 'string';
  } catch (error) {
    if (error instanceof SyntaxError) {
      return false;
    }
    throw error;
  }
}

export function directRole(selfId: string, peerId: string): CallRole {
  return selfId < peerId ? 'caller' : 'callee';
}
