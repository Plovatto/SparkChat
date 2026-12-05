import type { HandoverEvents } from './call-controller';
import type { ConnectionStatus, ControlMessage } from './peer-session';

export interface HandoverBuffer {
  events: HandoverEvents;
  replay: (target: HandoverEvents) => void;
}

export function bufferHandoverEvents(): HandoverBuffer {
  let connection: ConnectionStatus | null = null;
  let fatal: string | null = null;
  let stream: MediaStream | null = null;
  let screen: MediaStream | null = null;
  const controls = new Map<ControlMessage['t'], ControlMessage>();
  return {
    events: {
      onConnection: (status) => {
        connection = status;
      },
      onFatal: (detail) => {
        fatal = detail;
      },
      onRemoteStream: (next) => {
        stream = next;
      },
      onRemoteScreen: (next) => {
        screen = next;
      },
      onControl: (message) => {
        controls.delete(message.t);
        controls.set(message.t, message);
      },
    },
    replay: (target) => {
      if (stream) {
        target.onRemoteStream(stream);
      }
      if (screen) {
        target.onRemoteScreen(screen);
      }
      for (const message of controls.values()) {
        target.onControl(message);
      }
      if (connection) {
        target.onConnection(connection);
      }
      if (fatal !== null) {
        target.onFatal(fatal);
      }
    },
  };
}
