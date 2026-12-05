import type { SfuTrackKind, SimulcastLayer } from '../api/sfu-api';
import type { GroupParticipant } from './group-call-state';

export interface PullKey {
  userId: string;
  kind: SfuTrackKind;
}

export interface OpenPull extends PullKey {
  mid: string;
  layer: SimulcastLayer | null;
  source: string | null;
}

export interface PullInputs {
  selfId: string;
  participants: GroupParticipant[];
  screenOwner: string | null;
  open: OpenPull[];
  inFlight: PullKey[];
  preferred: ReadonlyMap<string, SimulcastLayer>;
  forceLow: boolean;
  graced: ReadonlySet<string>;
  stale: ReadonlySet<string>;
}

export type PullItem = PullKey & { layer?: SimulcastLayer; source?: string };

export interface PullPlan {
  add: PullItem[];
  close: string[];
  layers: { mid: string; layer: SimulcastLayer }[];
}

export type RosterInputs = Pick<PullInputs, 'selfId' | 'participants' | 'screenOwner' | 'preferred' | 'forceLow' | 'graced'>;

export const MAX_PULLS_PER_REQUEST = 16;
export const PULL_RETRY_MS: readonly number[] = [500, 1_000, 2_000, 4_000, 8_000];
export const NOT_LIVE_GRACE_MS = 30_000;

export function keyOf({ userId, kind }: PullKey): string {
  return `${kind}:${userId}`;
}

function wantedPulls({ selfId, participants, screenOwner, preferred, forceLow }: RosterInputs, eligible: (participant: GroupParticipant) => boolean): PullItem[] {
  const present = participants.filter((participant) => participant.userId !== selfId && eligible(participant));
  const withSource = (participant: GroupParticipant, kind: SfuTrackKind) => {
    const source = participant.sources?.[kind];
    return source === undefined ? {} : { source };
  };
  const audio = present.map((participant) => ({ userId: participant.userId, kind: 'audio' as const, ...withSource(participant, 'audio') }));
  const screen = present
    .filter(({ userId }) => userId === screenOwner)
    .flatMap((participant) => [
      { userId: participant.userId, kind: 'screen' as const, ...withSource(participant, 'screen') },
      ...(participant.sources?.screenAudio === undefined ? [] : [{ userId: participant.userId, kind: 'screenAudio' as const, ...withSource(participant, 'screenAudio') }]),
    ]);
  const cameras = present
    .filter((participant) => participant.media?.camera)
    .map((participant) => ({
      userId: participant.userId,
      kind: 'camera' as const,
      layer: forceLow ? ('low' as const) : (preferred.get(participant.userId) ?? 'high'),
      ...withSource(participant, 'camera'),
    }));
  return [...audio, ...screen, ...cameras];
}

function keepablePulls(input: RosterInputs): Map<string, PullItem> {
  const keepable = wantedPulls(input, (participant) => participant.live || input.graced.has(participant.userId));
  return new Map(keepable.map((item) => [keyOf(item), item]));
}

function sourceChanged(open: OpenPull, target: PullItem): boolean {
  return target.source !== undefined && open.source !== null && open.source !== target.source;
}

function withinCapacity(candidates: PullItem[], held: PullKey[], others: number): PullItem[] {
  const room = { audio: others, screenAudio: 1, video: others + 1 };
  const trackOf = (kind: SfuTrackKind) => (kind === 'audio' || kind === 'screenAudio' ? kind : 'video');
  for (const { kind } of held) {
    room[trackOf(kind)] -= 1;
  }
  return candidates.filter(({ kind }) => {
    const track = trackOf(kind);
    if (room[track] <= 0) {
      return false;
    }
    room[track] -= 1;
    return true;
  });
}

export function retiredPulls(input: RosterInputs, open: OpenPull[]): string[] {
  const keepable = keepablePulls(input);
  return open.filter((pull) => !keepable.has(keyOf(pull))).map(({ mid }) => mid);
}

export function planPulls(input: PullInputs): PullPlan {
  const wanted = wantedPulls(input, (participant) => participant.live);
  const keepable = keepablePulls(input);
  const kept: OpenPull[] = [];
  const plan: PullPlan = { add: [], close: [], layers: [] };
  for (const open of input.open) {
    const target = keepable.get(keyOf(open));
    if (!target || input.stale.has(open.mid) || sourceChanged(open, target)) {
      plan.close.push(open.mid);
      continue;
    }
    kept.push(open);
    if (target.layer && target.layer !== open.layer) {
      plan.layers.push({ mid: open.mid, layer: target.layer });
    }
  }
  const held = new Map([...kept, ...input.inFlight].map((item) => [keyOf(item), item]));
  const others = input.participants.filter((participant) => participant.userId !== input.selfId).length;
  const missing = wanted.filter((item) => !held.has(keyOf(item)));
  plan.add = withinCapacity(missing, [...held.values()], others).slice(0, MAX_PULLS_PER_REQUEST);
  return plan;
}

export function pullRetryDelay(attempt: number): number {
  const index = Math.min(Math.max(attempt - 1, 0), PULL_RETRY_MS.length - 1);
  return PULL_RETRY_MS[index]!;
}
