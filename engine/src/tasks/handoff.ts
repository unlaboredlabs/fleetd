// A fresh restart's handoff (the hub's hub/tasks/index.ts `handoffReady` and `handoff`): what the agent of a task
// restarted in a new thread reads after its brief, of the thread before it: its last words, its branch's commits,
// what is uncommitted and its PR. It is read off the earlier thread's node, which takes its time, so the restart
// waits queued until it is in.
//
// What the hub keeps in memory, and what does here:
// - `handoffs`, the handoff of each task's attempt, and the background read that fills it. Here it is a column of
//   the task's row (`tasks.handoff`: the attempt it was read for, its text and what the earlier thread did last)
//   and a job of the team's (`tasks.handoff`, an outside job: it waits on the machine with no transaction held). The
//   start that finds neither for the task's attempt adds the job, in its own transaction; an instance that dies
//   while it reads leaves the job, which another runs. The text is written under the task's row and the queue is
//   tried then: whichever instance tries launches with the same words.
// The branch's PR is the PR lookup's (./pr.ts `prNow`: GitHub as the team's own App, else a PR URL in its report).
import type { Task, ThreadRef } from "fleetd/contracts";
import { ExecutorError } from "fleetd/hub/executor/error";
import { withPending } from "fleetd/hub/tasks/launch";
import { oneLine, tailOf } from "fleetd/hub/tasks/render";
import { RETRY_MESSAGE, type RunInfo } from "fleetd/shared/sessions";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { addJob, numberOf, outsideJob, type Service, type Tx } from "../area.ts";
import { cmdCheck } from "../chat/cmd.ts";
import { prompts } from "../leads/prompts.ts";
import { computerRuns } from "../plugs.ts";
import { type HandoffWork, hostedHandoff } from "../plugs/tasks.ts";
import { executors } from "./executor/index.ts";
import * as store from "./executor/store.ts";
import { type PrPorts, prNow } from "./pr.ts";
import { lastAction, type Told, within } from "./resume.ts";
import { type Handoff, locked, retryDue } from "./tasks.ts";
import { within as deadline } from "./work/bind.ts";

export const HANDOFF = "tasks.handoff";

/** How much of the earlier thread's last words a fresh thread's handoff carries. */
const HANDOFF_TAIL = 1500;
/** The most each node read for a handoff may take. */
const HANDOFF_STEP_MS = 20_000;
// Outside jobs retry indefinitely. Allow the initial read and two retries (after one and two minutes).
const INPUT_TRIES = 3;
const UNREADABLE = "The earlier instructions couldn't be read, so check the brief, the pull request and its comments before going on, and ask the lead if anything is unclear.";

/** `tasks.handoff`: the handoff of the task's attempt. */
type Kept = Handoff & { attempt: number };

/** Whether the task still waits to restart in a fresh thread, at that attempt. */
const waits = (task: Task | undefined, attempt: number): task is Task & { threadRef: ThreadRef } =>
  task?.state === "queued" && task.attempt === attempt && task.threadRef !== undefined && task.recovery?.nextAt !== undefined && task.recovery.mode === "fresh";

/**
 * The handoff read for the task's fresh restart at this attempt; else has it read, unless a job already does, and
 * says undefined. In the start's transaction, which holds the task's row.
 */
export async function ready(tx: Tx, task: Task): Promise<Handoff | undefined> {
  const [row] = await tx<{ handoff: Kept | null }[]>`select handoff from tasks where n = ${numberOf("T", task.taskId) ?? null}`;
  if (row?.handoff?.attempt === task.attempt) {
    const { attempt: _a, ...handoff } = row.handoff;
    return handoff;
  }
  const [reading] = await tx`select 1 from jobs where kind = ${HANDOFF} and data ->> 'task' = ${task.taskId} and data ->> 'attempt' = ${String(task.attempt)} limit 1`;
  if (!reading) await addJob(tx, HANDOFF, { task: task.taskId, attempt: task.attempt });
  return undefined;
}

type Input = { text: string; info?: RunInfo };

async function linkedInputs(service: Service, team: string, thread: ThreadRef, attempts: number): Promise<Input[] | undefined> {
  const { views } = executors(service);
  // Neither half is useful alone. Without the runs we could replay finished work.
  let read;
  try {
    read = await deadline(Promise.all([views.messages(team, thread), views.runs(team, thread)]), HANDOFF_STEP_MS);
    if (!read) throw new Error("Timed out reading the earlier instructions");
  } catch (error) {
    if (attempts >= INPUT_TRIES || (error instanceof ExecutorError && error.kind === "thread_not_found")) return;
    throw error;
  }
  const [messages, runs] = read;
  const byId = new Map(runs.map(run => [run.id, run]));
  return messages.filter(message => message.role === "user").map(message => ({
    text: message.text, info: byId.get(message.runId ?? message.id),
  }));
}

/** `tasks.handoff`: reads the earlier thread's node for the task's handoff, writes it, and has the queue tried. */
export const handoffJob = (ports: PrPorts) =>
  outsideJob(async ({ team, service }, job) => {
    const { task: taskId, attempt } = job.data as { task: string; attempt: number };
    const n = numberOf("T", taskId) ?? 0;
    const { db } = service;
    const found = await db.transaction(team, async (tx) => {
      const [row] = await tx<{ data: Task; switching: boolean }[]>`select data,
        capacity_switch ->> 'thread' = thread_id as switching from tasks where n = ${n}`;
      if (!waits(row?.data, attempt)) return;
      const thread = row.data.threadRef;
      const hosted = row.switching && thread.machineId === RUNNER_ID
        ? await tx<Input[]>`select text, info
            from ${computerRuns(tx)} r where session_id = ${thread.threadId}`
        : undefined;
      return { task: row.data, switching: row.switching, hosted, stored: await store.thread(tx, thread) };
    });
    // It ended, or moved on to another attempt, meanwhile.
    if (!found) return;
    const { task, stored } = found;
    const thread = task.threadRef;
    // A turn may have absorbed several messages before failing. Keep every input since
    // the last completed turn, even when the failed run names only the final correction.
    const inputs = found.hosted ?? (found.switching ? await linkedInputs(service, team, thread, job.attempts) : []);
    // When run metadata is incomplete, retain the order of the stored messages.
    if (inputs?.every(row => row.info)) inputs.sort((a, b) => a.info!.ordinal - b.info!.ordinal);
    const unanswered = inputs?.slice(inputs.findLastIndex(row => row.info?.status === "completed") + 1)
      .filter(({ info }) => !(info?.status === "interrupted" && info.end === "requested" && !info.startedAt && !info.supersededBy));
    const read = await gathered(ports, service, team, task, thread);
    const last = await lastAction(service, team, thread);
    await db.transaction(team, async (tx) => {
      if (!waits(await locked(tx, n), attempt)) return;
      const rec = task.recovery;
      const latest = stored?.thread.latestMessageTail.trim();
      const doing = last ?? (stored?.thread.headline.trim() || undefined);
      const set = await prompts(tx).forThread(thread.machineId, thread.threadId);
      const retry = set.render("usage.continue", {});
      const input = !unanswered ? UNREADABLE : unanswered.flatMap(row => row.text.split("\n\n"))
        .filter(part => part !== retry && part !== RETRY_MESSAGE).join("\n\n") || undefined;
      const text = set.render("task.handoff", {
        why: rec?.lastCause === "context_full" ? "its context filled up again after `/compact`" : (rec?.lastCauseText ?? ""),
        tail: latest ? tailOf(latest, HANDOFF_TAIL) : "(none)",
        ...read,
      });
      // What its worktree was last rebuilt from, for its lead's line (./follow.ts `recovered`).
      const before: Told["before"] = stored?.tracked?.recreatedFrom;
      // The first message combines the brief and any pre-launch corrections. Reuse it
      // whole, with the current handoff last, so repeated switches don't add briefs.
      const hasBrief = unanswered?.[0]?.info?.ordinal === 1 && !!input;
      const kept: Kept = {
        attempt, hasBrief, text: hasBrief ? withPending(input, text) : withPending(text, input),
        doing: doing === undefined ? "nothing it said" : oneLine(doing, 200), ...(before ? { before } : {}),
      };
      await tx`update tasks set handoff = ${kept}::jsonb where n = ${n}`;
      await retryDue(tx);
    });
  });

/** A hosted writer can get its checkout details when its work reaches the new session. The PR lookup stays here. */
async function gathered(ports: PrPorts, service: Service, team: string, task: Task, thread: ThreadRef): Promise<HandoffWork & { pr: string }> {
  const hosted = task.kind === "write" && thread.machineId === RUNNER_ID ? hostedHandoff(thread.threadId) : undefined;
  const work = hosted ?? await fromNode(service, team, task, thread);
  const pr = (task.kind === "write" ? await within(HANDOFF_STEP_MS, prNow(ports, service, team, task)) : undefined) ?? "none";
  return { ...work, pr };
}

/** What the earlier thread's node says of its work. */
async function fromNode(service: Service, team: string, task: Task, thread: ThreadRef): Promise<HandoffWork> {
  const changes =
    task.kind === "write"
      ? await within(
          HANDOFF_STEP_MS,
          executors(service)
            .call(team, thread.machineId, "read", { op: "changes", sessionId: thread.threadId }, HANDOFF_STEP_MS)
            .then((out) => (out.kind === "changes" ? out : undefined)),
        )
      : undefined;
  const path = changes?.worktreePath ?? task.worktreePath;
  const branch = changes?.branch ?? task.branch;
  const git = async (argv: string[]) => {
    if (path === undefined) return undefined;
    const out = await within(HANDOFF_STEP_MS, cmdCheck(service, team, thread.machineId, { cwd: path, argv, timeoutSec: 30 }));
    if (!out || out.exitCode !== 0) return undefined;
    const text = out.outputTail.trim();
    return text === "" ? "none" : text;
  };
  const unknown = "(fleetd could not read them)";
  let commits = "none";
  let uncommitted = "none";
  let workspace = "It changed no files.";
  if (path !== undefined && branch !== undefined) {
    // The branch's own commits: not on any remote's copy of another branch, so pushed ones count too.
    commits = (await git(["git", "log", "--oneline", "-n", "20", "HEAD", "--not", `--exclude=*/${branch}`, "--remotes"])) ?? unknown;
    uncommitted = (await git(["git", "status", "--short"])) ?? unknown;
    workspace = `You work in its worktree ${path}, on its branch ${branch}.`;
  }
  return { workspace, commits, uncommitted };
}
