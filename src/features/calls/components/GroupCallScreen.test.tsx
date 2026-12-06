import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type * as E2ee from '@lib/e2ee';
import type * as ReactI18next from 'react-i18next';
import type * as ShareMonitor from '../lib/share-monitor';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeGroupApi, type GroupApiPatch } from '../../../test/fake-group-api';
import { FakeMediaStream, fakeStream } from '../../../test/fake-media';
import { CallContext, type CallApi } from '../call-context';
import { GroupCallContext, type GroupParticipant, type GroupRemoteMedia } from '../group';
import { NO_SHARE } from '../group/group-media-engine';
import { GroupCallScreen } from './GroupCallScreen';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactI18next>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@lib/i18n/app-i18n', () => ({
  translate: (key: string) => key,
}));

vi.mock('@lib/e2ee', async (importOriginal) => ({
  ...(await importOriginal<typeof E2ee>()),
  getCurrentIdentity: () => ({ userId: 'me' }),
}));

const startShareMonitor = vi.fn();

vi.mock('../lib/share-monitor', async (importOriginal) => ({
  ...(await importOriginal<typeof ShareMonitor>()),
  startShareMonitor: (...args: unknown[]) => {
    startShareMonitor(...args);
    return { stop: vi.fn(), setVolume: vi.fn() };
  },
}));

vi.mock('@features/profile-photos/components/Avatar', () => ({
  Avatar: () => <span data-testid="avatar" />,
}));

let ids = 0;

function mediaTrack(kind: 'audio' | 'video', initiallyMuted = false) {
  const state = { muted: initiallyMuted };
  const track = Object.assign(new EventTarget(), { kind, id: `${kind}-${++ids}`, readyState: 'live', getSettings: () => ({}) });
  Object.defineProperty(track, 'muted', { get: () => state.muted });
  const unmute = () => {
    state.muted = false;
    track.dispatchEvent(new Event('unmute'));
  };
  return { track: track as unknown as MediaStreamTrack, unmute };
}

function participant(userId: string): GroupParticipant {
  return { userId, joinedAt: '2026-12-04T00:00:00.000Z', live: true, media: null };
}

function remote(userId: string, patch: Partial<GroupRemoteMedia> = {}): GroupRemoteMedia {
  return { userId, audio: null, camera: null, screen: null, speaking: false, decrypting: true, ...NO_SHARE, ...patch };
}

const NAMES: Record<string, string> = { ana: 'Ana', me: 'Me' };

function renderScreen(patch: GroupApiPatch = {}) {
  const group = fakeGroupApi(patch);
  const call = {
    peerDisplay: (id: string | null) => (id ? { id, name: NAMES[id] ?? '', avatar: 0 } : null),
    streamVolume: 1,
    setStreamVolume: vi.fn(),
    sharePreviewHidden: false,
    setSharePreviewHidden: vi.fn(),
    changeAudioInput: vi.fn(),
    changeVideoInput: vi.fn(),
    changeAudioOutput: vi.fn(),
  } as unknown as CallApi;
  const view = render(
    <CallContext value={call}>
      <GroupCallContext value={group}>
        <GroupCallScreen />
      </GroupCallContext>
    </CallContext>,
  );
  return { group, view };
}

beforeEach(() => {
  vi.stubGlobal('MediaStream', FakeMediaStream);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {
        return undefined;
      }
      disconnect() {
        return undefined;
      }
    },
  );
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function localShare(withAudio: boolean) {
  const video = Object.assign(mediaTrack('video').track, { getSettings: () => ({ displaySurface: 'browser' }), label: 'Tab' });
  const sound = Object.assign(mediaTrack('audio').track, { getSettings: () => ({ suppressLocalAudioPlayback: true }) });
  return { sound, stream: fakeStream(...(withAudio ? [video, sound] : [video])) };
}

describe('GroupCallScreen', () => {
  beforeEach(() => {
    startShareMonitor.mockClear();
  });

  it('shows the connection quality, the route and the unstable and media server notes', () => {
    renderScreen({ snapshot: { topology: 'sfu' }, media: { quality: 2, unstable: true, failure: 'sfu-failed' } });
    expect(screen.getByRole('img', { name: 'calls.quality' })).toBeTruthy();
    expect(screen.getByText('calls.group.route.sfu')).toBeTruthy();
    expect(screen.getByText('calls.unstable')).toBeTruthy();
    expect(screen.getByText('calls.group.sfuFailed')).toBeTruthy();
  });

  it('hides the connection notes once the call has ended', () => {
    renderScreen({ snapshot: { phase: 'ended' }, media: { unstable: true, failure: 'sfu-failed' } });
    expect(screen.queryByText('calls.unstable')).toBeNull();
    expect(screen.queryByText('calls.group.sfuFailed')).toBeNull();
  });

  it('tells that someone else is sharing and clears the notice after a few seconds', () => {
    vi.useFakeTimers();
    const { group } = renderScreen({ snapshot: { notice: { kind: 'screen-busy' } } });
    expect(screen.getByText('calls.group.notice.screen-busy')).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(group.dismiss).toHaveBeenCalledTimes(1);
  });

  it('offers flipping the camera on mobile only while the camera is on', () => {
    const camera = mediaTrack('video');
    const { group, view } = renderScreen({ api: { canFlipCamera: true }, media: { cameraOn: true, localStream: fakeStream(camera.track) } });
    fireEvent.click(screen.getByRole('button', { name: 'calls.group.flipCamera' }));
    expect(group.flipCamera).toHaveBeenCalledTimes(1);
    view.unmount();
    renderScreen({ api: { canFlipCamera: true }, media: { cameraOn: false } });
    expect(screen.queryByRole('button', { name: 'calls.group.flipCamera' })).toBeNull();
  });

  it('keeps the device settings one tap away like a one-to-one call', () => {
    renderScreen();
    expect(screen.getByRole('button', { name: 'calls.settings' })).toBeTruthy();
  });

  it('shows the avatar until the remote camera is live and the video once it unmutes', () => {
    const camera = mediaTrack('video', true);
    const { view } = renderScreen({ snapshot: { participants: [participant('me'), participant('ana')] }, media: { remotes: [remote('ana', { camera: fakeStream(camera.track) })] } });
    const tile = () => view.container.querySelectorAll('.sc-call-person')[0];
    expect(tile()?.getAttribute('data-video')).toBe('false');
    expect(tile()?.querySelector('video')).toBeNull();
    act(() => camera.unmute());
    expect(tile()?.getAttribute('data-video')).toBe('true');
    expect(tile()?.querySelector('video')).not.toBeNull();
  });

  it('plays every voice and the shared screen audio through the routed call output', () => {
    const voice = mediaTrack('audio');
    const screenVideo = mediaTrack('video');
    const screenSound = mediaTrack('audio');
    const sharer = remote('ana', { audio: fakeStream(voice.track), screen: fakeStream(screenVideo.track), screenAudio: fakeStream(screenSound.track) });
    const { view } = renderScreen({ snapshot: { participants: [participant('me'), participant('ana')] }, media: { remotes: [sharer] } });
    expect(view.container.querySelector('audio[data-call-audio="group"]')).not.toBeNull();
    expect(view.container.querySelector('audio[data-call-audio="group-share"]')).not.toBeNull();
  });

  it('tells the viewers when the shared window is paused', () => {
    const screenVideo = mediaTrack('video');
    const sharer = remote('ana', { screen: fakeStream(screenVideo.track), screenPaused: true });
    renderScreen({ snapshot: { participants: [participant('me'), participant('ana')] }, media: { remotes: [sharer] } });
    expect(screen.getByText('calls.share.pausedViewer')).toBeTruthy();
    expect(screen.getByText('calls.share.peerTitle')).toBeTruthy();
  });

  it('dims into the cinema layout while the sharer streams in movie mode', () => {
    const screenVideo = mediaTrack('video');
    const sharer = remote('ana', { screen: fakeStream(screenVideo.track), screenMovie: true });
    renderScreen({ snapshot: { participants: [participant('me'), participant('ana')] }, media: { remotes: [sharer] } });
    expect(screen.getByRole('dialog').getAttribute('data-cinema')).toBe('true');
  });

  it('lets the sharer hear their own tab audio through the local monitor', () => {
    const { sound, stream } = localShare(true);
    const { view } = renderScreen({ media: { screenSharing: true, screenStream: stream } });
    expect(view.container.querySelector('audio[data-call-audio="monitor"]')).not.toBeNull();
    expect(startShareMonitor).toHaveBeenCalledTimes(1);
    expect(startShareMonitor.mock.calls[0]?.[1]).toBe(sound);
  });

  it('does not start the monitor when the shared surface has no audio or nobody is sharing', () => {
    const silent = localShare(false);
    const { view } = renderScreen({ media: { screenSharing: true, screenStream: silent.stream } });
    expect(startShareMonitor).not.toHaveBeenCalled();
    view.unmount();
    renderScreen({ media: { screenSharing: false, screenStream: null } });
    expect(startShareMonitor).not.toHaveBeenCalled();
  });

  it('lays the call out like a one-to-one call with the room title pill, the route in the quality slot and the invite in the dock', () => {
    const { group, view } = renderScreen({
      snapshot: { topology: 'direct', participants: [participant('me'), participant('ana')] },
      media: { quality: 3 },
      api: { inviteTarget: { callId: 'call-1', kind: 'video' } },
    });
    const topbar = view.container.querySelector('.sc-call-topbar');
    expect(topbar?.querySelector('.sc-call-topbar__name')?.textContent).toBe('Team');
    expect(topbar?.querySelector('.sc-call-topbar__count')?.textContent).toContain('2');
    const signal = topbar?.querySelector('.sc-call-topbar__quality');
    expect(signal?.querySelector('[data-topology="direct"]')).not.toBeNull();
    expect(signal?.querySelector('.sc-call-quality')).not.toBeNull();
    expect(topbar?.querySelector('[aria-label="calls.group.invite.title"]')).toBeNull();
    fireEvent.click(within(screen.getByRole('toolbar', { name: 'calls.group.controls' })).getByRole('button', { name: 'calls.group.invite.title' }));
    expect(group.openInvite).toHaveBeenCalledTimes(1);
  });

  it('lists the other people first and the own tile last like the one-to-one screen', () => {
    const { view } = renderScreen({ snapshot: { participants: [participant('me'), participant('ana')] } });
    const chips = [...view.container.querySelectorAll('.sc-call-name-chip')].map((chip) => chip.textContent);
    expect(chips).toEqual(['Ana', 'calls.you']);
  });

  it('names a participant the viewer shares no chat with instead of showing an empty chip', () => {
    const { view } = renderScreen({ snapshot: { participants: [participant('me'), participant('zoe')] } });
    expect(view.container.querySelectorAll('.sc-call-name-chip')[0]?.textContent).toBe('calls.group.unknownParticipant');
  });

  it('names a participant the viewer shares no chat with by the nickname the server sends', () => {
    const zoe = { ...participant('zoe'), nickname: 'Zoe', avatar: 3 };
    const { view } = renderScreen({ snapshot: { participants: [participant('me'), zoe] } });
    expect(view.container.querySelectorAll('.sc-call-name-chip')[0]?.textContent).toBe('Zoe');
  });

  it('lists every participant beside the shared screen', () => {
    const screenVideo = mediaTrack('video');
    const sharer = remote('ana', { screen: fakeStream(screenVideo.track) });
    const zoe = { ...participant('zoe'), nickname: 'Zoe' };
    renderScreen({ snapshot: { participants: [participant('me'), participant('ana'), zoe] }, media: { remotes: [sharer] } });
    expect(screen.getByRole('button', { name: 'Ana' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Zoe' })).toBeTruthy();
  });

  it('shows a screen share on the same stage as a one-to-one call instead of the tile grid', () => {
    const screenVideo = mediaTrack('video');
    const sharer = remote('ana', { screen: fakeStream(screenVideo.track) });
    const { view } = renderScreen({ snapshot: { participants: [participant('me'), participant('ana')] }, media: { remotes: [sharer] } });
    expect(screen.getByRole('dialog').getAttribute('data-view')).toBe('share');
    expect(view.container.querySelector('.sc-call-stage')).not.toBeNull();
    expect(view.container.querySelector('.sc-group-grid')).toBeNull();
    expect(screen.getByRole('button', { name: 'Ana' })).toBeTruthy();
  });
});
