import type { SfuTrackKind, SimulcastLayer } from '../api/sfu-api';
import type { GroupParticipant } from './group-call-state';

export interface PullKey {
  userId: string;
  kind: SfuTrackKind;
}

export interface OpenPull extends PullKey {
  mid: string;
  layer: SimulcastLayer | null;
}

export interface PullInputs {
  selfId: string;
  participants: GroupParticipant[];
  screenOwner: string | null;
  open: OpenPull[];
  inFlight: PullKey[];
  preferred: ReadonlyMap<string, SimulcastLayer>;
  forceLow: boolean;
}

export interface PullPlan {
  add: (PullKey & { layer?: SimulcastLayer })[];
  close: string[];
  layers: { mid: string; layer: SimulcastLayer }[];
}

export const MAX_PULLS_PER_REQUEST = 16;
export const PULL_RETRY_MS: readonly number[] = [500, 1_000, 2_000, 4_000, 8_000];

export function keyOf({ userId, kind }: PullKey): string {
  return `${kind}:${userId}`;
}

function wantedPulls({ selfId, participants, screenOwner, preferred, forceLow }: PullInputs): PullPlan['add'] {
  const live = participants.filter((participant) => participant.userId !== selfId && participant.live);
  const audio = live.map(({ userId }) => ({ userId, kind: 'audio' as const }));
  const screen = live.filter(({ userId }) => userId === screenOwner).map(({ userId }) => ({ userId, kind: 'screen' as const }));
  const cameras = live
    .filter((participant) => participant.media?.camera)
    .map(({ userId }) => ({ userId, kind: 'camera' as const, layer: forceLow ? ('low' as const) : (preferred.get(userId) ?? 'high') }));
  return [...audio, ...screen, ...cameras];
}

function withinCapacity(candidates: PullPlan['add'], held: PullKey[], others: number): PullPlan['add'] {
  const room = { audio: others, video: others + 1 };
  const trackOf = (kind: SfuTrackKind) => (kind === 'audio' ? 'audio' : 'video');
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

export function planPulls(input: PullInputs): PullPlan {
  const wanted = wantedPulls(input);
  const wantedByKey = new Map(wanted.map((item) => [keyOf(item), item]));
  const kept: OpenPull[] = [];
  const plan: PullPlan = { add: [], close: [], layers: [] };
  for (const open of input.open) {
    const target = wantedByKey.get(keyOf(open));
    if (!target) {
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
