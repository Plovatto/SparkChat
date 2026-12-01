import type { TabOwnership } from '@features/calls/lib/tab-ownership';

export class FakeTabs implements TabOwnership {
  readonly tabId = 'tab-1';
  claimable = true;
  held = false;
  released = false;

  claimCall = (): Promise<boolean> => {
    if (this.claimable) {
      this.held = true;
      this.released = false;
    }
    return Promise.resolve(this.claimable);
  };

  releaseCall = (): void => {
    this.released = this.held;
    this.held = false;
  };

  isCallHeldByOtherTab = (): Promise<boolean> => Promise.resolve(false);
  claimRingtone = (): Promise<boolean> => Promise.resolve(true);
  releaseRingtone = (): void => undefined;
  announce = (): void => undefined;
  announceReleased = (): void => undefined;
  subscribe = (): (() => void) => () => undefined;
  dispose = (): void => undefined;
}
