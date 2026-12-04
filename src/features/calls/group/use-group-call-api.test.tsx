import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { devicePrefs } from '../lib/call-settings';
import { EMPTY_GROUP_SNAPSHOT, type GroupCallController, type GroupCallSnapshot } from './group-call-controller';
import type { GroupRemoteMedia } from './group-media-engine';
import { isScreenBusy, useGroupCallApi } from './use-group-call-api';

function sharingRemote(): GroupRemoteMedia {
  return { userId: 'ana', audio: null, camera: null, screen: {} as MediaStream, speaking: false, decrypting: true };
}

function fakeController(media: Partial<GroupCallSnapshot['media']> = {}, extra: Record<string, unknown> = {}) {
  const snapshot: GroupCallSnapshot = { ...EMPTY_GROUP_SNAPSHOT, phase: 'active', callId: 'call-1', kind: 'video', media: { ...EMPTY_GROUP_SNAPSHOT.media, ...media } };
  const controller = {
    subscribe: () => () => undefined,
    getSnapshot: () => snapshot,
    setScreen: vi.fn(() => Promise.resolve()),
    switchCamera: vi.fn(() => Promise.resolve()),
    clearInvites: vi.fn(),
    ...extra,
  };
  return controller;
}

function renderApi(controller: ReturnType<typeof fakeController>) {
  return renderHook(() => useGroupCallApi({ controller: controller as unknown as GroupCallController, roomTitle: () => '', onEnter: () => undefined, oneToOneTarget: null }));
}

afterEach(() => {
  localStorage.clear();
});

describe('isScreenBusy', () => {
  it('recognises the busy answer in both shapes and ignores the rest', () => {
    expect(isScreenBusy('busy')).toBe(true);
    expect(isScreenBusy({ reason: 'busy' })).toBe(true);
    expect(isScreenBusy(true)).toBe(false);
    expect(isScreenBusy(undefined)).toBe(false);
    expect(isScreenBusy({ reason: 'denied' })).toBe(false);
  });
});

describe('useGroupCallApi screen sharing', () => {
  it('refuses to start sharing while someone else shares, without asking the browser', () => {
    const controller = fakeController({ remotes: [sharingRemote()] });
    const { result } = renderApi(controller);
    act(() => result.current.toggleScreen());
    expect(controller.setScreen).not.toHaveBeenCalled();
    expect(result.current.screenBusy).toBe(true);
    act(() => result.current.dismissScreenBusy());
    expect(result.current.screenBusy).toBe(false);
  });

  it('raises the busy notice when the controller reports the screen as taken', async () => {
    const controller = fakeController({}, { setScreen: vi.fn(() => Promise.resolve('busy')) });
    const { result } = renderApi(controller);
    act(() => result.current.toggleScreen());
    await waitFor(() => expect(result.current.screenBusy).toBe(true));
    expect(controller.setScreen).toHaveBeenCalledWith(true);
  });
});

describe('useGroupCallApi camera flip', () => {
  it('uses the controller flip when it exists', () => {
    const flipCamera = vi.fn(() => Promise.resolve());
    const controller = fakeController({}, { flipCamera });
    const { result } = renderApi(controller);
    act(() => result.current.flipCamera());
    expect(flipCamera).toHaveBeenCalledTimes(1);
    expect(controller.switchCamera).not.toHaveBeenCalled();
  });

  it('otherwise swaps the preferred facing and reopens the camera', () => {
    devicePrefs.set({ facing: 'user', videoInput: 'front-cam' });
    const controller = fakeController();
    const { result } = renderApi(controller);
    act(() => result.current.flipCamera());
    expect(devicePrefs.get()).toMatchObject({ facing: 'environment', videoInput: '' });
    expect(controller.switchCamera).toHaveBeenCalledTimes(1);
  });

  it('offers changing the shared source only when the controller supports it', () => {
    const changeScreenSource = vi.fn(() => Promise.resolve());
    expect(renderApi(fakeController()).result.current.canChangeScreenSource).toBe(false);
    const { result } = renderApi(fakeController({}, { changeScreenSource }));
    expect(result.current.canChangeScreenSource).toBe(true);
    act(() => result.current.changeScreenSource());
    expect(changeScreenSource).toHaveBeenCalledTimes(1);
  });
});
