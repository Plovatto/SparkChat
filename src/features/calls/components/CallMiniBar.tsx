import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { LuPhone, LuVideo } from 'react-icons/lu';
import type { RoomSummary } from '@lib/socket';
import { formatCallDuration } from '@lib/format';
import { useCall, useLocalSpeaking } from '../call-context';
import { GroupCallBar } from './GroupCallBar';
import { LiveBar } from './LiveBar';
import { RoomCallBanner } from './RoomCallBanner';

interface CallMiniBarProps {
  attached?: boolean;
}

interface CallStatusBarProps {
  room?: RoomSummary;
}

export function CallStatusBar({ room }: CallStatusBarProps) {
  return (
    <>
      <CallMiniBar attached />
      <GroupCallBar attached />
      {room && <RoomCallBanner room={room} />}
    </>
  );
}

export function CallMiniBar({ attached = false }: CallMiniBarProps) {
  const { t } = useTranslation();
  const call = useCall();
  const localSpeaking = useLocalSpeaking();
  const { snapshot, minimized } = call;
  const { state } = snapshot;
  const { registerStatusBar, hasStatusBar } = call;
  const [now, setNow] = useState(() => Date.now());
  const live = state.phase !== 'idle' && state.phase !== 'incoming-ringing' && state.phase !== 'ended';
  const visible = minimized && live && (attached || !hasStatusBar);

  useEffect(() => {
    if (!attached) {
      return;
    }
    return registerStatusBar();
  }, [attached, registerStatusBar]);

  useEffect(() => {
    if (!minimized || !live) {
      return;
    }
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [minimized, live]);

  const peer = call.peerDisplay(state.peerId);
  const connected = state.phase === 'active' && state.connectedAt !== null;
  const label = connected
    ? formatCallDuration((now - (state.connectedAt ?? now)) / 1000)
    : t(state.phase === 'reconnecting' ? 'calls.status.reconnecting' : state.phase === 'connecting' ? 'calls.status.connecting' : 'calls.status.calling');
  const muteLabel = snapshot.muted ? t('calls.unmute') : t('calls.mute');
  const KindIcon = state.kind === 'video' ? LuVideo : LuPhone;

  return (
    <LiveBar
      visible={visible}
      attached={attached}
      content={{ name: peer?.name ?? '', meta: label, connected, Icon: KindIcon }}
      muted={snapshot.muted}
      speaking={localSpeaking}
      muteLabel={muteLabel}
      speakingMuteLabel={`${muteLabel} · ${t('calls.micPickingUp')}`}
      expandLabel={t('calls.expand')}
      hangupLabel={t('calls.hangup')}
      onExpand={() => call.setMinimized(false)}
      onToggleMute={call.toggleMute}
      onHangup={call.hangup}
    />
  );
}
