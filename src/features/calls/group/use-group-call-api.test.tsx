import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { devicePrefs } from '../lib/call-settings';
import { EMPTY_GROUP_SNAPSHOT, type GroupCallController, type GroupCallSnapshot } from './group-call-controller';
import { NO_SHARE, type GroupRemoteMedia } from './group-media-engine';
import { RoomCallStore } from './room-call-store';
import { useGroupCallApi } from './use-group-call-api';

function sharingRemote(): GroupRemoteMedia {
  return { userId: 'ana', audio: null, camera: null, screen: {} as MediaStream, speaking: false, decrypting: true, ...NO_SHARE };
}

function fakeController(media: Partial<GroupCallSnapshot['media']> = {}, roomCalls = new RoomCallStore()) {
  const snapshot: GroupCallSnapshot = { ...EMPTY_GROUP_SNAPSHOT, phase: 'active', callId: 'call-1', kind: 'video', media: { ...EMPTY_GROUP_SNAPSHOT.media, ...media } };
  const controller = {
    subscribe: () => () => undefined,
    roomCalls,
    getSnapshot: () => snapshot,
    setScreen: vi.fn(() => Promise.resolve('sharing')),
    changeScreenSource: vi.fn(() => Promise.resolve('sharing')),
    switchCamera: vi.fn(() => Promise.resolve()),
    clearInvites: vi.fn(),
    closeInvitePicker: vi.fn(),
    join: vi.fn(() => Promise.resolve()),
  };
  return controller;
}

function renderApi(controller: ReturnType<typeof fakeController>) {
  return renderHook(() => useGroupCallApi({ controller: controller as unknown as GroupCallController, roomTitle: () => '', onEnter: () => undefined, oneToOneTarget: null }));
}

afterEach(() => {
  localStorage.clear();
});

describe('useGroupCallApi screen sharing', () => {
  it('asks the controller to start sharing, which raises the busy notice itself', () => {
    const controller = fakeController({ remotes: [sharingRemote()] });
    const { result } = renderApi(controller);
    act(() => result.current.toggleScreen());
    expect(controller.setScreen).toHaveBeenCalledWith(true);
  });

  it('stops sharing when already sharing', () => {
    const controller = fakeController({ screenSharing: true });
    const { result } = renderApi(controller);
    act(() => result.current.toggleScreen());
    expect(controller.setScreen).toHaveBeenCalledWith(false);
  });

  it('changes the shared source through the controller', () => {
    const controller = fakeController({ screenSharing: true });
    const { result } = renderApi(controller);
    act(() => result.current.changeScreenSource());
    expect(controller.changeScreenSource).toHaveBeenCalledTimes(1);
  });
});

describe('useGroupCallApi camera flip', () => {
  it('swaps the preferred facing and reopens the camera', () => {
    devicePrefs.set({ facing: 'user', videoInput: 'front-cam' });
    const controller = fakeController();
    const { result } = renderApi(controller);
    act(() => result.current.flipCamera());
    expect(devicePrefs.get()).toMatchObject({ facing: 'environment', videoInput: '' });
    expect(controller.switchCamera).toHaveBeenCalledTimes(1);
  });
});

describe('useGroupCallApi invite picker', () => {
  it('closes the picker without forgetting the invites of the call', () => {
    const controller = fakeController();
    const { result } = renderApi(controller);
    act(() => result.current.closeInvite());
    expect(controller.closeInvitePicker).toHaveBeenCalledTimes(1);
    expect(controller.clearInvites).not.toHaveBeenCalled();
  });
});

describe('useGroupCallApi room calls', () => {
  const CALL_ID = 'AbCdEfGhIjKlMnOpQrSt_-';
  const status = { roomId: 'room-1', call: { callId: CALL_ID, kind: 'video', participants: ['ana', 'bia'], startedAt: '2026-12-06T10:00:00.000Z' } };

  it('has no room call until the server announces one and follows its updates', () => {
    const store = new RoomCallStore();
    const { result } = renderApi(fakeController({}, store));
    expect(result.current.roomCall('room-1')).toBeNull();
    act(() => store.applyStatus(status));
    expect(result.current.roomCall('room-1')).toMatchObject({ callId: CALL_ID, kind: 'video', participants: ['ana', 'bia'], full: false });
    act(() => store.applyStatus({ roomId: 'room-1', call: null }));
    expect(result.current.roomCall('room-1')).toBeNull();
  });

  it('joins the ongoing call with the kind the room announced', () => {
    const controller = fakeController();
    const { result } = renderApi(controller);
    act(() => result.current.join(CALL_ID, 'video'));
    expect(controller.join).toHaveBeenCalledWith(CALL_ID, 'video');
  });

  it('answers with no room call while there is no controller', () => {
    const { result } = renderHook(() => useGroupCallApi({ controller: null, roomTitle: () => '', onEnter: () => undefined, oneToOneTarget: null }));
    expect(result.current.roomCall('room-1')).toBeNull();
  });
});
