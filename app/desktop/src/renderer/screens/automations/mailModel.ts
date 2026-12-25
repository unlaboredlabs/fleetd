// New mail in Automations, kept pure: which mail one hears about in words, its row's lines, what a run read, and the
// form's draft with the hub input it saves as. The hub checks senders and searches itself; the form only asks for one.
import type { Automation, AutomationCreateInput, AutomationMail, AutomationRunMail, AutomationUpdateInput, MailAccount, ProjectRef } from "../../../shared/contracts";
import { PROMPT_MAX, when } from "./model";

export const MAIL_TITLE = "New mail";
/** What it does unless the person says otherwise (fleetd/src/hub/automations/mail.ts). */
export const MAIL_PROMPT = "Tell me about mail that needs me, with a draft reply. Stay quiet about the rest.";
export const MAIL_ABOUT =
  "The bot hears about new Gmail by itself and speaks up in the chat only when a mail needs you, with a draft reply saved. It never sends one until you say so.";

export const isMail = (a: Automation): boolean => a.mail !== undefined;

export type Which = "primary" | "from" | "search";
export const WHICH: ReadonlyArray<{ value: Which; label: string }> = [
  { value: "primary", label: "Primary inbox" },
  { value: "from", label: "From these people" },
  { value: "search", label: "A Gmail search" },
];

export interface MailDraft {
  readonly account: string | undefined;
  readonly which: Which;
  readonly from: string;
  readonly search: string;
  readonly prompt: string;
}

/** A new one starts on the bot's first account and the primary inbox. */
export const mailDraft = (a: Automation | undefined, accounts: readonly MailAccount[]): MailDraft => ({
  account: a?.mail?.account ?? accounts[0]?.name,
  which: a?.mail?.search !== undefined ? "search" : a?.mail?.from !== undefined ? "from" : "primary",
  from: a?.mail?.from?.join(", ") ?? "",
  search: a?.mail?.search ?? "",
  prompt: a?.prompt ?? MAIL_PROMPT,
});

/** Senders as they are typed or pasted: apart by commas, spaces or lines. */
export const senders = (text: string): string[] => text.split(/[\s,;]+/u).filter(Boolean);

export function mailProblems(d: MailDraft): { which?: string; prompt?: string } {
  return {
    ...(d.which === "from" && senders(d.from).length === 0 ? { which: "Give at least one address or domain." } : {}),
    ...(d.which === "search" && d.search.trim() === "" ? { which: "Give a search, such as label:invoices." } : {}),
    ...(d.prompt.trim() === "" ? { prompt: "Say what the bot should do with it." } : Array.from(d.prompt).length > PROMPT_MAX ? { prompt: `At most ${PROMPT_MAX.toLocaleString("en-US")} characters.` } : {}),
  };
}

export const mailOf = (d: MailDraft): AutomationMail => ({
  ...(d.account === undefined ? {} : { account: d.account }),
  ...(d.which === "from" ? { from: senders(d.from) } : d.which === "search" ? { search: d.search.trim() } : {}),
});

export const mailInput = (d: MailDraft, projectRef: ProjectRef, clientRequestId: string): AutomationCreateInput => ({
  projectRef,
  name: MAIL_TITLE,
  prompt: d.prompt.trim(),
  mail: mailOf(d),
  clientRequestId,
});

const same = (a: AutomationMail, b: AutomationMail) => a.account === b.account && a.search === b.search && (a.from ?? []).join() === (b.from ?? []).join();

/** Only what the draft changed, null for nothing: another account or filter hears of mail from that moment on. */
export function mailUpdate(a: Automation, d: MailDraft): AutomationUpdateInput | null {
  const mail = mailOf(d);
  const out: AutomationUpdateInput = {
    automationId: a.automationId,
    ...(d.prompt.trim() === a.prompt ? {} : { prompt: d.prompt.trim() }),
    ...(a.mail !== undefined && same(a.mail, mail) ? {} : { mail }),
  };
  return Object.keys(out).length > 1 ? out : null;
}

/** An account by its address, else by its connection's name. */
export const accountWord = (name: string | undefined, accounts: readonly MailAccount[]): string | undefined => accounts.find((x) => x.name === name)?.account ?? name;

/** "Primary inbox", "From anna@example.com and 2 more", "Search: label:invoices". */
export function whichWord(m: AutomationMail): string {
  if (m.search !== undefined) return `Search: ${m.search}`;
  const [first, ...more] = m.from ?? [];
  if (first === undefined) return "Primary inbox";
  return `From ${first}${more.length === 0 ? "" : more.length === 1 ? ` and ${more[0] ?? ""}` : ` and ${String(more.length)} more`}`;
}

/** A sender by name, else by address: "Anna Kowalska <anna@example.com>" is Anna Kowalska. */
export function senderWord(from: string): string {
  const name = from.replace(/<[^<>]*>\s*$/u, "").trim().replace(/^"(.*)"$/u, "$1").trim();
  return name !== "" ? name : from.replace(/^<|>$/gu, "");
}

/** The row's second line: why it stopped or slowed down, else the newest mail it handled. */
export function mailState(a: Automation): string {
  if (a.note !== undefined) return a.note;
  if (a.paused) return "Off";
  if (a.lastMail === undefined) return "No new mail yet";
  return [`Last mail ${when(a.lastMail.at)}`, senderWord(a.lastMail.from), a.lastMail.subject].filter(Boolean).join(" · ");
}

/** One mail of a run in a line: who, about what, and what they want of the person. */
export const runMailWord = (m: AutomationRunMail): string => [senderWord(m.from), m.subject, m.finding ?? "Nothing for you"].filter(Boolean).join(" · ");
