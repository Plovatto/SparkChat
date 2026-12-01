import type { GroupDegradeWire } from '@lib/socket/socket-events';
import { AUDIO_MAX_BITRATE, VIDEO_DEGRADED_MAX_BITRATE, VIDEO_MAX_BITRATE, VIDEO_MIN_ADAPTIVE_BITRATE } from '../lib/peer-session';

export const SMALL_CALL_MAX = 4;

export interface CameraEncoding {
  rid: 'h' | 'l';
  scaleResolutionDownBy: number;
  maxBitrate: number;
  active: boolean;
}

type LayerShape = Pick<CameraEncoding, 'scaleResolutionDownBy' | 'maxBitrate'>;

const SMALL_CALL_LAYERS: { high: LayerShape; low: LayerShape } = {
  high: { scaleResolutionDownBy: 1, maxBitrate: VIDEO_MAX_BITRATE },
  low: { scaleResolutionDownBy: 2, maxBitrate: VIDEO_DEGRADED_MAX_BITRATE },
};

const LARGE_CALL_LAYERS: { high: LayerShape; low: LayerShape } = {
  high: { scaleResolutionDownBy: 2, maxBitrate: VIDEO_DEGRADED_MAX_BITRATE },
  low: { scaleResolutionDownBy: 4, maxBitrate: VIDEO_MIN_ADAPTIVE_BITRATE },
};

export function cameraEncodings(participants: number, degrade: GroupDegradeWire, uplinkUnstable: boolean): CameraEncoding[] {
  const layers = participants <= SMALL_CALL_MAX ? SMALL_CALL_LAYERS : LARGE_CALL_LAYERS;
  return [
    { rid: 'h', ...layers.high, active: degrade !== 'video-low' && !uplinkUnstable },
    { rid: 'l', ...layers.low, active: true },
  ];
}

export const AUDIO_SENDER_CAP: { maxBitrate: number; priority: RTCPriorityType } = { maxBitrate: AUDIO_MAX_BITRATE, priority: 'high' };
export const CAMERA_PRIORITY: RTCPriorityType = 'low';
export const SCREEN_PRIORITY: RTCPriorityType = 'medium';
