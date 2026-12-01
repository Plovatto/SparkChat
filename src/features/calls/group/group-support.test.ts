import { afterEach, describe, expect, it, vi } from 'vitest';
import { groupCallSupport, type GroupSupportHost } from './group-support';

const VP8: RTCRtpCodec = { mimeType: 'video/VP8', clockRate: 90_000 };
const H264: RTCRtpCodec = { mimeType: 'video/H264', clockRate: 90_000 };
const OPUS: RTCRtpCodec = { mimeType: 'audio/opus', clockRate: 48_000, channels: 2 };
const PCMU: RTCRtpCodec = { mimeType: 'audio/PCMU', clockRate: 8_000 };

const HOST: GroupSupportHost = {
  peerConnection: true,
  scriptTransform: true,
  worker: true,
  senderCodecs: (kind) => (kind === 'video' ? [H264, VP8] : [PCMU, OPUS]),
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('groupCallSupport', () => {
  it('accepts a browser with frame transforms, VP8 and Opus', () => {
    expect(groupCallSupport(HOST)).toEqual({ supported: true });
  });

  it('refuses browsers without frame transforms, VP8 or Opus', () => {
    expect(groupCallSupport({ ...HOST, scriptTransform: false })).toEqual({ supported: false, issue: 'no-frame-transform' });
    expect(groupCallSupport({ ...HOST, worker: false })).toEqual({ supported: false, issue: 'no-frame-transform' });
    expect(groupCallSupport({ ...HOST, senderCodecs: (kind) => (kind === 'video' ? [H264] : [OPUS]) })).toEqual({ supported: false, issue: 'no-vp8' });
    expect(groupCallSupport({ ...HOST, senderCodecs: (kind) => (kind === 'video' ? [VP8] : [PCMU]) })).toEqual({ supported: false, issue: 'no-opus' });
  });

  it('refuses a browser without WebRTC', () => {
    expect(groupCallSupport({ ...HOST, peerConnection: false })).toEqual({ supported: false, issue: 'no-webrtc' });
  });

  it('detects the features of the running browser', () => {
    expect(groupCallSupport()).toEqual({ supported: false, issue: 'no-webrtc' });
    vi.stubGlobal('RTCPeerConnection', class {});
    vi.stubGlobal('RTCRtpScriptTransform', class {});
    vi.stubGlobal('Worker', class {});
    vi.stubGlobal('RTCRtpSender', { getCapabilities: (kind: 'audio' | 'video') => ({ codecs: HOST.senderCodecs(kind), headerExtensions: [] }) });
    expect(groupCallSupport()).toEqual({ supported: true });
  });

  it('treats unreadable codec capabilities as missing codecs', () => {
    vi.stubGlobal('RTCPeerConnection', class {});
    vi.stubGlobal('RTCRtpScriptTransform', class {});
    vi.stubGlobal('Worker', class {});
    vi.stubGlobal('RTCRtpSender', {
      getCapabilities: () => {
        throw new Error('blocked');
      },
    });
    expect(groupCallSupport()).toEqual({ supported: false, issue: 'no-vp8' });
  });
});
