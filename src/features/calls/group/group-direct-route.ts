import type { PinnedPeer } from '@lib/e2ee/call-crypto';
import type { CurrentIdentity } from '@lib/e2ee/current-identity';
import type { HandedOverCall, PeerSessionLike } from '../lib/call-controller';
import type { DirectLink, DirectLinkOptions } from './direct-link';
import type { SpeakingMeters } from './group-media-meters';
import type { LinkStatus } from './topology-switch';

export type DirectLinkLike = Pick<DirectLink, 'start' | 'receive' | 'session' | 'close'>;

export type DirectLinkEvents = Pick<DirectLinkOptions, 'onStatus' | 'onRemoteStream' | 'onRemoteScreen' | 'onControl'>;

export interface DirectPairing {
  identity: CurrentIdentity;
  peer: PinnedPeer;
}

export interface DirectRouteHooks {
  speaking: SpeakingMeters;
  pair: (peerId: string) => Promise<DirectPairing | null>;
  createLink: (peerId: string, pairing: DirectPairing, events: DirectLinkEvents) => DirectLinkLike;
  onStatus: (route: DirectRoute) => void;
  onChange: () => void;
}

const MAX_PENDING_SIGNALS = 32;

export class DirectRoute {
  readonly peerId: string;
  readonly handed: HandedOverCall | null;
  status: LinkStatus;
  remote: MediaStream | null;
  screen: MediaStream | null = null;
  private readonly hooks: DirectRouteHooks;
  private link: DirectLinkLike | null = null;
  private pending: string[];
  private retry: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(peerId: string, hooks: DirectRouteHooks, pending: string[] = [], handed: HandedOverCall | null = null) {
    this.peerId = peerId;
    this.hooks = hooks;
    this.pending = pending.slice(-MAX_PENDING_SIGNALS);
    this.handed = handed;
    this.status = handed ? 'connected' : 'connecting';
    this.remote = handed?.remoteStream ?? null;
    hooks.speaking.watch(this.remote);
  }

  connect(): void {
    void this.open();
  }

  receive(envelope: string): void {
    if (this.link) {
      void this.link.receive(envelope);
    } else if (!this.handed) {
      this.pending = [...this.pending, envelope].slice(-MAX_PENDING_SIGNALS);
    }
  }

  session(): PeerSessionLike | null {
    return this.linkSession() ?? this.handed?.peerSession ?? null;
  }

  linkSession(): PeerSessionLike | null {
    return this.link?.session() ?? null;
  }

  retryAfter(delay: number, run: () => void): void {
    if (this.retry !== null || this.closed) {
      return;
    }
    this.retry = setTimeout(() => {
      this.retry = null;
      run();
    }, delay);
  }

  close(): void {
    this.closed = true;
    if (this.retry !== null) {
      clearTimeout(this.retry);
      this.retry = null;
    }
    this.link?.close();
    this.hooks.speaking.unwatch(this.remote);
    this.handed?.release();
  }

  private async open(): Promise<void> {
    const pairing = await this.hooks.pair(this.peerId).catch(() => null);
    if (this.closed) {
      return;
    }
    if (!pairing) {
      this.setStatus('failed');
      return;
    }
    const link = this.hooks.createLink(this.peerId, pairing, {
      onStatus: (status) => this.setStatus(status),
      onRemoteStream: (stream) => this.setRemote(stream),
      onRemoteScreen: (stream) => {
        if (!this.closed) {
          this.screen = stream;
          this.hooks.onChange();
        }
      },
      onControl: () => undefined,
    });
    this.link = link;
    void link.start();
    for (const envelope of this.pending.splice(0)) {
      void link.receive(envelope);
    }
  }

  private setStatus(status: LinkStatus): void {
    if (!this.closed && this.status !== status) {
      this.status = status;
      this.hooks.onStatus(this);
    }
  }

  private setRemote(stream: MediaStream): void {
    if (this.closed) {
      return;
    }
    this.hooks.speaking.unwatch(this.remote);
    this.remote = stream;
    this.hooks.speaking.watch(stream);
    this.hooks.onChange();
  }
}
