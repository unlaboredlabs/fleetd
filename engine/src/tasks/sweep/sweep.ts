// The safety-net sweep (the hub's hub/sweep, and its tasks' checks in hub/tasks/index.ts `sweep` and `unreachable`
// with their pure parts in hub/tasks/sweep.ts): every 5 min, deterministic, no LLM.
// - Streams: a running thread whose stream nobody follows is followed again (the watchdog's `resubscribe`).
// - Sessions nobody owns: a session running on a linked machine that no task, lead, memory refresh, memory import
//   or approval check owns is reported once it has been so for ORPHAN_MS (`thread.orphaned`, loud).
// - Orphaned tasks: a running task on a linked machine that has caught up, whose thread has said nothing for ORPHAN_MS
//   (counted from its start when it said nothing yet) and no longer runs there. Its run's end is applied now, the logged
//   one or one made from the thread's row, or, when the node has no session for it (on fleetd's computers: none written),
//   it fails for its lead to decide on.
// - Unreachable tasks: a running task whose machine has been offline for 30 min gets one quiet line to its lead per
//   offline spell; it keeps its slot and goes on when the machine is back.
//
// What the hub keeps in memory, and where it is here:
// - A timer every 5 min, one sweep at a time. Here the job `SWEEP`, a chain per team (./every.ts) while the team has
//   a machine, keyed so two of a team's never run at once. It holds no transaction while a machine or another
//   instance answers, walks the running threads and then the running tasks in pages, and works each item in a short
//   transaction of its own: one that fails is logged and passed over.
// - `unowned`, the sessions seen unowned and since when, and whether they were reported: rows of `task_unowned`.
// - `unreachableTold`, the tasks told in the machine's current offline spell: rows of `task_unreachable`.
// - Its one lock around an orphan's end. Here the item's transaction takes the follower's turn, then the task's row
//   (re-read: still running in that thread), as every change of a task takes them (../follow.ts). An event of the
//   thread the follower hasn't acted on yet leaves the task to the follower, as the hub catches up first.
// - `starting` and `continuing`: the start's lease `start:<task>`, and the task's `continued_run` within the
//   follower's two minutes.
//
// Left to their own areas, each with a job of its own: the hub's other registered checks (work claims, wakes, spent
// codes, the vault, an order's variables, GitHub tokens) and the machine breaker's quiet close (`tasks.breaker`).
import type { HubEvent, Task, ThreadRef } from "fleetd/contracts";
import { UNREACHABLE_MS } from "fleetd/hub/tasks/recovery";
import { taskUnreachableLines } from "fleetd/hub/tasks/render";
import { END_EVENTS, ORPHAN_MS, RUN_EVENTS, renderSummary, syntheticEnd } from "fleetd/hub/tasks/sweep";
import { isoMs, parseMs } from "fleetd/hub/store/time";
import type { Clock } from "fleetd/shared/clock";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { append, failure, type Job, numberOf, outsideJob, type Service, type Tx } from "../../area.ts";
import { wakeLead } from "../../leads/lead_wakes.ts";
import { holders } from "../../link/rows.ts";
import { followUp, followUpPage } from "../../orders/follow_up.ts";
import { computerSessions } from "../../plugs.ts";
import * as store from "../executor/store.ts";
import { follower } from "../follow.ts";
import { prune } from "../kept.ts";
import { locked, retryDue } from "../tasks.ts";
import { progressOf } from "../watchdog/watchdog.ts";
import * as every from "./every.ts";

export const SWEEP = "tasks.sweep";
/** How often the team is swept (the hub's SWEEP_EVERY_MS). */
const EVERY_SECONDS = 300;
/** How long a continued task's new run may take to show up (the follower's CONTINUED_RUN_WAIT_MS). */
const CONTINUED_MS = 2 * 60_000;
/** Threads, or tasks, a run looks at; a full page adds the next run at once. */
const PAGE = 100;
/** Marks of spells that ended a run clears, at most. */
const CLEAR = 500;

type Run = { readonly team: string; readonly clock: Clock; readonly service: Service };

// ── Running threads: streams, and sessions nobody owns ─────────────────────────────────────────────────────────────

type Session = { machineId: string; threadId: string; projectId: string; title: string; owned: boolean };

/**
 * A page of the team's running sessions, on any machine, after `after` (`[machine, thread]` as JSON), each with whether
 * something owns it. A task owns its thread on that machine (its project's, or the one it runs on) and the threads it
 * ran in before (`task_threads`, the hub's `TaskRecords.byThread`).
 */
async function sessionsPage(tx: Tx, after: string | undefined): Promise<Session[]> {
  const [fromMachine, fromThread] = after === undefined ? ["", ""] : (JSON.parse(after) as [string, string]);
  const rows = await tx<{ machine_id: string; thread_id: string; project_id: string; title: string | null; owned: boolean }[]>`
    select t.machine_id, t.thread_id, t.project_id, t.data ->> 'title' as title,
      (exists (select 1 from tasks k where k.thread_id = t.thread_id
          and (k.machine_id = t.machine_id or k.data -> 'threadRef' ->> 'machineId' = t.machine_id))
        or exists (select 1 from task_threads p where p.machine_id = t.machine_id and p.thread_id = t.thread_id)
        or exists (select 1 from leads l where coalesce(l.thread_machine, l.machine_id) = t.machine_id and l.thread_id = t.thread_id)
        or exists (select 1 from memory_refreshes r where r.machine_id = t.machine_id and r.thread_id = t.thread_id)
        or exists (select 1 from memory_tidies y where y.host_machine = t.machine_id and y.thread_id = t.thread_id)
        or exists (select 1 from memory_imports i where i.machine_id = t.machine_id and i.thread_id = t.thread_id)
        or exists (select 1 from approval_checks a where a.machine_id = t.machine_id and a.thread_id = t.thread_id)
        or exists (select 1 from automation_runs w join automations a on a.team_id = w.team_id and a.automation_id = w.automation_id
          where a.machine_id = t.machine_id and w.thread_id = t.thread_id)) as owned
    from threads t
    where t.data ->> 'status' in ('running', 'waiting') and t.data ->> 'status' = 'running'
      and coalesce((t.data ->> 'stale')::boolean, false) = false and (t.machine_id, t.thread_id) > (${fromMachine}, ${fromThread})
    order by t.machine_id, t.thread_id limit ${PAGE}`;
  return rows.map((row) => ({ machineId: row.machine_id, threadId: row.thread_id, projectId: row.project_id, title: row.title ?? row.thread_id, owned: row.owned }));
}

/** Follows again each running thread of a linked machine that nobody follows; how many it asked to follow. */
async function streams(run: Run, at: NonNullable<Awaited<ReturnType<typeof holders>> extends Map<string, infer V> ? V : never>, machineId: string, threads: readonly Session[]): Promise<number> {
  const { team, service } = run;
  const seen = await progressOf(service, team, at, machineId, threads.map((t) => t.threadId));
  return (seen ?? []).filter((s) => s.idleMs === undefined).length;
}

/** One session's look: unowned on a linked machine for ORPHAN_MS, it is reported once; owned, or its link down, its mark goes. */
async function unowned(tx: Tx, clock: Clock, s: Session, live: boolean): Promise<void> {
  if (!live || s.owned) {
    await tx`delete from task_unowned where machine_id = ${s.machineId} and thread_id = ${s.threadId}`;
    return;
  }
  const now = clock.now();
  await tx`insert into task_unowned (machine_id, thread_id, since_ms) values (${s.machineId}, ${s.threadId}, ${now}) on conflict do nothing`;
  const [due] = await tx<{ since_ms: string }[]>`
    update task_unowned set reported = true
    where machine_id = ${s.machineId} and thread_id = ${s.threadId} and not reported and since_ms <= ${now - ORPHAN_MS}
    returning since_ms`;
  if (!due) return;
  console.warn(`sweep: a session nobody owns (${s.machineId}/${s.threadId})`);
  await append(tx, clock, {
    at: isoMs(now),
    type: "thread.orphaned",
    machineId: s.machineId,
    projectId: s.projectId,
    threadId: s.threadId,
    summary: renderSummary(`${s.machineId} runs "${s.title}", a session no agent or lead of this workspace owns`),
    data: { title: s.title, since: isoMs(Number(due.since_ms)) },
    attention: "loud",
  });
}

/** One page of running sessions: their streams, then each unowned/marked one's look. */
async function sessions(run: Run, page: readonly Session[]): Promise<void> {
  if (page.length === 0) return;
  const { team, clock, service } = run;
  const byMachine = new Map<string, Session[]>();
  for (const s of page) byMachine.set(s.machineId, [...(byMachine.get(s.machineId) ?? []), s]);
  const machineIds = [...byMachine.keys()];
  const { holderMap, liveSet, trackedUnowned } = await service.db.transaction(team, async (tx) => {
    const [holderMap, liveSet, marks] = await Promise.all([
      holders(tx, machineIds),
      store.liveMachines(tx, machineIds),
      tx<{ machine_id: string; thread_id: string }[]>`select machine_id, thread_id from task_unowned`,
    ]);
    return { holderMap, liveSet, trackedUnowned: new Set(marks.map((m) => `${m.machine_id}\u0000${m.thread_id}`)) };
  });
  let opened = 0;
  const toClear: Session[] = [];
  for (const [machineId, threads] of byMachine) {
    try {
      const at = holderMap.get(machineId);
      if (at) opened += await streams(run, at, machineId, threads);
      const live = liveSet.has(machineId);
      for (const s of threads) {
        if (!live || s.owned) {
          if (trackedUnowned.has(`${s.machineId}\u0000${s.threadId}`)) toClear.push(s);
          continue;
        }
        try {
          await service.db.transaction(team, (tx) => unowned(tx, clock, s, live));
        } catch (error) {
          console.warn(`sweep: session ${machineId}/${s.threadId} not looked at: ${failure(error)}`);
        }
      }
    } catch (error) {
      console.warn(`sweep: ${machineId}'s sessions not looked at: ${failure(error)}`);
    }
  }
  if (toClear.length > 0) {
    const pairs = toClear.map((s) => ({ m: s.machineId, t: s.threadId }));
    try {
      await service.db.transaction(team, (tx) => tx`
        delete from task_unowned u
        using jsonb_to_recordset(${pairs}::jsonb) as k(m text, t text)
        where u.machine_id = k.m and u.thread_id = k.t`);
    } catch (error) {
      console.warn(`sweep: owned sessions not cleared from task_unowned: ${failure(error)}`);
    }
  }
  if (opened > 0) console.info(`sweep: re-opened ${opened} thread streams`);
}

// ── Running tasks: orphans, and tasks whose machine is unreachable ─────────────────────────────────────────────────

/** The first end the log has of the thread's run `run`. */
async function endEvent(tx: Tx, thread: ThreadRef, run: string | undefined): Promise<HubEvent | undefined> {
  if (run === undefined) return undefined;
  const [row] = await tx<{ seq: string; data: Omit<HubEvent, "seq"> }[]>`
    select seq, data from events
    where machine_id = ${thread.machineId} and thread_id = ${thread.threadId}
      and type = any (string_to_array(${END_EVENTS.join(",")}, ',')) and data #>> '{data,runId}' = ${run}
    order by seq limit 1`;
  return row && ({ ...row.data, seq: Math.max(Number(row.seq), 1) } as HubEvent);
}

const sameThread = (a: ThreadRef | undefined, b: ThreadRef) => a !== undefined && a.machineId === b.machineId && a.threadId === b.threadId;

/** One running task's look for an orphan, in its own transaction: its run's end applied, or the task failed. */
async function orphan(tx: Tx, clock: Clock, task: Task, service: Service): Promise<void> {
  const thread = task.threadRef;
  // Unreachable is not dead: it waits for its node. Nor is one whose node hasn't caught up yet: what it runs is still
  // to be heard.
  if (!thread || (await store.liveSince(tx, thread.machineId))?.caughtUp === undefined) return;
  const n = numberOf("T", task.taskId) ?? 0;
  const now = clock.now();
  // One whose start is with the node, or whose continue hasn't shown up yet, is recorded once it does.
  const [held] = await tx<{ starting: boolean; continuing: boolean }[]>`
    select exists (select 1 from leases where name = ${`start:${task.taskId}`} and expires_at > now()) as starting,
      coalesce((select continued_run is not null and continued_ms > ${now - CONTINUED_MS} from tasks where n = ${n}), false) as continuing`;
  if (held?.starting || held?.continuing) return;
  const row = await store.thread(tx, thread);
  const known = row && !row.thread.stale ? row : undefined;
  if (known && (known.thread.status === "running" || known.thread.status === "waiting" || known.thread.status === "idle")) return;
  // Its thread's last word, or its own start: a session just launched has said nothing yet.
  const [last] = await tx<{ at: string | null }[]>`
    select greatest(
      (select max(created_ms) from events where machine_id = ${thread.machineId} and thread_id = ${thread.threadId}),
      (select max(created_ms) from events where machine_id = ${task.projectRef.machineId} and thread_id = ${thread.threadId} and type = 'task.started')
    ) as at`;
  if (last?.at != null && now - Number(last.at) < ORPHAN_MS) return;
  // On fleetd's computers a start is written before it is answered, and whichever instance holds the team goes on from
  // there: a session that is written isn't lost, however late its records run.
  if (!known && thread.machineId === RUNNER_ID && (await tx`select 1 from ${computerSessions(tx)} s where session_id = ${thread.threadId}`).length > 0) return;
  // The follower's turn, then the task's row: the order every change of a task takes them.
  const f = follower(clock, service);
  const cursor = await f.turn(tx);
  // What the thread said that the follower hasn't acted on yet (the run events, past its cursor) is the follower's: it
  // isn't an orphan.
  const [unread] = await tx`select 1 from events where seq > ${cursor} and machine_id = ${thread.machineId} and thread_id = ${thread.threadId}
    and type = any (string_to_array(${RUN_EVENTS.join(",")}, ',')) limit 1`;
  if (unread) return;
  const current = await locked(tx, n);
  if (!current || current.state !== "running" || !sameThread(current.threadRef, thread)) return;
  if (known) {
    const event = (await endEvent(tx, thread, known.lastRunId)) ?? syntheticEnd(current, thread, known, now);
    console.warn(`sweep: a running task's end was never applied; applying it now (${current.taskId}, ${event.type})`);
    await f.apply(tx, event);
  } else {
    const machine = thread.machineId;
    console.warn(`sweep: a running task's node has no session for it (${current.taskId} on ${machine})`);
    await f.fail(
      tx,
      current,
      `[session_lost] the node on ${machine} has no session for this agent any more`,
      "its node no longer has its session, so it can't be resumed in it",
    );
  }
}

/** One running task's look for its machine offline UNREACHABLE_MS or more: its lead is told once per offline spell. */
async function unreachable(tx: Tx, clock: Clock, task: Task): Promise<void> {
  const machine = task.projectRef.machineId;
  const [m] = await tx<{ since: string | null }[]>`select data ->> 'lastSeenAt' as since from machines where machine_id = ${machine} and data ->> 'status' = 'offline'`;
  const at = m?.since == null ? undefined : parseMs(m.since);
  if (m?.since == null || at === undefined) return;
  const away = clock.now() - at;
  if (away < UNREACHABLE_MS) return;
  const told = await tx`
    insert into task_unreachable (task_n, machine_id, since) values (${numberOf("T", task.taskId) ?? 0}, ${machine}, ${m.since})
    on conflict do nothing returning 1`;
  if (told.length === 0) return;
  await wakeLead(tx, clock, task.projectRef, { kind: "line", line: "recovery", text: taskUnreachableLines(task, Math.trunc(away / 60_000)) });
}

/** One page of the team's running tasks after task number `after`. */
async function tasksPage(tx: Tx, after: string | undefined): Promise<Task[]> {
  const rows = await tx<{ data: Task }[]>`select data from tasks where state = 'running' and n > ${Number(after ?? 0)} order by n limit ${PAGE}`;
  return rows.map((row) => row.data);
}

async function tasks(run: Run, page: readonly Task[]): Promise<void> {
  if (page.length === 0) return;
  const { team, clock, service } = run;
  const now = clock.now();
  // Batched read precheck in one transaction so healthy running tasks never open 2N per-task transactions.
  const projectMachines = [...new Set(page.map((t) => t.projectRef.machineId))];
  const threadMachines = [...new Set(page.flatMap((t) => (t.threadRef ? [t.threadRef.machineId] : [])))];
  const taskNumbers = page.map((t) => numberOf("T", t.taskId) ?? 0);
  const startLeaseNames = page.map((t) => `start:${t.taskId}`);
  const threadKeys = page.flatMap((t) => (t.threadRef ? [{ m: t.threadRef.machineId, t: t.threadRef.threadId }] : []));
  const { offlineSince, toldUnreachable, caughtUp, activeStarts, continuingSet, threadState } = await service.db.transaction(team, async (tx) => {
    const [offlineRows, toldRows, caughtUp, leaseRows, contRows, threadRows] = await Promise.all([
      tx<{ machine_id: string; since: string | null }[]>`
        select machine_id, data ->> 'lastSeenAt' as since from machines
        where machine_id = any(${tx.array(projectMachines, "text")}) and data ->> 'status' = 'offline'`,
      tx<{ task_n: string; machine_id: string; since: string }[]>`
        select task_n, machine_id, since from task_unreachable where task_n = any(${tx.array(taskNumbers, "int4")})`,
      store.caughtUpMachines(tx, threadMachines),
      tx<{ name: string }[]>`select name from leases where name = any(${tx.array(startLeaseNames, "text")}) and expires_at > now()`,
      tx<{ n: string }[]>`select n from tasks where n = any(${tx.array(taskNumbers, "int4")}) and continued_run is not null and continued_ms > ${now - CONTINUED_MS}`,
      threadKeys.length > 0
        ? tx<{ machine_id: string; thread_id: string; status: string | null; stale: boolean }[]>`
            select t.machine_id, t.thread_id, t.data ->> 'status' as status, coalesce((t.data ->> 'stale')::boolean, false) as stale
            from threads t join jsonb_to_recordset(${threadKeys}::jsonb) as k(m text, t text) on t.machine_id = k.m and t.thread_id = k.t`
        : Promise.resolve([] as { machine_id: string; thread_id: string; status: string | null; stale: boolean }[]),
    ]);
    return {
      offlineSince: new Map(offlineRows.map((r) => [r.machine_id, r.since])),
      toldUnreachable: new Set(toldRows.map((r) => `${r.task_n}\u0000${r.machine_id}\u0000${r.since}`)),
      caughtUp,
      activeStarts: new Set(leaseRows.map((r) => r.name)),
      continuingSet: new Set(contRows.map((r) => Number(r.n))),
      threadState: new Map(threadRows.map((r) => [`${r.machine_id}\u0000${r.thread_id}`, { status: r.status, stale: r.stale }])),
    };
  });
  for (const task of page) {
    const n = numberOf("T", task.taskId) ?? 0;
    const since = offlineSince.get(task.projectRef.machineId);
    const at = since == null ? undefined : parseMs(since);
    const checkUnreachable = since != null && at !== undefined && now - at >= UNREACHABLE_MS && !toldUnreachable.has(`${n}\u0000${task.projectRef.machineId}\u0000${since}`);
    const thread = task.threadRef;
    const tInfo = thread ? threadState.get(`${thread.machineId}\u0000${thread.threadId}`) : undefined;
    const threadHealthy = tInfo !== undefined && !tInfo.stale && (tInfo.status === "running" || tInfo.status === "waiting" || tInfo.status === "idle");
    const checkOrphan = thread !== undefined && caughtUp.has(thread.machineId) && !activeStarts.has(`start:${task.taskId}`) && !continuingSet.has(n) && !threadHealthy;
    if (checkUnreachable) {
      try {
        await service.db.transaction(team, (tx) => unreachable(tx, clock, task));
      } catch (error) {
        console.warn(`sweep: ${task.taskId} not looked at (unreachable): ${failure(error)}`);
      }
    }
    if (checkOrphan) {
      try {
        await service.db.transaction(team, (tx) => orphan(tx, clock, task, service));
      } catch (error) {
        console.warn(`sweep: ${task.taskId} not looked at (orphan): ${failure(error)}`);
      }
    }
  }
}

// ── The job ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The marks of spells that ended: sessions no longer running unowned, machines back from the spell a task was told of. */
async function clear(tx: Tx): Promise<void> {
  await tx`delete from task_unowned where (machine_id, thread_id) in (
    select u.machine_id, u.thread_id from task_unowned u
    where not exists (select 1 from threads t where t.machine_id = u.machine_id and t.thread_id = u.thread_id
      and t.data ->> 'status' = 'running' and coalesce((t.data ->> 'stale')::boolean, false) = false)
    limit ${CLEAR})`;
  await tx`delete from task_unreachable where (task_n, machine_id, since) in (
    select u.task_n, u.machine_id, u.since from task_unreachable u
    where not exists (select 1 from machines m where m.machine_id = u.machine_id
      and m.data ->> 'status' = 'offline' and m.data ->> 'lastSeenAt' = u.since)
    limit ${CLEAR})`;
}

/** `SWEEP`: a page of running sessions, then of running tasks, then the chain's next run. */
export const sweepJob = outsideJob(
  async (run, job: Job) => {
    const { team, service } = run;
    const step = job.data as every.Step & { plansAfter?: string };
    const part = step.part ?? "sessions";
    const page = await service.db.transaction(team, async (tx) => {
      if (!(await every.holds(tx, SWEEP, job))) return undefined;
      if (part === "sessions" && step.after === undefined) {
        await clear(tx);
        await prune(tx, run.clock);
        // A slot freed meanwhile goes to the queue (the hub's sweep tries the queue first).
        await retryDue(tx);
      }
      if (part === "plans") return { plans: await followUpPage(tx, step.plansAfter, PAGE) };
      return part === "sessions" ? { sessions: await sessionsPage(tx, step.after) } : { tasks: await tasksPage(tx, step.after) };
    });
    if (!page) return;
    let next: (every.Step & { plansAfter?: string }) | undefined;
    if (page.sessions) {
      await sessions(run, page.sessions);
      const last = page.sessions.at(-1);
      next = page.sessions.length === PAGE && last ? { part: "sessions", after: JSON.stringify([last.machineId, last.threadId]) } : { part: "tasks" };
    } else if (page.tasks) {
      await tasks(run, page.tasks);
      const last = page.tasks.at(-1);
      next = page.tasks.length === PAGE && last ? { part: "tasks", after: String(numberOf("T", last.taskId) ?? 0) } : { part: "plans" };
    } else if (page.plans) {
      for (const ref of page.plans) {
        try {
          await service.db.transaction(team, (tx) => followUp(tx, run.clock, ref));
        } catch (error) {
          console.warn(`sweep: plan of ${ref.machineId}/${ref.projectId} not checked: ${failure(error)}`);
        }
      }
      const last = page.plans.at(-1);
      if (page.plans.length === PAGE && last) next = { part: "plans", plansAfter: JSON.stringify([last.machineId, last.projectId]) };
    }
    await service.db.transaction(team, async (tx) => {
      if (next) await every.next(tx, SWEEP, job, 0, next);
      else if (await every.hasMachine(tx)) await every.next(tx, SWEEP, job, EVERY_SECONDS, {});
      else await every.end(tx, SWEEP, job);
    });
  },
  { key: () => SWEEP },
);

export const SWEEP_LOOP: every.Loop = { kind: SWEEP, needed: every.hasMachine };
