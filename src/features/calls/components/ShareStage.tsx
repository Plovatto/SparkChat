import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { LuExternalLink, LuLoaderCircle, LuMaximize, LuMicOff, LuMinimize, LuPanelRightClose, LuPanelRightOpen, LuPictureInPicture2, LuScreenShare, LuUsers } from 'react-icons/lu';
import { mirrorSelfView } from '../lib/self-view';
import { OverlayVisibility, isPersonItem, personItem, resolveFocus, stripItems, type PersonItem, type StageItem } from '../lib/stage-focus';
import { ShareRoster } from './ShareRoster';
import { StageAvatar, type StagePerson } from './StageAvatar';
import { StageStream, StreamVideo } from './StageStream';
import { useFilmstrip } from './use-filmstrip';

export type { StagePerson } from './StageAvatar';

const ROSTER_MIN_PEOPLE = 3;
const MORE_FACES = 3;

function useVideoRatio(ref: RefObject<HTMLVideoElement | null>, stream: MediaStream | null): number | null {
  const [ratio, setRatio] = useState<number | null>(null);
  useEffect(() => {
    const element = ref.current;
    if (!element || !stream) {
      setRatio(null);
      return;
    }
    const update = () => {
      if (element.videoWidth > 0 && element.videoHeight > 0) {
        setRatio(Math.round((element.videoWidth / element.videoHeight) * 1000) / 1000);
      }
    };
    update();
    element.addEventListener('loadedmetadata', update);
    element.addEventListener('resize', update);
    return () => {
      element.removeEventListener('loadedmetadata', update);
      element.removeEventListener('resize', update);
    };
  }, [ref, stream]);
  return ratio;
}

export interface ShareStageProps {
  stream: MediaStream | null;
  local: boolean;
  title: string;
  detail: string;
  people: readonly StagePerson[];
  myScreen: MediaStream | null;
  stageRef: RefObject<HTMLDivElement | null>;
  streamVideoRef: RefObject<HTMLVideoElement | null>;
  fullscreen: { available: boolean; active: boolean; toggle: () => void };
  pip: { available: boolean; open: boolean; toggle: () => void };
  previewHidden: boolean;
  paused: boolean;
  streamWindow: { open: boolean; onOpen: () => void } | null;
  onStop: (() => void) | null;
  cinema?: boolean;
}

function pinnedInStrip(item: StageItem, person: StagePerson | undefined): boolean {
  return !isPersonItem(item) || person?.self === true || person?.sharer === true;
}

export function ShareStage({ stream, local, title, detail, people, myScreen, stageRef, streamVideoRef, fullscreen, pip, previewHidden, paused, streamWindow, onStop, cinema = false }: ShareStageProps) {
  const { t } = useTranslation();
  const [focus, setFocus] = useState<StageItem>('stream');
  const [overlay, setOverlay] = useState(false);
  const [stripHidden, setStripHidden] = useState(false);
  const visibilityRef = useRef<OverlayVisibility | null>(null);
  visibilityRef.current ??= new OverlayVisibility(setOverlay);
  const [rosterOpen, setRosterOpen] = useState(false);
  const rosterId = useId();
  const stripRef = useRef<HTMLDivElement>(null);
  const items = { stream: stream !== null, people: people.map((person) => person.id), myScreen: myScreen !== null };
  const current = resolveFocus(focus, items);
  const strip = stripItems(focus, items);
  const ratio = useVideoRatio(streamVideoRef, stream);
  const fitMedia = current === 'stream' && !(local && previewHidden);
  const showStrip = strip.length > 0 && !stripHidden;
  const byItem = new Map<StageItem, StagePerson>(people.map((person) => [personItem(person.id), person]));
  const speakers = people.filter((person) => person.speaking).map((person) => personItem(person.id));
  const film = useFilmstrip<StageItem>(stripRef, strip.map((item) => ({ key: item, pinned: pinnedInStrip(item, byItem.get(item)) })), speakers, showStrip);
  const hiddenPeople = film.hidden.flatMap((item) => byItem.get(item) ?? []);
  const showRosterTab = people.length >= ROSTER_MIN_PEOPLE;
  const focusedPerson = isPersonItem(current) ? (byItem.get(current) ?? null) : null;

  useEffect(() => () => visibilityRef.current?.dispose(), []);

  const mutedBadge = (
    <span className="sc-call-muted-badge sc-call-muted-badge--small" role="img" aria-label={t('calls.mutedBadge')}>
      <LuMicOff size={12} />
    </span>
  );

  const personName = (person: StagePerson) => (person.self ? t('calls.you') : person.name);

  const personView = (person: StagePerson, size: number) =>
    person.stream ? <StreamVideo stream={person.stream} mirror={person.self === true && mirrorSelfView(person.stream)} /> : <StageAvatar person={person} size={size} />;

  const mainView = (): ReactNode => {
    if (current === 'stream') {
      return <StageStream stream={stream} local={local} label={title} previewHidden={previewHidden} paused={paused} />;
    }
    if (current === 'my-screen') {
      return <StreamVideo stream={myScreen} fit="contain" label={t('calls.share.yourScreen')} />;
    }
    const person = byItem.get(current);
    return person ? personView(person, 112) : null;
  };

  const personTile = (item: PersonItem, index: number) => {
    const person = byItem.get(item);
    if (!person) {
      return null;
    }
    const name = personName(person);
    return (
      <button
        key={item}
        type="button"
        data-strip-tile=""
        className={`sc-call-tile${person.speaking ? ' sc-call-speaking' : ''}`}
        data-dim={person.waiting ? true : undefined}
        aria-label={person.waiting ? `${name} · ${person.waiting}` : name}
        onClick={() => setFocus(item)}
        style={{ '--tile-index': index } as CSSProperties}
      >
        {personView(person, 52)}
        <span className="sc-call-chip">
          <span>{name}</span>
        </span>
        {person.muted && mutedBadge}
        {person.waiting ? <LuLoaderCircle size={18} className="sc-call-spin sc-call-tile__spinner" aria-hidden="true" /> : undefined}
      </button>
    );
  };

  const tile = (item: StageItem, index: number) => {
    if (isPersonItem(item)) {
      return personTile(item, index);
    }
    const common = { type: 'button' as const, 'data-strip-tile': '', onClick: () => setFocus(item), style: { '--tile-index': index } as CSSProperties };
    if (item === 'stream') {
      return (
        <button key={item} {...common} className="sc-call-tile sc-call-tile--screen" aria-label={title}>
          {local && previewHidden ? <LuScreenShare size={22} aria-hidden="true" /> : <StreamVideo stream={stream} fit="contain" />}
          <span className="sc-stage-live sc-stage-live--small">{t('calls.share.live')}</span>
        </button>
      );
    }
    return (
      <button key={item} {...common} className="sc-call-tile sc-call-tile--screen" aria-label={t('calls.share.yourScreen')}>
        <StreamVideo stream={myScreen} fit="contain" />
        <span className="sc-call-chip">
          <span>{t('calls.share.yourScreen')}</span>
        </span>
      </button>
    );
  };

  const rosterShown = rosterOpen && !fullscreen.active;
  const rosterTrigger = { 'aria-haspopup': 'dialog' as const, 'aria-expanded': rosterShown, 'aria-controls': rosterShown ? rosterId : undefined, onClick: () => setRosterOpen(!rosterShown) };
  const moreLabel = t('calls.share.moreParticipants', { count: hiddenPeople.length });
  const rosterLabel = t('calls.share.roster.open', { count: people.length });

  const visibility = visibilityRef.current;
  const fullscreenLabel = fullscreen.active ? t('calls.share.exitFullscreen') : t('calls.share.fullscreen');
  const stripLabel = stripHidden ? t('calls.share.showParticipants') : t('calls.share.hideParticipants');
  const chipTitle = detail ? `${title} · ${detail}` : title;

  return (
    <div className="sc-stage-wrap" data-strip={showStrip} data-cinema={cinema} data-fit={fitMedia ? 'media' : 'fill'} style={{ '--stage-ratio': ratio ?? 16 / 9 } as CSSProperties}>
      <div className="sc-stage-area">
        <div
          ref={stageRef}
          className="sc-call-stage"
          data-overlay={overlay}
          data-focus={current}
          data-fit={fitMedia ? 'media' : 'fill'}
          data-fullscreen-control={fullscreen.available}
          onPointerMove={(event) => {
            if (event.pointerType === 'mouse') {
              visibility.activity();
            }
          }}
          onPointerLeave={(event) => {
            if (event.pointerType === 'mouse') {
              visibility.hide();
            }
          }}
          onFocus={() => visibility.holdOpen(true)}
          onBlur={() => visibility.holdOpen(false)}
        >
          <div className="sc-stage-pip-source" aria-hidden="true">
            <StreamVideo stream={stream} fit="contain" videoRef={streamVideoRef} />
          </div>
          <div
            key={current}
            className="sc-stage-main"
            onDoubleClick={() => {
              if (fullscreen.available) {
                fullscreen.toggle();
              }
            }}
            onClick={(event) => {
              if (current !== 'stream' && items.stream) {
                setFocus('stream');
                return;
              }
              if ((event.nativeEvent as PointerEvent).pointerType !== 'mouse') {
                visibility.toggle();
              }
            }}
          >
            {mainView()}
          </div>
          <div className="sc-stage-badges">
            <span className="sc-stage-live">
              <span className="sc-stage-live__dot" aria-hidden="true" />
              {t('calls.share.live')}
            </span>
            <span className="sc-stage-chip" title={chipTitle}>
              <strong>{title}</strong>
              {detail && <span className="sc-stage-chip__detail">{detail}</span>}
            </span>
          </div>
          <div className="sc-stage-overlay" onPointerEnter={() => visibility.holdOpen(true)} onPointerLeave={() => visibility.holdOpen(false)}>
            <div className="sc-stage-overlay__group">
              {strip.length > 0 && (
                <button type="button" className="sc-stage-icon sc-stage-icon--strip" onClick={() => setStripHidden((value) => !value)} aria-pressed={stripHidden} title={stripLabel} aria-label={stripLabel}>
                  {stripHidden ? <LuPanelRightOpen size={18} /> : <LuPanelRightClose size={18} />}
                </button>
              )}
              {streamWindow && !streamWindow.open && (
                <button type="button" className="sc-stage-icon" onClick={streamWindow.onOpen} title={t('calls.share.openWindow')} aria-label={t('calls.share.openWindow')}>
                  <LuExternalLink size={18} />
                </button>
              )}
              {pip.available && (
                <button type="button" className="sc-stage-icon" onClick={pip.toggle} aria-pressed={pip.open} title={pip.open ? t('calls.pip.close') : t('calls.pip.open')} aria-label={pip.open ? t('calls.pip.close') : t('calls.pip.open')}>
                  <LuPictureInPicture2 size={18} />
                </button>
              )}
              {fullscreen.available && (
                <button type="button" className="sc-stage-icon sc-stage-fullscreen" onClick={fullscreen.toggle} title={fullscreenLabel} aria-label={fullscreenLabel}>
                  <span key={fullscreen.active ? 'compress' : 'expand'} className="sc-call-icon-swap">
                    {fullscreen.active ? <LuMinimize size={18} /> : <LuMaximize size={18} />}
                  </span>
                </button>
              )}
              {onStop && (
                <button type="button" className="sc-stage-btn sc-stage-btn--stop" onClick={onStop}>
                  <span>{t('calls.share.stopShort')}</span>
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
      {showStrip && (
        <div ref={stripRef} className="sc-stage-tiles" data-overflow={hiddenPeople.length > 0 || undefined}>
          {film.visible.map((item, index) => tile(item, index))}
          {hiddenPeople.length > 0 ? (
            <button key="more" type="button" data-strip-tile="" className="sc-call-tile sc-call-tile--more" aria-label={moreLabel} title={moreLabel} style={{ '--tile-index': film.visible.length } as CSSProperties} {...rosterTrigger}>
              <span className="sc-stage-more__faces" aria-hidden="true">
                {hiddenPeople.slice(0, MORE_FACES).map((person) => (
                  <StageAvatar key={person.id} person={person} size={30} className="sc-stage-more__face" photoTrigger="none" />
                ))}
              </span>
              <span className="sc-stage-more__count" aria-hidden="true">
                +{hiddenPeople.length}
              </span>
            </button>
          ) : undefined}
          {showRosterTab ? (
            <button type="button" data-strip-extra="" className="sc-stage-roster-tab" aria-label={rosterLabel} title={rosterLabel} {...rosterTrigger}>
              <LuUsers size={16} aria-hidden="true" />
              <span className="sc-stage-roster-tab__label">{t('calls.share.roster.seeAll')}</span>
              <span className="sc-stage-roster-tab__count">{people.length}</span>
            </button>
          ) : undefined}
        </div>
      )}
      <ShareRoster
        id={rosterId}
        open={rosterShown}
        people={people}
        focusedId={focusedPerson?.id ?? null}
        insideRef={stripRef}
        onSelect={(id) => {
          setFocus(personItem(id));
          setRosterOpen(false);
        }}
        onClose={() => setRosterOpen(false)}
      />
    </div>
  );
}
