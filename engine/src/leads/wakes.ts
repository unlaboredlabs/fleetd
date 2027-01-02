// Wakes (the hub's hub/wakes): a message sent to a thread at a time, every so often or on a
// cron, through the write queue so one for an offline machine waits for it.
//
// What the hub keeps in memory, and where it is here:
// - One scheduler that sleeps until the earliest wake is due. Here each active wake has one job, `leads.wake_due`,
//   due at its next run. The jobs loop gives it to one instance, and the firing locks the wake's row and fires only
//   when the job still names the run the row is at, so a wake fires once however many instances run, and a job
//   left from before a cancel finds nothing to do. Firing and the next run's job commit together.
// - The set of wakes held by a usage pause, waiting on a promise for the hold to clear. Here the job looks again
//   every HELD_RETRY_SECONDS and remembers in its data that it was held, so the firing says so.
// - A wake whose firing threw is retired so it can't spin the scheduler. Here the job is tried again when its lease
//   runs out, and retired after MAX_ATTEMPTS.
// - The sweep's count of overdue wakes: a job never sleeps past its due time, so there is nothing to sweep.
import { unknownThread } from "fleetd/hub/api/refusals";
import type { Workstream, Wake, WakeCancelInput, WakeCancelOutput, WakeListInput, WakeListOutput, WakeSetInput, WakeSetOutput, WakeTarget } from "fleetd/contracts";
import { nextRun, ScheduleError, validate } from "fleetd/hub/wakes/schedule";
import { isoMs, parseMs } from "fleetd/hub/store/time";
import type { Clock } from "fleetd/shared/clock";
import { ToolError } from "fleetd/shared/errors";
import { addJob, allows, append, type Call, type Job, type NewEvent, requireRole, type Run, type Tx } from "../area.ts";
import { turnRoute } from "./dispatch.ts";
import { bindSend, requireOrderAccount } from "./requester.ts";
import { getKey } from "../keys/index.ts";
import { type Ports, ports, type ThreadKey } from "./ports.ts";
import { unknownMachine } from "../projects/discover.ts";

/** A firing this much past its time follows the wake's catchUp: the service was down, or the job waited. */
export const LATE_AFTER_MS = 60_000;
export const WAKE_JOB = "leads.wake_due";
/** How often a wake held by a usage pause looks whether the hold cleared. */
export const HELD_RETRY_SECONDS = 30;
const MAX_ATTEMPTS = 3;
const WAKES_LISTED = 200;

/** What a wake's job carries: the run it fires, and since when a usage pause holds it. */
type WakeJob = { wakeId: string; at: number; held?: boolean };

const thread = (t: WakeTarget): ThreadKey => ({ machineId: t.machineId, threadId: t.threadId });

/** The wake with its fields in one order, so rows read the same. */
function encode(w: Wake): Wake {
  const o: Record<string, unknown> = { wakeId: w.wakeId, target: w.target, schedule: w.schedule, message: w.message, once: w.once, catchUp: w.catchUp };
  if (w.nextRunAt !== undefined) o.nextRunAt = w.nextRunAt;
  if (w.lastFiredAt !== undefined) o.lastFiredAt = w.lastFiredAt;
  o.createdBy = w.createdBy;
  o.state = w.state;
  return o as Wake;
}

/** `wk_` and 9 random bytes, URL-safe base64. */
const newId = () => `wk_${Buffer.from(crypto.getRandomValues(new Uint8Array(9))).toString("base64url")}`;

const notFound = (wakeId: string) => new ToolError("not_found", `No wake ${wakeId}.`, "Call wake_list to see wakes.");
const invalid = (message: string) =>
  new ToolError("invalid", `Invalid schedule: ${message}`, "Use at (ISO time, future), every (everySec >= 60) or a 5-field cron, with an IANA tz such as Europe/London.");

/** Adds the job that fires the wake's run at `at` (the clock's ms). */
async function schedule(tx: Tx, clock: Clock, wakeId: string, at: number, held?: boolean): Promise<void> {
  const data: WakeJob = { wakeId, at, ...(held ? { held } : {}) };
  await addJob(tx, WAKE_JOB, data, Math.max(0, (at - clock.now()) / 1000));
}

class EndedTask extends ToolError {}

/** A scheduled message to a task is a steer, including when a task took the thread since scheduling. */
async function checkTask(tx: Tx, seams: Ports, target: ThreadKey, key: string, stored: string | null, request?: string) {
  const found = await seams.directory.agentOf(tx, target);
  if (found?.agent.kind !== "task" && found?.agent.kind !== "lead") return;
  const caller = await getKey(tx, key);
  if (!caller || caller.revokedAt) throw new ToolError("forbidden", "The key that scheduled this wake is no longer active.");
  requireRole(caller, "operate", target.machineId);
  const personId = caller.kind === "human" ? caller.person?.personId : undefined;
  if (stored !== null && stored !== JSON.stringify([personId ?? null])) throw new ToolError("forbidden", "The requester of this wake changed.");
  if (found.agent.kind === "lead") {
    if (request) {
      await bindSend(tx, found.projectRef, target, request, { kind: "scheduled", personId: personId ?? null });
    }
    return;
  }
  const [row] = await tx<{ data: Workstream; ended: boolean }[]>`
    select w.data, t.state = 'cancelled' or t.cancelling is not null or w.state <> 'open' as ended
    from tasks t join workstreams w on t.workstream_id = 'W' || w.n
      and t.machine_id = w.machine_id and t.project_id = w.project_id
    where t.n = ${Number(found.agent.taskId.slice(1))} and t.machine_id = ${found.projectRef.machineId} and t.project_id = ${found.projectRef.projectId}`;
  if (!row) throw unknownThread(target);
  if (row.ended) throw new EndedTask("invalid", "This task was cancelled or its order has ended.");
  await requireOrderAccount(tx, row.data, personId ?? null, target);
}

export async function checkQueuedWake(tx: Tx, seams: Ports, target: ThreadKey, wakeId: string): Promise<void> {
  const [wake] = await tx<{ created_by: string; funding_requesters: string | null }[]>`select created_by, funding_requesters from wakes where wake_id = ${wakeId}`;
  if (!wake) throw notFound(wakeId);
  await checkTask(tx, seams, target, wake.created_by, wake.funding_requesters);
}

export async function wakeSet({ tx, caller, clock, service }: Call, input: WakeSetInput): Promise<WakeSetOutput> {
  requireRole(caller, "operate", input.target.machineId);
  const seams = ports(service);
  // A write that may wait in the queue needs a target the hub has seen, since the node can't vouch for it offline.
  if (!(await seams.machines.known(tx, input.target.machineId))) throw unknownMachine(input.target.machineId);
  if (!(await seams.machines.threadProject(tx, thread(input.target))) && !(await seams.machines.linked(tx, input.target.machineId))) throw unknownThread(input.target);
  // Idempotent per (createdBy, clientRequestId): a retry returns the wake the first call made.
  const again = async () => {
    const [row] = await tx<{ data: Wake }[]>`select data from wakes where created_by = ${caller.keyId} and client_request_id = ${input.clientRequestId}`;
    return row?.data;
  };
  const answer = (wakeId: string, nextRunAt: string): WakeSetOutput => ({
    wakeId,
    nextRunAt,
    next: `Call events_wait with types ["wake.fired"] to see it fire, or wake_cancel with wakeId ${wakeId}.`,
  });
  const existing = await again();
  if (existing) return answer(existing.wakeId, existing.nextRunAt ?? existing.lastFiredAt ?? "");
  const funding = JSON.stringify([caller.kind === "human" ? caller.person?.personId ?? null : null]);
  await checkTask(tx, seams, input.target, caller.keyId, funding);
  let next: number | undefined;
  try {
    validate(input.schedule);
    next = nextRun(input.schedule, clock.now());
  } catch (error) {
    if (error instanceof ScheduleError) throw invalid(error.message);
    throw error;
  }
  if (next === undefined) throw invalid(input.schedule.kind === "at" ? `${input.schedule.at} is in the past` : "this schedule never runs");
  const wake: Wake = {
    wakeId: newId(),
    target: input.target,
    schedule: input.schedule,
    message: input.message,
    once: input.once ?? true,
    catchUp: input.catchUp ?? "fire_once",
    nextRunAt: isoMs(next),
    createdBy: caller.keyId,
    state: "active",
  };
  const inserted = await tx`
    insert into wakes (wake_id, created_by, client_request_id, machine_id, thread_id, state, next_run_ms, data, funding_requesters)
    values (${wake.wakeId}, ${caller.keyId}, ${input.clientRequestId}, ${wake.target.machineId}, ${wake.target.threadId}, ${wake.state}, ${next}, ${encode(wake)}::jsonb, ${funding})
    on conflict (team_id, created_by, client_request_id) do nothing returning wake_id`;
  if (inserted.length === 0) {
    // The same request made at once on another instance won.
    const won = await again();
    if (won) return answer(won.wakeId, won.nextRunAt ?? won.lastFiredAt ?? "");
  }
  await schedule(tx, clock, wake.wakeId, next);
  return answer(wake.wakeId, isoMs(next));
}

/** Only what the asker sees: wake-ups are of the bots of whoever lists them. */
export async function wakeList({ tx, caller }: Call, input: WakeListInput): Promise<WakeListOutput> {
  if (input.machineId !== undefined) requireRole(caller, "read", input.machineId);
  const clauses: string[] = [];
  const args: unknown[] = [];
  if (input.machineId !== undefined) {
    args.push(input.machineId);
    clauses.push(`machine_id = $${args.length}`);
  }
  if (input.threadId !== undefined) {
    args.push(input.threadId);
    clauses.push(`thread_id = $${args.length}`);
  }
  if (input.state !== undefined) {
    args.push(input.state);
    clauses.push(`state = $${args.length}`);
  }
  const where = clauses.length > 0 ? `where ${clauses.join(" and ")}` : "";
  const rows = await tx.unsafe<{ data: Wake }[]>(`select data from wakes ${where} order by n nulls first, wake_id`, args);
  const all: Wake[] = [];
  for (const { data } of rows) {
    if (allows(caller, "read", data.target.machineId)) all.push(data);
  }
  if (all.length <= WAKES_LISTED) return { wakes: all };
  return { wakes: all.slice(0, WAKES_LISTED), next: "Narrow the list with machineId, threadId or state.", truncated: true };
}

export async function wakeCancel({ tx, caller }: Call, input: WakeCancelInput): Promise<WakeCancelOutput> {
  const [row] = await tx<{ data: Wake }[]>`select data from wakes where wake_id = ${input.wakeId} for update`;
  const wake = row?.data;
  if (!wake || !allows(caller, "read", wake.target.machineId)) throw notFound(input.wakeId);
  requireRole(caller, "operate", wake.target.machineId);
  // A no-op for a wake that is already done or cancelled. Its job, if one is due, finds it so and ends.
  if (wake.state === "active") {
    const cancelled: Wake = { ...wake, state: "cancelled" };
    delete cancelled.nextRunAt;
    await tx`update wakes set state = 'cancelled', next_run_ms = null, data = ${encode(cancelled)}::jsonb where wake_id = ${input.wakeId} and state = 'active'`;
  }
  return { ok: true };
}

/** The job: fires (or, late with catchUp "skip", passes over) the wake's due run and schedules its next. */
export async function wakeDue(run: Run, job: Job): Promise<void> {
  const { tx, clock } = run;
  const data = job.data as WakeJob;
  const [row] = await tx<{ data: Wake; fired: string; next_run_ms: string | null; funding_requesters: string | null }[]>`
    select data, fired, next_run_ms, funding_requesters from wakes where wake_id = ${data.wakeId} and state = 'active' for update`;
  // Cancelled, done, or moved on to another run whose own job fires it.
  if (!row || row.next_run_ms === null || Number(row.next_run_ms) !== data.at) return;
  // Due by the database's time but not yet by the service's clock: wait for the rest.
  if (data.at > clock.now()) return await schedule(tx, clock, data.wakeId, data.at, data.held);
  if (job.attempts > MAX_ATTEMPTS) {
    // Retiring it keeps one broken row from being tried for ever.
    console.error(`wake ${data.wakeId} firing failed ${MAX_ATTEMPTS} times; wake retired`);
    await tx`update wakes set state = 'done', next_run_ms = null where wake_id = ${data.wakeId}`;
    return;
  }
  const wake = row.data;
  const seams = ports(run.service);
  if (await heldForWake(tx, seams, clock, wake)) {
    // It stays due, and fires once the hold clears, as it stands then.
    await addJob(tx, WAKE_JOB, { ...data, held: true } satisfies WakeJob, HELD_RETRY_SECONDS);
    return;
  }
  await fire(run, seams, wake, Number(row.fired), data.held === true, row.funding_requesters);
}

async function heldForWake(tx: Tx, seams: Ports, clock: Clock, wake: Wake): Promise<boolean> {
  const target = thread(wake.target);
  if (await seams.turns.usageHold(tx, clock, target) === undefined) return false;
  const found = await seams.directory.agentOf(tx, target);
  if (found?.agent.kind !== "lead") return true;
  const caller = await getKey(tx, wake.createdBy);
  const person = caller?.kind === "human" ? caller.person?.personId : undefined;
  return !(await turnRoute(tx, target, found.projectRef, person, clock)).moved;
}

async function fire(run: Run, seams: Ports, wake: Wake, fired: number, afterHold: boolean, funding: string | null): Promise<void> {
  const { tx, clock } = run;
  const now = clock.now();
  const scheduledAt = wake.nextRunAt;
  if (scheduledAt === undefined) throw new Error("active wake without nextRunAt");
  const scheduled = parseMs(scheduledAt);
  if (scheduled === undefined) throw new Error("bad nextRunAt");
  const lateMs = now - scheduled;
  const late = !afterHold && lateMs >= LATE_AFTER_MS;
  const lateMin = Math.round(lateMs / 60_000);
  let next = wake.once ? undefined : nextRun(wake.schedule, now, scheduled);
  const moved: Wake = { ...wake, state: next === undefined ? "done" : "active" };
  if (next === undefined) delete moved.nextRunAt;
  else moved.nextRunAt = isoMs(next);
  const nextNote = () => next === undefined ? "" : `; next at ${isoMs(next)}`;
  const event = (type: NewEvent["type"], summary: string, data: Record<string, unknown>): NewEvent => ({
    at: isoMs(now),
    type,
    machineId: wake.target.machineId,
    threadId: wake.target.threadId,
    summary,
    data,
  });
  const advance = async (w: Wake, n: number) => {
    await tx`update wakes set state = ${w.state}, next_run_ms = ${next ?? null}, fired = ${n}, data = ${encode(w)}::jsonb where wake_id = ${w.wakeId} and state = 'active'`;
    if (next !== undefined) await schedule(tx, clock, w.wakeId, next);
  };
  if (late && wake.catchUp === "skip") {
    await advance(moved, fired);
    await append(
      tx,
      clock,
      event("wake.missed", `Wake ${wake.wakeId} for thread ${wake.target.threadId} missed its ${scheduledAt} run by ${lateMin} min and was skipped${nextNote()}`, {
        wakeId: wake.wakeId,
        scheduledAt,
        lateMin,
      }),
    );
    return;
  }
  const n = fired + 1;
  const message = afterHold ? `(held ${lateMin} min by a usage pause) ${wake.message}` : late ? `(late by ${lateMin} min) ${wake.message}` : wake.message;
  // The id is stable per firing, so a firing retried after a crash reaches the thread once.
  let result: { ok: true; sent: Awaited<ReturnType<Ports["turns"]["send"]>> } | { ok: false; error: unknown };
  try {
    const request = `wake:${wake.wakeId}:${n}`;
    await checkTask(tx, seams, wake.target, wake.createdBy, funding, request);
    result = { ok: true, sent: await seams.turns.send(run, thread(wake.target), message, request, wake.wakeId) };
  } catch (error) {
    if (error instanceof EndedTask) {
      next = undefined;
      moved.state = "cancelled";
      delete moved.nextRunAt;
    }
    result = { ok: false, error };
  }
  await advance({ ...moved, lastFiredAt: isoMs(now) }, n);
  const outcome = !result.ok
    ? `could not be delivered: ${(result.error as Error).message ?? result.error}`
    : result.sent.queued
      ? `queued until ${result.sent.queuedUntil ?? ""} (machine offline)`
      : "delivered";
  const data: Record<string, unknown> = { wakeId: wake.wakeId, n, scheduledAt };
  if (late) {
    data.late = true;
    data.lateMin = lateMin;
  } else if (afterHold) data.heldMin = lateMin;
  if (!result.ok) {
    data.delivered = false;
    data.error = (result.error as { tag?: string }).tag ?? "NodeRequestFailed";
  } else {
    data.queued = result.sent.queued;
    if (result.sent.queuedUntil !== undefined) data.queuedUntil = result.sent.queuedUntil;
    if (result.sent.runId !== undefined) data.runId = result.sent.runId;
  }
  const how = late ? ` ${lateMin} min late` : afterHold ? ` after a ${lateMin} min usage hold` : "";
  await append(tx, clock, event("wake.fired", `Wake ${wake.wakeId} fired${how} for thread ${wake.target.threadId}: ${outcome}${nextNote()}`, data));
}
