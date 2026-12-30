// The stall watchdog (the hub's hub/watchdog): a running thread with no frame on its stream for longer than its
// threshold is stalled. The service logs `thread.failed {reason: "stalled"}` for it, which the tasks' follower takes as
// the run's death (../follow.ts), and interrupts the run on its node, once. Deterministic, no LLM.
//
// What the hub keeps in memory, and where it is here:
// - The stream of each running thread and its last frame, in the hub's executor. Here the stream is followed by the
//   instance holding the machine's socket (../executor/views.ts), so it is that instance that says how long each
//   thread has been quiet: asked directly when it is this one, else over the peer path `/tasks/watchdog`. A thread it
//   doesn't follow yet is followed from then on, as the hub's watchdog follows a running thread with no stream.
//   A thread quiet since before that (another instance followed it until a deploy) is counted on from where that one
//   left it (../../link/rows.ts `welcome`), not anew; what it said between the two went unheard, so one due by then has
//   `HEARD_MS` here to be heard, and no more than that however often its machine's socket moves.
// - The run each thread stalled in, so nothing more happens to that run. Here a row of `task_stalls`, inserted in
//   the transaction that logs the stall, so two instances or a restart tell it once; the interrupt goes after that
//   transaction commits, off the look (a slow machine holds up no other thread), and until the node has taken it
//   each look asks again while that run is still running.
// - Beyond the hub: a lead's stall whose interrupt was taken, its run still running and quiet a whole limit after, is
//   told anew (its row replaced) and interrupted again: the lead's chat says so and it carries on (../../leads/follow.ts),
//   never "working" for good. A lead's run on fleetd's computers that no claude took is cleared this way too.
// - Beyond the hub: a thread whose start on fleetd's computers waits for a retry (its next try at `next_ms`) is never
//   stalled while it waits, and neither is one at its image step, whose image may be building for the first time (it
//   says so once, and each of the build's own steps has a deadline of its own). Its clock starts when
//   that wait or step ends, so neither uses up a recovery. Any other step of a start that goes quiet for a whole limit
//   (one that never returns, or a run its claude never takes) is stalled as any run is, in words that say its computer
//   was starting.
// - Beyond the hub: a thread whose computer on fleetd's computers runs but can't be reached (`unreached_ms`) isn't
//   looked at, as a disconnected machine's aren't: its agent may well work on there, and a second stall would fail its
//   task, whose stop ends that computer. Its clock starts again once its link opens.
// - A check every 30 s on a timer, one at a time under its own lock. Here the job `WATCHDOG`, a chain per team
//   (../sweep/every.ts) while the team has a machine, keyed so two of a team's never run at once. It holds no
//   transaction while a machine or another instance answers, and walks the running threads in pages; a machine whose
//   check fails is logged and passed over.
//
// The hub releases a stream it followed once its thread stops running; here the executor lets a follow idle out once
// its session has no active run (../executor/index.ts `followActive`), which is the same moment.
import type { ThreadRef } from "fleetd/contracts";
import { ExecutorError } from "fleetd/hub/executor/error";
import { isoMs, parseMs } from "fleetd/hub/store/time";
import { minutes, STALL_MS, stallWhy, thresholdMs } from "fleetd/hub/watchdog/rules";
import type { Clock } from "fleetd/shared/clock";
import { addJob, append, failure, type Job, outsideJob, perInstance, type Service, type Tx } from "../../area.ts";
import { promptCovered, reconcilePrompt } from "../../chat/prompts.ts";
import { holder, type Holder } from "../../link/rows.ts";
import { computerBoxes, computerStarts } from "../../plugs.ts";
import { executors, READ_TIMEOUT_MS } from "../executor/index.ts";
import type { OpenTool } from "../executor/views.ts";
import * as every from "../sweep/every.ts";
import { FOLLOW } from "../tasks.ts";

export const WATCHDOG = "tasks.watchdog";
/** The peer path the instance holding a machine's socket answers on. */
export const WATCH_PATH = "/tasks/watchdog";
export { STALL_MS };
/** How much longer than its limit a thread quiet since before this follow has, to be heard on it. */
export const HEARD_MS = 2 * 60_000;
/** How long a lead thread stuck waiting with no open approval card sits before its prompt is re-driven once. */
export const ORPHAN_PROMPT_RETRY_MS = 60_000;
/** Stall wording for a lead waiting on a tool prompt with no open approval card. */
export const waitingWhy = (idle: number) => `no progress for ${minutes(idle)} while waiting on a tool prompt, so fleetd interrupted it`;
/** The hub's check period: min(30 s, max(1 s, STALL_MS / 20)). */
const EVERY_SECONDS = Math.min(30, Math.max(1, Math.floor(STALL_MS / 20 / 1000)));
/** Running threads a run looks at; a full page adds the next run at once. */
const PAGE = 100;
/** Stalls of runs no longer running that a run clears, at most. */
const CLEAR = 500;

/** How a followed thread stands on the instance holding its machine: quiet for `idleMs`, followed there for
 * `followedMs` (an older build says none); absent, not followed yet. */
export type Seen = { threadId: string; idleMs?: number; followedMs?: number; tool?: OpenTool };

/**
 * On the instance holding the machine's socket: how long each thread has had no frame. A thread not followed here is
 * followed from now on, and says nothing yet. Undefined when the machine isn't live here.
 */
export function progressHere(service: Service, team: string, machineId: string, threads: readonly string[]): Seen[] | undefined {
  const ex = executors(service);
  if (!ex.liveHere(team, machineId)) return undefined;
  const now = service.clock.now();
  return threads.map((threadId) => {
    const r: ThreadRef = { machineId, threadId };
    const progress = ex.views.progress(team, r);
    if (!progress) {
      // A follow that fails is tried again at the next look.
      void ex.views.follow(team, r).catch(() => {});
      return { threadId };
    }
    return { threadId, idleMs: Math.max(0, now - progress.lastFrameMs), followedMs: now - progress.openedMs, ...(progress.tool ? { tool: progress.tool } : {}) };
  });
}

/** POST /tasks/watchdog, on the instance holding the machine's socket. */
export async function onWatch(request: Request, service: Service): Promise<Response> {
  const { team, machineId, threads } = (await request.json()) as { team: string; machineId: string; threads: string[] };
  return Response.json({ seen: progressHere(service, team, machineId, threads) ?? null });
}

/** How the threads stand on the instance holding the machine: asked directly when it is this one, else over the peer path. */
export async function progressOf(service: Service, team: string, at: Holder, machineId: string, threads: readonly string[]): Promise<Seen[] | undefined> {
  if (at.instanceId === service.instance.id) return progressHere(service, team, machineId, threads);
  const answer = await service.peer(at.address, WATCH_PATH, { team, machineId, threads });
  if (!answer?.ok) throw new Error(`the instance holding ${machineId}'s link didn't answer`);
  return ((await answer.json()) as { seen: Seen[] | null }).seen ?? undefined;
}

/**
 * A running thread as a look reads it (its run: the active one, else its latest), with its run's stall when one was
 * told. `starting`: its run hasn't begun yet. `start`: its start on fleetd's computers (via `computerStarts`), while
 * under way.
 */
type Running = {
  machineId: string;
  threadId: string;
  projectId: string;
  title: string;
  runId: string;
  stalled: boolean;
  interrupted: boolean;
  stalledAtMs?: number;
  lead: boolean;
  model?: string;
  starting: boolean;
  /** Set when a lead thread is stuck in `waiting` (or with `pending`) and has no open non-blocked approval card. */
  waitingPromptId?: string;
  /** Latest `answeredAt` ms of a settled approval card for `waitingPromptId`, giving the answer a fresh window. */
  answeredAtMs?: number;
  /** Its start on fleetd's computers, while it has one: its step, when that step began or is tried next, and whether it
   * waits in line at capacity, its next try not begun. */
  start?: { step: string; nextMs: number; inLine: boolean };
};

/**
 * A page of the team's running threads with a run, on any machine, after `after` (`[machine, thread]` as JSON), plus
 * any lead thread stuck in `waiting` (or holding `tracked.pending`) with no open non-blocked approval card. A thread
 * genuinely waiting on a person's open approval card, and any non-lead waiting thread, is left out: its node says
 * nothing while it waits, and a person may answer hours later. A thread whose start on fleetd's computers is under way
 * is listed with its step (`check` passes over a scheduled retry and the image step).
 */
async function runningPage(tx: Tx, after: string | undefined): Promise<Running[]> {
  const [fromMachine, fromThread] = after === undefined ? ["", ""] : (JSON.parse(after) as [string, string]);
  const rows = await tx<{ machine_id: string; thread_id: string; project_id: string; title: string | null; model: string | null; run_id: string; stalled: boolean; interrupted: boolean | null; at_ms: string | null; lead: boolean; starting: boolean | null; start_step: string | null; next_ms: string | null; in_line: boolean; waiting_prompt_id: string | null; answered_at: string | null }[]>`
    select t.machine_id, t.thread_id, t.project_id, t.data ->> 'title' as title, t.data ->> 'model' as model, coalesce(t.tracked ->> 'activeRunId', t.tracked ->> 'runId') as run_id,
      s.run_id is not null as stalled, s.interrupted, s.at_ms,
      exists (select 1 from leads l where coalesce(l.thread_machine, l.machine_id) = t.machine_id and l.thread_id = t.thread_id) as lead,
      (t.tracked ->> 'activeRunStarting')::boolean as starting, h.step as start_step, h.next_ms, h.capacity_ms is not null as in_line,
      case when t.data ->> 'status' = 'waiting' or t.tracked -> 'pending' is not null
        then coalesce(t.tracked #>> '{pending,requestId}', '') else null end as waiting_prompt_id,
      case when t.data ->> 'status' = 'waiting' or t.tracked -> 'pending' is not null
        then (
          select max(q.data ->> 'answeredAt') from requests q
          join leads l2 on coalesce(l2.thread_machine, l2.machine_id) = t.machine_id and l2.thread_id = t.thread_id
          where q.project_key in (l2.machine_id || '/' || l2.project_id, t.machine_id || '/' || t.project_id)
            and q.kind = 'approval' and q.state <> 'open'
            and q.data #>> '{permission,threadId}' = t.thread_id
            and q.data #>> '{permission,requestId}' = t.tracked #>> '{pending,requestId}'
        ) else null end as answered_at
    from threads t
      left join task_stalls s on s.machine_id = t.machine_id and s.thread_id = t.thread_id and s.run_id = coalesce(t.tracked ->> 'activeRunId', t.tracked ->> 'runId')
      left join ${computerStarts(tx)} h on h.session_id = t.thread_id
    where t.data ->> 'status' in ('running', 'waiting')
      and (
        (t.data ->> 'status' = 'running' and t.tracked -> 'pending' is null)
        or exists (
          select 1 from leads l
          where coalesce(l.thread_machine, l.machine_id) = t.machine_id and l.thread_id = t.thread_id
            and not exists (
              select 1 from requests q
              where q.project_key in (l.machine_id || '/' || l.project_id, t.machine_id || '/' || t.project_id)
                and q.kind = 'approval' and q.state = 'open'
                and q.data #>> '{permission,threadId}' = t.thread_id
                and q.data #>> '{permission,requestId}' = t.tracked #>> '{pending,requestId}'
                and coalesce(q.data #>> '{permission,checker,verdict}', '') <> 'block'
            )
        )
      )
      and coalesce((t.data ->> 'stale')::boolean, false) = false and coalesce(t.tracked ->> 'activeRunId', t.tracked ->> 'runId') is not null and (t.machine_id, t.thread_id) > (${fromMachine}, ${fromThread})
      and not exists (select 1 from ${computerBoxes(tx)} b where b.session_id = t.thread_id and b.unreached_ms is not null)
    order by t.machine_id, t.thread_id limit ${PAGE}`;
  return rows.map((row) => {
    const answeredAtMs = row.answered_at === null ? undefined : parseMs(row.answered_at);
    return {
      machineId: row.machine_id,
      threadId: row.thread_id,
      projectId: row.project_id,
      title: row.title ?? row.thread_id,
      runId: row.run_id,
      stalled: row.stalled,
      interrupted: row.interrupted ?? false,
      ...(row.at_ms === null ? {} : { stalledAtMs: Number(row.at_ms) }),
      lead: row.lead,
      ...(row.model === null ? {} : { model: row.model }),
      starting: row.starting === true,
      ...(row.waiting_prompt_id === null ? {} : { waitingPromptId: row.waiting_prompt_id }),
      ...(answeredAtMs === undefined ? {} : { answeredAtMs }),
      ...(row.start_step === null || row.next_ms === null ? {} : { start: { step: row.start_step, nextMs: Number(row.next_ms), inLine: row.in_line } }),
    };
  });
}

/**
 * Logs the run's stall, once: false when it was told already, or the run is no longer the thread's running (or
 * orphaned waiting) one. `again`: a lead's stall told before whose interrupt didn't end it (`check`) is told anew.
 */
async function stall(tx: Tx, clock: Clock, t: Running, idle: number, limit: number, inTool: boolean, again = false): Promise<boolean> {
  if (t.waitingPromptId !== undefined && (await promptCovered(tx, t, t.waitingPromptId))) return false;
  const now = clock.now();
  const [still] =
    t.waitingPromptId === undefined
      ? await tx`select 1 from threads where machine_id = ${t.machineId} and thread_id = ${t.threadId}
          and coalesce(tracked ->> 'activeRunId', tracked ->> 'runId') = ${t.runId} and data ->> 'status' = 'running' and tracked -> 'pending' is null`
      : await tx`select 1 from threads t where t.machine_id = ${t.machineId} and t.thread_id = ${t.threadId}
          and coalesce(t.tracked ->> 'activeRunId', t.tracked ->> 'runId') = ${t.runId}
          and (t.data ->> 'status' = 'waiting' or t.tracked -> 'pending' is not null)
          and coalesce(t.tracked #>> '{pending,requestId}', '') = ${t.waitingPromptId}
          and exists (
            select 1 from leads l
            where coalesce(l.thread_machine, l.machine_id) = t.machine_id and l.thread_id = t.thread_id
              and not exists (
                select 1 from requests q
                where q.project_key in (l.machine_id || '/' || l.project_id, t.machine_id || '/' || t.project_id)
                  and q.kind = 'approval' and q.state = 'open'
                  and q.data #>> '{permission,threadId}' = t.thread_id
                  and q.data #>> '{permission,requestId}' = t.tracked #>> '{pending,requestId}'
                  and coalesce(q.data #>> '{permission,checker,verdict}', '') <> 'block'
              )
              and not exists (
                select 1 from requests q
                where q.project_key in (l.machine_id || '/' || l.project_id, t.machine_id || '/' || t.project_id)
                  and q.kind = 'approval' and q.state <> 'open'
                  and q.data #>> '{permission,threadId}' = t.thread_id
                  and q.data #>> '{permission,requestId}' = t.tracked #>> '{pending,requestId}'
                  and q.data ->> 'answeredAt' > ${isoMs(now - limit)}
              )
          )`;
  if (!still) return false;
  if (again) await tx`delete from task_stalls where machine_id = ${t.machineId} and thread_id = ${t.threadId} and run_id = ${t.runId} and at_ms = ${t.stalledAtMs ?? -1}`;
  const told = await tx`insert into task_stalls (machine_id, thread_id, run_id, at_ms) values (${t.machineId}, ${t.threadId}, ${t.runId}, ${now})
    on conflict do nothing returning 1`;
  if (told.length === 0) return false;
  // A run whose start went quiet (a step that never returned, or a run its claude never took) says so; an orphaned
  // waiting lead says it waited on a tool prompt.
  const why =
    t.waitingPromptId !== undefined
      ? waitingWhy(idle)
      : t.starting
        ? `no progress for ${minutes(idle)} while its computer started, so fleetd stopped it`
        : stallWhy(idle, inTool);
  const data = {
    status: "failed",
    // Under way with no step open, it waited on its model: a stall the model's provider is behind (fleetd's tasks/recovery.ts).
    ...(inTool || t.starting || t.waitingPromptId !== undefined || t.model === undefined ? {} : { model: t.model }),
    runId: t.runId,
    reason: "stalled",
    inTool,
    idleSec: Math.round(idle / 1000),
    thresholdSec: Math.round(limit / 1000),
    error: { class: "stalled", message: why },
  };
  // Before the interrupt, so the task fails with this reason rather than as a plain interrupt.
  await append(tx, clock, {
    at: isoMs(now),
    type: "thread.failed",
    machineId: t.machineId,
    projectId: t.projectId,
    threadId: t.threadId,
    summary: `"${t.title}" on ${t.machineId} stalled: ${why}`,
    data,
  });
  await addJob(tx, FOLLOW, {});
  console.warn(`watchdog: a stalled run told machine_id=${t.machineId} thread_id=${t.threadId} idle_ms=${idle}`);
  return true;
}

/** Interrupts the stalled run on its node; once the node has taken it (or has no such session), it isn't asked again. */
async function interrupt(service: Service, team: string, t: Running): Promise<void> {
  try {
    await executors(service).call(team, t.machineId, "interrupt", { op: "interrupt", sessionId: t.threadId, runId: t.runId, reason: "watchdog" }, READ_TIMEOUT_MS);
  } catch (error) {
    if (!(error instanceof ExecutorError && error.kind === "thread_not_found")) {
      console.warn(`watchdog: interrupt of ${t.machineId}/${t.threadId} failed: ${failure(error)}`);
      return;
    }
  }
  const marked = await service.db.transaction(team, (tx) => tx`
    update task_stalls set interrupted = true where machine_id = ${t.machineId} and thread_id = ${t.threadId} and run_id = ${t.runId} returning 1`);
  if (marked.length === 0) console.warn(`watchdog: the stall of ${t.machineId}/${t.threadId} was gone before its interrupt was marked`);
}

/** The interrupts this instance has out, by team, machine, thread and run. */
const interrupting = perInstance(() => new Map<string, Promise<void>>());

/**
 * Sends the interrupt off the look, so a machine slow to answer holds up no other thread; one of a run at a time on
 * this instance. One that doesn't reach the node is sent again by a later look, while its run still runs.
 */
function interruptSoon(service: Service, team: string, t: Running): void {
  const out = interrupting(service);
  const key = `${team}\0${t.machineId}\0${t.threadId}\0${t.runId}`;
  if (out.has(key)) return;
  const sent = interrupt(service, team, t)
    .catch((error: unknown) => console.warn(`watchdog: interrupt of ${t.machineId}/${t.threadId} not marked: ${failure(error)}`))
    .finally(() => out.delete(key));
  out.set(key, sent);
}

/** Every interrupt this instance has out has ended (tests). */
export async function interruptsSettled(service: Service): Promise<void> {
  for (let out = interrupting(service); out.size > 0; ) await Promise.all([...out.values()]);
}

/** One machine's running threads looked at. */
async function check(run: { team: string; clock: Clock; service: Service }, machineId: string, threads: readonly Running[]): Promise<void> {
  const { team, clock, service } = run;
  const at = await service.db.transaction(team, (tx) => holder(tx, machineId));
  // Not linked: the hub's watchdog doesn't list a disconnected machine's threads.
  if (!at) return;
  const seen = await progressOf(service, team, at, machineId, threads.map((t) => t.threadId));
  if (!seen) return;
  const by = new Map(seen.map((s) => [s.threadId, s]));
  for (const t of threads) {
    const progress = by.get(t.threadId);
    // An orphaned waiting lead hasn't started its tool yet, so an open tool timeout never extends its limit.
    const inTool = t.waitingPromptId === undefined && progress?.tool !== undefined;
    const limit = t.waitingPromptId === undefined ? thresholdMs(STALL_MS, progress?.tool) : STALL_MS;
    // A lead's stall whose interrupt was taken and still runs a whole limit on, still quiet, is told anew: its turn
    // never ended (for example a hosted run no claude took), and its chat must not read "working" for good.
    const again = t.stalled && t.interrupted && t.lead && t.stalledAtMs !== undefined && clock.now() - t.stalledAtMs >= limit;
    if (t.stalled && !again) {
      if (!t.interrupted) interruptSoon(service, team, t);
      continue;
    }
    // Waiting in line at capacity (however late its next try begins), waiting for a scheduled retry, or at the image
    // step (an image's first build may be quiet for long): never
    // a stall. Its clock starts once that wait or step ends: a step's `next_ms` is when it began.
    const now = clock.now();
    const start = t.start;
    if (start && (start.inLine || start.step === "image" || start.nextMs > now)) continue;
    if (progress?.idleMs === undefined) continue;
    const startIdle = start ? Math.min(progress.idleMs, now - start.nextMs) : progress.idleMs;
    const idle =
      t.waitingPromptId !== undefined && t.answeredAtMs !== undefined
        ? Math.min(startIdle, Math.max(0, now - t.answeredAtMs))
        : startIdle;
    const retryAt = Math.min(ORPHAN_PROMPT_RETRY_MS, Math.floor(limit / 2));
    const followed = progress.followedMs ?? Infinity;
    if (t.waitingPromptId !== undefined && !t.stalled && idle >= retryAt && followed >= retryAt) {
      const holdSeconds = Math.max(60, Math.ceil((STALL_MS * 2) / 1000));
      const status = await service.db.transaction(team, (tx) =>
        reconcilePrompt(tx, { machineId: t.machineId, projectId: t.projectId, threadId: t.threadId }, t.runId, t.waitingPromptId as string, holdSeconds),
      );
      if (status === "covered") continue;
      if (status === "requeued") {
        console.warn(`watchdog: re-queued orphaned tool prompt machine_id=${t.machineId} thread_id=${t.threadId} idle_ms=${idle}`);
        continue;
      }
    }
    if (idle < limit || (followed < HEARD_MS && idle < limit + HEARD_MS)) continue;
    const told = await service.db.transaction(team, (tx) => stall(tx, clock, t, idle, limit, inTool, again));
    if (told) interruptSoon(service, team, t);
  }
}

/** `WATCHDOG`: one page of the team's running threads looked at, machine by machine, then the chain's next run. */
export const watchdogJob = outsideJob(
  async (run, job: Job) => {
    const { team, service } = run;
    const after = (job.data as every.Step).after;
    const page = await service.db.transaction(team, async (tx) => ((await every.holds(tx, WATCHDOG, job)) ? await runningPage(tx, after) : undefined));
    if (!page) return;
    const byMachine = new Map<string, Running[]>();
    for (const t of page) byMachine.set(t.machineId, [...(byMachine.get(t.machineId) ?? []), t]);
    for (const [machineId, threads] of byMachine) {
      try {
        await check(run, machineId, threads);
      } catch (error) {
        console.warn(`watchdog: ${machineId} not checked: ${failure(error)}`);
      }
    }
    const last = page.at(-1);
    await service.db.transaction(team, async (tx) => {
      // The stalls of runs no longer running, once per round.
      if (after === undefined) {
        await tx`delete from task_stalls where (machine_id, thread_id, run_id) in (
          select s.machine_id, s.thread_id, s.run_id from task_stalls s
          where not exists (select 1 from threads t where t.machine_id = s.machine_id and t.thread_id = s.thread_id
            and coalesce(t.tracked ->> 'activeRunId', t.tracked ->> 'runId') = s.run_id and t.data ->> 'status' in ('running', 'waiting'))
          limit ${CLEAR})`;
      }
      if (page.length === PAGE && last) await every.next(tx, WATCHDOG, job, 0, { after: JSON.stringify([last.machineId, last.threadId]) });
      else if (await every.hasMachine(tx)) await every.next(tx, WATCHDOG, job, EVERY_SECONDS, {});
      else await every.end(tx, WATCHDOG, job);
    });
  },
  { key: () => WATCHDOG },
);

export const WATCHDOG_LOOP: every.Loop = { kind: WATCHDOG, needed: every.hasMachine };
