// Chats and whether each adds one to the icon's number (chatUnseen.ts). The tests of the desktop app, the phone, the
// hub and fleetd cloud each build every one of them their own way and must come to the same answer, and together to
// the same number.

export interface UnseenCase {
  readonly name: string;
  /** The messages from the bot, its last one a question nobody answered when `question`. */
  readonly messages: number;
  readonly question?: boolean;
  /** A card open in it, after those messages, for the person or for someone else on the team. */
  readonly card?: "mine" | "theirs";
  /** What the person has seen of it on some device of theirs; "none known": no device ever had a mark for it. */
  readonly seen: "all" | "all but the last" | "none known";
  readonly archived?: boolean;
  /** In the person's Hidden section. */
  readonly hidden?: boolean;
  /** On this phone alone; the desktop app has neither. */
  readonly muted?: boolean;
  readonly markedUnread?: boolean;
  readonly counts: boolean;
}

export const UNSEEN_CASES: readonly UnseenCase[] = [
  { name: "an old question that was read and never answered", messages: 3, question: true, seen: "all", counts: false },
  { name: "another old question that was read and never answered", messages: 1, question: true, seen: "all", counts: false },
  { name: "everything read", messages: 2, seen: "all", counts: false },
  { name: "a new message", messages: 2, seen: "all but the last", counts: true },
  { name: "a new question", messages: 2, question: true, seen: "all but the last", counts: true },
  { name: "an open card that was seen", messages: 1, card: "mine", seen: "all", counts: true },
  { name: "a new card", messages: 2, card: "mine", seen: "all but the last", counts: true },
  { name: "an open card for someone else that was seen", messages: 1, card: "theirs", seen: "all", counts: false },
  { name: "an old chat no device has a mark for", messages: 4, question: true, seen: "none known", counts: false },
  { name: "an empty chat", messages: 0, seen: "none known", counts: false },
  { name: "a new message in a hidden bot", messages: 2, seen: "all but the last", hidden: true, counts: false },
  { name: "an open card in a hidden bot", messages: 1, card: "mine", seen: "all", hidden: true, counts: true },
  { name: "a new message in an archived bot", messages: 2, seen: "all but the last", archived: true, counts: false },
  { name: "an open card in an archived bot", messages: 1, card: "mine", seen: "all", archived: true, counts: true },
];

/** Those only a phone can have. */
export const PHONE_CASES: readonly UnseenCase[] = [
  { name: "a new message in a muted chat", messages: 2, seen: "all but the last", muted: true, counts: false },
  { name: "an open card in a muted chat", messages: 1, card: "mine", seen: "all", muted: true, counts: true },
  { name: "a read chat marked unread by hand", messages: 2, seen: "all", markedUnread: true, counts: true },
];
