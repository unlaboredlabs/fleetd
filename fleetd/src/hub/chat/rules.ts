// A chat message as the hub keeps and reads it, without the database (index.ts stores them): the limits, a new
// message's shape, its row's JSON, and when a chat needs the person.
import { greeting, questionParts } from "../../../../app/desktop/src/shared/chatQuestions.ts";
import { connectAsk } from "../../../../app/desktop/src/shared/contracts/connectAsk.ts";
import { isBotCard } from "../../../../app/desktop/src/shared/proposal.ts";
import type {
  ArtifactPublished,
  AskBlock,
  AttachmentRef,
  ChatAuthor,
  ChatChip,
  ChatClient,
  ChatDelivery,
  ChatHistorySource,
  ChatItem,
  ChatMention,
  ChatMentionOrigin,
  ChatMessage,
  ChatNudge,
  ChatPart,
  ChatReplyTo,
  LeadText,
  MemoryRefreshed,
  PersonId,
  PersonRef,
  RememberedItem,
  SetupChanged,
  SkillSaved,
  VaultImportCard,
  WorktreesKept,
} from "../../shared/contracts.ts";
import { parseMs } from "../store/time.ts";
import { mentionsPr } from "../train/held_rules.ts";
import { OFFER_SOURCE } from "../watchers/checkin.ts";
import { parts as split } from "./parts.ts";

export { greeting };
export const CHAT_TEXT_MAX = 100_000;
export const CHAT_PAGE_MAX = 100;
export const CHAT_OPEN_ITEMS_MAX = 20;
export const CHAT_NUDGES_MAX = 3;
export const CHAT_OPEN_NUDGES_MAX = CHAT_NUDGES_MAX;
export const CHAT_NUDGE_MS = 24 * 60 * 60_000;
export const ATTACHMENTS_MAX = 20;
/** Event data stays under the log's 2 KB; a larger message is read with chat_history. */
export const EVENT_MESSAGE_MAX = 1800;
/** How long a nudge for a reply not yet in the chat waits for it to land. */
export const PENDING_MS = 10 * 60_000;
/** Agent keys' messages a minute (flow.rs `AGENT_PER_MINUTE`). */
export const AGENT_PER_MINUTE = 10;

/**
 * A message to add. `source` names the record it was read from, so reading it again adds nothing; `request` is a
 * human's clientRequestId, so a resend returns the same message.
 */
export type NewMessage = {
  author?: ChatAuthor;
  text?: string;
  attachments?: AttachmentRef[];
  streaming?: boolean;
  request?: string;
  source?: string;
  item?: ChatItem;
  history?: ChatHistorySource;
  remembered?: RememberedItem;
  /** A lead `reply`: the person's messages it answers, when its words name none of them (calls.ts). */
  addressed?: string[];
  /** A line that ends the wait on the person's newest message: no reply to it (chat/unanswered.ts), or Stop. */
  endsWait?: true;
  /** A line that says why the turn was stopped, kept in the chat (`ChatMessage.stop`). */
  stop?: true;
  memoryRefreshed?: MemoryRefreshed;
  worktreesKept?: WorktreesKept;
  skillSaved?: SkillSaved;
  setupChanged?: SetupChanged;
  artifact?: ArtifactPublished;
  vaultImport?: VaultImportCard;
  skills?: string[];
  by?: string;
  /** An agent message that is one bot's lead texting another's (`project_message`). */
  lead?: LeadText;
  /** Structured `@bot` and `@person` mentions carried by a human message. */
  mentions?: ChatMention[];
  chips?: ChatChip[];
  /** Cross-bot `@mention` copy or mirrored reply: the other bot's chat and message it came from. */
  mentionFrom?: ChatMentionOrigin;
  person?: PersonRef;
  /** A lead message's or item's person (`ChatMessage.for`); absent on a lead's final message: the hub works it out. */
  for?: PersonRef;
  client?: ChatClient;
  replyTo?: ChatReplyTo;
  /** A person's answer from their inbox (hub/inbox). */
  inbox?: true;
  delivery?: ChatDelivery;
  /** A human message not yet in the lead's session. */
  held?: boolean;
  /** Defaults to now. */
  createdMs?: number;
  /** Flagged for the person's look as it is added. */
  nudge?: string;
  /**
   * A lead reply's: where the person's message stood when the turn that wrote it did, from the lead's own runs:
   * `waiting` when its send hadn't reached that turn yet, `earlier` when it ran in an earlier turn (`unchecked` when the
   * hub hasn't read that turn's end yet, so its unanswered check hasn't run), `in` when its run
   * says it was in that turn, undefined when nothing says (read as in it). `bound` names the other runs its dispatch
   * went in by (a fresh session's launch). Read as the reply lands, never stored.
   */
  reach?: (person: ChatMessage, bound?: string[]) => Reach;
};

/** Where a person's message stood when a lead turn wrote a reply (`NewMessage.reach`). */
export type Reach = "waiting" | "earlier" | "unchecked" | "in" | undefined;

/** `s` cut to `max` UTF-16 units, never splitting a surrogate pair (executor/shell_mapper.rs `js_take`). */
export function jsTake(s: string, max: number): string {
  if (s.length <= max) return s;
  let end = max;
  const code = s.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return s.slice(0, end);
}

export const textOf = (s: string) => jsTake(s, CHAT_TEXT_MAX);

/** The message in the Rust struct's field order, absent fields left out, so rows read the same. */
export function serialize(m: ChatMessage): string {
  const o: Record<string, unknown> = {
    messageId: m.messageId,
    projectRef: m.projectRef,
    seq: m.seq,
    author: m.author,
    text: m.text,
    attachments: m.attachments ?? [],
    createdAt: m.createdAt,
  };
  const rest: (keyof ChatMessage)[] = [
    "updatedAt",
    "state",
    "clientRequestId",
    "closed",
    "delivery",
    "by",
    "lead",
    "mentions",
    "chips",
    "mentionFrom",
    "person",
    "for",
    "client",
    "replyTo",
    "inbox",
    "item",
    "history",
    "parts",
    "answers",
    "addressed",
    "interrupted",
    "interruptedSaid",
    "turnFailed",
    "turnStopped",
    "remembered",
    "endsWait",
    "stop",
    "memoryRefreshed",
    "worktreesKept",
    "skills",
    "skillSaved",
    "setupChanged",
    "artifact",
    "vaultImport",
    "nudge",
    "waitingOn",
    "payerWait",
  ];
  for (const k of rest) if (m[k] !== undefined && m[k] !== null) o[k] = m[k];
  return JSON.stringify(o);
}

export const parse = (data: string) => JSON.parse(data) as ChatMessage;

/** The hosted waiting list can supply just the text. Recover any fences there so a block beside
 * a question doesn't hide it, and examples in code don't become questions. */
export function questionBubbles(text: string, parts?: ChatMessage["parts"]) {
  return !parts && (text.includes("```") || text.includes("~~~")) ? split(text) : parts;
}

export function asksQuestion(text: string, parts?: ChatMessage["parts"]): boolean {
  return questionParts(text, questionBubbles(text, parts)).length > 0;
}

/** The source of the message that says a change is ready to merge (train/ready_text.ts), one per change. */
export const MERGE_READY_SOURCE = "merge-ready:";

/** Whether fleetd posted the lead's message `source` itself (a check-in's offer, a change ready to merge): it answers nobody. */
export const postedByHub = (source: string | null | undefined): boolean => source?.startsWith(OFFER_SOURCE) === true || source?.startsWith(MERGE_READY_SOURCE) === true;

/**
 * A lead message's parts once PR `number` has merged: what it asked about merging it asks no more, as a person's answer
 * would have it. Undefined when it asked nothing of the kind. A question about merging that names no PR is about the one
 * that just did unless it stays in an inbox, where a reference to this PR is required.
 */
export function mergeAskOver(m: ChatMessage, number: number, prUrl: string, requireLink = false): ChatMessage["parts"] {
  const parts = m.parts ?? [{ start: 0, end: m.text.length }];
  const prNumber = new RegExp(`\\bPR ?${number}\\b`, "i");
  const named = mentionsPr(m.text, number, prUrl) || prNumber.test(m.text) || parts.some((p) => p.block?.kind === "pr" && p.block.number === number);
  if (!named && (requireLink || /#\d|\bPR ?\d|\/pull\/\d/i.test(m.text))) return undefined;
  const link = requireLink && new RegExp(`${RegExp.escape(prUrl)}(?![0-9])`, "i");
  const asks = new Set(questionParts(m.text, parts).map((q) => q.part));
  let over = false;
  const out = parts.map((p, i) => {
    const words = p.block?.kind === "ask" ? JSON.stringify(p.block) : m.text.slice(p.start, p.end);
    if (!asks.has(i) || !/\bmerg(?:e|ed|ing)\b/i.test(words)) return p;
    if (link && !mentionsPr(words, number) && !prNumber.test(words) && !link.test(words)) return p;
    over = true;
    return p.block ? { ...p, dismissed: true } : { ...p, reply: "info" as const };
  });
  return over ? out : undefined;
}

/**
 * A lead message's parts once it waits for no answer: each card it asked with is dismissed, each question in words asks
 * no more. Undefined when it asks nothing.
 */
export function asksOver(m: Pick<ChatMessage, "text" | "parts">): ChatMessage["parts"] {
  const parts = m.parts ?? [{ start: 0, end: m.text.length }];
  const asks = new Set(questionParts(m.text, parts).map((q) => q.part));
  if (asks.size === 0) return undefined;
  return parts.map((p, i) => (!asks.has(i) ? p : p.block ? { ...p, dismissed: true } : { ...p, reply: "info" as const }));
}

/** Each question the lead message still asks, in its own words. */
export function askedWords(m: Pick<ChatMessage, "text" | "parts">): string[] {
  const parts = questionBubbles(m.text, m.parts) ?? [{ start: 0, end: m.text.length }];
  return questionParts(m.text, parts).map(({ part }) => {
    const p = parts[part]!;
    return p.block?.kind === "ask" ? p.block.question : m.text.slice(p.start, p.end);
  });
}

export const itemOpen = (item: ChatItem) => (item as { state?: string }).state === "open";

/** Old memory lines can still be updated or pinned. A shared preview must be entirely project-scoped. */
export function personalMemory(m: ChatMessage): boolean {
  return (m.remembered !== undefined && m.remembered.scope !== "project") || !!m.memoryRefreshed?.items.some((item) => item.scope !== "project");
}

/** True when `m` is an inline wait on the person (open approval, secret/sign-in form, 1Password import, or held memory rule). */
export function isWaitingChatItem(m: Pick<ChatMessage, "author" | "item" | "vaultImport" | "remembered">): boolean {
  if (m.item !== undefined) return itemOpen(m.item);
  if (m.vaultImport !== undefined) return m.vaultImport.state === "open";
  if (m.author === "system") return m.remembered?.scope === "project" && m.remembered.hold === "waiting";
  return false;
}

/** Whether a stored chat row shows in the chat view: messages, what currently waits on the person, an approval a person answered on a workspace of several (`byPerson`), new bots' cards, and who stopped the bot. */
export function isChatVisible(m: Pick<ChatMessage, "author" | "item" | "vaultImport" | "remembered" | "stop">): boolean {
  if (m.item !== undefined) return itemOpen(m.item) || (m.item.kind === "command_approval" && m.item.byPerson !== undefined) || isBotCard(m.item);
  if (m.vaultImport !== undefined) return m.vaultImport.state === "open";
  if (m.stop) return true;
  if (m.author === "system") return m.remembered?.scope === "project" && m.remembered.hold === "waiting";
  return true;
}

/** SQL predicate matching `isChatVisible` on a `chat_messages` row's JSON column `col`. The indexes chat_search_visible and chat_search_date repeat it: a change here needs a migration that makes both again. */
export const visibleChatSql = (col = "data"): string => `(
  (json_extract(${col}, '$.item') IS NOT NULL AND json_extract(${col}, '$.item.state') = 'open')
  OR (json_extract(${col}, '$.item.kind') = 'command_approval' AND json_extract(${col}, '$.item.byPerson') IS NOT NULL)
  OR (json_extract(${col}, '$.item.permission.preview.tool') = 'project_propose' AND json_extract(${col}, '$.item.permission.preview.server') = 'fleetd'
      AND instr(json_extract(${col}, '$.item.permission.preview.input'), '"projectId":') > 0)
  OR (json_extract(${col}, '$.vaultImport') IS NOT NULL AND json_extract(${col}, '$.vaultImport.state') = 'open')
  OR (json_extract(${col}, '$.item') IS NULL AND json_extract(${col}, '$.vaultImport') IS NULL
      AND (json_extract(${col}, '$.author') != 'system' OR (json_extract(${col}, '$.remembered.scope') = 'project' AND json_extract(${col}, '$.remembered.hold') = 'waiting')
      OR json_extract(${col}, '$.stop') = 1))
)`;

/** Who a chat waits on: `needsYou`, and `for`, each waiting thing's person, absent when one has none. */
export type WaitsOn = { needsYou: boolean; for?: PersonId[] };

/** What `waitsOn` waits on before `onHub`: each open item's and unanswered question's person, undefined for anyone. */
export const waiters = (messages: ChatMessage[], open: ChatMessage[]): (PersonId | undefined)[] => waitingIn(messages, open).map((m) => m.for?.personId);

/** The messages `waiters` reads its people off: the open items, then the lead's questions still unanswered. */
export function waitingIn(messages: ChatMessage[], open: ChatMessage[]): ChatMessage[] {
  const waiting = open.filter((m) => (m.item !== undefined && itemOpen(m.item)) || m.vaultImport?.state === "open");
  return waiting.concat(unanswered(messages, false));
}

/**
 * What dismissing `open`, a message as `waitingQuestions` gives it, puts away: all it still asks, or only part `only`.
 * The words of each, none when nothing there waits, and the stored message's parts after, a card's dismissed at `seq`.
 * `inbox`: put away there, where a question in words shows as dismissed too.
 */
export function putAway(open: ChatMessage, only?: number, inbox = false): { words: string[]; over: (m: ChatMessage, seq?: number) => ChatPart[] } {
  const shown = open.parts ?? [{ start: 0, end: open.text.length }];
  const asks = questionParts(open.text, shown).flatMap((q) => (only === undefined || q.part === only ? [q.part] : []));
  return {
    words: asks.map((i) => {
      const { block, start, end } = shown[i]!;
      return block?.kind === "ask" ? block.question : open.text.slice(start, end).trim();
    }),
    over: (m, seq) =>
      (m.parts ?? shown).map((part, i) => {
        if (!asks.includes(i)) return part;
        return part.block ? { ...part, dismissed: true, ...(seq === undefined ? {} : { dismissedSeq: seq }) } : { ...part, reply: "info" as const, ...(inbox ? { dismissed: true } : {}) };
      }),
  };
}

export function waitingQuestions(messages: ChatMessage[], hello = greeting(messages)): ChatMessage[] {
  return unanswered(messages, true, hello);
}

/** Whether a part offers a Connect button: words connect no service, so its card stays until it is connected, dismissed or taken back. */
export const offersConnect = (part: ChatPart): boolean => part.block?.kind === "ask" && part.block.connect !== undefined && part.dismissed !== true;

/**
 * The questions of `messages` still open, oldest first: those that wait for an answer, and each Connect card still
 * offered, whatever was said since. A part of the same message that was answered is left empty.
 */
export function openQuestions(messages: ChatMessage[], hello?: string): ChatMessage[] {
  const waiting = new Map(waitingQuestions(messages, hello).map((m) => [m.messageId, m]));
  return messages.flatMap((m) => {
    const waits = waiting.get(m.messageId);
    if (m.author !== "lead" || m.state !== "final" || !m.parts?.some(offersConnect)) return waits ?? [];
    const rest = (part: ChatPart, i: number): ChatPart => (waits ? (waits.parts?.[i] ?? part) : { start: part.start, end: part.start, reply: "info" });
    return { ...m, parts: m.parts.map((part, i) => (offersConnect(part) ? part : rest(part, i))) };
  });
}

/** Whether lead message `m` may still wait for an answer, whoever replied to it: the rows an inbox's read looks at (`may_ask`). */
export const mayAsk = (m: ChatMessage): boolean =>
  m.author === "lead" && m.history === undefined && m.item === undefined && m.vaultImport === undefined && (m.state !== "final" || questionParts(m.text, questionBubbles(m.text, m.parts)).length > 0);

function unanswered(messages: ChatMessage[], maskAnswered: boolean, hello = greeting(messages)): ChatMessage[] {
  const waiting: ChatMessage[] = [];
  messages.forEach((m, i) => {
    if (m.messageId === hello) return;
    if (m.author !== "lead" || m.history !== undefined || m.state !== "final" || m.item !== undefined || m.vaultImport !== undefined) return;
    const bubbles = questionBubbles(m.text, m.parts);
    const questions = questionParts(m.text, bubbles);
    if (!questions.length) return;
    const who = m.for?.personId;
    const answered = new Set<number>();
    for (const reply of messages.slice(i + 1)) {
      if (reply.author !== "human" || reply.history !== undefined) continue;
      if (!reply.replyTo) {
        if (who === undefined || reply.person?.personId === who) return;
      } else if (reply.replyTo.messageId === m.messageId) answered.add(reply.replyTo.part);
    }
    if (questions.every(({ part }) => answered.has(part))) return;
    if (maskAnswered && answered.size && bubbles) {
      const parts = bubbles.map((part, index): ChatPart => {
        if (questions.some((question) => question.part === index)) {
          return answered.has(index) ? { start: part.start, end: part.start, reply: "info" } : part;
        }
        // Hiding the last card must not turn its unmarked prose into a new question in the wake.
        return !part.block && !part.reply ? { ...part, reply: "info" } : part;
      });
      waiting.push({ ...m, parts });
    } else waiting.push(m);
  });
  return waiting;
}

/** `waitsOn` from its `waiters`: a person no longer on the hub counts as anyone. */
export function waitsFor(waiting: (PersonId | undefined)[], onHub: (person: PersonId) => boolean): WaitsOn {
  if (waiting.length === 0) return { needsYou: false };
  const people = waiting.map((p) => (p !== undefined && onHub(p) ? p : undefined));
  if (people.some((p) => p === undefined)) return { needsYou: true };
  return { needsYou: true, for: [...new Set(people as PersonId[])] };
}

/** Whether a nudge still waits at `now`: not cleared, and less than a day old. */
export function nudgeWaiting(nudge: ChatNudge, now: number): boolean {
  const at = parseMs(nudge.at);
  return nudge.cleared === undefined && at !== undefined && now - at < CHAT_NUDGE_MS;
}

const normAsk = (s: string): string => s.trim().replace(/\s+/gu, " ").toLowerCase();

function askKey(block: AskBlock): string {
  const connect = connectAsk(block);
  if (connect !== undefined) return `connect:${connect.connect}:${connect.repo?.toLowerCase() ?? ""}`;
  const options = (block.options ?? []).map(normAsk).join("\0");
  return `ask:${normAsk(block.question)}\0${options}`;
}

/**
 * Drops any `ask` card from a new lead message when a person pressed Dismiss on the same card earlier in `history` and
 * nobody has written since: Dismiss means "not now", so the lead doesn't immediately post the card again.
 */
export function stripDismissedAsks(
  text: string,
  parts: ChatPart[] | undefined,
  history: readonly ChatMessage[],
): { text: string; parts: ChatPart[] | undefined } {
  if (!parts?.some((p) => p.block?.kind === "ask")) return { text, parts };
  let lastHumanSeq = 0;
  for (const m of history) {
    if (m.history === undefined && m.author === "human" && m.seq > lastHumanSeq) lastHumanSeq = m.seq;
  }
  const dismissed = new Set<string>();
  for (const m of history) {
    if (m.history !== undefined || m.author !== "lead" || m.state !== "final") continue;
    for (const p of m.parts ?? []) {
      if (p.block?.kind === "ask" && p.dismissed === true && p.connected !== true && p.dismissedSeq !== undefined && p.dismissedSeq >= lastHumanSeq) {
        dismissed.add(askKey(p.block));
      }
    }
  }
  if (dismissed.size === 0) return { text, parts };
  const drop = parts.filter((p) => p.block?.kind === "ask" && dismissed.has(askKey(p.block)));
  if (drop.length === 0) return { text, parts };
  let out = text;
  for (const p of [...drop].sort((a, b) => b.start - a.start)) {
    out = `${out.slice(0, p.start)}${out.slice(p.end)}`;
  }
  const clean = out.replace(/\n{3,}/gu, "\n\n").trim();
  return { text: clean, parts: clean === "" ? undefined : split(clean) };
}
