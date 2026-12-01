export type GroupSupportIssue = 'no-webrtc' | 'no-frame-transform' | 'no-vp8' | 'no-opus';

export type GroupSupport = { supported: true } | { supported: false; issue: GroupSupportIssue };

export interface GroupSupportHost {
  peerConnection: boolean;
  scriptTransform: boolean;
  worker: boolean;
  senderCodecs: (kind: 'audio' | 'video') => RTCRtpCodec[];
}

function browserSenderCodecs(kind: 'audio' | 'video'): RTCRtpCodec[] {
  try {
    return RTCRtpSender.getCapabilities(kind)?.codecs ?? [];
  } catch {
    return [];
  }
}

function browserHost(): GroupSupportHost {
  return {
    peerConnection: typeof RTCPeerConnection === 'function',
    scriptTransform: typeof RTCRtpScriptTransform === 'function',
    worker: typeof Worker === 'function',
    senderCodecs: browserSenderCodecs,
  };
}

function sends(host: GroupSupportHost, kind: 'audio' | 'video', mimeType: string): boolean {
  return host.senderCodecs(kind).some((codec) => codec.mimeType.toLowerCase() === mimeType);
}

function supportIssue(host: GroupSupportHost): GroupSupportIssue | null {
  if (!host.peerConnection) {
    return 'no-webrtc';
  }
  if (!host.scriptTransform || !host.worker) {
    return 'no-frame-transform';
  }
  if (!sends(host, 'video', 'video/vp8')) {
    return 'no-vp8';
  }
  return sends(host, 'audio', 'audio/opus') ? null : 'no-opus';
}

export function groupCallSupport(host: GroupSupportHost = browserHost()): GroupSupport {
  const issue = supportIssue(host);
  return issue ? { supported: false, issue } : { supported: true };
}
