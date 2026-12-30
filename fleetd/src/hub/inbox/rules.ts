// What waits for one person in a bot's chat, as their inbox lists it: questions and failures, nothing else. Without the
// database, so the workspace's own server and the cloud's (engine/src/chat/inbox.ts) make the same list.
import { questionParts, questionTail } from "../../../../app/desktop/src/shared/chatQuestions.ts";
import type { AttachmentRef, BrowserSession, ChatClient, ChatJob, ChatMessage, ChatPart, ChatWaitNotice, InboxHeld, InboxItem, PersonRef } from "../../shared/contracts.ts";
import { ANSWERED, SENT } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { isoMs } from "../store/time.ts";
import { jsTake, offersConnect, questionBubbles } from "../chat/rules.ts";

/** How long an answer is held, in which Undo takes it back. */
export const UNDO_MS = 7_000;
/** How long the row of an answer that went out, or was undone, is kept: a retry finds it, and a dismissed failure stays away. */
export const KEEP_MS = 30 * 24 * 60 * 60_000;
const LINE_MAX = 160;

/** `held`: Undo still takes it back. `sending`: on its way to the bot. `sent`, `dismissed` and `undone`: over. */
export type AnswerState = "held" | "sending" | "sent" | "dismissed" | "undone";
/** What an answer says, kept until it went out. */
export type Answer = { text?: string; attachments?: AttachmentRef[]; dismiss?: true; by?: PersonRef; tz?: string; client?: ChatClient };
export type Kept = { request: string; person: string; state: AnswerState; untilMs: number; answer: Answer };

/** One line of words, cut between characters. */
function line(words: string): string | undefined {
  const one = words.replace(/\s+/gu, " ").trim();
  return one === "" ? undefined : one.length <= LINE_MAX ? one : `${jsTake(one, LINE_MAX - 1).trimEnd()}…`;
}

const about = (p: ChatPart | undefined) => ({ ...(p?.failed ? { failed: true as const } : {}), ...(p?.job ? { job: p.job } : {}) });

/** Each question `open`, a lead message as `openQuestions` gives it, still asks. A Connect card can't be answered in words: it is a card. */
export function questionItems(open: ChatMessage): InboxItem[] {
  const parts = questionBubbles(open.text, open.parts) ?? [{ start: 0, end: open.text.length }];
  const asks = questionParts(open.text, parts).map((q) => q.part);
  return asks.map((part): InboxItem => {
    const p = parts[part]!;
    const said = open.text.slice(p.start, p.end);
    const before = parts.slice(0, part).findLast((q) => q.block === undefined);
    const above = before && !asks.includes(parts.indexOf(before)) ? open.text.slice(before.start, before.end) : "";
    const item = { id: `${open.messageId}.${part}`, at: open.createdAt, messageId: open.messageId, part, ...about(p) };
    if (p.block?.kind === "ask") {
      const top = line(above);
      const shown = { ...item, text: p.block.question, ...(top === undefined ? {} : { line: top }) };
      return offersConnect(p) ? { ...shown, kind: "card", message: open } : { ...shown, kind: "question", options: p.block.options ?? ["Approve", "Deny"] };
    }
    const bubble = said.trim();
    const text = questionTail(bubble) ?? bubble;
    const top = line(bubble.slice(0, bubble.length - text.length)) ?? line(above);
    return { ...item, kind: "question", text, ...(top === undefined ? {} : { line: top }) };
  });
}

/** Only questions (including Connect) have a message and part. A dismissal targets that part even after opt-out. */
export function questionTarget(id: string) {
  const match = /^(m[0-9]+)\.([0-9]+)$/.exec(id);
  return match && { messageId: match[1]!, part: Number(match[2]) };
}

/** An open request, import or held memory line of the chat, drawn by its own card. `request`: what its own record says it is for. */
export function cardItem(m: ChatMessage, request?: string, job?: ChatJob): InboxItem | undefined {
  const command = m.item?.kind === "command_approval" ? (m.item.gated ?? m.item.taskGated) : undefined;
  const text = m.item ? (command?.reason ?? request ?? "Approve this?") : (m.vaultImport?.why ?? m.remembered?.text);
  return text === undefined ? undefined : { id: m.messageId, at: m.createdAt, kind: "card", text, messageId: m.messageId, message: m, ...(job ? { job } : {}) };
}

/** A live screen whose agent asks a person to take it over. */
export function screenItem(s: BrowserSession, job?: ChatJob): InboxItem {
  const at = s.asked?.at ?? s.startedAt;
  return { id: `${s.sessionId}:${at}`, at, kind: "screen", text: s.takeoverReason ?? s.purpose, sessionId: s.sessionId, ...(job ? { job } : {}) };
}

/** The bot stopped until a person acts, or a turn of its failed. Its time is in its id, so the next one is another. */
export const failureItem = (n: ChatWaitNotice): InboxItem => ({ id: `failure:${n.at}`, at: n.at, kind: "failure", failed: true, text: n.label });

/** Show a pending answer on all devices, its private draft and Undo only on the writer's. */
export function listed(items: InboxItem[], kept: ReadonlyMap<string, Kept>, person: string): InboxItem[] {
  return items
    .flatMap((item) => {
      const k = kept.get(item.id);
      if (!k) return [item];
      return k.state === "held" ? [{ ...item, held: heldOf(k, person) }] : [];
    })
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

export function heldOf(k: Kept, person: string): InboxHeld {
  return {
    ...(k.person === person ? { clientRequestId: k.request, ...backOf(k.answer) } : {}),
    ...(k.answer.by ? { by: k.answer.by } : {}),
    until: isoMs(k.untilMs),
  };
}

/** The words an undone answer gives back. */
export const backOf = ({ text, attachments, dismiss }: Answer) => ({ ...(text === undefined ? {} : { text }), ...(attachments?.length ? { attachments } : {}), ...(dismiss ? { dismiss } : {}) });

export const answered = () => new ToolError("invalid", "That has an answer already, or no longer waits.", "Read the inbox again.", ANSWERED);
export const sent = () => new ToolError("invalid", "That went out already, so it can't be taken back.", "Write to the bot in its chat.", SENT);
export const notAPerson = () => new ToolError("forbidden", "Only a person has an inbox, from one of their own devices.", "Pair the app as yourself.");
export function checkAnswer(input: { text?: string; attachments?: unknown[]; dismiss?: true }): void {
  const words = (input.text?.trim() ?? "") !== "" || (input.attachments?.length ?? 0) > 0;
  if (words === (input.dismiss === true)) throw new ToolError("invalid", "An answer is words or a file, or dismiss: one of them.");
}
/** Words answer a question. A card, a screen or a failure has its own way, or is dismissed. */
export function checkKind(item: InboxItem, dismiss: true | undefined): void {
  if (!dismiss && item.kind !== "question") throw new ToolError("invalid", "Only a question takes an answer in words.", "Use the card's own button, or dismiss it.");
}
