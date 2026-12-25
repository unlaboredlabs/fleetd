import { questionParts } from "./chatQuestions";
import { type ConnectAsk, connectAsk } from "./contracts/connectAsk";
import type { Automation, ChatHistoryInput, ChatHistoryOutput, ChatMessage, ProjectChatState, ProjectRef, TodoItem } from "./contracts";

/** What its page says with nothing on it: things any new bot can do, a repo or none. */
export const nothingPending = (name: string): string => `Ask ${name} to build a small tool, research something, or check a page every morning. You’ll see it here.`;

/** What is still open on its to-do list, what it is on first. */
export const openTodos = (items: readonly TodoItem[] | undefined): readonly TodoItem[] =>
  ["doing", "todo"].flatMap((state) => (items ?? []).filter((item) => item.state === state));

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
  const cards = messages.filter((message) => message.vaultImport || message.item || message.remembered?.hold || message.parts?.some((part) => part.dismissed))
    .map((message) => [message.seq, message.vaultImport?.state, message.item?.state, message.remembered?.hold, message.updatedAt]);
  return JSON.stringify([state?.lastSeq, state?.needsYou, state?.openItems, state?.needsYouFor, last?.seq, last?.state, cards]);
}

export type RequestLine = { id: string; title: string; action: string; part?: number; options?: string[] | undefined; context?: string | undefined; connect?: ConnectAsk | undefined };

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
      const title = ask?.question ?? text.slice(current?.start, current?.end).trim();
      const previous = parts?.[part - 1];
      const context = ask && previous && !previous.block ? text.slice(previous.start, previous.end).trim() : undefined;
      questions.push({ id, part, title, action: "Reply in chat", options: ask && !ask.connect ? ask.options ?? ["Approve", "Deny"] : undefined, context, connect: connectAsk(ask) });
    }
  }
  return [...lines.values(), ...questions];
}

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
    const time = date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit", ...tzOpt });
    return [{ entry, at: date.getTime(), day, time, ...(zone ? { zone } : {}), repeats: !!entry.schedule?.cron || entry.watch !== undefined }];
  }).sort((first, second) => first.at - second.at);
}
