// Pure rules for `@mentions` in chat, without the hub or database (mentions.ts and fleetd-cloud share them):
// deduplicating targets, extracting teammates to notify, and wording the notification summary and excerpt.
import type { ChatMention, ChatMentionInput, PersonId } from "../../shared/contracts.ts";

/** At most this many `@mentions` on one chat message (ChatSendInput.mentions / ChatMessage.mentions). */
export const CHAT_MENTIONS_MAX = 20;
/** Max length of the one-line excerpt carried in `chat.mention` event data. */
export const MENTION_EXCERPT_MAX = 240;
/** Max length of the one-line excerpt in `chat.mention`'s event summary. */
export const MENTION_SUMMARY_TEXT_MAX = 140;

/** Key for deduplicating a bot or person mention target. */
export const mentionKey = (m: ChatMentionInput | ChatMention): string =>
  m.kind === "bot" ? `bot:${m.machineId}/${m.projectId}` : `person:${m.personId}`;

/** Deduplicates mention inputs while keeping their first-seen order. */
export function dedupeMentionInputs(mentions: readonly ChatMentionInput[]): ChatMentionInput[] {
  const seen = new Set<string>();
  const out: ChatMentionInput[] = [];
  for (const m of mentions) {
    const k = mentionKey(m);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(m);
  }
  return out;
}

/** Distinct mentioned teammates to notify, excluding the message's writer. */
export function mentionNotifyPeople(mentions: readonly ChatMention[], writerPersonId: PersonId | undefined): PersonId[] {
  const out: PersonId[] = [];
  const seen = new Set<string>();
  for (const m of mentions) {
    if (m.kind !== "person") continue;
    if (writerPersonId !== undefined && m.personId === writerPersonId) continue;
    if (seen.has(m.personId)) continue;
    seen.add(m.personId);
    out.push(m.personId);
  }
  return out;
}

/** One-line excerpt cut cleanly by Unicode scalar values, with "…" when cut. */
export function mentionExcerpt(text: string, max = MENTION_EXCERPT_MAX): string {
  const flat = text.split(/\s+/u).filter((w) => w !== "").join(" ");
  const chars = [...flat];
  if (chars.length <= max) return flat;
  return `${chars.slice(0, Math.max(0, max - 1)).join("")}…`;
}

/** Plain summary for a `chat.mention` event and push body: `"Ada mentioned you: …"` or `"Ada mentioned you"`. */
export function mentionSummary(byName: string, text: string, max = MENTION_SUMMARY_TEXT_MAX): string {
  const who = byName.split(/[\s\u0085]+/u).filter(Boolean).join(" ") || "Someone";
  const excerpt = mentionExcerpt(text, max);
  return excerpt === "" ? `${who} mentioned you` : `${who} mentioned you: ${excerpt}`;
}
