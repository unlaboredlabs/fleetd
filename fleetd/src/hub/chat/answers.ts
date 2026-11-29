// Which of the person's messages a lead bubble answers (`ChatAnswers`), for a burst of separate asks: the lead opens
// the bubble with that message's id in brackets, `[m12]` (after its `[W12]` when it has one). The hub always strips
// the marker, and keeps the answer only when the message answered isn't the person's latest before the reply: a reply
// to the last thing they said needs no quote.
import type { ChatAnswers, ChatMessage, ChatPart } from "../../shared/contracts.ts";

/** A bubble's opening: an optional `[W12]`, which stays for the chat's tags, then the `[m12]` that goes. */
const MARKER = /^(\[W[1-9][0-9]*\][ \t]*)?\[(m[1-9][0-9]*)\][ \t]*/;

/** The longest quote, in characters; a longer first line is cut between words. */
export const ANSWER_QUOTE_MAX = 90;

/** A bubble's `[m12]` marker: where it starts in the bubble, its length with the spaces after it, and the id. */
export function answerMarker(bubble: string): { at: number; cut: number; messageId: string } | undefined {
  const hit = MARKER.exec(bubble);
  if (!hit) return undefined;
  const at = hit[1]?.length ?? 0;
  return { at, cut: hit[0].length - at, messageId: hit[2] as string };
}

/**
 * A person's message as a reply's quote shows it: its first line of words, past the app's one-line quote of a bubble
 * it replied to ("> …" and a blank line), cut to ANSWER_QUOTE_MAX; a message of files alone, its first file's name.
 */
export function answerQuote(m: ChatMessage): string {
  let text = m.text;
  if (text.startsWith("> ")) {
    const i = text.indexOf("\n\n");
    if (i >= 0 && !text.slice(0, i).includes("\n")) text = text.slice(i + 2);
  }
  const line = text
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/gu, " ").trim())
    .find((l) => l !== "");
  const first = line ?? m.attachments?.[0]?.name ?? "";
  const chars = [...first];
  if (chars.length <= ANSWER_QUOTE_MAX) return first;
  const head = chars.slice(0, ANSWER_QUOTE_MAX - 1).join("");
  const space = head.search(/\s\S*$/u);
  return `${(space > ANSWER_QUOTE_MAX / 2 ? head.slice(0, space) : head).trimEnd()}…`;
}

/**
 * Whether a reply's bubble shows the message it answers: a person's message of the same chat, before the reply, and
 * not the person's latest before it (`latest`: that one's seq), which the reply already reads as answering.
 */
export function answerShown(reply: ChatMessage, answered: ChatMessage | undefined, latest: number | undefined): answered is ChatMessage {
  if (!answered || answered.author !== "human" || answered.history !== undefined) return false;
  const same = answered.projectRef.machineId === reply.projectRef.machineId && answered.projectRef.projectId === reply.projectRef.projectId;
  return same && answered.seq < reply.seq && answered.seq !== latest;
}

/** A person's first name, as a quote names its writer: the first word of their name. */
export const firstName = (name: string): string | undefined => name.trim().split(/\s+/u)[0] || undefined;

/**
 * The answer a reply's bubble keeps for `answered` (answerShown's rule), else undefined. `many`: more than one person
 * has written in the chat, so the quote names its writer by their first name.
 */
export function answerFor(reply: ChatMessage, answered: ChatMessage | undefined, latest: number | undefined, many = false): ChatAnswers | undefined {
  if (!answerShown(reply, answered, latest)) return undefined;
  const by = many && answered.person ? firstName(answered.person.name) : undefined;
  return { ...(by === undefined ? {} : { by }), messageId: answered.messageId, quote: answerQuote(answered) };
}

/** The ids `m`'s bubbles open with, in order: what a store reads before `markAnswers`, where its reads are async. */
export function answerIds(m: ChatMessage): string[] {
  const bubbles: ChatPart[] = m.parts ?? [{ start: 0, end: m.text.length }];
  return bubbles.flatMap((p) => {
    const f = p.block !== undefined ? undefined : answerMarker(m.text.slice(p.start, p.end));
    return f ? [f.messageId] : [];
  });
}

/**
 * Strips the `[m12]` markers that open `m`'s bubbles, in place, and sets each marked bubble's `answers` that `find`
 * gives (on the message, for one of a single bubble). A marker `find` refuses still goes: the person never reads one.
 */
export function markAnswers(m: ChatMessage, find: (messageId: string) => ChatAnswers | undefined): void {
  const bubbles: ChatPart[] = m.parts ?? [{ start: 0, end: m.text.length }];
  const found = bubbles.map((p) => (p.block !== undefined ? undefined : answerMarker(m.text.slice(p.start, p.end))));
  if (found.every((f) => f === undefined)) return;
  let text = "";
  let at = 0;
  let shift = 0;
  const parts = bubbles.map((p, i): ChatPart => {
    const f = found[i];
    const out: ChatPart = { ...p, start: p.start - shift };
    delete out.answers;
    if (f) {
      text += m.text.slice(at, p.start + f.at);
      at = p.start + f.at + f.cut;
      shift += f.cut;
      const answers = find(f.messageId);
      if (answers) out.answers = answers;
    }
    out.end = p.end - shift;
    return out;
  });
  text += m.text.slice(at);
  m.text = text;
  delete m.answers;
  if (m.parts) m.parts = parts;
  else if (parts[0]?.answers) m.answers = parts[0].answers;
}
