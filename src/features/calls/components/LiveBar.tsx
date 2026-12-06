import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { LuMic, LuMicOff, LuPhoneOff } from 'react-icons/lu';
import type { IconType } from 'react-icons';
import { speakingClass } from '../lib/self-speaking';
import { Collapse } from '@features/motion';
import { isMounted } from '../lib/presence';
import { usePresence } from './use-presence';
import { FRAME_GAP_PX, FRAME_SELECTOR, frameInsets, type FrameInsets } from '../lib/frame-anchor';

function useFrameInsets(enabled: boolean): FrameInsets | null {
  const [insets, setInsets] = useState<FrameInsets | null>(null);
  useLayoutEffect(() => {
    if (!enabled) {
      setInsets(null);
      return;
    }
    let frame = document.querySelector<HTMLElement>(FRAME_SELECTOR);
    if (!frame) {
      setInsets(null);
      return;
    }
    const measure = () => {
      if (!frame?.isConnected) {
        frame = document.querySelector<HTMLElement>(FRAME_SELECTOR);
      }
      const root = document.documentElement;
      const next = frame ? frameInsets(frame.getBoundingClientRect(), { width: root.clientWidth || window.innerWidth, height: root.clientHeight || window.innerHeight }, FRAME_GAP_PX) : null;
      setInsets((current) => (current?.right === next?.right && current?.bottom === next?.bottom ? current : next));
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(frame);
    window.addEventListener('resize', measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [enabled]);
  return insets;
}

export interface LiveBarContent {
  name: string;
  meta: ReactNode;
  connected: boolean;
  Icon: IconType;
}

interface LiveBarFrameProps {
  visible: boolean;
  attached: boolean;
  content: LiveBarContent;
  expandLabel?: string;
  onExpand?: () => void;
  actions: ReactNode;
}

export function LiveBarFrame({ visible, attached, content, expandLabel, onExpand, actions }: LiveBarFrameProps) {
  const stage = usePresence(visible, 340, 180);
  const floating = !attached && isMounted(stage);
  const insets = useFrameInsets(floating);
  const shownRef = useRef(content);
  if (visible) {
    shownRef.current = content;
  }
  if (!isMounted(stage)) {
    return null;
  }
  const shown = shownRef.current;
  const exiting = stage === 'exiting';
  const KindIcon = shown.Icon;
  const main = (
    <>
      <span className="sc-livebar__badge" aria-hidden="true">
        <KindIcon size={18} />
        <span className="sc-livebar__dot" />
      </span>
      <span className="sc-livebar__text">
        <span className="sc-livebar__name">{shown.name}</span>
        <span className="sc-livebar__meta">{shown.meta}</span>
      </span>
    </>
  );

  const bar = (
    <div
      role="status"
      className={`sc-livebar ${attached ? 'sc-livebar--attached' : 'sc-livebar--floating'}`}
      data-connected={shown.connected}
      data-state={exiting ? 'exiting' : undefined}
      data-static={onExpand ? undefined : true}
      style={insets ? ({ '--sc-livebar-right': `${insets.right}px`, '--sc-livebar-bottom': `${insets.bottom}px` } as CSSProperties) : undefined}
      onClick={(event) => {
        if (onExpand && (!(event.target instanceof Element) || event.target.closest('[data-bar-action]') === null)) {
          onExpand();
        }
      }}
    >
      <span className="sc-livebar__tint" aria-hidden="true" />
      {onExpand ? (
        <button type="button" className="sc-livebar__main" aria-label={expandLabel} title={expandLabel}>
          {main}
        </button>
      ) : (
        <div className="sc-livebar__main">{main}</div>
      )}
      <div className="sc-livebar__actions">{actions}</div>
    </div>
  );

  if (!attached) {
    return bar;
  }
  return (
    <Collapse isExiting={exiting} className="sc-livebar-slot">
      {bar}
    </Collapse>
  );
}

interface LiveBarProps {
  visible: boolean;
  attached: boolean;
  content: LiveBarContent;
  muted: boolean;
  speaking: boolean;
  muteLabel: string;
  speakingMuteLabel: string;
  expandLabel: string;
  hangupLabel: string;
  onExpand: () => void;
  onToggleMute: () => void;
  onHangup: () => void;
}

export function LiveBar({ visible, attached, content, muted, speaking, muteLabel, speakingMuteLabel, expandLabel, hangupLabel, onExpand, onToggleMute, onHangup }: LiveBarProps) {
  return (
    <LiveBarFrame
      visible={visible}
      attached={attached}
      content={content}
      expandLabel={expandLabel}
      onExpand={onExpand}
      actions={
        <>
          <button
            type="button"
            data-bar-action=""
            className={speakingClass('sc-livebar__btn sc-livebar__btn--mute', speaking)}
            data-muted={muted}
            onClick={onToggleMute}
            aria-label={muteLabel}
            title={speaking ? speakingMuteLabel : muteLabel}
            aria-pressed={muted}
          >
            {muted ? <LuMicOff size={18} aria-hidden="true" /> : <LuMic size={18} aria-hidden="true" />}
          </button>
          <button type="button" data-bar-action="" className="sc-livebar__btn sc-livebar__btn--hangup" onClick={onHangup} aria-label={hangupLabel} title={hangupLabel}>
            <LuPhoneOff size={18} aria-hidden="true" />
          </button>
        </>
      }
    />
  );
}
