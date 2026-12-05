import { useEffect, useRef, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { LuEyeOff, LuMic, LuMicOff, LuMinimize2, LuPhoneOff, LuRefreshCw, LuScreenShare, LuScreenShareOff, LuServer, LuServerCrash, LuSwitchCamera, LuUserPlus, LuVideo, LuVideoOff, LuWifiOff, LuZap } from 'react-icons/lu';
import { Avatar } from '@features/profile-photos/components/Avatar';
import { getCurrentIdentity } from '@lib/e2ee';
import { translate } from '@lib/i18n/app-i18n';
import { useCall } from '../call-context';
import { useGroupCall, type GroupCallSnapshot, type GroupParticipant } from '../group';
import { supportsOutputSelection } from '../lib/audio-output';
import { useDuckLevel, useShareMonitorVolume } from '../lib/call-settings';
import { supportsScreenShare } from '../lib/media-devices';
import { isMounted, type PresenceStage } from '../lib/presence';
import { speakingClass } from '../lib/self-speaking';
import { mirrorSelfView } from '../lib/self-view';
import { shareAudioTrack, shareMonitorSupport } from '../lib/share-monitor';
import { describeShareSurface } from '../lib/share-surface';
import { describeSurface } from '../lib/stage-layout';
import { CallNote } from './CallNote';
import { CallQualityBars } from './CallQualityBars';
import { CallSettingsButton } from './CallSettingsButton';
import type { BroadcastSettings } from './DevicePicker';
import { GroupCallAudio } from './GroupCallAudio';
import { GroupTile } from './GroupTile';
import { StageStream } from './StageStream';
import { TorchButton } from './TorchButton';
import { useToggleRipple } from './call-hooks';
import { useDuckedVolume } from './use-ducking';
import { useGroupGrid } from './use-group-grid';
import { usePresence } from './use-presence';
import { useTorch } from './use-torch';
import '../styles/group-call.css';

const ROUTE_VIEW = {
  direct: { icon: LuZap, key: 'calls.group.route.direct' },
  sfu: { icon: LuServer, key: 'calls.group.route.sfu' },
  'to-direct': { icon: LuRefreshCw, key: 'calls.group.route.toDirect' },
} as const;

function RouteIndicator({ topology }: { topology: keyof typeof ROUTE_VIEW }) {
  const { t } = useTranslation();
  const { icon: Icon, key } = ROUTE_VIEW[topology];
  return (
    <span className="sc-group-top__route" data-topology={topology} role="status">
      <Icon size={13} aria-hidden="true" />
      {t(key)}
    </span>
  );
}

const GRID_GAP = 10;
const SCREEN_BUSY_MS = 5000;

function endedText(snapshot: GroupCallSnapshot): string {
  const reason = snapshot.notice?.kind ?? snapshot.endReason ?? 'completed';
  if (reason === 'left' || reason === 'completed') {
    return translate('calls.ended.completed');
  }
  return translate(`calls.group.ended.${reason}`);
}

export function GroupCallScreen() {
  const group = useGroupCall();
  const lastRef = useRef<GroupCallSnapshot | null>(null);
  const { snapshot: live } = group;
  const open = live.phase !== 'idle';
  const stage = usePresence(open, 280, 180);
  if (open) {
    lastRef.current = live;
  }
  const snapshot = open ? live : lastRef.current;
  if (!isMounted(stage) || !snapshot) {
    return null;
  }
  return <GroupCallView snapshot={snapshot} stage={stage} />;
}

function GroupCallView({ snapshot, stage }: { snapshot: GroupCallSnapshot; stage: PresenceStage }) {
  const { t } = useTranslation();
  const group = useGroupCall();
  const call = useCall();
  const screenRef = useRef<HTMLDivElement>(null);
  const topRef = useRef<HTMLElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const [duckLevel, setDuckLevel] = useDuckLevel();
  const [shareMonitorVolume, setShareMonitorVolume] = useShareMonitorVolume();
  const { minimized } = group;
  const dismissRef = useRef(group.dismiss);
  dismissRef.current = group.dismiss;
  const { media } = snapshot;
  const ended = snapshot.phase === 'ended';
  const joining = snapshot.phase === 'joining';
  const reconnecting = snapshot.phase === 'reconnecting';
  const running = snapshot.phase === 'active' || reconnecting;
  const screenBusy = running && snapshot.notice?.kind === 'screen-busy';
  const selfId = getCurrentIdentity()?.userId ?? '';
  const others: GroupParticipant[] = snapshot.participants.filter((participant) => participant.userId !== selfId);
  const remoteById = new Map(media.remotes.map((remote) => [remote.userId, remote]));
  const sharer = media.remotes.find((remote) => remote.screen !== null) ?? null;
  const localSharing = media.screenSharing && media.screenStream !== null;
  const stageStream = sharer?.screen ?? (localSharing ? media.screenStream : null);
  const localStage = sharer === null && stageStream !== null;
  const shareAudio = sharer?.screenAudio ?? null;
  const sharerMovie = sharer?.screenMovie ?? false;
  const cinema = stageStream !== null && (sharerMovie || (localStage && media.movieMode));
  const tileCount = others.length + 1;
  const grid = useGroupGrid(gridRef, tileCount, GRID_GAP, !ended && stageStream === null);
  const anyoneSpeaking = (media.selfSpeaking && !media.muted) || media.remotes.some((remote) => remote.speaking);
  const shareVolume = useDuckedVolume(sharerMovie, anyoneSpeaking, call.streamVolume, duckLevel);
  const monitorSupport = localSharing ? shareMonitorSupport(media.screenStream) : 'none';
  const monitorTrack = monitorSupport === 'local' ? shareAudioTrack(media.screenStream) : null;
  const monitorVolume = useDuckedVolume(media.movieMode && monitorTrack !== null, anyoneSpeaking, shareMonitorVolume, duckLevel);
  const cameraTrack = media.cameraOn ? (media.localStream?.getVideoTracks()[0] ?? null) : null;
  const torch = useTorch(cameraTrack);
  const [muteRipple, armMuteRipple] = useToggleRipple(media.muted);
  const [cameraRipple, armCameraRipple] = useToggleRipple(media.cameraOn);
  const [shareRipple, armShareRipple] = useToggleRipple(media.screenSharing);

  useEffect(() => {
    if (!minimized) {
      screenRef.current?.focus({ preventScroll: true });
    }
  }, [minimized, stage]);

  useEffect(() => {
    if (!screenBusy) {
      return;
    }
    const timer = setTimeout(() => dismissRef.current(), SCREEN_BUSY_MS);
    return () => clearTimeout(timer);
  }, [screenBusy]);

  const sharerName = sharer ? (call.peerDisplay(sharer.userId)?.name ?? '') : '';
  const stageLabel = sharer ? t('calls.share.peerTitle', { name: sharerName }) : t('calls.share.yourScreen');
  const ownSurface = localStage ? describeShareSurface(media.screenStream) : null;
  const surfaceKind = sharer ? (sharer.screenSurface ?? 'unknown') : (ownSurface?.kind ?? 'unknown');
  const surfaceDetail = describeSurface(t(sharer ? `calls.share.peerSurface.${surfaceKind}` : `calls.share.surface.${surfaceKind}`), sharer ? sharer.screenLabel : ownSurface?.label, surfaceKind === 'unknown');
  const sharerPaused = localSharing && media.screenPaused;
  const sfuFailed = media.failure === 'sfu-failed';
  const me = call.peerDisplay(selfId);
  const title = group.roomTitle(snapshot.roomId) || t('calls.group.title');
  const muteLabel = media.muted ? t('calls.unmute') : t('calls.mute');
  const selfSpeaking = media.selfSpeaking && !media.muted;
  const cameraLabel = media.cameraOn ? t('calls.cameraOff') : t('calls.cameraOn');
  const shareLabel = media.screenSharing ? t('calls.share.stop') : t('calls.share.start');
  const notes = !ended && ((media.unstable && running) || sfuFailed || sharerPaused || screenBusy);

  const broadcast: BroadcastSettings | null =
    localSharing || sharer
      ? {
          sharer: localSharing
            ? {
                movieMode: media.movieMode,
                onMovieMode: group.setMovieMode,
                hasAudio: (media.screenStream?.getAudioTracks().length ?? 0) > 0,
                previewHidden: call.sharePreviewHidden,
                onPreviewHidden: call.setSharePreviewHidden,
                monitor: monitorSupport,
                monitorVolume: shareMonitorVolume,
                onMonitorVolume: setShareMonitorVolume,
                duckLevel,
                onDuckLevel: setDuckLevel,
                onChangeSource: group.changeScreenSource,
              }
            : null,
          receiver: sharer ? { hasAudio: shareAudio !== null, volume: call.streamVolume, onVolume: call.setStreamVolume, movie: sharerMovie, duckLevel, onDuckLevel: setDuckLevel } : null,
        }
      : null;

  return (
    <div ref={screenRef} tabIndex={-1} className="sc-call-screen sc-group-screen" data-state={stage} data-minimized={minimized || undefined} data-cinema={cinema} role="dialog" aria-modal="true" aria-label={title}>
      <div className="sc-call-bg" aria-hidden="true" />
      <header ref={topRef} className="sc-group-top">
        {!ended && (
          <button type="button" className="sc-group-top__btn sc-group-top__btn--start" onClick={() => group.setMinimized(true)} title={t('calls.minimize')} aria-label={t('calls.minimize')}>
            <LuMinimize2 size={18} aria-hidden="true" />
          </button>
        )}
        {!ended && group.inviteTarget && (
          <button type="button" className="sc-group-top__btn sc-group-top__btn--end" onClick={group.openInvite} title={t('calls.group.invite.title')} aria-label={t('calls.group.invite.title')}>
            <LuUserPlus size={18} aria-hidden="true" />
          </button>
        )}
        {!ended && <span className="sc-group-top__title">{title}</span>}
        <span className={ended ? 'sc-group-top__meta sc-call-visually-hidden' : 'sc-group-top__meta'} aria-live="polite">
          {ended ? endedText(snapshot) : joining ? t('calls.group.joining') : reconnecting ? t('calls.status.reconnecting') : t('calls.group.count', { count: tileCount })}
        </span>
        {!ended && (snapshot.topology || media.quality !== null) && (
          <span className="sc-group-top__signal">
            {snapshot.topology && <RouteIndicator topology={snapshot.topology} />}
            <CallQualityBars bars={media.quality} />
          </span>
        )}
      </header>

      {notes && (
        <div className="sc-call-notes sc-group-notes">
          {media.unstable && running && <CallNote icon={<LuWifiOff size={16} />}>{t('calls.unstable')}</CallNote>}
          {sfuFailed && <CallNote icon={<LuServerCrash size={16} />}>{t('calls.group.sfuFailed')}</CallNote>}
          {sharerPaused && <CallNote icon={<LuEyeOff size={16} />}>{t('calls.share.pausedSharer')}</CallNote>}
          {screenBusy && (
            <CallNote icon={<LuScreenShareOff size={16} />} tone="info">
              {t('calls.group.notice.screen-busy')}
            </CallNote>
          )}
        </div>
      )}

      <main className="sc-group-body" data-ended={ended || undefined}>
        {ended ? (
          <div className="sc-call-ended">
            <span className="sc-call-aura" aria-hidden="true">
              <Avatar userId={selfId} avatarIndex={me?.avatar ?? 0} size={8} iconSize={1} className="sc-call-aura__fill" style={{ width: undefined, height: undefined }} />
            </span>
            <Avatar userId={selfId} avatarIndex={me?.avatar ?? 0} size={96} iconSize={44} className="sc-call-avatar sc-call-avatar--ended" style={{ width: undefined, height: undefined }} />
            <h2 className="sc-call-name">{title}</h2>
            <p className="sc-call-ended__title">{endedText(snapshot)}</p>
            <div className="sc-call-ended__actions">
              <button type="button" className="sc-btn sc-btn--primary sc-call-action sc-call-action--primary" onClick={group.dismiss}>
                {t('calls.close')}
              </button>
            </div>
          </div>
        ) : (
          <>
            {stageStream && (
              <div className="sc-group-stage">
                <StageStream stream={stageStream} local={localStage} label={stageLabel} previewHidden={localStage && call.sharePreviewHidden} paused={sharer?.screenPaused ?? false} />
                <span className="sc-call-chip sc-group-stage__label">
                  <span>{stageLabel}</span>
                  {surfaceDetail ? <span className="sc-group-stage__detail">{surfaceDetail}</span> : undefined}
                </span>
              </div>
            )}
            <div
              ref={gridRef}
              className="sc-group-grid"
              data-stage={stageStream !== null || undefined}
              style={{ '--group-cols': Math.min(tileCount, 4), '--tile-w': `${grid.tileWidth}px`, '--tile-h': `${grid.tileHeight}px` } as CSSProperties}
            >
              <GroupTile
                userId={selfId}
                name={t('calls.you')}
                avatar={me?.avatar ?? 0}
                video={media.cameraOn ? media.localStream : null}
                speaking={selfSpeaking}
                muted={media.muted}
                mirrored={mirrorSelfView(media.localStream)}
                index={0}
              />
              {others.map((participant, position) => {
                const remote = remoteById.get(participant.userId);
                const display = call.peerDisplay(participant.userId);
                const waiting = !participant.live ? t('calls.status.reconnecting') : remote && !remote.decrypting ? t('calls.group.waitingKey') : undefined;
                return (
                  <GroupTile
                    key={participant.userId}
                    userId={participant.userId}
                    name={display?.name ?? ''}
                    avatar={display?.avatar ?? 0}
                    video={remote?.camera ?? null}
                    speaking={remote?.speaking ?? false}
                    muted={participant.media?.muted ?? false}
                    waiting={waiting}
                    index={position + 1}
                  />
                );
              })}
            </div>
            <GroupCallAudio remotes={media.remotes} shareAudio={shareAudio} shareVolume={shareVolume} monitorTrack={monitorTrack} monitorVolume={monitorVolume} />
          </>
        )}
      </main>

      {!ended && (
        <footer className="sc-group-dock">
          <div className="sc-call-controls" role="toolbar" aria-label={t('calls.group.controls')}>
            <button
              type="button"
              className={speakingClass('sc-call-round', selfSpeaking)}
              data-tone={media.muted ? 'off' : undefined}
              onClick={() => {
                armMuteRipple();
                group.toggleMute();
              }}
              title={selfSpeaking ? `${muteLabel} · ${t('calls.micPickingUp')}` : muteLabel}
              aria-label={muteLabel}
              aria-pressed={media.muted}
              data-ripple={muteRipple}
            >
              <span key={media.muted ? 'muted' : 'live'} className="sc-call-icon-swap">
                {media.muted ? <LuMicOff size={22} /> : <LuMic size={22} />}
              </span>
            </button>
            <button
              type="button"
              className="sc-call-round"
              data-tone={media.cameraOn ? 'on' : undefined}
              onClick={() => {
                if (media.cameraOn) {
                  torch.release();
                }
                armCameraRipple();
                group.toggleCamera();
              }}
              title={cameraLabel}
              aria-label={cameraLabel}
              aria-pressed={media.cameraOn}
              data-ripple={cameraRipple}
              disabled={joining}
            >
              <span key={media.cameraOn ? 'on' : 'off'} className="sc-call-icon-swap">
                {media.cameraOn ? <LuVideo size={22} /> : <LuVideoOff size={22} />}
              </span>
            </button>
            {group.canFlipCamera && media.cameraOn && (
              <button type="button" className="sc-call-round" onClick={group.flipCamera} title={t('calls.group.flipCamera')} aria-label={t('calls.group.flipCamera')} disabled={joining}>
                <LuSwitchCamera size={21} />
              </button>
            )}
            <TorchButton torch={torch} disabled={joining} />
            {supportsScreenShare() && (
              <span className="sc-call-anchor">
                <button
                  type="button"
                  className="sc-call-round"
                  data-tone={media.screenSharing ? 'live' : undefined}
                  onClick={() => {
                    armShareRipple();
                    group.toggleScreen();
                  }}
                  title={shareLabel}
                  aria-label={shareLabel}
                  aria-pressed={media.screenSharing}
                  data-ripple={shareRipple}
                  data-active={media.screenSharing}
                  disabled={joining}
                >
                  <span key={media.screenSharing ? 'live' : 'idle'} className="sc-call-icon-swap">
                    {media.screenSharing ? <LuScreenShareOff size={21} /> : <LuScreenShare size={21} />}
                  </span>
                </button>
                {media.screenSharing && <span className="sc-call-round__live" aria-hidden="true" />}
              </span>
            )}
            <CallSettingsButton cameraOn={media.cameraOn} supportsOutput={supportsOutputSelection()} onAudioOutput={call.changeAudioOutput} infoRef={topRef} broadcast={broadcast} />
            <span className="sc-call-controls__divider" aria-hidden="true" />
            <button
              type="button"
              className="sc-call-round sc-call-round--danger"
              onClick={() => {
                torch.release();
                group.leave();
              }}
              title={t('calls.hangup')}
              aria-label={t('calls.hangup')}
            >
              <LuPhoneOff size={22} />
            </button>
          </div>
        </footer>
      )}
    </div>
  );
}
