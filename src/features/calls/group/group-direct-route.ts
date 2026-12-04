import type { PinnedPeer } from '@lib/e2ee/call-crypto';
import type { CurrentIdentity } from '@lib/e2ee/current-identity';
import type { HandedOverCall, PeerSessionLike } from '../lib/call-controller';
import type { ControlMessage, ScreenInfo } from '../lib/peer-session';
import type { DirectLink, DirectLinkOptions } from './direct-link';
import type { SpeakingMeters } from './group-media-meters';
import type { GroupRemoteShare } from './group-media-types';
import { pullRetryDelay } from './pull-planner';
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
  onCaps: (route: DirectRoute) => void;
  onChange: () => void;
}

interface LinkMedia {
  remote: MediaStream | null;
  screen: MediaStream | null;
}

const MAX_PENDING_SIGNALS = 32;
export const MAX_RELINK_ATTEMPTS = 5;

function shareOf(message: ControlMessage): ScreenInfo | null | undefined {
  if (message.t !== 'screen') {
    return undefined;
  }
  return message.on ? { surface: message.surface ?? 'unknown', label: message.label ?? null, audio: message.audio === true, movie: message.movie === true, paused: message.paused === true } : null;
}

export class DirectRoute {
  readonly peerId: string;
  status: LinkStatus;
  remote: MediaStream | null;
  screen: MediaStream | null = null;
  private readonly hooks: DirectRouteHooks;
  private link: DirectLinkLike | null = null;
  private bridge: HandedOverCall | null;
  private linkMedia: LinkMedia = { remote: null, screen: null };
  private share: ScreenInfo | null;
  private screenAudio: MediaStream | null = null;
  private pending: string[];
  private retry: ReturnType<typeof setTimeout> | null = null;
  private relink: ReturnType<typeof setTimeout> | null = null;
  private relinkAttempts = 0;
  private closed = false;

  constructor(peerId: string, hooks: DirectRouteHooks, pending: string[] = [], handed: HandedOverCall | null = null) {
    this.peerId = peerId;
    this.hooks = hooks;
    this.pending = pending.slice(-MAX_PENDING_SIGNALS);
    this.bridge = handed?.peerSession ? handed : null;
    this.status = this.bridge ? 'connected' : 'connecting';
    this.remote = this.bridge?.remoteStream ?? null;
    this.share = this.bridge?.remoteScreenInfo ?? null;
    this.showScreen(this.bridge?.remoteScreen ?? null);
    hooks.speaking.watch(this.remote);
    this.bridge?.listen({
      onConnection: () => undefined,
      onFatal: () => this.bridgeFailed(),
      onRemoteStream: (stream) => this.fromBridge(() => this.setRemote(stream)),
      onRemoteScreen: (stream) => this.fromBridge(() => this.setScreen(stream)),
      onControl: (message) => this.fromBridge(() => this.control(message)),
    });
  }

  connect(): void {
    void this.open();
  }

  receive(envelope: string): void {
    if (this.link) {
      void this.link.receive(envelope);
    } else {
      this.pending = [...this.pending, envelope].slice(-MAX_PENDING_SIGNALS);
    }
  }

  session(): PeerSessionLike | null {
    return this.linkSession() ?? this.bridge?.peerSession ?? null;
  }

  linkSession(): PeerSessionLike | null {
    return this.bridge ? null : (this.link?.session() ?? null);
  }

  remoteShare(): GroupRemoteShare {
    const share = this.share;
    return {
      screenAudio: this.screenAudio,
      screenPaused: share?.paused === true,
      screenSurface: share?.surface ?? null,
      screenLabel: share?.label ?? null,
      screenMovie: share?.movie === true,
    };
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
    this.clearRelink();
    this.link?.close();
    this.hooks.speaking.unwatch(this.remote);
    this.releaseBridge();
  }

  private async open(): Promise<void> {
    const pairing = await this.hooks.pair(this.peerId).catch(() => null);
    if (this.closed) {
      return;
    }
    if (!pairing) {
      this.linkFailed();
      return;
    }
    const link = this.hooks.createLink(this.peerId, pairing, {
      onStatus: (status) => {
        if (this.link === link) {
          this.linkStatus(status);
        }
      },
      onRemoteStream: (stream) => {
        if (this.link === link) {
          this.fromLink('remote', stream);
        }
      },
      onRemoteScreen: (stream) => {
        if (this.link === link) {
          this.fromLink('screen', stream);
        }
      },
      onControl: (message) => {
        if (this.link === link) {
          this.control(message);
        }
      },
    });
    this.link = link;
    void link.start();
    for (const envelope of this.pending.splice(0)) {
      void link.receive(envelope);
    }
  }

  private linkStatus(status: LinkStatus): void {
    if (this.closed) {
      return;
    }
    if (!this.bridge) {
      this.setStatus(status);
    } else if (status === 'connected') {
      this.promote();
    } else if (status === 'failed') {
      this.linkFailed();
    }
  }

  private linkFailed(): void {
    if (!this.bridge) {
      this.setStatus('failed');
      return;
    }
    if (this.relink !== null) {
      return;
    }
    if (this.relinkAttempts >= MAX_RELINK_ATTEMPTS) {
      this.abandonBridge();
      return;
    }
    this.relinkAttempts += 1;
    this.relink = setTimeout(() => {
      this.relink = null;
      if (this.closed || !this.bridge) {
        return;
      }
      this.link?.close();
      this.link = null;
      this.linkMedia = { remote: null, screen: null };
      void this.open();
    }, pullRetryDelay(this.relinkAttempts));
  }

  private promote(): void {
    this.releaseBridge();
    this.clearRelink();
    const { remote, screen } = this.linkMedia;
    if (remote) {
      this.setRemote(remote);
    }
    this.setScreen(screen);
    this.status = 'connected';
    this.hooks.onStatus(this);
  }

  private bridgeFailed(): void {
    if (this.closed || !this.bridge) {
      return;
    }
    this.releaseBridge();
    const linked = this.link !== null && this.relink === null;
    this.clearRelink();
    this.setScreen(this.linkMedia.screen);
    if (this.linkMedia.remote) {
      this.setRemote(this.linkMedia.remote);
    }
    this.setStatus(linked ? 'connecting' : 'failed');
  }

  private abandonBridge(): void {
    this.releaseBridge();
    this.link?.close();
    this.link = null;
    this.linkMedia = { remote: null, screen: null };
    this.setStatus('failed');
  }

  private releaseBridge(): void {
    const bridge = this.bridge;
    this.bridge = null;
    bridge?.release();
  }

  private clearRelink(): void {
    if (this.relink !== null) {
      clearTimeout(this.relink);
      this.relink = null;
    }
  }

  private fromBridge(apply: () => void): void {
    if (this.bridge && !this.closed) {
      apply();
    }
  }

  private fromLink(kind: keyof LinkMedia, stream: MediaStream): void {
    if (this.closed) {
      return;
    }
    if (this.bridge) {
      this.linkMedia = { ...this.linkMedia, [kind]: stream };
    } else if (kind === 'remote') {
      this.setRemote(stream);
    } else {
      this.setScreen(stream);
    }
  }

  private control(message: ControlMessage): void {
    if (this.closed) {
      return;
    }
    if (message.t === 'caps') {
      this.hooks.onCaps(this);
      return;
    }
    const share = shareOf(message);
    if (share === undefined) {
      return;
    }
    this.share = share;
    this.hooks.onChange();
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

  private setScreen(stream: MediaStream | null): void {
    if (!this.closed) {
      this.showScreen(stream);
      this.hooks.onChange();
    }
  }

  private showScreen(stream: MediaStream | null): void {
    this.screen = stream;
    const audio = stream?.getAudioTracks()[0] ?? null;
    if (!audio) {
      this.screenAudio = null;
    } else if (this.screenAudio?.getAudioTracks()[0] !== audio) {
      this.screenAudio = new MediaStream([audio]);
    }
  }
}
