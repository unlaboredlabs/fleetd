// The chat shapes the layer reads, from H1's generated contracts.

export type {
  AttachmentRef,
  ChatActivityEventData,
  ChatActivityKind,
  ChatChip,
  ChatDelta,
  ChatHistoryInput,
  ChatHistoryOutput,
  ChatMention,
  ChatMentionEventData,
  ChatMentionInput,
  ChatMentionOrigin,
  ChatMentionableBot,
  ChatMentionablePerson,
  ChatMentionsOutput,
  ChatMessage,
  ChatMessageEventData,
  ChatReplyTo,
  ChatSendInput,
  ChatSendOutput,
  ChatStopInput,
  ChatStopOutput,
  KnownChatAuthor,
  MemoryChange,
  ProjectChatState,
} from "../../../shared/contracts";

export const CHAT_EVENTS = { message: "chat.message", waiting: "chat.waiting", mention: "chat.mention", activity: "chat.activity" } as const;

// chat_stop stops the lead's turn and every agent of the project (project_stop's stop). `stopped` is false when
// nothing was running; `message` is the chat line saying what stopped ("Stopped the lead and 2 agents."), which also
// arrives as a chat.message event.
