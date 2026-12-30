// What an ended task leaves readable (the hub's hub/tasks/index.ts `keep` and hub/tasks/steps_kept.ts): its session's
// last steps, so its page's step log reads with its machine offline or its box and worktree gone, and for a writer
// the files it changed and its branch's commits, on its result. The rules (how many, how big, how long, git's argv
// and what its output says) are fleetd's own pure hub/tasks/kept_rules, imported.
//
// What the hub does in memory, and what does here:
// - The background read after a task's end. Here it is a job (`tasks.keep`, an outside job: it waits on the machine
//   with no transaction held), added by the end's own transaction (./tasks.ts `emit` and `keep`), so an instance that
//   dies while it reads leaves the job, which another runs. A task that ended again since (continued, then ended once
//   more) has its own job for that end. This one can still fill its own report.
// - Its order against the end's stop (the hub reads first and stops after). Here a stop of an ended agent that finds
//   its read not done hands itself to that read (./tasks.ts `handOver`), which adds it at its end: the box on fleetd's
//   computers isn't put to sleep under the read, and the stop waits no longer than the read's bounded steps.
// - The SQLite table. Here `task_steps`, one row per session, the team's rows apart.
// - agent_work's fallback (hub/agents/tools.ts): a session whose task has ended reads from its kept steps, paged as
//   the live ones are, before the machine is asked. Here `keptWork`, in ./reads/session.ts.
// - The tasks sweep's prune of rows older than KEPT_FOR_MS. Here the sweep's first page (./sweep/sweep.ts).
// - The read of a long last reply whole (the hub's `readWholeReplies` and `fill`), as its node's summary keeps only its
//   last 2000 units. Here it is this job's first read, when its end's result was made from a cut summary (`whole`),
//   committed before the rest: the result's tail cut in its middle, its whole for `agents` with its taskId, and its
//   lead's line while it is held for the wake, made again from the reply. A wake that already took a waiting
//   turn's tail gets its missing opening separately.
// - A writer's files and commits on its result before its end is said. Here they come seconds after, when the read
//   is in (an end here is a transaction, which can't wait on a machine), with an event of the service's own,
//   `task.kept`, so an app that read the task at its end reads it again.
import type { Task, TaskFile, TaskResult, ThreadRef, WorkStep } from "fleetd/contracts";
import { cursorOf, fitPage, stepOf, WORK_PAGE_MAX_BYTES } from "fleetd/hub/agents/paging";
import { parts as partsOf } from "fleetd/hub/chat/parts";
import { fullResultText, resultText, TAIL_MAX } from "fleetd/hub/tasks/render";
import { commitsArgv, commitsOf, filesArgv, filesOf, KEPT_FOR_MS, KEPT_STEPS, keptPage, keptSteps, pathBatches } from "fleetd/hub/tasks/kept_rules";
import type { Clock } from "fleetd/shared/clock";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { numberOf, outsideJob, type Service, type Tx } from "../area.ts";
import { show } from "../artifacts/attachments.ts";
import { cmdCheck } from "../chat/cmd.ts";
import { lockWakes } from "../leads/lead_wakes.ts";
import { wholeReply } from "../plugs/tasks.ts";
import { executors } from "./executor/index.ts";
import { within } from "./resume.ts";
import { retold, type TurnReports, wholeResult } from "./quiet_end.ts";
import { emit, KEEP, type Keep, keptThen, locked, type Whole, write } from "./tasks.ts";

export { KEEP };

/** The most its reply's read whole off the machine may take: its lead's line is held for its wake only seconds. */
const WHOLE_READ_MS = 5_000;
/** The most its steps' read off the machine may take (the hub's HANDOFF_STEP_TIMEOUT_MS). */
const KEEP_STEP_MS = 20_000;
/** The most a writer's files and commits may take to read, in all (the hub's KEEP_READ_MS). */
const KEEP_READ_MS = 15_000;
/** The room a batch of paths' numstat lines has in a command's output (the hub's KEPT_ROOM). */
const KEPT_ROOM = 1_800;
/** A git command's own timeout on the node. */
const GIT_TIMEOUT_SEC = 30;
/** The longest output tail a node sends for a command (its node/cmd OUTPUT_TAIL_MAX). */
const OUTPUT_TAIL_MAX = 2000;
/** Rows the sweep deletes at once. */
const PRUNE = 500;

const ENDED = ["done", "failed", "cancelled"];

/** Whether `task` still stands at the end `at`. */
const stillEnded = (task: Task | undefined, at: string): task is Task & { threadRef: ThreadRef } =>
  task !== undefined && ENDED.includes(task.state) && task.endedAt === at && task.threadRef !== undefined;

/**
 * `tasks.keep`: reads the ended task's steps (and a writer's files and commits) off its machine and keeps them; then
 * the stops its end handed it go (./tasks.ts `handOver`), whatever the read found.
 */
export const keepJob = outsideJob(async ({ team, service, clock }, job) => {
  const { task: taskId, at, whole } = job.data as Keep;
  const n = numberOf("T", taskId) ?? 0;
  const [row] = await service.db.transaction(team, (tx) => tx<{ data: Task }[]>`select data from tasks where n = ${n}`);
  const task = row?.data;
  const ended = stillEnded(task, at) ? task : undefined;
  // First and in a transaction of its own, so its lead's line, held a few seconds for its wake, says it whole.
  const thread = whole?.thread ?? ended?.threadRef;
  if (task && whole && thread) await fill(service, team, clock, task, at, thread, whole);
  const steps = ended && (await stepsOf(service, team, ended.threadRef));
  const work = ended?.kind === "write" ? await gitOf(service, team, ended) : undefined;
  await service.db.transaction(team, async (tx) => {
    const now = ended && (await locked(tx, n));
    if (stillEnded(now, at)) {
      if (steps && steps.length > 0) await save(tx, clock, now, steps);
      if (work && (work.files || work.commits) && now.result) {
        const next: Task = { ...now, result: { ...now.result, ...work } };
        await write(tx, next);
        // The service's own, as `task.running` is (fleetd has no event for a task's result changing): its card and page
        // read it again, now with its files and commits, where the end's `task.completed` read it before they were in.
        await emit(tx, clock, next, "task.kept", `${taskId} kept its files and commits: ${next.title}`);
      }
    }
    await keptThen(tx, job.jobId);
  });
});

/**
 * The ended task's result made again from its reply read whole off its session (the hub's `fill`): its tail cut in its
 * middle, its whole for `agents` with its taskId, and its lead's line while that is still held. Nothing when the
 * machine can't say in WHOLE_READ_MS, the reply it has is another (one that doesn't end as the summary did), it is
 * no longer than what the end had, or the turn is no longer kept.
 */
async function fill(service: Service, team: string, clock: Clock, task: Task, at: string, thread: ThreadRef, whole: Whole): Promise<void> {
  const reply =
    thread.machineId === RUNNER_ID
      ? await service.db.transaction(team, (tx) => wholeReply(tx, thread.threadId, whole.ends))
      : await within(WHOLE_READ_MS, executors(service).views.latestText(team, thread, whole.ends, whole.runId));
  if (reply === undefined || !reply.trim().endsWith(whole.ends)) return;
  const text = [reply.trim(), ...whole.after].filter((s) => s !== "").join("\n\n");
  const { taskId } = task;
  const n = numberOf("T", taskId) ?? 0;
  await service.db.transaction(team, async (tx) => {
    // A flush must not read the old line and then delete our replacement.
    await lockWakes(tx, task.projectRef);
    const [row] = await tx<{ data: Task; full_result: string | null; turn_reports: TurnReports | null }[]>`
      select data, full_result, turn_reports from tasks where n = ${n} for update`;
    const now = row?.data;
    if (!row || !now?.result) return;
    const prior = row.turn_reports?.prior.find(p => p.at === at);
    const original = prior ? whole.result : now.result;
    if (original?.at !== at || text.length <= (prior?.text ?? row.full_result ?? original.tail).length) return;
    const tail = resultText(text, TAIL_MAX);
    const full = fullResultText(text);
    const result = { ...original, tail };
    if (prior) {
      prior.text = full ?? text;
      delete prior.cut;
      await tx`update tasks set turn_reports = ${row.turn_reports}::jsonb where n = ${n}`;
    } else {
      const parts = await show(tx, now.projectRef, partsOf(tail));
      delete result.parts;
      if (parts?.some(p => p.block !== undefined)) result.parts = parts;
      await write(tx, { ...now, result });
      await tx`update tasks set full_result = ${full ?? null} where n = ${n}`;
    }
    const waits = prior ? prior.waits : row.turn_reports?.waits;
    const combined = wholeResult(row.turn_reports, prior ? row.full_result ?? undefined : full, now.result);
    const sent = original.tail.startsWith("…") ? original.tail.slice(1) : undefined;
    const opening = sent !== undefined && text.endsWith(sent) ? text.slice(0, text.length - sent.length) : undefined;
    await retold(tx, clock, now, result, whole.escalated, waits, combined, opening);
    await emit(tx, clock, now, "task.kept", `${taskId} kept its whole result: ${now.title}`);
  });
}

/** The session's newest steps, as kept: undefined when its machine can't say. */
async function stepsOf(service: Service, team: string, thread: ThreadRef): Promise<WorkStep[] | undefined> {
  const work = await within(KEEP_STEP_MS, executors(service).views.work(team, thread, undefined, KEPT_STEPS)).catch(() => undefined);
  if (!work) return undefined;
  const newestFirst = work.rows.flatMap(([id, item]) => {
    const step = stepOf(id, item);
    return step ? [step] : [];
  });
  return keptSteps(newestFirst);
}

/**
 * A writer's changed files and its branch's own commits, read with git in its worktree (the hub's `readWork`): every
 * path its node says changed (`changes`), a batch per command, as a command's output keeps only its last
 * OUTPUT_TAIL_MAX; within KEEP_READ_MS in all. Each left out when unread or none.
 */
async function gitOf(service: Service, team: string, task: Task & { threadRef: ThreadRef }): Promise<Pick<TaskResult, "files" | "commits">> {
  const thread = task.threadRef;
  const read = async (): Promise<Pick<TaskResult, "files" | "commits">> => {
    const changes = await executors(service)
      .call(team, thread.machineId, "read", { op: "changes", sessionId: thread.threadId }, KEEP_READ_MS)
      .then((out) => (out.kind === "changes" ? out : undefined), () => undefined);
    const cwd = changes?.worktreePath ?? task.worktreePath;
    if (cwd === undefined) return {};
    const git = async (argv: string[]) => {
      const out = await cmdCheck(service, team, thread.machineId, { cwd, argv, timeoutSec: GIT_TIMEOUT_SEC }).catch(() => undefined);
      return out && out.exitCode === 0 ? out.outputTail : undefined;
    };
    const base = task.base ?? changes?.base;
    const files: TaskFile[] = [];
    if (base !== undefined) {
      for (const batch of pathBatches(changes?.paths ?? [], KEPT_ROOM)) {
        // Where its branch left its base ref, else its start's commit: a ref the worktree can't meet any more.
        const numstat = (await git(filesArgv(base, batch))) ?? (await git(filesArgv({ sha: base.sha }, batch)));
        if (numstat !== undefined) files.push(...filesOf(numstat, OUTPUT_TAIL_MAX));
      }
    }
    const log = task.branch !== undefined ? await git(commitsArgv(task.branch)) : undefined;
    const commits = log === undefined ? [] : commitsOf(log, OUTPUT_TAIL_MAX);
    return { ...(files.length > 0 ? { files } : {}), ...(commits.length > 0 ? { commits } : {}) };
  };
  return (await within(KEEP_READ_MS, read())) ?? {};
}

async function save(tx: Tx, clock: Clock, task: Task & { threadRef: ThreadRef }, steps: WorkStep[]): Promise<void> {
  const r = task.threadRef;
  const ended = Date.parse(task.endedAt ?? "") || clock.now();
  await tx`insert into task_steps (machine_id, thread_id, task_id, ended_ms, steps)
    values (${r.machineId}, ${r.threadId}, ${task.taskId}, ${ended}, ${JSON.stringify(steps)})
    on conflict (team_id, machine_id, thread_id) do update set task_id = excluded.task_id, ended_ms = excluded.ended_ms, steps = excluded.steps`;
}

/**
 * agent_work's page of an ended task's session from what was kept, as a live page reads; undefined when its task
 * runs again, or nothing was kept, so the machine is asked.
 */
export async function keptWork(tx: Tx, r: ThreadRef, before: [string, string] | undefined, limit: number): Promise<{ steps: WorkStep[]; before?: string; running: false } | undefined> {
  const [row] = await tx<{ steps: string }[]>`
    select s.steps from task_steps s
    join tasks t on t.team_id = s.team_id and t.n = substring(s.task_id from 2)::bigint
    where s.machine_id = ${r.machineId} and s.thread_id = ${r.threadId}
      and s.task_id ~ '^T[0-9]{1,15}$' and t.state in ('done', 'failed', 'cancelled')`;
  const steps = row && parsed(row.steps);
  if (!steps) return undefined;
  const [chosen, olderLeft] = keptPage(steps, before, limit);
  const [page, cut] = fitPage([...chosen].reverse(), WORK_PAGE_MAX_BYTES);
  const oldest = page[0];
  return { steps: page, ...(oldest && (olderLeft || cut) ? { before: cursorOf(oldest) } : {}), running: false };
}

function parsed(text: string): WorkStep[] | undefined {
  try {
    const steps = JSON.parse(text) as unknown;
    return Array.isArray(steps) ? (steps as WorkStep[]) : undefined;
  } catch {
    return undefined;
  }
}

/** The sweep's: deletes kept steps older than KEPT_FOR_MS, a page at a time. */
export async function prune(tx: Tx, clock: Clock): Promise<void> {
  await tx`delete from task_steps where (machine_id, thread_id) in (
    select machine_id, thread_id from task_steps where ended_ms < ${clock.now() - KEPT_FOR_MS} limit ${PRUNE})`;
}
