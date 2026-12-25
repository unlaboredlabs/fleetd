// What a chat search finds in the messages already here, for the moment before the hub's answer and for when there is
// none. By the hub's own rules (hub/chat/find_rules.ts), so its answer begins with the same rows.
import { fold, hitText, holds, indexed, marksOf, parseWords, shownText } from "../../../../../../../fleetd/src/hub/chat/find_rules.ts";
import { isChatVisible } from "../../../../shared/chatActivity";
import type { ChatFindHit, ChatFindInput, ChatMessage } from "../../../../shared/contracts";

/** Each message's words as they are compared, kept from one key to the next. */
const folded = new WeakMap<ChatMessage, string>();
const wordsOf = (m: ChatMessage): string => {
  const kept = folded.get(m) ?? fold(shownText(m.text));
  folded.set(m, kept);
  return kept;
};

/** The newest `limit` of `messages` (oldest first) that `q` finds. Which are pinned only the hub says. */
export function atHand(messages: readonly ChatMessage[], q: ChatFindInput, limit: number): readonly ChatFindHit[] {
  const terms = parseWords(q.words ?? "");
  const has = q.has ?? [];
  if (has.includes("pinned") || (terms.length === 0 && (q.words ?? "") !== "")) return [];
  const since = q.since === undefined ? -Infinity : Date.parse(q.since);
  const until = q.until === undefined ? Infinity : Date.parse(q.until);
  const hits: ChatFindHit[] = [];
  for (let i = messages.length - 1; i >= 0 && hits.length < limit; i--) {
    const m = messages[i];
    if (m === undefined || !indexed(m) || !isChatVisible(m)) continue;
    if (q.author !== undefined && m.author !== q.author) continue;
    if (q.personId !== undefined && m.person?.personId !== q.personId) continue;
    const at = Date.parse(m.createdAt);
    if (at < since || at >= until) continue;
    if (has.length > 0 && !has.every((h) => holds(m).includes(h))) continue;
    // The letters first: a cheap look that leaves few messages to match word by word.
    const words = wordsOf(m);
    if (!terms.every((t) => t.tokens.every((token) => words.includes(token)) && marksOf(words, [t]).length > 0)) continue;
    hits.push({
      messageId: m.messageId,
      seq: m.seq,
      createdAt: m.createdAt,
      author: m.author,
      ...(m.by === undefined ? {} : { by: m.by }),
      ...(m.person === undefined ? {} : { person: m.person }),
      ...hitText(m.text, m.attachments, terms),
    });
  }
  return hits;
}
