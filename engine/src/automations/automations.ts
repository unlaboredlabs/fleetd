// Automations (the hub's hub/automations/index.ts): a project's stored prompt with its triggers, a schedule in an
// IANA time zone (a cron, or one exact time), an incoming webhook and Run now. Each run opens an order for the
// project's lead; one run at a time per automation, a webhook call that comes meanwhile kept with its body and
// delivered in one order once the open run ends.
//
// What the hub leans on that an instance doesn't have:
// - Its single thread, which makes "check, then record" one step: two triggers at once start one run. Here every
//   change of an automation and every run first locks the automation's row, so two instances' triggers take turns.
// - A run recorded first and its order opened after, recovered at the hub's next start when it stopped between the
//   two. Here the run, its order (the orders area's `intake`, in the same transaction) and the job that wakes the lead
//   commit together, so there is nothing to recover.
// - A scheduler that sleeps until the earliest `next_run_ms`. Here each schedule is a job (`automations.fire`) due
//   at that time: whichever instance claims it fires it, in the job's transaction, where the run, the next schedule
//   and the job's end commit together. An instance that dies before committing leaves the job to its lease, and it
//   fires once, on another. A job whose automation moved on (edited, paused, deleted) finds `next_run_ms` changed
//   and ends without a run. The hub's clock decides when a schedule is due: a job claimed early waits again.
// - Followers of the event log (an order's end, a removed project, a lead's turn end). An order's end comes from the
//   orders area's `onOrderEnded` (`orderEnded`); a removed project's automations go in its erase; a run closes
//   itself, in every project, once nothing of it is in flight, with the leads area.
import type { Automation, AutomationMail, AutomationRun, AutomationRunState, AutomationSchedule, AutomationTrigger, AutomationWatch, ChatMessage, HubEventType, ProjectRef } from "fleetd/contracts";
import { zone } from "fleetd/hub/attention/quiet";
import { isoMs, parseMs } from "fleetd/hub/store/time";
import type { Clock } from "fleetd/shared/clock";
import { ToolError } from "fleetd/shared/errors";
import { addJob, append, projectExists, type Tx, unknownProject } from "../area.ts";
import { everyInstance } from "../train/planned.ts";
import {
  AUTOMATIONS_PER_PROJECT,
  atMs,
  checkWatch,
  firstLine,
  cronOf,
  hex,
  invalid,
  kept,
  LATE_AFTER_MS,
  lastDay,
  named,
  newSecret,
  nextAfter,
  orderText,
  isCheckIn,
  POLICY_TZ_KEY,
  PRESETS,
  QUEUED_MAX,
  queuedOrderText,
  RUNS_KEPT,
  randomId,
  sameHash,
  secretHash,
  stored,
  storedRun,
  unhex,
  why,
} from "./hub.ts";
import { deliverMail, endWatch, lookNow, NEW_MAIL, requireAccount, startWatch } from "./mail.ts";
import { revision } from "./revision.ts";
import { globalValue, type Seams } from "./seams.ts";
import { addAt, END_SECONDS, endLater, LOOK, STOP } from "./watchers.ts";

/** What every step works in: the team's transaction, the clock, and the other areas' functions. */
export type Ctx = { readonly tx: Tx; readonly clock: Clock; readonly seams: Seams };

export const FIRE = "automations.fire";
export const WAKE = "automations.wake";
export const SETTLE = "automations.settle";
/** A schedule whose run throws this many times is left without a next run, as the hub's scheduler leaves it. */
const FIRE_TRIES = 3;

export type NewAutomation = {
  askedBy?: import("fleetd/contracts").PersonRef;
  projectRef: ProjectRef;
  name: string;
  prompt: string;
  schedule?: AutomationSchedule;
  webhook: boolean;
  by: string;
  confirmed: boolean;
  clientRequestId?: string;
  /** A watcher (./watchers.ts): its schedule comes from `every`, in `schedule`'s zone; it has no webhook. */
  watch?: AutomationWatch;
  /** New mail starts it (./mail.ts), as `mailAsked` checked it: it has no schedule, webhook or watch. */
  mail?: AutomationMail;
};
/** An edit: only the fields given change. `watch`: a watcher's new frequency or profile; its kind stays. `mail`: which mail
 * a new-mail one hears about now, whole, as `mailAsked` checked it. */
export type Edit = { name?: string; prompt?: string; schedule?: AutomationSchedule | null; webhook?: boolean; confirmed?: boolean; watch?: AutomationWatch; mail?: AutomationMail };
export type Start = { kind: "manual"; by: string } | { kind: "webhook"; payload: string } | { kind: "schedule"; dueMs: number };

/** The IANA time zone of `personId`, else the workspace's `policy.tz`, else the fallback zone. */
export async function zoneOfPerson(tx: Tx, personId: string | undefined, seams: Seams): Promise<string> {
  if (personId !== undefined) {
    const [found] = await tx<{ tz: string | null }[]>`select tz from people where person_id = ${personId} and removed_ms is null`;
    const mine = found?.tz == null ? undefined : zone(found.tz);
    if (mine) return mine;
  }
  const policy = await globalValue(tx, POLICY_TZ_KEY);
  return (policy === undefined ? undefined : zone(policy)) ?? seams.fallbackZone();
}

const notFound = (id: string) => new ToolError("not_found", `There is no automation ${id}.`, "automation_list shows the bot's automations.");
const sameRef = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;

// ── storage ───────────────────────────────────────────────────────────────────────────────────────────────────────

export async function row(tx: Tx, id: string, lock = false): Promise<Automation | undefined> {
  const rows = lock
    ? await tx<{ data: Automation }[]>`select data from automations where automation_id = ${id} for update`
    : await tx<{ data: Automation }[]>`select data from automations where automation_id = ${id}`;
  return rows[0] && stored(rows[0].data);
}

/** The team's database time, so a job is due when the hub's clock says the schedule is. */
async function dbNow(tx: Tx): Promise<number> {
  const [r] = await tx<{ ms: string }[]>`select (extract(epoch from clock_timestamp()) * 1000)::bigint as ms`;
  return Number(r?.ms);
}

async function scheduleJob(tx: Tx, id: string, dueMs: number): Promise<void> {
  await addJob(tx, FIRE, { automationId: id, dueMs }, (dueMs - (await dbNow(tx))) / 1000);
}

/** Writes the automation; a next run it didn't have before gets its job. */
export async function put(tx: Tx, a: Automation): Promise<void> {
  const next = a.nextRunAt === undefined ? null : (parseMs(a.nextRunAt) ?? null);
  const { lastRun: _, ...rest } = a;
  const [was] = await tx<{ was: string | null }[]>`
    with old as (select next_run_ms from automations where automation_id = ${a.automationId})
    update automations set paused = ${a.paused ? 1 : 0}, next_run_ms = ${next}, data = ${stored(rest as Automation)}::jsonb
    where automation_id = ${a.automationId} returning (select next_run_ms from old) as was`;
  if (next !== null && (was?.was == null || Number(was.was) !== next)) await scheduleJob(tx, a.automationId, next);
}

export async function putRun(tx: Tx, run: AutomationRun): Promise<void> {
  await tx`update automation_runs set state = ${run.state}, workstream_id = ${run.workstreamId ?? null}, data = ${storedRun(run)}::jsonb where run_id = ${run.runId}`;
}

/** A new run. The newest RUNS_KEPT stay, and every run still open or kept: a kept call's row is its body's only copy. */
export async function insertRun(tx: Tx, run: AutomationRun, payload?: string): Promise<void> {
  const id = run.automationId;
  await tx`insert into automation_runs (run_id, automation_id, at_ms, state, workstream_id, payload, data)
    values (${run.runId}, ${id}, ${parseMs(run.at) ?? 0}, ${run.state}, null, ${payload ?? null}, ${run}::jsonb)`;
  await tx`delete from automation_runs where automation_id = ${id} and state not in ('running', 'queued') and run_id not in
    (select run_id from automation_runs where automation_id = ${id} order by at_ms desc, n desc limit ${RUNS_KEPT})`;
}

async function runsOf(tx: Tx, id: string, limit: number): Promise<AutomationRun[]> {
  const rows = await tx<{ data: AutomationRun }[]>`select data from automation_runs where automation_id = ${id} order by at_ms desc, n desc limit ${limit}`;
  return rows.map((r) => storedRun(r.data));
}

async function event(c: Ctx, a: Automation, type: HubEventType, summary: string, data: Record<string, unknown>): Promise<void> {
  await append(c.tx, c.clock, {
    at: isoMs(c.clock.now()),
    type,
    machineId: a.projectRef.machineId,
    projectId: a.projectRef.projectId,
    summary,
    data: { ...data, projectRef: a.projectRef, automationId: a.automationId },
  });
}

export const changed = (c: Ctx, a: Automation, change: string, by: string) => event(c, a, "automation.changed", `Automation “${a.name}” ${change}`, { change, by });

export async function runEvent(c: Ctx, a: Automation, run: AutomationRun, what: string): Promise<void> {
  const by = run.trigger === "schedule" ? "on schedule" : run.trigger === "webhook" ? "from its webhook" : run.trigger === "mail" ? "on new mail" : "by Run now";
  await event(c, a, "automation.run", `Automation “${a.name}” ran ${by}: ${what}`.slice(0, 200), {
    runId: run.runId,
    trigger: run.trigger,
    state: run.state,
    workstreamId: run.workstreamId ?? null,
  });
}

/** A running run whose order has closed since is over: done or stopped as its order was. An ended one finds its message. */
async function settle(c: Ctx, run: AutomationRun): Promise<AutomationRun> {
  if (run.state !== "running" || run.workstreamId === undefined) return withMessage(c, run);
  const ws = await c.seams.workstreamGet(c.tx, run.workstreamId);
  if (ws?.state === "open") return run;
  const out: AutomationRun = ws ? { ...run, state: ws.state === "done" ? "done" : "stopped", endedAt: ws.updatedAt } : { ...run, state: "stopped", endedAt: isoMs(c.clock.now()) };
  const found = await withMessage(c, out);
  if (found === out) await putRun(c.tx, out);
  return found;
}

/** How long after a run's order closed the lead's message still counts as the run's. */
const MESSAGE_AFTER_MS = 60_000;

/**
 * An ended run's message in the bot's chat, kept on the run with its first line once found (the hub's `withMessage`):
 * the lead's first final message from when its order opened until a minute after it closed.
 */
async function withMessage(c: Ctx, run: AutomationRun): Promise<AutomationRun> {
  if (run.state === "skipped") return skippedFor(c, run);
  if (run.messageId !== undefined || run.workstreamId === undefined || run.endedAt === undefined) return run;
  if (run.state !== "done" && run.state !== "stopped") return run;
  const a = await row(c.tx, run.automationId);
  const [from, until] = [parseMs(run.at), parseMs(run.endedAt)];
  if (!a || from === undefined || until === undefined) return run;
  const rows = await c.tx<{ data: ChatMessage }[]>`
    select data from chat_messages where machine_id = ${a.projectRef.machineId} and project_id = ${a.projectRef.projectId}
      and created_ms >= ${from} and created_ms <= ${until + MESSAGE_AFTER_MS} and data ->> 'author' = 'lead' order by seq limit 50`;
  for (const { data: m } of rows) {
    if (m.state !== "final" || m.item !== undefined || m.history !== undefined) continue;
    const line = firstLine(m.text);
    if (line === "") continue;
    const out = storedRun({ ...run, messageId: m.messageId, said: line });
    await putRun(c.tx, out);
    return out;
  }
  return run;
}

/**
 * A run skipped while an earlier one's order was open links that run's message once it has one (the hub's
 * `skippedFor`). A skip for another reason (paused) finds no run open then and links nothing.
 */
async function skippedFor(c: Ctx, run: AutomationRun): Promise<AutomationRun> {
  if (run.messageId !== undefined) return run;
  const at = parseMs(run.at);
  if (at === undefined) return run;
  const [row] = await c.tx<{ data: AutomationRun }[]>`
    select data from automation_runs where automation_id = ${run.automationId} and workstream_id is not null and at_ms <= ${at} and run_id <> ${run.runId}
    order by at_ms desc, n desc limit 1`;
  if (!row) return run;
  const before = await settle(c, storedRun(row.data));
  const ended = before.endedAt === undefined ? undefined : parseMs(before.endedAt);
  if (before.messageId === undefined || (ended !== undefined && ended < at)) return run;
  const out = storedRun({ ...run, messageId: before.messageId });
  await putRun(c.tx, out);
  return out;
}

/** The run whose order is still open, if any. */
async function active(c: Ctx, id: string): Promise<AutomationRun | undefined> {
  const rows = await c.tx<{ data: AutomationRun }[]>`select data from automation_runs where automation_id = ${id} and state = 'running' order by at_ms desc, n desc`;
  for (const { data } of rows) {
    const run = await settle(c, storedRun(data));
    if (run.state === "running") return run;
  }
  return undefined;
}

async function withLastRun(c: Ctx, a: Automation): Promise<Automation> {
  const kept = await runsOf(c.tx, a.automationId, a.watch === undefined ? 1 : RUNS_KEPT);
  const last = kept[0];
  const { lastRun: _, lastDay: __, ...rest } = a;
  const day = a.watch === undefined ? {} : { lastDay: lastDay(kept, c.clock.now()) };
  return stored(last ? { ...rest, lastRun: await settle(c, last), ...day } : ({ ...rest, ...day } as Automation));
}

/** A watcher's watch as given, checked: a known kind and frequency. A profile from an app from before Settings › AI is
 * dropped: it runs on the bot's Agents pick. */
async function watchOf(_c: Ctx, _r: ProjectRef, w: AutomationWatch): Promise<AutomationWatch> {
  const { profile: _, ...out } = checkWatch(w);
  return out;
}

export async function get(c: Ctx, id: string): Promise<Automation | undefined> {
  const a = await row(c.tx, id);
  return a && (await withLastRun(c, a));
}

/** The automation, refused unless it is `project`'s (a lead's calls and the approval card). */
export async function own(c: Ctx, project: ProjectRef, id: string): Promise<Automation> {
  const a = await get(c, id);
  if (!a) throw notFound(id);
  if (!sameRef(a.projectRef, project)) throw new ToolError("forbidden", `${id} belongs to another bot.`, "Use an automation of this bot; automation_list shows them.");
  return a;
}

/** The project's automations, oldest first, each with its last run (batched in one LATERAL query). */
export async function list(c: Ctx, r: ProjectRef): Promise<Automation[]> {
  const rows = await c.tx<{ data: Automation }[]>`select data from automations where machine_id = ${r.machineId} and project_id = ${r.projectId} order by n`;
  if (rows.length === 0) return [];
  const items = rows.map(({ data }) => stored(data));
  const keys = items.map((a) => ({ id: a.automationId, lim: a.watch === undefined ? 1 : RUNS_KEPT }));
  const runRows = await c.tx<{ id: string; data: AutomationRun }[]>`
    select k.id, ar.data
    from jsonb_to_recordset(${keys}::jsonb) as k(id text, lim int)
    cross join lateral (
      select data from automation_runs where automation_id = k.id order by at_ms desc, n desc limit k.lim
    ) ar`;
  const byAuto = new Map<string, AutomationRun[]>();
  for (const row of runRows) {
    const run = storedRun(row.data);
    const arr = byAuto.get(row.id);
    if (arr) arr.push(run);
    else byAuto.set(row.id, [run]);
  }
  const now = c.clock.now();
  const out: Automation[] = [];
  for (const a of items) {
    const kept = byAuto.get(a.automationId) ?? [];
    const last = kept[0];
    const { lastRun: _, lastDay: __, ...rest } = a;
    const day = a.watch === undefined ? {} : { lastDay: lastDay(kept, now) };
    out.push(stored(last ? { ...rest, lastRun: await settle(c, last), ...day } : ({ ...rest, ...day } as Automation)));
  }
  return out;
}

/** Newest first, at most `limit`. */
export async function runs(c: Ctx, id: string, limit: number): Promise<AutomationRun[]> {
  const out: AutomationRun[] = [];
  for (const run of await runsOf(c.tx, id, limit)) out.push(await settle(c, run));
  return out;
}

/** One run of `id` with its webhook body, if it had one. */
export async function runWithPayload(c: Ctx, id: string, runId: string): Promise<[AutomationRun, string | null] | undefined> {
  const [found] = await c.tx<{ data: AutomationRun; payload: string | null }[]>`
    select data, payload from automation_runs where automation_id = ${id} and run_id = ${runId}`;
  return found && [await settle(c, storedRun(found.data)), found.payload];
}

// ── changes ───────────────────────────────────────────────────────────────────────────────────────────────────────

/** Makes the automation; with `webhook`, also its secret, returned here once and kept only as its hash. */
export async function create(c: Ctx, input: NewAutomation): Promise<[Automation, string | undefined]> {
  const { tx } = c;
  const again = async () => {
    if (input.clientRequestId === undefined) return undefined;
    const [existing] = await tx<{ data: Automation }[]>`select data from automations where created_by = ${input.by} and client_request_id = ${input.clientRequestId}`;
    return existing && (await withLastRun(c, stored(existing.data)));
  };
  const made = await again();
  if (made) return [made, undefined];
  const r = input.projectRef;
  if (!(await projectExists(tx, r))) throw unknownProject(r);
  const watch = input.watch === undefined ? undefined : await watchOf(c, r, input.watch);
  if (watch !== undefined) {
    // A preset and the daily check-in are one per bot; "Something else" as many as the person writes.
    const [taken] = PRESETS.includes(watch.kind as never) || isCheckIn(watch)
      ? await tx`select 1 from automations where machine_id = ${r.machineId} and project_id = ${r.projectId} and data -> 'watch' ->> 'kind' = ${watch.kind} limit 1`
      : [];
    if (taken) throw invalid(`The bot already has a ${named(watch, "").name} watcher.`, "Change that one's frequency instead.");
    const preset = named(watch, input.prompt);
    input = {
      ...input,
      name: watch.kind === "other" && input.name.trim() !== "" ? input.name : preset.name,
      prompt: preset.prompt,
      schedule: { cron: cronOf(watch), tz: input.schedule?.tz ?? (await zoneOfPerson(c.tx, input.askedBy?.personId, c.seams)) },
      webhook: false,
    };
  }
  if (input.mail !== undefined) {
    if (watch !== undefined || input.schedule !== undefined || input.webhook) throw invalid("New mail starts an automation by itself.", "Leave schedule, webhook and watch out, or make another automation for them.");
    await mailKnown(tx);
  }
  const schedule = input.schedule === undefined ? undefined : kept(input.schedule);
  const now = c.clock.now();
  const next = schedule === undefined ? undefined : nextAfter(schedule, now);
  // The project's automations are counted under a lock on the project's row, so two creates don't both pass at 49.
  await tx`select 1 from projects where machine_id = ${r.machineId} and project_id = ${r.projectId} for update`;
  const [counted] = await tx<{ n: string }[]>`select count(*) as n from automations where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  if (Number(counted?.n ?? 0) >= AUTOMATIONS_PER_PROJECT) {
    // The oldest one-time automation that has run makes room.
    const [done] = await tx<{ id: string }[]>`select automation_id as id from automations where machine_id = ${r.machineId} and project_id = ${r.projectId}
      and data ->> 'doneAt' is not null order by n limit 1`;
    if (!done) throw invalid(`The bot has ${AUTOMATIONS_PER_PROJECT} automations, the most it keeps.`, "Delete one it no longer needs, or fold two into one prompt.");
    await remove(c, done.id, "hub");
  }
  const at = isoMs(now);
  const a = stored({
    automationId: randomId("au_"),
    projectRef: { machineId: r.machineId, projectId: r.projectId },
    name: input.name,
    prompt: input.prompt,
    ...(schedule === undefined ? {} : { schedule }),
    webhook: input.webhook,
    paused: false,
    ...(next === undefined ? {} : { nextRunAt: isoMs(next) }),
    ...(watch === undefined ? {} : { watch }),
    ...(input.mail === undefined ? {} : { mail: input.mail }),
    createdBy: input.by,
    ...(input.askedBy ? { askedBy: input.askedBy } : {}),
    confirmed: input.confirmed,
    createdAt: at,
    updatedAt: at,
  });
  const secret = input.webhook ? newSecret() : undefined;
  const inserted = await tx`
    insert into automations (automation_id, machine_id, project_id, created_by, client_request_id, paused, next_run_ms, webhook_hash, data)
    values (${a.automationId}, ${r.machineId}, ${r.projectId}, ${input.by}, ${input.clientRequestId ?? null}, 0, ${next ?? null},
      ${secret === undefined ? null : hex(secretHash(secret))}, ${a}::jsonb)
    on conflict (team_id, created_by, client_request_id) do nothing returning 1`;
  if (inserted.length === 0) {
    // Another instance made it with the same request a moment ago: that one is the answer.
    const theirs = await again();
    if (theirs) return [theirs, undefined];
  }
  if (next !== undefined) await scheduleJob(tx, a.automationId, next);
  if (a.mail !== undefined) await startWatch(c, a);
  await changed(c, a, "created", input.by);
  return [watch === undefined ? a : await withLastRun(c, a), secret];
}

/** New mail is watched once every live instance knows it: an older one would drop what it doesn't know. */
async function mailKnown(tx: Tx): Promise<void> {
  if (!(await everyInstance(tx, NEW_MAIL))) throw new ToolError("failed", "fleetd is updating. Try again in a few minutes.");
}

async function setHash(tx: Tx, id: string, secret: string | undefined): Promise<void> {
  await tx`update automations set webhook_hash = ${secret === undefined ? null : hex(secretHash(secret))} where automation_id = ${id}`;
}

/** Applies `edit`; a new webhook's secret is returned once. */
export async function update(c: Ctx, id: string, edit: Edit, by: string): Promise<[Automation, string | undefined]> {
  const found = await row(c.tx, id, true);
  if (!found) throw notFound(id);
  const a: Automation = { ...found };
  if (a.watch !== undefined) edit = await watchEdit(c, a, edit);
  else if (edit.watch !== undefined) throw invalid(`${a.name} is an automation, not a watcher.`, "Make a watcher of its own instead.");
  if (a.mail !== undefined) {
    if (edit.webhook === true || edit.schedule != null) throw invalid(`${a.name} starts on new mail.`, "Make another automation for a schedule or a webhook.");
  } else if (edit.mail !== undefined) throw invalid(`${a.name} doesn't start on new mail.`, "Make a new-mail automation of its own instead.");
  const moved = edit.mail !== undefined && !Bun.deepEquals(edit.mail, a.mail);
  if (moved) {
    await mailKnown(c.tx);
    a.mail = edit.mail;
    delete a.note;
  }
  if (edit.name !== undefined) a.name = edit.name;
  if (edit.prompt !== undefined) a.prompt = edit.prompt;
  if (edit.watch !== undefined) a.watch = edit.watch;
  if (edit.schedule !== undefined) {
    if (edit.schedule === null) delete a.schedule;
    else {
      const merged =
        edit.schedule.cron === undefined && edit.schedule.at === undefined && a.schedule !== undefined
          ? { ...a.schedule, tz: edit.schedule.tz }
          : edit.schedule;
      a.schedule = kept(merged);
    }
    delete a.doneAt;
  }
  if (edit.confirmed !== undefined) a.confirmed = edit.confirmed;
  const now = c.clock.now();
  const next = a.schedule !== undefined && !a.paused && a.doneAt === undefined ? nextAfter(a.schedule, now) : undefined;
  if (next === undefined) delete a.nextRunAt;
  else a.nextRunAt = isoMs(next);
  const secret = edit.webhook === true && !a.webhook ? newSecret() : undefined;
  if (edit.webhook !== undefined) a.webhook = edit.webhook;
  a.updatedAt = isoMs(now);
  await put(c.tx, a);
  if (edit.webhook === false || secret !== undefined) await setHash(c.tx, id, secret);
  // Another account or other mail: watched from now, so none of what came before is told.
  if (moved && !a.paused) {
    await endWatch(c, id, "Which mail it hears about changed.");
    await startWatch(c, a);
  }
  await changed(c, a, "edited", by);
  return [await withLastRun(c, a), secret];
}

/**
 * An edit of a watcher as it applies: a new watch (same kind) moves its schedule to the new frequency in the same
 * zone; a schedule with tz alone moves its zone; a preset's name and prompt are fleetd's, and a watcher has no webhook.
 */
async function watchEdit(c: Ctx, a: Automation, edit: Edit): Promise<Edit> {
  const w = a.watch as AutomationWatch;
  if (edit.webhook === true) throw invalid("A watcher has no webhook.", "Leave webhook out.");
  if (edit.schedule !== undefined && (edit.schedule === null || edit.schedule.at !== undefined)) {
    throw invalid("A watcher's schedule follows how often it looks.", "Give watch with every 15m, hour or day, or schedule with tz alone to change its time zone.");
  }
  if ((PRESETS.includes(w.kind as never) || isCheckIn(w)) && (edit.prompt !== undefined || edit.name !== undefined)) {
    throw invalid(`${a.name} is a preset: what it looks at is fleetd's.`, "Change how often it looks; for something else, add a watcher with one sentence.");
  }
  const out: Edit = { ...edit, ...(edit.prompt === undefined ? {} : { prompt: named(w, edit.prompt).prompt }) };
  let nextWatch = w;
  if (edit.watch !== undefined) {
    nextWatch = await watchOf(c, a.projectRef, edit.watch);
    if (nextWatch.kind !== w.kind) throw invalid("A watcher keeps what it watches.", "Delete it and add the other one.");
    out.watch = nextWatch;
  }
  if (edit.schedule !== undefined && edit.schedule !== null) {
    const expectedCron = cronOf(nextWatch);
    if (edit.schedule.cron !== undefined && edit.schedule.cron !== expectedCron) {
      throw invalid("A watcher's schedule follows how often it looks.", "Give watch with every 15m, hour or day, or schedule with tz alone to change its time zone.");
    }
    out.schedule = { cron: expectedCron, tz: edit.schedule.tz };
  } else if (nextWatch.every !== w.every) {
    out.schedule = { cron: cronOf(nextWatch), tz: a.schedule?.tz ?? c.seams.fallbackZone() };
  }
  return out;
}

/** The person let it run on its own: marked `confirmed`, unless what it runs or when changed since the card showed it. */
export async function confirm(c: Ctx, id: string, shown: unknown, by: string): Promise<boolean> {
  const a = await row(c.tx, id, true);
  if (!a) throw notFound(id);
  const o = shown !== null && typeof shown === "object" && !Array.isArray(shown) ? (shown as Record<string, unknown>) : {};
  const same = o.prompt === a.prompt && Bun.deepEquals(o.schedule ?? null, a.schedule ?? null);
  if (!same) return a.confirmed === true;
  if (a.confirmed !== true) {
    const marked = { ...a, confirmed: true, updatedAt: isoMs(c.clock.now()) };
    await put(c.tx, marked);
    await changed(c, marked, "was let run on its own", by);
  }
  return true;
}

/** Paused: its schedule and webhook start nothing. Resumed: the schedule goes on from now. */
export async function pause(c: Ctx, id: string, paused: boolean, by: string): Promise<Automation> {
  const found = await row(c.tx, id, true);
  if (!found) throw notFound(id);
  if (found.paused === paused) return await withLastRun(c, found);
  const now = c.clock.now();
  const a: Automation = { ...found, paused };
  if (a.mail !== undefined && !paused) {
    await mailKnown(c.tx);
    await requireAccount(c, a);
    delete a.note;
  }
  if (a.schedule !== undefined && !paused && a.doneAt === undefined) a.nextRunAt = isoMs(nextAfter(a.schedule, now));
  else delete a.nextRunAt;
  a.updatedAt = isoMs(now);
  await put(c.tx, a);
  if (a.mail !== undefined) await (paused ? endWatch(c, id, "It was switched off.") : startWatch(c, a));
  await changed(c, a, paused ? "paused" : "resumed", by);
  return await withLastRun(c, a);
}

/** A new webhook secret; the old URL stops working at once, on every instance: none keeps a copy. */
export async function rotate(c: Ctx, id: string, by: string): Promise<[Automation, string]> {
  const found = await row(c.tx, id, true);
  if (!found) throw notFound(id);
  if (found.mail !== undefined) throw invalid(`${found.name} starts on new mail.`, "Make another automation for a webhook.");
  const secret = newSecret();
  const a = { ...found, webhook: true, updatedAt: isoMs(c.clock.now()) };
  await put(c.tx, a);
  await setHash(c.tx, id, secret);
  await changed(c, a, "has a new webhook URL", by);
  return [await withLastRun(c, a), secret];
}

/** Deletes it and its runs; an order a run opened stays an order. Its schedule's job finds it gone. */
export async function remove(c: Ctx, id: string, by: string): Promise<void> {
  const a = await row(c.tx, id, true);
  if (!a) throw notFound(id);
  // A watcher's look still going: its session goes too (a look with no computer has none).
  for (const { thread_id } of await c.tx<{ thread_id: string }[]>`
    select thread_id from automation_runs where automation_id = ${id} and state = 'running' and thread_id is not null
      and thread_id not like 'direct:%'`) {
    await addJob(c.tx, STOP, { thread: { machineId: a.projectRef.machineId, threadId: thread_id } });
  }
  await c.tx`delete from automation_runs where automation_id = ${id}`;
  await c.tx`delete from automations where automation_id = ${id}`;
  await changed(c, a, "deleted", by);
}

/**
 * The automation whose webhook `secret` opens, locked, else undefined: an unknown id, a wrong secret and a removed
 * project look the same, and a missing automation still costs a comparison.
 */
export async function webhookTarget(c: Ctx, id: string, secret: string): Promise<Automation | undefined> {
  const [found] = await c.tx<{ h: string | null }[]>`select webhook_hash as h from automations where automation_id = ${id} for update`;
  const given = secretHash(secret);
  const expected = found?.h == null ? undefined : unhex(found.h);
  const ok = sameHash(given, expected ?? new Uint8Array(32)) && expected !== undefined;
  if (!ok) return undefined;
  const a = await get(c, id);
  return a && (await projectExists(c.tx, a.projectRef)) ? a : undefined;
}

// ── runs ──────────────────────────────────────────────────────────────────────────────────────────────────────────

async function queuedCount(tx: Tx, id: string): Promise<number> {
  const [r] = await tx<{ n: string }[]>`select count(*) as n from automation_runs where automation_id = ${id} and state = 'queued'`;
  return Number(r?.n ?? 0);
}

/** Opens an order through the orders area; its refusal's message when it can't, with nothing of the try left. */
export async function intake(c: Ctx, a: Automation, text: string, clientRequestId: string): Promise<{ workstreamId: string } | { error: string }> {
  await c.tx`savepoint automation_intake`;
  try {
    const opened = await c.seams.intake(c.tx, c.clock, { projectRef: a.projectRef, text, clientRequestId, startedBy: a.askedBy, ...(a.mail === undefined ? {} : { fromMail: true as const }), automationRevision: revision(a), channel: "automation", by: `automation:${a.automationId}` });
    await c.tx`release savepoint automation_intake`;
    return { workstreamId: opened.workstreamId };
  } catch (error) {
    await c.tx`rollback to savepoint automation_intake`;
    return { error: (error as Error).message };
  }
}

/** Opens the run's order, or marks the run failed. The order's request id is the run's: one order per run. */
async function openOrder(c: Ctx, a: Automation, run: AutomationRun, payload: string | undefined): Promise<AutomationRun> {
  const opened = await intake(c, a, orderText(a, run, payload), run.runId);
  const out: AutomationRun =
    "workstreamId" in opened
      ? storedRun({ ...run, workstreamId: opened.workstreamId })
      : storedRun({ ...run, state: "failed", why: why(opened.error), endedAt: isoMs(c.clock.now()) });
  await putRun(c.tx, out);
  return out;
}

/** The project's lead is started with the order after this transaction commits, on whichever instance takes the job. */
export const wake = (c: Ctx, run: AutomationRun) => addJob(c.tx, WAKE, { automationId: run.automationId, runId: run.runId });

/**
 * A run: skipped (and recorded) while the automation is paused (schedule and webhook only) or another run's order is
 * open, but a webhook call then is kept; else it opens the order, and the lead is woken once it commits.
 */
export async function open(c: Ctx, id: string, start: Start): Promise<[Automation, AutomationRun]> {
  const locked = await row(c.tx, id, true);
  if (!locked || !(await projectExists(c.tx, locked.projectRef))) throw notFound(id);
  const a = await withLastRun(c, locked);
  if (a.mail !== undefined) return [a, await openLook(c, a, start)];
  const now = c.clock.now();
  const trigger: AutomationTrigger = start.kind;
  const busy = await active(c, id);
  const going =
    busy === undefined
      ? undefined
      : busy.workstreamId !== undefined
        ? "the last run's order is still open"
        : a.watch !== undefined
          ? "the last look is still going"
          : "the last run is still starting";
  const webhook = start.kind === "webhook";
  const waiting = webhook ? await queuedCount(c.tx, id) : 0;
  const openNow = going !== undefined;
  let keptWhy: string | undefined;
  if (webhook && !a.paused) {
    if (going !== undefined && waiting < QUEUED_MAX) keptWhy = `Kept: ${going}; it goes once that ends.`;
    else if (going === undefined && waiting > 0) keptWhy = "Kept: it goes with the calls kept while the last run was open.";
  }
  let skipped: string | undefined;
  if (keptWhy === undefined) {
    if (start.kind !== "manual" && a.paused) skipped = "the automation is paused";
    else if (start.kind === "webhook" && going !== undefined) skipped = `${going}, and ${QUEUED_MAX} webhook calls already wait for it`;
    else if (start.kind === "schedule" && going !== undefined && a.schedule?.at !== undefined) skipped = `${going}; this one-time run goes once that ends`;
    else if (going !== undefined) skipped = going;
  }
  let scheduledAt: string | undefined;
  let lateMin: number | undefined;
  if (start.kind === "schedule") {
    const late = now - start.dueMs;
    scheduledAt = isoMs(start.dueMs);
    if (late >= LATE_AFTER_MS) lateMin = Math.round(late / 60_000);
  }
  const payload = start.kind === "webhook" ? start.payload : undefined;
  const state: AutomationRunState = skipped !== undefined ? "skipped" : keptWhy !== undefined ? "queued" : "running";
  const reason = keptWhy ?? skipped;
  let run: AutomationRun = storedRun({
    runId: randomId("ar_"),
    automationId: a.automationId,
    trigger,
    at: isoMs(now),
    state,
    ...(scheduledAt === undefined ? {} : { scheduledAt }),
    ...(lateMin === undefined ? {} : { lateMin }),
    ...(payload === undefined ? {} : { payloadBytes: Buffer.byteLength(payload) }),
    ...(reason === undefined ? {} : { why: why(reason) }),
    ...(start.kind === "manual" ? { by: start.by } : {}),
    ...(skipped !== undefined ? { endedAt: isoMs(now) } : {}),
  });
  await insertRun(c.tx, run, payload);
  if (skipped !== undefined) {
    await runEvent(c, a, run, `skipped: ${skipped}`);
    return [a, run];
  }
  if (keptWhy !== undefined) {
    if (!openNow) {
      await deliverQueued(c, id);
      const [delivered] = await c.tx<{ data: AutomationRun }[]>`select data from automation_runs where run_id = ${run.runId}`;
      if (delivered) run = storedRun(delivered.data);
    } else await runEvent(c, a, run, `kept for later: ${keptWhy}`);
    return [a, run];
  }
  // A watcher's run opens no order: its look reads GitHub and starts its session once this commits (./watchers.ts).
  if (a.watch !== undefined) {
    await runEvent(c, a, run, "looking");
    await addAt(c.tx, LOOK, { automationId: a.automationId, runId: run.runId }, now);
    await endLater(c.tx, now, run.runId, END_SECONDS);
    return [a, run];
  }
  run = await openOrder(c, a, run, payload);
  if (run.workstreamId === undefined) await runEvent(c, a, run, "failed: its order could not be opened");
  else await wake(c, run);
  return [a, run];
}

/** Run now of a new-mail automation: it looks at once, beside an order still open; one that is off hears nothing. */
async function openLook(c: Ctx, a: Automation, start: Start): Promise<AutomationRun> {
  const now = c.clock.now();
  const [going] = await c.tx`select 1 from automation_runs where automation_id = ${a.automationId} and state = 'running' and workstream_id is null limit 1`;
  const skipped = a.paused ? "it is switched off" : going ? "the last look is still going" : undefined;
  const run = storedRun({
    runId: randomId("ar_"),
    automationId: a.automationId,
    trigger: "manual",
    at: isoMs(now),
    state: skipped === undefined ? "running" : "skipped",
    ...(start.kind === "manual" ? { by: start.by } : {}),
    ...(skipped === undefined ? {} : { why: why(skipped), endedAt: isoMs(now) }),
  });
  await insertRun(c.tx, run);
  if (skipped === undefined) await lookNow(c.tx, a.automationId, now);
  await runEvent(c, a, run, skipped === undefined ? "looking" : `skipped: ${skipped}`);
  return run;
}

/**
 * The webhook calls kept while the automation's last run was open, once it no longer is: one order for them all, and
 * each call's run running with it. Undefined while a run is open or none wait.
 */
export async function deliverQueued(c: Ctx, id: string): Promise<AutomationRun | undefined> {
  const a = await row(c.tx, id, true);
  const open = a && (await active(c, id));
  if (a?.mail) return await deliverMail(c, id);
  if (!a || open !== undefined) return undefined;
  const rows = await c.tx<{ data: AutomationRun; payload: string | null }[]>`
    select data, payload from automation_runs where automation_id = ${id} and state = 'queued' order by at_ms, n`;
  const kept = rows.map((r): [AutomationRun, string | null] => [storedRun(r.data), r.payload]);
  const first = kept[0]?.[0];
  if (!first) return undefined;
  const opened = await intake(c, a, queuedOrderText(a, kept), first.runId);
  const n = kept.length;
  let head: AutomationRun | undefined;
  for (const [run] of kept) {
    const out: AutomationRun =
      "workstreamId" in opened
        ? storedRun({
            ...run,
            state: "running",
            workstreamId: opened.workstreamId,
            why: why(`Kept while an earlier run was open; went in one order with ${n} webhook call${n === 1 ? "" : "s"}.`),
          })
        : storedRun({ ...run, state: "failed", why: why(opened.error), endedAt: isoMs(c.clock.now()) });
    await putRun(c.tx, out);
    head ??= out;
  }
  const done = head as AutomationRun;
  if (done.workstreamId === undefined) await runEvent(c, a, done, `failed: the order for ${n} kept webhook calls could not be opened`);
  else await wake(c, done);
  return done;
}

// ── the schedule ──────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * A due schedule: its next run moves on first, from now, so runs missed meanwhile collapse into this one (a one-time
 * schedule is done instead); then the run. A one-time run skipped for an open run waits for that run to end.
 */
export async function fire(c: Ctx, id: string, dueMs: number): Promise<AutomationRun | undefined> {
  const found = await row(c.tx, id, true);
  if (!found) return undefined;
  const now = c.clock.now();
  const once = found.schedule?.at !== undefined;
  const a: Automation = { ...found };
  let next: number | undefined;
  if (once) a.doneAt = isoMs(now);
  else if (a.schedule !== undefined && !a.paused) {
    try {
      next = nextAfter(a.schedule, now);
    } catch {
      next = undefined;
    }
  }
  if (next === undefined) delete a.nextRunAt;
  else a.nextRunAt = isoMs(next);
  await put(c.tx, a);
  const [, run] = await open(c, id, { kind: "schedule", dueMs });
  if (once && run.state === "skipped") {
    const waiting = await row(c.tx, id);
    if (waiting && !waiting.paused) {
      delete waiting.doneAt;
      await put(c.tx, waiting);
    }
  }
  return run;
}

/** The `automations.fire` job: the schedule due at `dueMs`, unless the automation moved on or the clock isn't there yet. */
export async function fireJob(c: Ctx, data: { automationId: string; dueMs: number }, attempts: number): Promise<void> {
  const { automationId: id, dueMs } = data;
  const [r] = await c.tx<{ next: string | null }[]>`select next_run_ms as next from automations where automation_id = ${id} for update`;
  if (!r || r.next === null || Number(r.next) !== dueMs) return;
  if (c.clock.now() < dueMs) return await scheduleJob(c.tx, id, dueMs);
  if (attempts > FIRE_TRIES) {
    console.error(`automation ${id}: its scheduled run failed ${attempts - 1} times; it has no next run until it is edited or resumed`);
    await c.tx`update automations set next_run_ms = null where automation_id = ${id} and next_run_ms = ${dueMs}`;
    return;
  }
  await fire(c, id, dueMs);
}

/** Runs each one-time schedule of the project that came due while another run of its automation was open, once none is. */
async function fireWaiting(c: Ctx, r: ProjectRef): Promise<void> {
  const rows = await c.tx<{ data: Automation }[]>`
    select data from automations where machine_id = ${r.machineId} and project_id = ${r.projectId} and next_run_ms is null and paused = 0
      and data -> 'schedule' ->> 'at' is not null and data ->> 'doneAt' is null order by n`;
  const now = c.clock.now();
  for (const { data } of rows) {
    const a = stored(data);
    let due: number;
    try {
      due = atMs(a.schedule?.at as string, a.schedule as AutomationSchedule);
    } catch {
      continue;
    }
    if (due > now || (await active(c, a.automationId)) !== undefined) continue;
    await fire(c, a.automationId, due);
  }
}

/** The `automations.settle` job: the project's kept webhook calls delivered and its waiting one-time runs fired. */
export async function settleProject(c: Ctx, r: ProjectRef): Promise<void> {
  const ids = await c.tx<{ id: string }[]>`
    select distinct r.automation_id as id from automation_runs r join automations a on a.team_id = r.team_id and a.automation_id = r.automation_id
    where a.machine_id = ${r.machineId} and a.project_id = ${r.projectId} and r.state = 'queued'`;
  for (const { id } of ids) await deliverQueued(c, id);
  await fireWaiting(c, r);
}

/**
 * An order of the project ended (the orders area's `onOrderEnded`, in its transaction): a run of it still recorded as
 * running ends with it now and says so, so the apps stop showing it Running; what waited for a run of this project to
 * end goes in a job after it commits.
 */
export async function orderEnded(c: Ctx, projectRef: ProjectRef, workstreamId: string): Promise<void> {
  const tx = c.tx;
  const running = await tx<{ data: AutomationRun }[]>`select data from automation_runs where workstream_id = ${workstreamId} and state = 'running'`;
  for (const { data } of running) {
    const run = await settle(c, storedRun(data));
    if (run.state === "running") continue;
    const a = await row(tx, run.automationId);
    if (a) await runEvent(c, a, run, `${run.state} with ${workstreamId}`);
  }
  const [waits] = await tx<{ any: boolean }[]>`
    select exists (select 1 from automation_runs r join automations a on a.team_id = r.team_id and a.automation_id = r.automation_id
      where a.machine_id = ${projectRef.machineId} and a.project_id = ${projectRef.projectId} and r.state = 'queued')
    or exists (select 1 from automations where machine_id = ${projectRef.machineId} and project_id = ${projectRef.projectId}
      and next_run_ms is null and paused = 0 and data -> 'schedule' ->> 'at' is not null and data ->> 'doneAt' is null) as any`;
  if (waits?.any) await addJob(tx, SETTLE, { projectRef });
}
