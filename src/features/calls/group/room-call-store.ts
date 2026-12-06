import { readRoomCalls, readRoomStatus, sameRoomCall, type GroupRoomCall, type RoomCallMap } from './room-call-state';

export const NO_ROOM_CALLS: RoomCallMap = new Map();

export class RoomCallStore {
  private calls: RoomCallMap = NO_ROOM_CALLS;
  private readonly listeners = new Set<() => void>();

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): RoomCallMap => this.calls;

  applyStatus(payload: unknown): void {
    const update = readRoomStatus(payload);
    if (!update) {
      return;
    }
    const next = new Map(this.calls);
    if (update.call) {
      next.set(update.roomId, update.call);
    } else {
      next.delete(update.roomId);
    }
    this.replace(next);
  }

  applyResult(payload: unknown): void {
    const calls = readRoomCalls(payload);
    if (calls) {
      this.replace(new Map(calls.map((call): [string, GroupRoomCall] => [call.roomId, call])));
    }
  }

  clear(): void {
    this.replace(new Map());
  }

  dispose(): void {
    this.calls = NO_ROOM_CALLS;
    this.listeners.clear();
  }

  private replace(next: Map<string, GroupRoomCall>): void {
    const unchanged = next.size === this.calls.size && [...next].every(([roomId, call]) => sameRoomCall(call, this.calls.get(roomId)));
    if (unchanged) {
      return;
    }
    this.calls = next.size === 0 ? NO_ROOM_CALLS : next;
    for (const listener of Array.from(this.listeners)) {
      listener();
    }
  }
}
