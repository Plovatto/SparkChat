import { describe, expect, it } from 'vitest';
import { AUDIO_MAX_BITRATE, VIDEO_DEGRADED_MAX_BITRATE, VIDEO_MAX_BITRATE, VIDEO_MIN_ADAPTIVE_BITRATE } from '../lib/peer-session';
import { AUDIO_SENDER_CAP, CAMERA_PRIORITY, SCREEN_PRIORITY, SMALL_CALL_MAX, cameraEncodings } from './simulcast-layers';

describe('cameraEncodings', () => {
  it('uses 720p/360p up to 4 people and 360p/180p from 5', () => {
    expect(cameraEncodings(4, 'none', false).map((e) => [e.rid, e.scaleResolutionDownBy, e.active])).toEqual([['h', 1, true], ['l', 2, true]]);
    expect(cameraEncodings(5, 'none', false).map((e) => [e.rid, e.scaleResolutionDownBy])).toEqual([['h', 2], ['l', 4]]);
  });

  it('lowers the bitrates of both layers in large calls', () => {
    expect(cameraEncodings(SMALL_CALL_MAX, 'none', false).map((e) => e.maxBitrate)).toEqual([VIDEO_MAX_BITRATE, VIDEO_DEGRADED_MAX_BITRATE]);
    expect(cameraEncodings(8, 'none', false).map((e) => e.maxBitrate)).toEqual([VIDEO_DEGRADED_MAX_BITRATE, VIDEO_MIN_ADAPTIVE_BITRATE]);
  });

  it('keeps video but drops the high layer at video-low or when the uplink is unstable', () => {
    expect(cameraEncodings(3, 'video-low', false).map((e) => e.active)).toEqual([false, true]);
    expect(cameraEncodings(3, 'none', true).map((e) => e.active)).toEqual([false, true]);
  });
});

describe('sender priorities', () => {
  it('puts audio first, then screen, then camera', () => {
    expect(AUDIO_SENDER_CAP).toEqual({ maxBitrate: AUDIO_MAX_BITRATE, priority: 'high' });
    expect(SCREEN_PRIORITY).toBe('medium');
    expect(CAMERA_PRIORITY).toBe('low');
  });
});
