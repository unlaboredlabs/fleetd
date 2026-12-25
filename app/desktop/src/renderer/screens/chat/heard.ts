// What a screen reader hears of the chat: each reply of the lead's once it is written, as "Lead: its first words",
// never the history the chat opens with or reads back, nor the Thinking row's clock. Pure, so it is unit-tested; the
// chat speaks it through a polite live region of its own (ChatScreen.tsx).
import type { ChatItem } from "../../src/data/chat";
import { plainText } from "../../../shared/plain";

/** How much of a reply is read out: its start, enough to tell what it says; the rest is in the chat to go to. */
const HEARD_CHARS = 280;

export interface Heard {
  /** The newest settled lead reply's id when the chat opened or last spoke: anything at or before it is history. */
  readonly last: string | undefined;
  /** What the live region says now; "" before anything new. */
  readonly words: string;
}

const newestReply = (items: readonly ChatItem[]): ChatItem | undefined =>
  items.findLast((i) => i.author === "lead" && i.kind === "message" && i.state === "sent" && i.text.trim() !== "");

/** The words of a reply as heard: "Lead: " and its plain words, cut at a word near `HEARD_CHARS`. */
export const heardWords = (text: string): string => {
  const plain = plainText(text).replace(/\s+/gu, " ").trim();
  if (plain.length <= HEARD_CHARS) return `Lead: ${plain}`;
  const cut = plain.slice(0, HEARD_CHARS);
  const space = cut.lastIndexOf(" ");
  return `Lead: ${(space > HEARD_CHARS / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
};

/**
 * The next Heard from the chat's items. `live`: the view is current (not a held or read-back one). The first call,
 * and any while not live, only notes the newest reply, so opening a chat or reconnecting says nothing.
 */
export function nextHeard(prev: Heard | undefined, items: readonly ChatItem[] | undefined, live: boolean): Heard {
  const reply = items === undefined ? undefined : newestReply(items);
  if (prev === undefined || !live || items === undefined) {
    const last = reply?.id ?? prev?.last;
    return prev !== undefined && prev.last === last ? prev : { last, words: prev?.words ?? "" };
  }
  if (reply === undefined || reply.id === prev.last) return prev;
  // Only a reply after the one noted: an older page loading above holds none newer than it.
  const at = items.findIndex((i) => i.id === prev.last);
  const after = prev.last === undefined || at === -1 || items.findIndex((i) => i.id === reply.id) > at;
  return after ? { last: reply.id, words: heardWords(reply.text) } : prev;
}
