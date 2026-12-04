import { useEffect, useRef, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { LuLoaderCircle, LuMic, LuMicOff, LuPhoneOff, LuScreenShare, LuScreenShareOff, LuMinimize2, LuRefreshCw, LuServer, LuUserPlus, LuZap, LuVideo, LuVideoOff } from 'react-icons/lu';
import { Avatar } from '@features/profile-photos/components/Avatar';
import { getCurrentIdentity } from '@lib/e2ee';
import { translate } from '@lib/i18n/app-i18n';
import { useCall } from '../call-context';
import { useGroupCall, type GroupCallSnapshot, type GroupParticipant } from '../group';
import { applySink } from '../lib/audio-output';
import { devicePrefs } from '../lib/call-settings';
import { isMounted } from '../lib/presence';
import { supportsScreenShare } from '../lib/media-devices';
import { useStreamOn } from './call-hooks';
import { useGroupGrid } from './use-group-grid';
import { usePresence } from './use-presence';
import '../styles/group-call.css';

function StreamVideo({ stream, mirrored = false, className = 'sc-group-tile__video' }: { stream: MediaStream; mirrored?: boolean; className?: string }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (ref.current && ref.current.srcObject !== stream) {
      ref.current.srcObject = stream;
    }
  }, [stream]);
  return <video ref={ref} autoPlay playsInline muted className={className} data-mirror={mirrored || undefined} />;
}

function StreamAudio({ stream }: { stream: MediaStream }) {
  const ref = useRef<HTMLAudioElement>(null);
  useStreamOn(ref, stream);
  useEffect(() => {
    const element = ref.current;
    if (!element) {
      return;
    }
    const route = () => applySink(element, devicePrefs.get().audioOutput);
    route();
    return devicePrefs.subscribe(route);
  }, []);
  return <audio ref={ref} autoPlay data-call-audio="group" />;
}

interface TileProps {
  userId: string;
  name: string;
  avatar: number;
  video: MediaStream | null;
  speaking: boolean;
  muted: boolean;
  mirrored?: boolean;
  waiting?: string;
  index: number;
}

function GroupTile({ userId, name, avatar, video, speaking, muted, mirrored, waiting, index }: TileProps) {
  return (
    <div className={`sc-call-person${speaking ? ' is-speaking' : ''}`} data-video={video !== null} data-dim={waiting ? true : undefined} style={{ '--tile-index': index } as CSSProperties}>
      <span className="sc-call-aura" aria-hidden="true">
        <Avatar userId={userId} avatarIndex={avatar} size={8} iconSize={1} className="sc-call-aura__fill" style={{ width: undefined, height: undefined }} />
      </span>
      <div className="sc-call-person__center">
        {video ? (
          <StreamVideo stream={video} mirrored={mirrored} className="sc-call-self-video" />
        ) : (
          <span className="sc-call-person__halo">
            <Avatar userId={userId} avatarIndex={avatar} size={112} iconSize={52} className={`sc-call-avatar${speaking ? ' sc-call-speaking' : ''}`} style={{ width: undefined, height: undefined }} />
          </span>
        )}
      </div>
      <span className="sc-call-chip sc-call-name-chip">
        <span>{name}</span>
        {muted && <LuMicOff size={14} className="sc-call-name-chip__muted" aria-hidden="true" />}
      </span>
      {waiting ? (
        <span role="status">
          <LuLoaderCircle size={20} className="sc-call-spin sc-group-tile__spinner" aria-hidden="true" title={waiting} />
          <span className="sc-call-visually-hidden">{waiting}</span>
        </span>
      ) : undefined}
    </div>
  );
}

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

function endedText(snapshot: GroupCallSnapshot): string {
  const reason = snapshot.notice?.kind ?? snapshot.endReason ?? 'completed';
  if (reason === 'left' || reason === 'completed') {
    return translate('calls.ended.completed');
  }
  return translate(`calls.group.ended.${reason}`);
}

export function GroupCallScreen() {
  const { t } = useTranslation();
  const group = useGroupCall();
  const call = useCall();
  const lastRef = useRef<GroupCallSnapshot | null>(null);
  const { snapshot: live } = group;
  const open = live.phase !== 'idle';
  const stage = usePresence(open, 280, 180);
  const screenRef = useRef<HTMLDivElement>(null);
  const { minimized } = group;
  useEffect(() => {
    if (open && !minimized) {
      screenRef.current?.focus({ preventScroll: true });
    }
  }, [open, minimized, stage]);
  if (open) {
    lastRef.current = live;
  }
  const snapshot = open ? live : lastRef.current;
  const selfId = getCurrentIdentity()?.userId ?? '';
  const gridRef = useRef<HTMLDivElement>(null);
  const hasStage = snapshot ? snapshot.media.remotes.some((remote) => remote.screen !== null) || (snapshot.media.screenSharing && snapshot.media.screenStream !== null) : false;
  const gridCount = snapshot ? snapshot.participants.filter((participant) => participant.userId !== selfId).length + 1 : 1;
  const grid = useGroupGrid(gridRef, gridCount, GRID_GAP, snapshot !== null && snapshot.phase !== 'ended' && !hasStage);
  if (!isMounted(stage) || !snapshot) {
    return null;
  }
  const { media } = snapshot;
  const ended = snapshot.phase === 'ended';
  const joining = snapshot.phase === 'joining';
  const reconnecting = snapshot.phase === 'reconnecting';
  const others: GroupParticipant[] = snapshot.participants.filter((participant) => participant.userId !== selfId);
  const remoteById = new Map(media.remotes.map((remote) => [remote.userId, remote]));
  const sharer = media.remotes.find((remote) => remote.screen !== null) ?? null;
  const stageStream = sharer?.screen ?? (media.screenSharing ? media.screenStream : null);
  const stageOwner = sharer ? call.peerDisplay(sharer.userId)?.name : t('calls.you');
  const tileCount = others.length + 1;
  const me = call.peerDisplay(selfId);
  const title = group.roomTitle(snapshot.roomId) || t('calls.group.title');

  return (
    <div ref={screenRef} tabIndex={-1} className="sc-call-screen sc-group-screen" data-state={stage} data-minimized={group.minimized || undefined} role="dialog" aria-modal="true" aria-label={title}>
      <div className="sc-call-bg" aria-hidden="true" />
      <header className="sc-group-top">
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
        {!ended && snapshot.topology && <RouteIndicator topology={snapshot.topology} />}
      </header>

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
                <StreamVideo stream={stageStream} />
                <span className="sc-call-chip sc-group-stage__label">{t('calls.share.peerTitle', { name: stageOwner ?? '' })}</span>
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
                speaking={media.selfSpeaking && !media.muted}
                muted={media.muted}
                mirrored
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
            {media.remotes.map((remote) => remote.audio && <StreamAudio key={remote.userId} stream={remote.audio} />)}
          </>
        )}
      </main>

      {!ended && (
        <footer className="sc-group-dock">
          <div className="sc-call-controls" role="toolbar" aria-label={t('calls.group.controls')}>
            <button type="button" className="sc-call-round" data-tone={media.muted ? 'off' : undefined} onClick={group.toggleMute} title={media.muted ? t('calls.unmute') : t('calls.mute')} aria-label={media.muted ? t('calls.unmute') : t('calls.mute')} aria-pressed={media.muted}>
              {media.muted ? <LuMicOff size={22} /> : <LuMic size={22} />}
            </button>
            <button type="button" className="sc-call-round" data-tone={media.cameraOn ? 'on' : undefined} onClick={group.toggleCamera} title={media.cameraOn ? t('calls.cameraOff') : t('calls.cameraOn')} aria-label={media.cameraOn ? t('calls.cameraOff') : t('calls.cameraOn')} aria-pressed={media.cameraOn} disabled={joining}>
              {media.cameraOn ? <LuVideo size={22} /> : <LuVideoOff size={22} />}
            </button>
            {supportsScreenShare() && (
              <button type="button" className="sc-call-round" data-tone={media.screenSharing ? 'live' : undefined} onClick={group.toggleScreen} title={media.screenSharing ? t('calls.share.stop') : t('calls.share.start')} aria-label={media.screenSharing ? t('calls.share.stop') : t('calls.share.start')} aria-pressed={media.screenSharing} disabled={joining}>
                {media.screenSharing ? <LuScreenShareOff size={21} /> : <LuScreenShare size={21} />}
              </button>
            )}
            <span className="sc-call-controls__divider" aria-hidden="true" />
            <button type="button" className="sc-call-round sc-call-round--danger" onClick={group.leave} title={t('calls.hangup')} aria-label={t('calls.hangup')}>
              <LuPhoneOff size={22} />
            </button>
          </div>
        </footer>
      )}
    </div>
  );
}
