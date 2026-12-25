// Settings → Projects → Automations' rules, kept pure: an automation's triggers in a line, a run's state as a chip, the editor's
// draft and the hub input it saves as (an edit sends only what changed), where a run's order opens, and the nightly
// memory refresh's built-in row in words.
import type {
  Automation,
  AutomationCreateInput,
  AutomationRun,
  AutomationRunState,
  AutomationSchedule,
  AutomationTrigger,
  AutomationUpdateInput,
  MemoryRefreshJob,
  MemoryRefreshRun,
  ProjectRef,
} from "../../../shared/contracts";
import type { StatusTone } from "../../ui";
import { toHash } from "../shell/routes";
import { describeCron } from "./cron";
import { clockFormat } from "../../../shared/clock";

export const NAME_MAX = 80;
export const PROMPT_MAX = 2000;

export interface Draft {
  readonly name: string;
  readonly prompt: string;
  readonly scheduled: boolean;
  readonly cron: string;
  readonly tz: string;
  /** A one-time schedule's date and time on `tz`'s clock, 2026-11-03T18:00; absent: a cron. */
  readonly at?: string;
  readonly webhook: boolean;
}

/** The zone the app runs in, the editor's default for a new schedule. */
export const localZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

export const emptyDraft = (tz: string): Draft => ({ name: "", prompt: "", scheduled: true, cron: "0 9 * * 1-5", tz, webhook: false });

export const draftOf = (a: Automation, tz: string): Draft => ({
  name: a.name,
  prompt: a.prompt,
  scheduled: a.schedule !== undefined,
  cron: a.schedule?.cron ?? "0 9 * * 1-5",
  tz: a.schedule?.tz ?? tz,
  ...(a.schedule?.at !== undefined ? { at: a.schedule.at } : {}),
  webhook: a.webhook,
});

/** What a schedule's Once first offers: tomorrow at 09:00 on this computer's clock, as the date field reads it. */
export function onceDefault(now: Date): string {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${String(d.getFullYear())}-${two(d.getMonth() + 1)}-${two(d.getDate())}T09:00`;
}

/** The draft repeating on its cron, or once (`at`). */
export const withWhen = (d: Draft, when: "repeats" | "once", now: Date): Draft => {
  if (when === "once") return { ...d, at: d.at ?? onceDefault(now) };
  const { at: _, ...rest } = d;
  return rest;
};

export interface Problems {
  readonly name?: string;
  readonly prompt?: string;
  readonly cron?: string;
}

const chars = (s: string) => Array.from(s).length;

/** What the hub would refuse, said before the save. */
export function problems(d: Draft): Problems {
  const name = d.name.trim();
  const out: { name?: string; prompt?: string; cron?: string } = {};
  if (name === "") out.name = "Give it a name.";
  else if (chars(name) > NAME_MAX) out.name = `At most ${NAME_MAX} characters.`;
  else if (/[\r\n]/u.test(name)) out.name = "One line.";
  if (d.prompt.trim() === "") out.prompt = "Say what the lead should do on each run.";
  else if (chars(d.prompt) > PROMPT_MAX) out.prompt = `At most ${PROMPT_MAX.toLocaleString("en-US")} characters.`;
  if (d.scheduled) {
    const reading = d.at === undefined ? describeCron(d.cron, d.tz) : null;
    if (reading && !reading.ok) out.cron = reading.error;
    else if (d.at !== undefined && !AT.test(d.at.trim())) out.cron = "Give a date and time.";
    else if (d.tz.trim() === "") out.cron = "Give a time zone, such as Europe/Berlin.";
  }
  return out;
}

export const hasProblems = (p: Problems): boolean => Object.keys(p).length > 0;

const AT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::\d{2})?$/u;

const schedule = (d: Draft): AutomationSchedule => (d.at === undefined ? { cron: d.cron.trim(), tz: d.tz.trim() } : { at: d.at.trim(), tz: d.tz.trim() });

export const createInput = (d: Draft, projectRef: ProjectRef, clientRequestId: string): AutomationCreateInput => ({
  projectRef,
  name: d.name.trim(),
  prompt: d.prompt,
  ...(d.scheduled ? { schedule: schedule(d) } : {}),
  webhook: d.webhook,
  clientRequestId,
});

/** Only what the draft changed; null when it changed nothing. */
export function updateInput(a: Automation, d: Draft): AutomationUpdateInput | null {
  const out: { -readonly [K in keyof AutomationUpdateInput]: AutomationUpdateInput[K] } = { automationId: a.automationId };
  if (d.name.trim() !== a.name) out.name = d.name.trim();
  if (d.prompt !== a.prompt) out.prompt = d.prompt;
  const next = schedule(d);
  if (d.scheduled && (a.schedule?.cron !== next.cron || a.schedule?.at !== next.at || a.schedule?.tz !== next.tz)) out.schedule = next;
  if (!d.scheduled && a.schedule !== undefined) out.removeSchedule = true;
  if (d.webhook !== a.webhook) out.webhook = d.webhook;
  return Object.keys(out).length > 1 ? out : null;
}

const DAY = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTH = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A one-time schedule in words, on its own zone's clock, showing the zone only when it differs from `here`. */
export function onceLine(at: string, tz: string, here: string = localZone()): string {
  const trimmed = tz.trim();
  const zone = trimmed === "" || trimmed === here ? "" : ` (${trimmed})`;
  const m = AT.exec(at);
  if (!m) return `Once, ${at}${zone}`;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const day = DAY[new Date(Date.UTC(y, mo - 1, d)).getUTCDay()] ?? "";
  return `Once, ${day} ${String(d)} ${MONTH[mo - 1] ?? ""} ${String(y)} at ${m[4] ?? ""}:${m[5] ?? ""}${zone}`;
}

/** Its triggers in a line: the schedule in words (with its zone when it differs from `here`), the webhook, else Run now only. */
export function triggersLine(a: Automation, here: string = localZone()): string {
  const parts: string[] = [];
  if (a.schedule?.at !== undefined) parts.push(onceLine(a.schedule.at, a.schedule.tz, here));
  else if (a.schedule) {
    const cron = a.schedule.cron ?? "";
    const tz = a.schedule.tz.trim();
    const r = describeCron(cron, tz, here);
    parts.push(r.ok ? r.text : tz !== "" && tz !== here ? `${cron} (${tz})` : cron);
  }
  if (a.webhook) parts.push("Webhook");
  return parts.length > 0 ? parts.join(" · ") : "Run now only";
}

export const TRIGGER_WORD: Readonly<Record<AutomationTrigger, string>> = {
  schedule: "Schedule",
  webhook: "Webhook",
  manual: "Run now",
  mail: "New mail",
};

const STATE: Readonly<Record<AutomationRunState, { tone: StatusTone; label: string }>> = {
  running: { tone: "working", label: "Running" },
  done: { tone: "done", label: "Done" },
  stopped: { tone: "idle", label: "Stopped" },
  skipped: { tone: "quiet", label: "Skipped" },
  queued: { tone: "idle", label: "Queued" },
  failed: { tone: "failed", label: "Failed" },
};

/** A run's state as a chip; a state from a newer hub shows as its own word. */
export const runChip = (run: Pick<AutomationRun, "state">): { tone: StatusTone; label: string } =>
  (STATE as Record<string, { tone: StatusTone; label: string }>)[run.state] ?? { tone: "quiet", label: run.state };

export const triggerWord = (t: AutomationTrigger): string => (TRIGGER_WORD as Record<string, string>)[t] ?? t;

/** The order's own page: its timeline. */
export const orderHref = (workstreamId: string): string => toHash({ id: "time", orderId: workstreamId });

/** A run's message in its bot's chat. */
export const messageHref = (project: ProjectRef, messageId: string): string => toHash({ id: "project", project, message: messageId });

/** "Mon 19 Oct, 09:00" or "Mon, Oct 19, 9:00 AM", in the app's zone and the person's own clock (shared/clock.ts). */
export const when = (iso: string): string => clockFormat(undefined, { weekday: "short", day: "numeric", month: "short" }).format(new Date(iso));

/**
 * "Next run Tue 20 Oct, 07:00", in this computer's time: with "your time" after it when the schedule above it reads in
 * another zone ("At 09:00 … (Europe/Berlin)"), so the two lines don't seem to disagree. Nothing without a next run.
 */
export function nextRunLine(a: Pick<Automation, "nextRunAt" | "schedule">, here: string = localZone()): string | null {
  if (a.nextRunAt === undefined) return null;
  const zone = a.schedule?.tz.trim() ?? "";
  return `Next run ${when(a.nextRunAt)}${zone !== "" && zone !== here ? " your time" : ""}`;
}

/** The line under a run: what a watcher said, why it was skipped or failed, how late a missed run was, a webhook body's size. */
export function runNote(run: AutomationRun): string | null {
  if (run.said) return run.said;
  // The hub's reason reads on from the state ("Skipped", "the last run's order is still open"): a line of its own here.
  if (run.why) return run.why.charAt(0).toUpperCase() + run.why.slice(1);
  if (run.lateMin !== undefined) return `Missed while the workspace was down; ran once on its return.`;
  if (run.payloadBytes !== undefined) return `Body of ${run.payloadBytes.toLocaleString("en-US")} bytes.`;
  return null;
}

/** The nightly memory refresh's hour: "Every night at 04:00 (Europe/Berlin)". */
export const refreshSchedule = (job: MemoryRefreshJob): string => `Every night at ${job.at} (${job.tz})`;

/** What a refresh changed, in the words of its chat line: "2 added, 1 updated, 1 removed", or "no changes". */
export function refreshChanges(run: Pick<MemoryRefreshRun, "added" | "replaced" | "removed">): string {
  const parts = (
    [
      [run.added, "added"],
      [run.replaced, "updated"],
      [run.removed, "removed"],
    ] as const
  )
    .filter(([n]) => n > 0)
    .map(([n, word]) => `${String(n)} ${word}`);
  return parts.length > 0 ? parts.join(", ") : "no changes";
}

/** The refresh's next and last run in a line: when, how it went, and what it changed or why it was skipped. */
export function refreshRuns(job: MemoryRefreshJob): string {
  const last = job.lastRun;
  const how = (run: MemoryRefreshRun): string => {
    const state = runChip(run).label.toLowerCase();
    if (run.state === "skipped" || (run.state === "failed" && run.why)) return `${state}: ${run.why ?? "no reason given"}`;
    return `${state}, ${refreshChanges(run)}`;
  };
  return [
    job.nextRunAt ? `Next run ${when(job.nextRunAt)}` : null,
    last ? `${last.state === "running" ? "Started" : "Last run"} ${when(last.at)}${last.trigger === "manual" ? " (Run now)" : ""}: ${how(last)}` : "Not run yet",
  ]
    .filter(Boolean)
    .join(" · ");
}
