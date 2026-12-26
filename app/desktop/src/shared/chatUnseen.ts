// The number on the app's icon: how many chats hold something for the person, a message they haven't seen or a card
// still open for them. The one rule for it, read by the desktop and web app, the phone, the hub's push badge and
// fleetd cloud, so they all say the same number. Pure: it imports only types.
import type { ChatMessage, ChatOpenItem } from "./contracts/contracts";

/** A chat as its state on the hub says it (ProjectChatState). */
export interface UnseenChat {
  /** The newest message the chat shows; 0 for an empty chat. */
  readonly lastSeq?: number;
  /** The cards still open in it: an approval, a secret, a sign-in, a held memory line. */
  readonly openItems?: readonly Pick<ChatOpenItem, "for">[];
}

/** What a person, or one device of theirs, keeps about that chat. */
export interface UnseenView {
  /** Who the person is; absent while not known: then every card is theirs. */
  readonly me?: string | undefined;
  /** The newest message they have seen there; absent: none is known, and the chat counts as read. */
  readonly seen?: number | undefined;
  /** Hidden, archived, or muted on this phone: its new messages don't count, a card does. */
  readonly quiet?: boolean;
  /** Marked unread by hand. */
  readonly markedUnread?: boolean;
}

/** Whether a card in the chat waits on this person: one for them, or for no one in particular. */
export const cardOpen = (chat: UnseenChat | undefined, me: string | undefined): boolean =>
  chat?.openItems?.some((i) => i.for === undefined || me === undefined || i.for === me) ?? false;

/** Whether the chat has a message newer than the one last seen. */
export const newerThanSeen = (lastSeq: number | undefined, seen: number | undefined): boolean =>
  lastSeq !== undefined && seen !== undefined && lastSeq > seen;

/**
 * Whether the chat adds one to the number. A question still unanswered doesn't on its own: once it is read, only the
 * chat list goes on marking it.
 */
export const countsOnIcon = (chat: UnseenChat | undefined, view: UnseenView): boolean =>
  cardOpen(chat, view.me) || (view.quiet !== true && (view.markedUnread === true || newerThanSeen(chat?.lastSeq, view.seen)));

/**
 * Whether `me` wrote the message in that chat, on any device: they have seen the chat up to it. One written in another
 * bot's chat that mentions this one isn't: they may not have looked here.
 */
export const wroteHere = (m: Pick<ChatMessage, "author" | "person" | "mentionFrom" | "history">, me: string): boolean =>
  m.author === "human" && m.person?.personId === me && m.mentionFrom === undefined && m.history === undefined;

/** What the hub says it serves (its features): a question in the lead's own words, and a chat's all at once, can be dismissed. */
export const QUESTIONS_DISMISS = "questions_dismiss";
/** And: it keeps a chat marked unread by hand, on every device. */
export const CHAT_UNREAD = "chat_unread";
