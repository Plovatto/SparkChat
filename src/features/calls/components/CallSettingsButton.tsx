import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { LuSettings } from 'react-icons/lu';
import { useMediaQuery } from '@hooks/useMediaQuery';
import { useCall } from '../call-context';
import { useDevicePrefs } from '../lib/call-settings';
import { isMounted } from '../lib/presence';
import { DevicePicker, type BroadcastSettings, type DeviceSelection } from './DevicePicker';
import { usePresence } from './use-presence';

export interface CallSettingsButtonProps {
  cameraOn: boolean;
  supportsOutput: boolean;
  onAudioOutput: (deviceId: string) => void;
  infoRef?: RefObject<HTMLElement | null> | undefined;
  broadcast?: BroadcastSettings | null;
  onPanelChange?: ((open: boolean) => void) | undefined;
}

const PANEL_GAP_PX = 24;
const MIN_PANEL_HEIGHT_PX = 220;

export function CallSettingsButton({ cameraOn, supportsOutput, onAudioOutput, infoRef, broadcast = null, onPanelChange }: CallSettingsButtonProps) {
  const { t } = useTranslation();
  const call = useCall();
  const [showDevices, setShowDevices] = useState(false);
  const panelStage = usePresence(showDevices, 220, 160);
  const [panelHeight, setPanelHeight] = useState<number | undefined>(undefined);
  const prefs = useDevicePrefs();
  const selected: DeviceSelection = { audioInput: prefs.audioInput, videoInput: prefs.videoInput, audioOutput: prefs.audioOutput };
  const settingsRef = useRef<HTMLButtonElement>(null);
  const popover = useMediaQuery('(min-width: 600px)');

  useEffect(() => {
    onPanelChange?.(showDevices);
  }, [showDevices, onPanelChange]);

  useEffect(() => () => onPanelChange?.(false), [onPanelChange]);

  useLayoutEffect(() => {
    if (!showDevices || !popover) {
      setPanelHeight(undefined);
      return;
    }
    const measure = () => {
      const button = settingsRef.current?.getBoundingClientRect();
      if (!button) {
        return;
      }
      const top = infoRef?.current?.getBoundingClientRect().bottom ?? 84;
      setPanelHeight(Math.max(MIN_PANEL_HEIGHT_PX, Math.floor(button.top - top - PANEL_GAP_PX)));
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [showDevices, popover, infoRef]);

  const closeDevices = useCallback((restoreFocus: boolean) => {
    setShowDevices(false);
    if (restoreFocus) {
      settingsRef.current?.focus();
    }
  }, []);

  return (
    <>
      {isMounted(panelStage) && <span className="sc-call-scrim" data-state={panelStage} aria-hidden="true" />}
      <span className="sc-call-anchor">
        <button
          ref={settingsRef}
          type="button"
          className="sc-call-round sc-call-round--settings"
          onClick={() => setShowDevices((value) => !value)}
          title={t('calls.settings')}
          aria-label={t('calls.settings')}
          aria-expanded={showDevices}
          aria-haspopup="dialog"
          data-active={showDevices}
        >
          <LuSettings size={21} />
        </button>
        {isMounted(panelStage) && (
          <DevicePicker
            stage={panelStage}
            broadcast={broadcast}
            cameraOn={cameraOn}
            supportsOutput={supportsOutput}
            selected={selected}
            maxHeight={panelHeight}
            trigger={settingsRef}
            onAudioInput={call.changeAudioInput}
            onVideoInput={call.changeVideoInput}
            onAudioOutput={onAudioOutput}
            onClose={closeDevices}
          />
        )}
      </span>
    </>
  );
}
