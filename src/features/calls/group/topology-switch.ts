import type { GroupTopologyWire } from '@lib/socket/socket-events';

export type LinkStatus = 'none' | 'connecting' | 'connected' | 'failed';
export type MediaRoute = 'direct' | 'sfu' | null;

export interface TopologyInputs {
  topology: GroupTopologyWire;
  others: string[];
  liveOthers: string[];
  sfu: LinkStatus;
  sfuMediaFrom: ReadonlySet<string>;
  direct: LinkStatus;
  directPeer: string | null;
  route: MediaRoute;
  readySent: 'direct' | 'sfu' | null;
  cutoverExpired: boolean;
  directLingerExpired: boolean;
}

export type TopologyAction =
  | { type: 'open-sfu' }
  | { type: 'close-sfu' }
  | { type: 'open-direct'; peerId: string }
  | { type: 'close-direct' }
  | { type: 'route'; route: MediaRoute }
  | { type: 'ready'; topology: 'direct' | 'sfu' }
  | { type: 'arm-cutover' }
  | { type: 'linger-direct' };

export const SFU_CUTOVER_TIMEOUT_MS = 10_000;
export const DIRECT_LINGER_MS = 3_000;

function routeTo(input: TopologyInputs, route: MediaRoute): TopologyAction[] {
  return input.route === route ? [] : [{ type: 'route', route }];
}

function reportReady(input: TopologyInputs, topology: 'direct' | 'sfu'): TopologyAction[] {
  return input.readySent === topology ? [] : [{ type: 'ready', topology }];
}

function closeDirect({ direct }: TopologyInputs): TopologyAction[] {
  return direct === 'none' ? [] : [{ type: 'close-direct' }];
}

function leaveDirect(input: TopologyInputs, route: MediaRoute): TopologyAction[] {
  const peerStayed = input.directPeer !== null && input.others.includes(input.directPeer);
  if (route !== 'sfu' || input.direct !== 'connected' || !peerStayed) {
    return closeDirect(input);
  }
  return input.directLingerExpired ? closeDirect(input) : [{ type: 'linger-direct' }];
}

function closeSfu({ sfu }: TopologyInputs): TopologyAction[] {
  return sfu === 'none' ? [] : [{ type: 'close-sfu' }];
}

function openSfu({ sfu }: TopologyInputs): TopologyAction[] {
  return sfu === 'none' || sfu === 'failed' ? [{ type: 'open-sfu' }] : [];
}

function openDirect({ liveOthers }: TopologyInputs, peerId: string): TopologyAction[] {
  return liveOthers.includes(peerId) ? [{ type: 'open-direct', peerId }] : [];
}

function dropStaleDirect(input: TopologyInputs, peerId: string): { actions: TopologyAction[]; current: TopologyInputs } {
  if (input.direct === 'none' || input.directPeer === peerId) {
    return { actions: [], current: input };
  }
  const route = input.route === 'direct' ? null : input.route;
  return {
    actions: [...closeDirect(input), ...routeTo(input, route)],
    current: { ...input, direct: 'none', directPeer: null, route },
  };
}

function planDirect(input: TopologyInputs): TopologyAction[] {
  const [peerId, ...rest] = input.others;
  if (peerId === undefined) {
    return [...routeTo(input, null), ...closeDirect(input), ...closeSfu(input)];
  }
  if (rest.length > 0) {
    return [];
  }
  const { actions, current } = dropStaleDirect(input, peerId);
  const opening = current.direct === 'none' || current.direct === 'failed' ? openDirect(current, peerId) : [];
  const routing = current.direct === 'connected' ? routeTo(current, 'direct') : [];
  return [...actions, ...opening, ...routing, ...closeSfu(current)];
}

function planSfu(input: TopologyInputs): TopologyAction[] {
  const opening = openSfu(input);
  const directCarriesMedia = input.direct === 'connected' && input.route !== 'sfu';
  if (!directCarriesMedia) {
    const takeover = input.sfu === 'connected' ? routeTo(input, 'sfu') : [];
    const ready = input.sfu === 'connected' ? reportReady(input, 'sfu') : [];
    return [...opening, ...takeover, ...leaveDirect(input, input.route), ...ready];
  }
  if (input.sfu !== 'connected') {
    return [...opening, ...routeTo(input, 'direct')];
  }
  const peerArrived = input.directPeer !== null && input.sfuMediaFrom.has(input.directPeer);
  if (peerArrived || input.cutoverExpired) {
    return [...routeTo(input, 'sfu'), ...leaveDirect(input, 'sfu'), ...reportReady(input, 'sfu')];
  }
  return [...routeTo(input, 'direct'), { type: 'arm-cutover' }];
}

function planReturnToDirect(input: TopologyInputs): TopologyAction[] {
  const [peerId, ...rest] = input.others;
  if (peerId === undefined || rest.length > 0) {
    return [];
  }
  const { actions, current } = dropStaleDirect(input, peerId);
  const reload = [...actions, ...openSfu(current)];
  if (current.direct === 'connected') {
    return [...reload, ...routeTo(current, 'direct'), ...reportReady(current, 'direct')];
  }
  const fallback = current.sfu === 'connected' ? routeTo(current, 'sfu') : [];
  const opening = current.direct === 'none' ? openDirect(current, peerId) : [];
  return [...reload, ...fallback, ...opening];
}

const PLANNERS: Record<GroupTopologyWire, (input: TopologyInputs) => TopologyAction[]> = {
  direct: planDirect,
  sfu: planSfu,
  'to-direct': planReturnToDirect,
};

export function planTopology(input: TopologyInputs): TopologyAction[] {
  return PLANNERS[input.topology](input);
}
