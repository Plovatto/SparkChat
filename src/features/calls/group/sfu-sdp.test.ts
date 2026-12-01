import { describe, expect, it } from 'vitest';
import { opusOnly, stripAudioLevel, vp8Only } from './sfu-sdp';

const LEVEL = 'urn:ietf:params:rtp-hdrext:ssrc-audio-level';
const MID = 'a=extmap:4 urn:ietf:params:rtp-hdrext:sdes:mid';
const CSRC_LEVEL = 'a=extmap:5 urn:ietf:params:rtp-hdrext:csrc-audio-level';

function sdp(lines: string[], eol = '\r\n'): string {
  return `${lines.join(eol)}${eol}`;
}

const SDP_WITH_LEVEL = sdp([
  'v=0',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  `a=extmap:1 ${LEVEL}`,
  MID,
  CSRC_LEVEL,
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  `a=extmap:1/recvonly ${LEVEL} vad=on`,
  `a=extmap:2 urn:ietf:params:rtp-hdrext:encrypt ${LEVEL}`,
  'a=recvonly',
]);

function codec(mimeType: string): RTCRtpCodec {
  return { mimeType, clockRate: 90_000 };
}

function mimeTypes(codecs: readonly RTCRtpCodec[]): string[] {
  return codecs.map((entry) => entry.mimeType);
}

describe('stripAudioLevel', () => {
  it('removes the audio level extension and keeps other extmaps', () => {
    expect(stripAudioLevel(SDP_WITH_LEVEL)).not.toContain('ssrc-audio-level');
    expect(stripAudioLevel(SDP_WITH_LEVEL)).toContain('urn:ietf:params:rtp-hdrext:sdes:mid');
  });

  it('removes whole lines only, in every section and with either line ending', () => {
    const kept = ['v=0', 'm=audio 9 UDP/TLS/RTP/SAVPF 111', MID, CSRC_LEVEL, 'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'a=recvonly'];

    expect(stripAudioLevel(SDP_WITH_LEVEL)).toBe(sdp(kept));
    expect(stripAudioLevel(sdp(['v=0', `a=extmap:1 ${LEVEL}`, MID], '\n'))).toBe(sdp(['v=0', MID], '\n'));
    expect(stripAudioLevel(`v=0\r\na=extmap:1 ${LEVEL}`)).toBe('v=0\r\n');
  });
});

describe('group codec preferences', () => {
  const video = ['video/H264', 'video/VP8', 'video/rtx', 'video/VP9'].map(codec);
  const audio = ['audio/red', 'audio/PCMU', 'audio/opus', 'audio/telephone-event'].map(codec);

  it('keeps only VP8 for video', () => {
    expect(mimeTypes(vp8Only(video))).toEqual(['video/VP8']);
  });

  it('keeps only Opus for audio so that it is the first payload type', () => {
    expect(mimeTypes(opusOnly(audio))).toEqual(['audio/opus']);
  });
});
