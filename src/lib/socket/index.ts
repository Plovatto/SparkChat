export { SocketProvider } from './SocketProvider';
export { useSocket } from './socket-context';
export { isSocketAuthenticated, type AppSocket } from './socket-client';
export { markPreviewOnlyHandler } from './e2e-socket';
export type {
  AuthMethod,
  BlockStatusPayload,
  ClientToServerEvents,
  E2ePublicKeyEntry,
  KtConfigPayload,
  MessageFileMeta,
  MessageHiddenPayload,
  MessageLinkPreview,
  MessageReaction,
  MessageReactionsUpdatedPayload,
  MessageReplySnapshot,
  MessageSender,
  MessageType,
  MessageView,
  ProfileKeyEnvelopeSummary,
  RoomEncryptedAvatar,
  PushConfigPayload,
  RoomParticipant,
  RoomSummary,
  RoomType,
  SealedRoomKeyEntry,
  SessionSummary,
  SocketErrorPayload,
  SocketUser,
  SocketUserStatus,
  SocketChatSettings,
  SocketUserTheme,
} from './socket-events';
