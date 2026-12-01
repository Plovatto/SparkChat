import { screenAudioCodecs } from '../lib/peer-session';

const AUDIO_LEVEL_LINE = /^a=extmap:[^\r\n]*urn:ietf:params:rtp-hdrext:ssrc-audio-level[^\r\n]*(?:\r?\n|$)/gim;

export function stripAudioLevel(sdp: string): string {
  return sdp.replace(AUDIO_LEVEL_LINE, '');
}

export function vp8Only(codecs: readonly RTCRtpCodec[]): RTCRtpCodec[] {
  return codecs.filter((codec) => codec.mimeType.toLowerCase() === 'video/vp8');
}

export function opusOnly(codecs: readonly RTCRtpCodec[]): RTCRtpCodec[] {
  return screenAudioCodecs(codecs);
}
