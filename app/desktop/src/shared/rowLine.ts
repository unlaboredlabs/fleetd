// A chat's second line in the list (W950), the desktop's sidebar and the phone's chat list alike: what waits on you,
// in words ("Approve: Run the stock migration on staging"), first of all a stop only a person can end ("Stopped: Claude key is out of credit"), else a message of yours that wasn't sent ("Not sent"), else its start
// ("Starting…", "Waiting for a computer", "Couldn’t start"), else that its lead works ("Working…"), else the line its lead last wrote on where things stand (`checklist`'s `status`), else its newest message, else how many of its agents
// work ("2 agents working"), else "Idle": every row has a line once its newest messages are read, and holds the line's
// place, empty, until then. The line is the list's one quiet grey whatever its tone: the words say it waits on you, never a colour. Pure, so
// both apps say it the same.
import type { CommandApprovalItem } from "./contracts";
import { proposal } from "./proposal";
import { WAITS_FOR_COMPUTER, type LeadStart } from "./wake";

/** What waits on you in a chat, the most pressing first: its kind, how many, and the first one's words. */
export interface Waiting {
  /** Something to approve (a command, a new bot), a secret to enter, a sign-in to fill, a reply, a change a person merges, a block outside
   * the work, or something the open requests haven't said yet. */
  readonly kind: "approve" | "secret" | "signIn" | "reply" | "merge" | "blocked" | "stopped" | "unknown";
  readonly count: number;
  /** The first one's words: what the request is about (requestWhat), or why it is blocked or stopped. */
  readonly what?: string | undefined;
  /** It can't be done here, only on the desktop (a secret on the phone). */
  readonly elsewhere?: boolean | undefined;
}

/** What an open request is about, in a few words: a command's reason (the lead's own words), a sign-in's site, a
 * field's label and site ("Passport number for Visa application"), else the request's own line. */
export const requestWhat = (r: {
  readonly text?: string | undefined;
  readonly gated?: { readonly reason?: string | undefined } | undefined;
  readonly secureInput?: { readonly label: string; readonly site: { readonly name: string }; readonly signIn?: unknown } | undefined;
}): string | undefined => {
  const s = r.secureInput;
  if (s !== undefined) return s.signIn !== undefined ? s.site.name : `${s.label} for ${s.site.name}`;
  return r.gated?.reason ?? r.text;
};

/** What an open approval asks for, by name; undefined for anything else, or one not loaded, which nothing says of. */
export const approvalNoun = (a: Pick<CommandApprovalItem, "gated" | "taskGated" | "permission"> | undefined): "command" | "new bot" | undefined => {
  if (a?.gated !== undefined || a?.taskGated !== undefined) return "command";
  return a?.permission?.preview !== undefined && proposal(a.permission.preview) !== undefined ? "new bot" : undefined;
};

/** "1 new bot to approve", "2 commands to approve"; of several kinds, only what is true of them all: "3 to approve". */
export const toApprove = (nouns: readonly ReturnType<typeof approvalNoun>[]): string => {
  const n = String(nouns.length);
  const [noun] = nouns;
  return noun === undefined || nouns.some((other) => other !== noun) ? `${n} to approve` : `${n} ${noun}${nouns.length === 1 ? "" : "s"} to approve`;
};

/** A row's second line: `lead` in front of `text`, drawn a step stronger. */
export interface RowLine {
  readonly text: string;
  /** The words that say what to do, drawn a step stronger ("Approve:"). */
  readonly lead?: string | undefined;
  /** "want": it waits on you; "working": its lead works now; undefined: a plain line. For words and order, not colour. */
  readonly tone?: "want" | "working" | undefined;
}

const firstLine = (s: string | undefined): string | undefined => {
  const line = s?.split("\n")[0]?.trim();
  return line === undefined || line === "" ? undefined : line;
};

/** What a chat that waits on you says: what to do, and the thing, or the lead's own line for a reply. */
export const waitingLine = (w: Waiting, status: string | undefined): RowLine => {
  const what = firstLine(w.what);
  const many = w.count > 1;
  const n = String(w.count);
  switch (w.kind) {
    case "stopped":
      return { lead: "Stopped:", text: what ?? "its model needs you", tone: "want" };
    case "approve":
      if (what === undefined) return { text: `${n} to approve`, tone: "want" };
      return { lead: many ? `${n} to approve:` : "Approve:", text: what, tone: "want" };
    case "secret":
      if (w.elsewhere === true) return what === undefined ? { text: many ? `${n} secrets to enter on the desktop` : "A secret to enter on the desktop", tone: "want" } : { lead: "Enter on the desktop:", text: what, tone: "want" };
      if (what === undefined) return { text: many ? `${n} secrets to enter` : "A secret to enter", tone: "want" };
      return { lead: many ? `${n} secrets to enter:` : "Enter a secret:", text: what, tone: "want" };
    case "signIn":
      if (what === undefined) return { text: many ? `${n} sign-ins to fill in` : "A sign-in to fill in", tone: "want" };
      return { lead: many ? `${n} sign-ins:` : "Sign in:", text: what, tone: "want" };
    case "blocked":
      return what === undefined ? { text: "Blocked", tone: "want" } : { lead: "Blocked:", text: what, tone: "want" };
    case "merge":
      return { text: many ? `${n} changes to merge` : "A change to merge", tone: "want" };
    case "reply":
      return { text: status ?? "Waiting for your reply", tone: "want" };
    case "unknown":
      return { text: status ?? "Waiting for you", tone: "want" };
  }
};

/** A chat's line when nothing else is known to say: neither it nor its agents work, nothing waits on you, and none of
 * its newest messages is one to show (fleetd's own lines, an agent's notes). */
export const IDLE = "Idle";

/** Its agents at work, its lead not counted, in words. */
export const agentsWorking = (n: number): string => (n === 1 ? "1 agent working" : `${String(n)} agents working`);

/**
 * A chat's second line: that it is stopped (`stopped`, why, also for one who can't end it), else what waits on you, else a message of yours that wasn't sent, else where its lead's start stands
 * (wake.ts leadStart, as its chat says it), else "Working…" while its lead works, else its lead's status line, else its
 * newest message (`newest`: "" when none of those read is one to show), else how many of its agents work (`running`),
 * else IDLE. While its newest messages aren't read yet (`newest` undefined) the line is empty, a place held for it: a
 * stand-in would flash and change as they come.
 */
export const rowLine = (o: {
  readonly stopped?: string | undefined;
  readonly waiting?: Waiting | undefined;
  readonly notSent?: boolean | undefined;
  readonly start?: LeadStart | undefined;
  readonly leadWorking: boolean;
  readonly status?: string | undefined;
  readonly newest: string | undefined;
  readonly running?: number | undefined;
}): RowLine => {
  if (o.stopped !== undefined) return { ...waitingLine({ kind: "stopped", count: 1, what: o.stopped }, undefined), tone: o.waiting === undefined ? undefined : "want" };
  if (o.waiting !== undefined) return waitingLine(o.waiting, o.status);
  if (o.notSent === true) return { text: "Not sent" };
  if (o.start !== undefined) return o.start === "starting" ? { text: "Starting…", tone: "working" } : { text: o.start === "waiting" ? WAITS_FOR_COMPUTER : "Couldn’t start" };
  if (o.leadWorking) return { text: "Working…", tone: "working" };
  if (o.status !== undefined && o.status !== "") return { text: o.status };
  if (o.newest === undefined) return { text: "" };
  if (o.newest.trim() !== "") return { text: o.newest };
  if ((o.running ?? 0) > 0) return { text: agentsWorking(o.running ?? 0), tone: "working" };
  return { text: IDLE };
};

/** The line as one string, for a tooltip or a screen reader. */
export const lineWords = (l: RowLine): string => (l.lead === undefined ? l.text : `${l.lead} ${l.text}`);
