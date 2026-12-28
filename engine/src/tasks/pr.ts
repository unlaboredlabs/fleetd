// A finished writer's PR (the hub's hub/tasks/index.ts `resolvePr`, `resolvePrOnce`, `lookUpPr`, `settlePr` and
// `resumePrLookups`, its ports.ts `branchPr` and `prFound`, and the train's `onTaskPr`): the host's PR for the task's
// branch, else a URL in its report on the project's own remote, set on the result the task ended with, told to
// its lead, and put on the train.
//
// What that is on the hub, and what it is here:
// - A lookup in the background of the hub's process, started by the end that marks it pending, run again every
//   5 minutes and when the task's machine comes online, given up on 24 h after the end. Here it is a job (`PR_JOB`)
//   added by the transaction that ends the task (./follow.ts `end`), so it exists once the mark does and runs after
//   that end commits, on any instance. Its node and GitHub are asked off any transaction (`outsideJob`, keyed by the
//   task); a lookup that can't be read yet throws, and the frame tries it again with its backoff, as long as its row
//   exists: one task's failing lookup is its own job's and holds up no other task's or team's. Past the hub's
//   24 h it gives up, logged as an error and told to the lead.
// - The hub's set of lookups under way (`lookingUp`). Here the job's own lease and its key: one part at a time per
//   task, on any instance; one whose instance died is claimed again when its lease runs out.
// - The short re-lock around the write. Here the transaction that sets the PR locks the task's row first and finds
//   its lookup still pending and its end the one it looked for, so a lookup run again (its instance died after the
//   write) records nothing twice.
// - The train's enqueue in a microtask once the PR is set. Here a job (`FOUND_JOB`) added by that same transaction,
//   so the train hears of the PR only once it is written, and a failed enqueue is tried again on its own.
//
// What it asks of others (the task's node, GitHub as the team's App, the train) is `PrPorts` (./pr_ports.ts for the
// service's own), so tests give GitHub a stand-in.
import type { ProjectRef, Task, ThreadRef } from "fleetd/contracts";
import { trainLine } from "fleetd/hub/api/lead_lines";
import { type BranchPrError, PR_ACTIONS, PR_LOOKUP_GIVE_UP_MS, PR_LOOKUP_TIMEOUT_MS, taskPrUrl } from "fleetd/hub/tasks/pr";
import { taskPrLines, taskPrSkippedLines } from "fleetd/hub/tasks/render";
import { prRefused } from "fleetd/hub/train/events";
import { hostOf, parsePrUrl } from "fleetd/shared/git_host";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { addJob, failure, type Job, numberOf, outsideJob, type Run, type Service, type Tx } from "../area.ts";
import { wakeLead } from "../leads/lead_wakes.ts";
import { worksIn } from "../leads/runs_on.ts";
import { retryAtOf } from "../jobs.ts";
import { computersAt } from "../plugs.ts";
import { projectGet, repos } from "../projects/store.ts";
import { READY_JOB } from "../train/ready.ts";
import { rememberWriter } from "../train/records.ts";
import { prOpened } from "./quiet_end.ts";
import { locked, write } from "./tasks.ts";
import { within } from "./work/bind.ts";

/** The job that looks a finished writer's PR up. */
export const PR_JOB = "tasks.pr";
/** The job that puts a writer's PR, once set, on the train. */
export const FOUND_JOB = "tasks.pr_found";

/** What the lookup asks outside the service's rows, each off any transaction. */
export type PrPorts = {
  /** The thread's newest actions, newest first: each one's summary and output tail. Throws when its node can't say. */
  actionTexts(service: Service, team: string, thread: ThreadRef, limit: number): Promise<[string, string | undefined][]>;
  /** The `origin` remote of the checkout at `cwd` on the machine, shortened: null when it has none; throws when its node can't say. */
  origin(service: Service, team: string, machineId: string, cwd: string): Promise<string | null>;
  /**
   * The PR whose head is `branch` in the repo at `remote`, as the team's App: its open one; else task `taskId`'s newest
   * open one from another of its branches (./pr_ports.ts `writersOpenPr`); else its merged one. Throws a BranchPrError.
   * `confirmed` is told the branch's own answer (open, else merged) once it is read, before the writer's other branches are.
   */
  branchPr(service: Service, team: string, remote: string, branch: string, taskId: string, confirmed?: (pr: string | undefined) => void): Promise<string | undefined>;
  /** Puts the writer's PR on its repo's train: the refusal to tell its lead, if any. Throws when GitHub can't be read now. */
  enqueue(service: Service, team: string, projectRef: ProjectRef, taskId: string, prUrl: string): Promise<{ message: string; fix?: string } | undefined>;
};

/** A host not read now; `retryAtMs`: its rate limit is spent until then (ms since the epoch). */
export type UnreadHost = Extract<BranchPrError, { kind: "unread" }> & { retryAtMs?: number };

/** `confirmed`: the branch's own answer an earlier try read, kept for the tries after it (`Unread.confirmed`). */
type LookupData = { taskId: string; at: string; confirmed?: { pr?: string } };
/** The hub's `Lookup`: a PR, or none, with why the host refused when it did. */
type Lookup = { pr?: string; skipped?: string };

/** In the transaction that ends a writer and marks its lookup pending (./follow.ts `end`): its lookup's job. */
export async function lookUpPr(tx: Tx, taskId: string, at: string): Promise<void> {
  await addJob(tx, PR_JOB, { taskId, at } satisfies LookupData);
}

/**
 * A lookup that couldn't be read now: the job throws it and is tried again. `confirmed`: the PR its branch's own read
 * found, when only the writer's other branches weren't read: the answer once the lookup gives up. `retryAtMs`: the host's
 * rate limit is spent until then, and the job waits for it without counting a failed try (../jobs.ts `retryAtOf`).
 */
class Unread extends Error {
  constructor(
    message: string,
    readonly confirmed?: { pr?: string | undefined },
    readonly retryAtMs?: number,
  ) {
    super(message);
  }
}

/** What the lookup reads of the rows, in one transaction: the task, and where its checkout is (null: nowhere now). */
type Pending = { task: Task; checkout: { machineId: string; cwd: string } | null };

/** The task, when its lookup is still pending for the end `at`; and its checkout. */
async function pending(tx: Tx, data: LookupData): Promise<Pending | undefined> {
  const n = numberOf("T", data.taskId);
  if (n === undefined) return undefined;
  const [row] = await tx<{ data: Task; pr_lookup: string }[]>`select data, pr_lookup from tasks where n = ${n}`;
  if (!row || Number(row.pr_lookup) !== 1 || row.data.result?.at !== data.at) return undefined;
  return { task: row.data, checkout: await checkoutOf(tx, row.data) };
}

/** Where the task's checkout is: its repo's, else the project's own; null when it is nowhere now. */
async function checkoutOf(tx: Tx, task: Task): Promise<Pending["checkout"]> {
  const r = task.projectRef;
  const same = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;
  let checkout: ProjectRef = r;
  if (task.repoId !== undefined) {
    const found = await repos.get(tx, task.repoId);
    // A repo removed since has no remote to read: no PR is looked up.
    if (!found || !same(found.project, r)) return null;
    checkout = found.repo.checkout;
  }
  const at = await worksIn(tx, r, checkout);
  if (at.path !== undefined) return { machineId: at.checkout.machineId, cwd: at.path };
  // After machine removal the bot keeps its history under RUNNER_ID. Without a
  // provider of computers there is no checkout there to ask for an origin.
  if (checkout.machineId === RUNNER_ID && !computersAt.filled()) return null;
  const project = await projectGet(tx, checkout);
  return project ? { machineId: checkout.machineId, cwd: project.workspaceRoot } : null;
}

/**
 * The texts a PR URL is looked for in, in the order the hub reads them: the thread's newest actions, oldest first,
 * then its result. An action its node can't say is passed over, as on the hub.
 */
async function reportTexts(ports: PrPorts, service: Service, team: string, task: Task): Promise<string[]> {
  const texts: string[] = [];
  if (task.threadRef) {
    const thread = task.threadRef;
    const actions = (await within(ports.actionTexts(service, team, thread, PR_ACTIONS).catch(() => []), PR_LOOKUP_TIMEOUT_MS)) ?? [];
    for (const [summary, outputTail] of [...actions].reverse()) {
      texts.push(summary);
      if (outputTail !== undefined) texts.push(outputTail);
    }
  }
  if (task.result) texts.push(task.result.tail);
  return texts;
}

/**
 * A writer's PR, or Unread when its node or the host couldn't say yet (the hub's `lookUpPr`). Its report is read
 * only where the hub's rule reads it (`taskPrUrl`: the host not read), so a lookup GitHub answers asks its node only
 * for the `origin`.
 */
async function lookUp(ports: PrPorts, service: Service, team: string, { task, checkout }: Pending, known?: { pr?: string }): Promise<Lookup> {
  if (checkout === null) return {};
  let remote: string | null | undefined;
  try {
    remote = await within(ports.origin(service, team, checkout.machineId, checkout.cwd), PR_LOOKUP_TIMEOUT_MS);
  } catch (error) {
    throw new Unread(`its node didn't say the checkout's origin: ${failure(error)}`);
  }
  if (remote === undefined) throw new Unread("its node didn't say the checkout's origin in time");
  if (remote === null) return {};
  const unread = new Error("the host was not read");
  if (task.branch === undefined) {
    const pr = taskPrUrl(unread, remote, await reportTexts(ports, service, team, task));
    return pr !== undefined ? { pr } : {};
  }
  let host: string | undefined | Error;
  let retry: string | undefined;
  let retryAtMs: number | undefined;
  let skipped: string | undefined;
  // The branch's own answer, once read: the writer's other branches not read then (GitHub down, or the deadline), the
  // lookup is tried again, never with a link in the report instead; an earlier try's (`known`) holds until it is read again.
  let confirmed: { pr?: string | undefined } | undefined = known;
  try {
    const found = await within(ports.branchPr(service, team, remote, task.branch, task.taskId, (pr) => (confirmed = { pr })).then((pr) => ({ pr })), PR_LOOKUP_TIMEOUT_MS);
    if (found === undefined) throw { kind: "unread", why: "the host did not answer" } satisfies BranchPrError;
    host = found.pr;
  } catch (error) {
    const e = error as BranchPrError;
    host = unread;
    if (e.kind === "refused") skipped = e.why;
    else if (e.kind !== "no_reader") {
      retry = e.kind === "unread" ? e.why : failure(error);
      retryAtMs = (e as UnreadHost).retryAtMs;
    }
  }
  if (host instanceof Error && confirmed !== undefined) {
    if (retry !== undefined) throw new Unread(retry, confirmed, retryAtMs);
    host = confirmed.pr;
  }
  const pr = taskPrUrl(host, remote, host instanceof Error ? await reportTexts(ports, service, team, task) : []);
  // An unread host with nothing on the remote in the report: try again.
  if (pr === undefined && retry !== undefined) throw new Unread(retry, undefined, retryAtMs);
  return { ...(pr !== undefined ? { pr } : {}), ...(pr === undefined && skipped !== undefined ? { skipped } : {}) };
}

/**
 * The PR of a writer still at its task, for the handoff of its restart in a fresh thread (./handoff.ts; the hub's
 * `lookUpPr` as its `handoff` calls it): undefined when it has none, or its node or the host couldn't say.
 */
export async function prNow(ports: PrPorts, service: Service, team: string, task: Task): Promise<string | undefined> {
  try {
    const checkout = await service.db.transaction(team, (tx) => checkoutOf(tx, task));
    return (await lookUp(ports, service, team, { task, checkout })).pr;
  } catch (error) {
    console.warn(`tasks: PR not read for a handoff (${task.taskId}): ${failure(error)}`);
    return undefined;
  }
}

/**
 * Clears the pending mark and sets the PR on the result the task ended with (`at`), its row locked first; its lead
 * is told and the train's job added in the same transaction. Nothing when the lookup was settled already, or the
 * task was continued and ended again since: that end's own lookup settles it.
 */
async function settle(run: Run, data: LookupData, lookup: Lookup): Promise<void> {
  const { tx, clock } = run;
  const n = numberOf("T", data.taskId) ?? null;
  const task = n === null ? undefined : await locked(tx, n);
  if (!task?.result || task.result.at !== data.at) return;
  const [cleared] = await tx`update tasks set pr_lookup = 0 where n = ${n} and pr_lookup = 1 returning n`;
  if (!cleared) return;
  // Its PRs in the project's repos that have no train yet go on one (../train/ready.ts); a repo's train reads its own.
  await addJob(tx, READY_JOB, { projectRef: task.projectRef });
  if (lookup.pr === undefined) {
    if (lookup.skipped !== undefined) await wakeLead(tx, clock, task.projectRef, { kind: "line", line: "quiet", workstreamId: task.workstreamId, text: taskPrSkippedLines(task.taskId, lookup.skipped) });
    return;
  }
  await write(tx, { ...task, result: { ...task.result, prUrl: lookup.pr } });
  if (task.kind === "write" && task.state !== "failed" && task.state !== "cancelled") await rememberWriter(tx, task.taskId, lookup.pr);
  // A turn whose end was a quiet line wakes its lead once it turns out to have opened a PR; a final result already did.
  const opened = n !== null && (await prOpened(tx, n, data.at, lookup.pr));
  await wakeLead(tx, clock, task.projectRef, { kind: "line", line: opened ? "task_result" : "quiet", workstreamId: task.workstreamId, text: taskPrLines(task.taskId, lookup.pr) });
  await addJob(tx, FOUND_JOB, { taskId: task.taskId });
}

/** How long ago the task ended, by the run's clock; 0 when it says no end. */
const sinceEnd = (task: Task, nowMs: number) => {
  const ended = Date.parse(task.endedAt ?? task.result?.at ?? "");
  return Number.isFinite(ended) ? nowMs - ended : 0;
};

/** `PR_JOB`: the lookup, off any transaction, then its write in one. */
const lookupJob = (ports: PrPorts) =>
  outsideJob(
    async ({ team, service, clock }, job: Job) => {
      const data = job.data as LookupData;
      const found = await service.db.transaction(team, (tx) => pending(tx, data));
      if (!found) return;
      let lookup: Lookup;
      try {
        lookup = await lookUp(ports, service, team, found, data.confirmed);
      } catch (error) {
        if (!(error instanceof Unread)) throw error;
        // A spent rate limit lifts within the hour: never the reason a PR is given up on.
        if (error.retryAtMs !== undefined || sinceEnd(found.task, clock.now()) < PR_LOOKUP_GIVE_UP_MS) {
          // Kept for the next try, which goes by it even when its branch can't be read then.
          const confirmed = error.confirmed;
          if (confirmed !== undefined) await service.db.transaction(team, (tx) => tx`update jobs set data = data || jsonb_build_object('confirmed', ${confirmed as never}::jsonb) where job_id = ${job.jobId}`);
          throw error;
        }
        // The hub's limit: no answer a day after the end. Its lead is told why there is no PR.
        console.error(`tasks: ${data.taskId}'s PR lookup gave up after 24 h: ${error.message}`);
        const pr = error.confirmed?.pr;
        lookup = pr !== undefined ? { pr } : { skipped: `no answer within 24 h of its end (${error.message})` };
      }
      await service.db.transaction(team, (tx) => settle({ tx, team, service, clock }, data, lookup));
    },
    { key: (job) => `tasks.pr:${(job.data as LookupData).taskId}` },
  );

/** `FOUND_JOB`: the writer's PR onto its repo's train (the hub's `onTaskPr`); a refusal goes to its lead. */
const foundJob = (ports: PrPorts) =>
  outsideJob(
    async ({ team, service, clock }, job: Job) => {
      const { taskId } = job.data as { taskId: string };
      const n = numberOf("T", taskId);
      const [row] = n === undefined ? [] : await service.db.transaction(team, (tx) => tx<{ data: Task }[]>`select data from tasks where n = ${n}`);
      const task = row?.data;
      const prUrl = task?.result?.prUrl;
      if (!task || task.kind !== "write" || prUrl === undefined) return;
      const on = parsePrUrl(prUrl);
      if (!on) return;
      let refused: { message: string; fix?: string } | undefined;
      try {
        refused = await ports.enqueue(service, team, task.projectRef, taskId, prUrl);
      } catch (error) {
        if (retryAtOf(error) !== undefined || sinceEnd(task, clock.now()) < PR_LOOKUP_GIVE_UP_MS) throw error;
        console.error(`tasks: ${taskId}'s PR not put on the train after 24 h: ${failure(error)}`);
        refused = { message: `${hostOf(on.repo).name} could not be read for it within 24 h of the task's end (${error instanceof Error ? error.message : String(error)})`, fix: "enqueue it with change_enqueue" };
      }
      if (refused === undefined) return;
      const told = refused;
      await service.db.transaction(team, (tx) => wakeLead(tx, clock, task.projectRef, trainLine(prRefused(prUrl, taskId, told.message, told.fix))));
    },
    { key: (job) => `tasks.pr:${(job.data as { taskId: string }).taskId}` },
  );

/** The area's jobs of a writer's PR, on `ports`. */
export const prJobs = (ports: PrPorts) => ({ [PR_JOB]: lookupJob(ports), [FOUND_JOB]: foundJob(ports) });
