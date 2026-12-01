import type { CallSocket } from '@features/calls/lib/call-controller';

type Handler = (...args: unknown[]) => void;

export class FakeSocket implements CallSocket {
  connected = false;
  connects = 0;
  readonly handlers = new Map<string, Set<Handler>>();
  readonly emissions: Array<{ event: string; payload: Record<string, unknown> }> = [];
  onEmit: ((event: string, payload: Record<string, unknown>) => void) | null = null;

  on(event: string, handler: (...args: never[]) => void): this {
    const set = this.handlers.get(event) ?? new Set<Handler>();
    set.add(handler as Handler);
    this.handlers.set(event, set);
    return this;
  }

  off(event: string, handler: (...args: never[]) => void): this {
    this.handlers.get(event)?.delete(handler as Handler);
    return this;
  }

  connect(): this {
    this.connects += 1;
    return this;
  }

  emit(event: string, ...args: unknown[]): this {
    const payload = (args[0] ?? {}) as Record<string, unknown>;
    this.emissions.push({ event, payload });
    this.onEmit?.(event, payload);
    return this;
  }

  disconnect(): this {
    return this.toggle(false);
  }

  reconnect(): this {
    return this.toggle(true);
  }

  serverEmit(event: string, payload?: unknown): void {
    for (const handler of Array.from(this.handlers.get(event) ?? [])) {
      handler(payload);
    }
  }

  receive(event: string, payload: unknown): void {
    this.serverEmit(event, payload);
  }

  emitted(event: string): Array<Record<string, unknown>> {
    return this.emissions.filter((entry) => entry.event === event).map((entry) => entry.payload);
  }

  sent(event: string): Array<Record<string, unknown>> {
    return this.emitted(event);
  }

  private toggle(connected: boolean): this {
    this.connected = connected;
    this.serverEmit(connected ? 'connect' : 'disconnect');
    return this;
  }
}
