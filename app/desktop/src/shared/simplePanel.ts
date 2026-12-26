import { questionParts } from "./chatQuestions";
import { cardOpen } from "./chatUnseen";
import { clock } from "./clock";
import { type ConnectAsk, connectAsk } from "./contracts/connectAsk";
import type { Automation, ChatHistoryInput, ChatHistoryOutput, ChatMessage, OrderCard, PrRow, ProjectChatState, ProjectRef, TodoItem } from "./contracts";
import { plainText } from "./plain";

/** What its page says with nothing on it: things any new bot can do, a repo or none. */
export const nothingPending = (name: string): string => `Ask ${name} to build a small tool, research something, or check a page every morning. You’ll see it here.`;

/** A job in the work list, and its order's agents (none for a to-do on its own). */
export type Work = { id: string; text: string; lanes: OrderCard["lanes"] };

/**
 * What the bot works on, and what is still to do, each job once: a to-do it is on counts as in progress, and a to-do
 * linked to an open order (or to its agent or pull request) speaks for that order, in the words the person was given.
 */
export function workList(orders: readonly OrderCard[], items: readonly TodoItem[] | undefined): { working: Work[]; todo: Work[] } {
  const same = (words: string) => words.toLowerCase().replace(/[\s.…]+$/u, "");
  const doing = new Set((items ?? []).filter((item) => item.state === "doing"));
  const rest: Work[] = [];
  const agents = new Map<TodoItem, OrderCard["lanes"]>();
  for (const order of orders) {
    const ours = (items ?? []).filter(({ state, text, link }) => state !== "done" && (
      link?.workstreamId === order.workstreamId || same(text) === same(order.title) ||
      (link?.taskId !== undefined && order.lanes.some((lane) => lane.taskId === link.taskId)) ||
      (link?.pr !== undefined && order.prs.some((pr) => pr.url === link.pr))
    ));
    const speaks = ours.find((item) => doing.has(item)) ?? ours[0];
    if (speaks === undefined) {
      rest.push({ id: order.workstreamId, text: order.title, lanes: order.lanes });
      continue;
    }
    doing.add(speaks);
    agents.set(speaks, [...(agents.get(speaks) ?? []), ...order.lanes]);
  }
  const line = (item: TodoItem) => ({ id: String(item.id), text: item.text, lanes: agents.get(item) ?? [] });
  return {
    working: [...(items ?? []).filter((item) => doing.has(item)).map(line), ...rest],
    todo: (items ?? []).filter((item) => item.state === "todo" && !doing.has(item)).map(line),
  };
}

/** The longest bubble that is its own question; a longer one gives only what it asks. */
const QUESTION_MAX = 140;

/** What a bubble asks, in plain words and without what it says around it: its sentences that end in a question mark, or
 * its last sentence for one that asks without ("Tell me which shop."). */
export function questionWords(bubble: string): string {
  const text = plainText(bubble).trim();
  const sentences = text.split("\n").flatMap((line) => line.match(/.+?(?:[.!?…][)"”’]*(?=\s)|$)/gu) ?? []).map((words) => words.trim()).filter((words) => words !== "");
  const asked = sentences.filter((words) => /\?[)"”’*_]*$/u.test(words)).map((words) => words.replace(/^(?:\d{1,2}[.)]|[-*+])\s+/u, ""));
  if (asked.length > 0) return asked.join(" ");
  return text.length <= QUESTION_MAX ? text.replace(/\s+/gu, " ") : (sentences.at(-1) ?? text);
}

/** An order's agents in one line: what the first does ("Starting its computer"), and how many more are on it. */
export const agentsLine = (now: readonly string[]): string | undefined =>
  now.length < 2 ? now[0] : `${now[0] ?? ""}, and ${String(now.length - 1)} more ${now.length === 2 ? "agent" : "agents"}`;

/** Watchers of a repo's CI and deployments, which look every few minutes: no reminder to wait for. */
const CODE_WATCHES: readonly string[] = ["main_ci", "deploys"];

type HistoryCall = (input: ChatHistoryInput) => Promise<{ ok: true; output: ChatHistoryOutput } | { ok: false }>;

export async function readWaiting(projectRef: ProjectRef, read: HistoryCall) {
  const messages: ChatMessage[] = [];
  let before: number | undefined;
  for (;;) {
    const result = await read({ projectRef, waiting: true, ...(before === undefined ? {} : { before }) });
    if (!result.ok) return undefined;
    const page = result.output;
    messages.unshift(...page.messages);
    if (!page.moreBefore) return messages;
    const next = page.messages[0]?.seq;
    if (next === undefined || (before !== undefined && next >= before)) return undefined;
    before = next;
  }
}

export function waitingKey(state: ProjectChatState | undefined, messages: readonly ChatMessage[]) {
  const last = messages[messages.length - 1];
  const cards = messages.filter((message) => message.vaultImport || message.item || message.remembered?.hold || message.parts?.some((part) => part.dismissed || (message.updatedAt && part.reply === "info")))
    .map((message) => [message.seq, message.vaultImport?.state, message.item?.state, message.remembered?.hold, message.updatedAt]);
  return JSON.stringify([state?.lastSeq, state?.needsYou, state?.openItems, state?.needsYouFor, last?.seq, last?.state, cards]);
}

export type RequestLine = { id: string; title: string; action: string; part?: number; /** The words its answer quotes. */ quote?: string; options?: string[] | undefined; context?: string | undefined; connect?: ConnectAsk | undefined };

export function requestsForMe(state: ProjectChatState | undefined, messages: readonly ChatMessage[], me: string | undefined, admin = false, waiting?: readonly ChatMessage[]): RequestLine[] {
  const mine = (person?: string) => person === undefined || me === undefined || person === me;
  const lines = new Map<string, RequestLine>();
  for (const { messageId: id, for: person, kind } of waiting ? [] : state?.openItems ?? []) {
    if (!mine(person)) continue;
    const title = kind === "memory_hold" ? "Review a new memory" : kind === "secret_request" ? "Provide a private detail" : "Review a request";
    lines.set(id, { id, title, action: "Review in chat" });
  }
  const questions: RequestLine[] = [];
  const lastHuman = waiting ? 0 : messages.findLast((message) => message.author === "human" && !message.history)?.seq ?? 0;
  for (const message of waiting ?? messages) {
    const { messageId: id, item, author, parts, text } = message;
    if (!mine(message.for?.personId)) continue;
    if (message.vaultImport) {
      if (message.vaultImport.state === "open") lines.set(id, { id, title: "Review a vault import", action: "Review in chat" });
      continue;
    }
    if (admin && message.remembered?.hold === "waiting" && message.remembered.scope === "project") lines.set(id, { id, title: "Review a new memory", action: "Review in chat" });
    if (item) {
      if (item.state !== "open" || (!waiting && state?.needsYou === false)) {
        lines.delete(id);
        continue;
      }
      const input = item.secureInput;
      const purchase = item.kind === "command_approval" ? item.purchase : undefined;
      const title = purchase
        ? `${purchase.shop.name} · ${purchase.total.amount} ${purchase.total.currency}`
        : input ? `${input.signIn ? "Sign in to" : "Provide a private detail for"} ${input.site.name}`
        : item.kind === "secret_request" ? item.text : item.gated?.reason ?? item.taskGated?.reason ?? (text || "Review a request");
      lines.set(id, { id, title, action: purchase ? "Review purchase" : "Review in chat" });
      continue;
    }
    if (author !== "lead" || message.history || message.state !== "final") continue;
    if (!waiting && (!state?.needsYou || (me && state.needsYouFor && !state.needsYouFor.includes(me)) || message.seq <= lastHuman)) continue;
    for (const { part } of questionParts(text, parts)) {
      const current = parts?.[part];
      const ask = current?.block?.kind === "ask" ? current.block : undefined;
      const quote = ask?.question ?? text.slice(current?.start, current?.end).trim();
      const previous = parts?.[part - 1];
      const context = ask && previous && !previous.block ? text.slice(previous.start, previous.end).trim() : undefined;
      questions.push({ id, part, title: ask?.question ?? questionWords(quote), quote, action: "Reply in chat", options: ask && !ask.connect ? ask.options ?? ["Approve", "Deny"] : undefined, context, connect: connectAsk(ask) });
    }
  }
  return [...lines.values(), ...questions];
}

/** The changes the chat's "A change to merge" counts: open, and waiting only for this person to merge them. */
export const yoursToMerge = (prs: readonly PrRow[] | undefined): PrRow[] => (prs ?? []).filter((pr) => pr.state === "open" && pr.queue?.canMerge === true);

const dayOf = (d: Date, timeZone?: string): number => {
  let y = 0;
  let m = 1;
  let day = 1;
  for (const p of new Intl.DateTimeFormat("en-US", { year: "numeric", month: "numeric", day: "numeric", ...(timeZone ? { timeZone } : {}) }).formatToParts(d)) {
    if (p.type === "year") y = Number(p.value);
    else if (p.type === "month") m = Number(p.value);
    else if (p.type === "day") day = Number(p.value);
  }
  return Date.UTC(y, m - 1, day);
};

export function upcoming(automations: readonly Automation[], now: number, here = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC") {
  const nowDate = new Date(now);
  return automations.flatMap((entry) => {
    if (entry.paused || entry.doneAt || !entry.nextRunAt || (entry.watch && CODE_WATCHES.includes(entry.watch.kind))) return [];
    const date = new Date(entry.nextRunAt);
    if (!Number.isFinite(date.getTime())) return [];
    const rawTz = entry.schedule?.tz.trim();
    let zone: string | undefined;
    let dateDay: number;
    if (rawTz && rawTz !== here) {
      try { dateDay = dayOf(date, rawTz); zone = rawTz; } catch { dateDay = dayOf(date); }
    } else dateDay = dayOf(date);
    const todayDay = dayOf(nowDate, zone);
    const tzOpt = zone ? { timeZone: zone } : undefined;
    const day = dateDay === todayDay ? "Today" : dateDay === todayDay + 86_400_000 ? "Tomorrow" : date.toLocaleDateString(undefined, { month: "short", day: "numeric", ...tzOpt });
    const time = clock(date, zone);
    return [{ entry, at: date.getTime(), day, time, ...(zone ? { zone } : {}), repeats: !!entry.schedule?.cron || entry.watch !== undefined }];
  }).sort((first, second) => first.at - second.at);
}

/**
 * Whether only questions light the chat's dot for this person, so dismissing them puts it out: a stop and an open card
 * end their own way. The bot's menu offers that by it, on the desktop, the web and the phone.
 */
export const questionsWait = (
  chat: Pick<ProjectChatState, "needsYou" | "needsYouFor" | "openItems" | "waitEndedNotice"> | undefined,
  me: string | undefined,
): boolean =>
  chat?.needsYou === true &&
  (chat.needsYouFor === undefined || me === undefined || chat.needsYouFor.includes(me)) &&
  chat.waitEndedNotice?.stop === undefined &&
  !cardOpen(chat, me);
