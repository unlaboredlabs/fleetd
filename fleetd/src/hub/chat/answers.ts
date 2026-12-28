// Which of the person's messages a lead bubble answers (`ChatAnswers`), for a burst of separate asks: the lead opens
// the bubble with that message's id in brackets, `[m12]`, or several ids when one bubble answers several (`[m12] [m14]`).
// The hub always strips every opening marker, and keeps the answer of the first id it may quote: one the message answered
// isn't the person's latest before the reply, as a reply to the last thing they said needs no quote.
import type { ChatAnswers, ChatMessage, ChatPart } from "../../shared/contracts.ts";
import { MARKERS } from "../../shared/chat_markers.ts";

const MARKER_ID = /\[(m[1-9][0-9]*)\]/g;
/** A question of its own the lead takes back, or answers itself, in the bubble this opens. */
const CLOSES_ID = /\[closes (m[1-9][0-9]*)\]/g;

/** The longest quote, in characters; a longer first line is cut between words. */
export const ANSWER_QUOTE_MAX = 90;

/** What a bubble that asks says of its question: the order it is about, and that something went wrong. */
const ASKS = /\[reply:ask(?: (W[1-9][0-9]*))?( failed)?\]/;

type Marker = { cut: number; messageIds: string[]; closes: string[]; reply?: ChatPart["reply"]; order?: string; failed?: true };

/** A bubble's opening markers in any order: the messages it answers, whether it asks for a reply (and about which order), and the lead's own questions it closes. */
export function bubbleMarker(bubble: string): Marker | undefined {
  const hit = MARKERS.exec(bubble);
  if (!hit) return undefined;
  const asks = ASKS.exec(hit[0]);
  const reply = asks ? "ask" : hit[0].includes("[reply:info]") || hit[0].includes("[reply:card]") ? "info" : undefined;
  return { cut: hit[0].length, messageIds: [...hit[0].matchAll(MARKER_ID)].map((m) => m[1] as string), closes: [...hit[0].matchAll(CLOSES_ID)].map((m) => m[1] as string), reply, ...(asks?.[1] ? { order: asks[1] } : {}), ...(asks?.[2] ? { failed: true } : {}) };
}

/** The orders `m`'s questions name, as its lead wrote them (a mark, or a card's `order`). Read before `markAnswers` strips the marks. */
export function askedOrders(m: Pick<ChatMessage, "text" | "parts">): string[] {
  if (!m.parts?.some((p) => p.block?.kind === "ask") && !m.text.includes("[reply:ask W")) return [];
  const orders = (m.parts ?? [{ start: 0, end: m.text.length }]).map((p) => (p.block === undefined ? bubbleMarker(m.text.slice(p.start, p.end))?.order : p.block.kind === "ask" ? p.block.order : undefined));
  return [...new Set(orders.filter((id) => id !== undefined))];
}

export function answerMarker(bubble: string): { cut: number; messageIds: string[] } | undefined {
  const marker = bubbleMarker(bubble);
  return marker?.messageIds.length ? marker : undefined;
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

/**
 * The person's messages a final lead message names as the ones it answers, when any bubble of words opens with ids
 * (`[m12] …`, `[m12] [m14] …`): each id once, in order. A bubble without ids, a code or file block, adds none, so
 * `[mA] Build is green.` then a paragraph of its own answers A alone. A reply of blocks alone names none (`[]`): it
 * answers nobody. Undefined when bubbles of words open with no ids at all, so the reply answers what the person last
 * said (the chat's rule before ids). Read before `markAnswers` strips the ids.
 */
export function addressedIds(m: ChatMessage): string[] | undefined {
  const ids: string[] = [];
  let words = false;
  let marked = false;
  for (const p of m.parts ?? [{ start: 0, end: m.text.length }]) {
    if (p.block !== undefined) continue;
    words = true;
    const found = answerMarker(m.text.slice(p.start, p.end));
    if (!found) continue;
    marked = true;
    for (const id of found.messageIds) if (!ids.includes(id)) ids.push(id);
  }
  return marked || !words ? ids : undefined;
}

/**
 * Whether lead message `m` is a reply of words that may answer the person: a final one of text, not an inline item
 * (an approval, a secret request) or a card (a vault import), which answer nobody whatever follows them.
 */
export const answering = (m: ChatMessage): boolean =>
  m.author === "lead" && m.state !== "streaming" && m.item === undefined && m.vaultImport === undefined && m.text.trim() !== "";

/**
 * Whether lead message `reply`, posted after the person's message `m`, answers it: a reply that names the messages it
 * answers (`addressed`) answers those alone, so a reply to an earlier question never counts for a newer one; one that
 * names none answers what the person last said. Never read from the reply's words.
 */
export const replyAnswers = (reply: ChatMessage, m: Pick<ChatMessage, "messageId">): boolean =>
  answering(reply) && (reply.addressed === undefined || reply.addressed.includes(m.messageId));

export const turnDismissed = (m: ChatMessage): boolean => m.turnFailed !== undefined || m.turnStopped === true;

/**
 * The ids of the person's messages no lead answer covers, of `messages` newest first. A lead message lands only from a
 * completed turn (a stopped or failed one posts none), so these are what the person wrote that the lead hasn't answered.
 * A reply that names the messages it answers (`addressed`, `[m12]`) answers those alone: a reply to an earlier or a
 * later question doesn't close another, however many replies in a row name only that one. A reply with no ids at all
 * answers all before it, except a message a Send Now pushed aside, which only a reply naming it closes (the chat says
 * so once and lets it go if none does, for good: unanswered.ts `interruptedLeft`); one that names none (`[]`, a check-in offer)
 * is passed over.
 */
export function openIds(messages: readonly ChatMessage[]): Set<string> {
  const out = new Set<string>();
  const named = new Set<string>();
  // A message a newer Send Now pushed aside (`interrupted`) stays open past a reply with no ids, until one names it.
  const aside = new Set<string>();
  let past = false;
  for (const m of messages) {
    if (m.author === "human") {
      // One a failed turn held waits on the person sending it again, as the chat's line told them (`turnFailed`).
      if (!named.has(m.messageId) && !turnDismissed(m) && (!past || aside.has(m.messageId))) out.add(m.messageId);
      for (const id of m.interrupted ?? []) aside.add(id);
      // One the chat said no reply named (`interruptedLeft`) waits no more, as one a reply names.
      for (const id of m.interruptedSaid ?? []) named.add(id);
    } else if (answering(m)) {
      if (m.addressed === undefined) past = true;
      else for (const id of m.addressed) named.add(id);
    }
  }
  return out;
}

/** The lead's own questions a message's bubbles take back (`[closes m12]`), each once. Read before `markAnswers` strips them. */
export function closedIds(m: Pick<ChatMessage, "text" | "parts">): string[] {
  const bubbles: ChatPart[] = m.parts ?? [{ start: 0, end: m.text.length }];
  return [...new Set(bubbles.flatMap((p) => (p.block !== undefined ? [] : (bubbleMarker(m.text.slice(p.start, p.end))?.closes ?? []))))];
}

/** The ids `m`'s bubbles open with, in order: what a store reads before `markAnswers`, where its reads are async. */
export function answerIds(m: ChatMessage): string[] {
  const bubbles: ChatPart[] = m.parts ?? [{ start: 0, end: m.text.length }];
  return bubbles.flatMap((p) => {
    const f = p.block !== undefined ? undefined : answerMarker(m.text.slice(p.start, p.end));
    return f ? f.messageIds : [];
  });
}

/**
 * Strips opening ids and reply intent from `m`'s bubbles in place, and sets each marked bubble's `answers` to the first its
 * ids' `find` gives (on the message, for one of a single bubble). A marker `find` refuses still goes: the person never
 * reads one. `keep`: a bubble that has answers keeps them, and `find` sets them only for one without. `titles`: this
 * bot's own orders among those its questions name (`askedOrders`); any other is dropped, as a wrong job is worse than none.
 */
export function markAnswers(m: ChatMessage, find: (messageId: string) => ChatAnswers | undefined, keep = false, titles?: ReadonlyMap<string, string>): void {
  const about = (p: ChatPart, order: string | undefined, failed: boolean | undefined): void => {
    const title = order === undefined ? undefined : titles?.get(order);
    if (order !== undefined && title !== undefined) p.job = { title, workstreamId: order };
    if (failed) p.failed = true;
  };
  for (const p of m.parts ?? []) if (p.block?.kind === "ask") about(p, p.block.order, p.block.failed);
  const bubbles: ChatPart[] = m.parts ?? [{ start: 0, end: m.text.length }];
  const found = bubbles.map((p) => (p.block !== undefined ? undefined : bubbleMarker(m.text.slice(p.start, p.end))));
  if (found.every((f) => f === undefined)) return;
  let text = "";
  let at = 0;
  let shift = 0;
  const parts = bubbles.map((p, i): ChatPart => {
    const f = found[i];
    const out: ChatPart = { ...p, start: p.start - shift };
    const had = m.parts ? p.answers : m.answers;
    delete out.answers;
    if (keep && had) out.answers = had;
    if (f) {
      if (f.reply) out.reply = f.reply;
      about(out, f.order, f.failed);
      text += m.text.slice(at, p.start);
      at = p.start + f.cut;
      shift += f.cut;
      for (const id of out.answers ? [] : f.messageIds) {
        const answers = find(id);
        if (answers) {
          out.answers = answers;
          break;
        }
      }
    }
    out.end = p.end - shift;
    return out;
  });
  text += m.text.slice(at);
  m.text = text;
  delete m.answers;
  if (m.parts || parts[0]?.reply) m.parts = parts;
  else if (parts[0]?.answers) m.answers = parts[0].answers;
}

/**
 * A stored final lead message as it reads: an opening `[m12]` an older hub left in a bubble (it cut only the first of
 * `[m1] [m2]`) goes; a bubble keeps the quote it was saved with, and one saved without takes what `find` gives for the
 * ids left. In place; `m`, for a map.
 */
export function unmarkedStored(m: ChatMessage, find: (messageId: string) => ChatAnswers | undefined = () => undefined): ChatMessage {
  if (m.author === "lead" && m.state === "final" && m.history === undefined && m.text.includes("[m")) markAnswers(m, find, true);
  return m;
}

/** How long a person waits without a word before the lead's tool results say so: past the one look-up most answers take. */
export const WAIT_HINT_MS = 8_000;

/** How many messages `waitHint` remembers having named. */
const HINTS_KEPT = 1_000;

/**
 * What a lead's tool result adds (`personWaiting`) once messages of the turn's people have waited WAIT_HINT_MS with no
 * answer: a lead deep in its work otherwise answers only with the turn's last text. Each message is named once: `said`
 * holds those named (`scope`: whose chat), in memory, so only a restart between can name one again.
 */
export function waitHint(said: Set<string>, scope: string, waiting: readonly { id: string; sinceMs: number }[], nowMs: number): string | undefined {
  const late = waiting.filter((m) => nowMs - m.sinceMs >= WAIT_HINT_MS && !said.has(`${scope}/${m.id}`));
  if (late.length === 0) return undefined;
  for (const m of late) said.add(`${scope}/${m.id}`);
  for (const old of said) {
    if (said.size <= HINTS_KEPT) break;
    said.delete(old);
  }
  return `No word from you yet on ${late.map((m) => `[${m.id}]`).join(" ")}. A question: send the answer, or the part you know for sure, with \`reply\` before any other call. Work: send what you understood and are starting. With nothing sure yet, carry on and reply once you have it.`;
}
