import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { FaChevronLeft, FaChevronRight, FaDownload, FaMinus, FaPlus, FaTimes } from 'react-icons/fa';
import { useTranslation } from 'react-i18next';
import { OverlayIconButton } from '@components/common/OverlayIconButton';
import { Spinner } from '@components/common/Spinner';
import { useBackdropDismiss } from '@hooks/useBackdropDismiss';
import { useBackLayer } from '@hooks/useBackLayer';
import { decryptMediaContentIfNeeded, downloadMessageMedia } from '@lib/e2ee';
import { MOTION_DURATION_MS, usePresence } from '@features/motion';
import type { MessageFileMeta } from '@lib/socket';
import { toLocalMediaUrl } from '../utils/safe-media-url';
import { MEDIA_VIEWER_BACKDROP_STYLE, MEDIA_VIEWER_CHROME_STYLE, MEDIA_VIEWER_CONTENT_SHADOW, MEDIA_VIEWER_DIVIDER_STYLE } from './media-viewer-styles';
import { useViewerZoom } from './media-viewer/useViewerZoom';

interface ImageModalProps {
  isOpen: boolean;
  images: string[];
  fileNames?: string[];
  roomId?: string;
  messageIds?: string[];
  fileMetas?: (MessageFileMeta | null)[];
  startIndex?: number;
  onClose: () => void;
}

const NAV_BUTTON_STYLE: CSSProperties = {
  position: 'fixed',
  top: '50%',
  zIndex: 10055,
  width: 'clamp(38px, 10vw, 48px)',
  height: 'clamp(38px, 10vw, 48px)',
  fontSize: '18px',
};

export function ImageModal({ isOpen, images, fileNames, roomId, messageIds, fileMetas, startIndex = 0, onClose }: ImageModalProps) {
  const { t } = useTranslation();
  const [currentIndex, setCurrentIndex] = useState(startIndex);
  const [resolvedSrc, setResolvedSrc] = useState<Record<string, string>>({});
  const { isPresent, isExiting } = usePresence(isOpen, MOTION_DURATION_MS.fast);
  const lastImagesRef = useRef<string[]>([]);
  const backdropDismissProps = useBackdropDismiss(onClose);
  useBackLayer(isOpen, onClose);
  const hasMultiple = images.length > 1;
  const { zoom, isZoomed, zoomIn, zoomOut, reset: resetZoom, mediaStyle, stageProps, frameProps } = useViewerZoom({
    enabled: true,
    onSwipe: (step) => {
      if (hasMultiple) {
        (step === 1 ? goToNext : goToPrevious)();
      }
    },
  });

  if (isOpen && images.length > 0) {
    lastImagesRef.current = images;
  }

  useEffect(() => {
    if (isOpen) {
      setCurrentIndex(startIndex);
      resetZoom();
    }
  }, [isOpen, startIndex, resetZoom]);

  const goToPrevious = useCallback(() => {
    resetZoom();
    setCurrentIndex((previous) => (previous - 1 + images.length) % images.length);
  }, [images.length, resetZoom]);

  const goToNext = useCallback(() => {
    resetZoom();
    setCurrentIndex((previous) => (previous + 1) % images.length);
  }, [images.length, resetZoom]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      } else if (event.key === 'ArrowLeft' && hasMultiple) {
        goToPrevious();
      } else if (event.key === 'ArrowRight' && hasMultiple) {
        goToNext();
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose, hasMultiple, goToPrevious, goToNext]);

  const displayImages = isOpen ? images : lastImagesRef.current;
  const currentRaw = displayImages[currentIndex] ?? displayImages[0];
  const showsMultiple = displayImages.length > 1;

  useEffect(() => {
    const messageId = messageIds?.[currentIndex];
    if (!isOpen || !roomId || !messageId || !currentRaw || resolvedSrc[currentRaw] !== undefined) {
      return;
    }
    let cancelled = false;
    const fileMeta = fileMetas?.[currentIndex] ?? null;
    void decryptMediaContentIfNeeded(currentRaw, { roomId, messageId, fileMeta, messageType: 'image' }).then((resolved) => {
      if (!cancelled) {
        setResolvedSrc((previous) => ({ ...previous, [currentRaw]: resolved }));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [isOpen, roomId, messageIds, currentRaw, currentIndex, fileMetas, resolvedSrc]);

  const resolvedCurrent = currentRaw ? (roomId ? resolvedSrc[currentRaw] : currentRaw) : undefined;
  const currentSrc = toLocalMediaUrl(resolvedCurrent);
  const currentUnavailable = resolvedCurrent !== undefined && currentSrc === undefined;

  if (!isPresent || !currentRaw) {
    return null;
  }

  const exitClassName = isExiting ? ' is-exiting' : '';
  const chromeClassName = isExiting ? 'sc-anim-fade-out' : 'sc-anim-media-chrome-in';

  const handleDownload = () => {
    const fileMeta = fileMetas?.[currentIndex] ?? null;
    const fileName = fileNames?.[currentIndex] ?? fileMeta?.name ?? t('chat.message.defaultImageName');
    void downloadMessageMedia({ content: currentRaw, roomId, messageId: messageIds?.[currentIndex], fileMeta, fileName, messageType: 'image' });
  };

  return createPortal(
    <>
      <div className={`sc-modal-backdrop${exitClassName}`} style={MEDIA_VIEWER_BACKDROP_STYLE} {...backdropDismissProps} />

      <div
        {...backdropDismissProps}
        style={{
          position: 'fixed',
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          zIndex: 10050,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '20px',
        }}
      >
        <div
          className={chromeClassName}
          style={{
            ...MEDIA_VIEWER_CHROME_STYLE,
            position: 'absolute',
            top: 'max(16px, env(safe-area-inset-top))',
            right: 'max(16px, env(safe-area-inset-right))',
            display: 'flex',
            alignItems: 'center',
            gap: 'clamp(2px, 1vw, 6px)',
            zIndex: 10055,
            padding: '6px',
          }}
        >
          <OverlayIconButton onClick={zoomOut} title={t('chat.viewer.zoomOut')}>
            <FaMinus />
          </OverlayIconButton>

          <div
            style={{
              fontSize: '13px',
              fontWeight: 700,
              minWidth: '44px',
              textAlign: 'center',
              letterSpacing: '0.3px',
              opacity: 0.9,
            }}
          >
            {Math.round(zoom * 100)}%
          </div>

          <OverlayIconButton onClick={zoomIn} title={t('chat.viewer.zoomIn')}>
            <FaPlus />
          </OverlayIconButton>

          <div style={MEDIA_VIEWER_DIVIDER_STYLE} />

          <OverlayIconButton
            onClick={handleDownload}
            title={t('chat.viewer.downloadImage')}
          >
            <FaDownload />
          </OverlayIconButton>

          <div style={MEDIA_VIEWER_DIVIDER_STYLE} />

          <OverlayIconButton onClick={onClose} title={t('chat.viewer.closeImage')} variant="danger">
            <FaTimes />
          </OverlayIconButton>
        </div>

        {showsMultiple && (
          <div
            className={chromeClassName}
            style={{
              ...MEDIA_VIEWER_CHROME_STYLE,
              position: 'absolute',
              top: 'max(16px, env(safe-area-inset-top))',
              left: 'max(16px, env(safe-area-inset-left))',
              zIndex: 10055,
              boxShadow: 'none',
              padding: '8px 16px',
              fontSize: '13px',
              fontWeight: 700,
            }}
          >
            {currentIndex + 1} / {displayImages.length}
          </div>
        )}

        {showsMultiple && (
          <>
            <button
              onClick={(event) => {
                event.stopPropagation();
                goToPrevious();
              }}
              title={t('chat.viewer.previous')}
              className="sc-icon-btn sc-icon-btn--scrim-solid sc-media-nav-btn"
              style={{ ...NAV_BUTTON_STYLE, left: 'max(12px, env(safe-area-inset-left))' }}
            >
              <FaChevronLeft />
            </button>
            <button
              onClick={(event) => {
                event.stopPropagation();
                goToNext();
              }}
              title={t('chat.viewer.next')}
              className="sc-icon-btn sc-icon-btn--scrim-solid sc-media-nav-btn"
              style={{ ...NAV_BUTTON_STYLE, right: 'max(12px, env(safe-area-inset-right))' }}
            >
              <FaChevronRight />
            </button>
          </>
        )}

        <div
          className={isExiting ? 'sc-anim-media-content-out' : 'sc-anim-media-content-in'}
          style={{
            position: 'relative',
            maxHeight: '85vh',
            maxWidth: '95vw',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            touchAction: 'none',
          }}
          {...stageProps}
          {...frameProps}
        >
          {currentSrc ? (
            <img
              key={currentSrc}
              src={currentSrc}
              className="sc-anim-fade-in"
              alt={t('chat.viewer.expanded')}
              style={{
                maxHeight: '85vh',
                maxWidth: '95vw',
                objectFit: 'contain',
                borderRadius: '16px',
                boxShadow: MEDIA_VIEWER_CONTENT_SHADOW,
                ...mediaStyle,
                transition: frameProps['data-gesturing'] ? 'none' : 'transform var(--sc-dur-normal) var(--sc-ease-spring-soft)',
                cursor: isZoomed ? 'grab' : undefined,
              }}
              draggable={false}
            />
          ) : currentUnavailable ? (
            <p style={{ margin: 0, color: '#fff', textAlign: 'center' }}>{t('chat.message.mediaNotLoaded')}</p>
          ) : (
            <Spinner size={36} />
          )}
        </div>
      </div>
    </>,
    document.body,
  );
}
