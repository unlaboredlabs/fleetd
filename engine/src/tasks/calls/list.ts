// The lead's `agents` (the lead call `task_list`; the hub's hub/tasks/calls.ts, with its Tasks'
// `list`, `get`, `fullResult` and `changing`): the project's tasks newest first, or one task with its whole result
// and the files its writer changed so far.
//
// The hub reads its store and asks the node in one go; here the rows are read in one short transaction and the
// node is asked with none held (a writer's changes, at most OBSERVE_TIMEOUT_MS, whichever instance holds its link).
// A row with no `repoId` reads as the project's own repo, as the hub's store decodes it. A task's list opens with the
// bot's notes (../../leads/dm.ts `notes`). A running task whose run hasn't begun yet says so (`starting`): its
// computer's step, its setup command, a failed try and the next, so the lead never reads a start as work under way.
// The list cuts each prompt as the hub's does (LIST_PROMPT_MAX): reviews' run to thousands of characters, and every row
// read stays in the caller's context for the rest of its session. One task by `taskId` has its prompt whole.
import type { ProjectRef, Task, TaskState, Workstream } from "fleetd/contracts";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { FULL_RESULT_CAP, fullResultText, TAIL_MAX } from "fleetd/hub/tasks/render";
import { ToolError } from "fleetd/shared/errors";
import { jsPrefix, jsSuffix } from "fleetd/shared/text";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { numberOf, type Service, type Tx } from "../../area.ts";
import { linkedApprovalNote } from "../../chat/task_target.ts";
import { notes as botNotes } from "../../leads/dm.ts";
import { bindCall, dispatchedRuns, type Receipt, requester, requireOrderAccount } from "../../leads/requester.ts";
import { isReviewer } from "../../train/plan.ts";
import { type ComputerStart, startsOf, wholeReply } from "../../plugs/tasks.ts";
import { repos } from "../../projects/store.ts";
import { openCiWaits, waitsNote } from "../ci_wait.ts";
import { cutReply, endsOf } from "../follow.ts";
import { isCappedFullResult, isCutTail, type TurnReports, wholeResult } from "../quiet_end.ts";
import { executors } from "../executor/index.ts";
import { within } from "../work/bind.ts";

const TASK_LIST_LIMIT = 50;
/** A list row's prompt, the hub's hub/tasks/calls.ts `LIST_PROMPT_MAX`: longer ones are cut, said in `next`. */
const LIST_PROMPT_MAX = 300;
/** The list's `next` when a prompt is cut, the hub's words. */
const PROMPTS_CUT = `Prompts past ${LIST_PROMPT_MAX} characters are cut: agents with taskId gives one whole.`;
/** How long `agents` on one task waits for its node to say what its writer changed. */
const OBSERVE_TIMEOUT_MS = 3_000;
const NOTE_READ_MS = 150;
/** Paths named of a writer's changes; the rest are counted. */
const SHOWN = 30;

const sameProject = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;

async function writerScope(tx: Tx, caller: LeadCaller, taskId: string, order: unknown) {
  const bot = caller.projectRef;
  const [row] = await tx<{ task: Task; work: Workstream; revision: string }[]>`
    select t.data as task, w.data as work, jsonb_build_array(t.xmin, w.xmin, l.session_generation)::text as revision
    from tasks t join workstreams w using (team_id, machine_id, project_id) join leads l using (team_id, machine_id, project_id)
    join machine_links m on m.machine_id = coalesce(l.thread_machine, l.machine_id)
    where t.machine_id = ${bot.machineId} and t.project_id = ${bot.projectId} and t.n = ${numberOf("T", taskId) ?? 0}
      and t.workstream_id = 'W' || w.n and w.data ->> 'workstreamId' = t.workstream_id and w.state = 'open' and t.state = t.data ->> 'state'
      and l.thread_id = ${caller.threadId!} and m.machine_id = ${RUNNER_ID} and m.connection_id is not null
      and m.live_link = m.link_id and m.caught_up is not null`;
  if (!row) return;
  const { task, work } = row;
  if (task.taskId !== taskId || task.kind !== "write" || task.helperOf || task.screens || task.threadRef?.machineId === RUNNER_ID ||
      !sameProject(task.projectRef, bot) || !sameProject(work.projectRef, bot) || work.state !== "open" || task.workstreamId !== work.workstreamId ||
      (order !== undefined && order !== work.workstreamId)) return;
  const personId = (await requester(tx, caller)).person?.personId;
  await requireOrderAccount(tx, work);
  return { task, work, revision: row.revision, personId };
}

export async function bindWriterNote(service: Service, team: string, lead: LeadCaller, call: Record<string, unknown>, received?: Receipt) {
  const { taskId, workstreamId } = call;
  if (lead.agent.kind !== "lead" || lead.via !== RUNNER_ID || !lead.threadId || typeof taskId !== "string" ||
      !Array.isArray(received?.runs) || received.runs.length !== 1) return;
  const caller = { ...lead };
  const before = await within(service.db.transaction(team, async tx => {
    await bindCall(tx, caller, received, "task_list");
    if (dispatchedRuns(caller).length !== 1) return;
    return writerScope(tx, caller, taskId, workstreamId);
  }), NOTE_READ_MS).catch(() => undefined);
  if (!before) return;
  return () => within(service.db.transaction(team, async tx => {
    const note = await linkedApprovalNote(tx, before.task, before.work);
    const current = await writerScope(tx, caller, taskId, workstreamId);
    if (current?.revision === before.revision && current.personId === before.personId) return `Linked approval: ${note}`;
  }), NOTE_READ_MS).catch(() => undefined);
}

/** The tasks with their `repoId` as the hub's store reads it: none stored is the project's own repo, if it has one. */
async function decoded(tx: Tx, r: ProjectRef, tasks: Task[]): Promise<Task[]> {
  if (tasks.every((t) => t.repoId !== undefined)) return tasks;
  const own = await repos.own(tx, r);
  return own ? tasks.map((t) => (t.repoId === undefined ? { ...t, repoId: own.repoId } : t)) : tasks;
}

/** What a task's `repoId` names, when the project has several repos: `Repos: R1 api, R4 web.` */
async function reposLine(tx: Tx, r: ProjectRef): Promise<string | undefined> {
  const all = await repos.of(tx, r);
  return all.length > 1 ? `Repos: ${all.map((repo) => `${repo.repoId} ${repo.name}`).join(", ")}.` : undefined;
}

/** `agents`' next: the project's repos, and each done task's open waits, so the lead leaves its wake to wait_ci. */
async function listNext(tx: Tx, r: ProjectRef, listed: Task[]): Promise<string | undefined> {
  const open = await openCiWaits(
    tx,
    listed.filter((x) => x.state === "done").map((x) => x.taskId),
  );
  const waits = listed.flatMap((x) => {
    const urls = x.state === "done" ? open.get(x.taskId) : undefined;
    return urls ? [waitsNote(x.taskId, urls)] : [];
  });
  const parts = [await reposLine(tx, r), ...waits].filter((p): p is string => p !== undefined);
  return parts.length === 0 ? undefined : parts.join(" ");
}

/** The bot's notes (`agent_message` to the bot) for a task's `agents`, a review's aside: none for a lead, which has
 * each one's quiet copy already. */
async function notesFor(tx: Tx, service: Service, agent: LeadCaller["agent"], r: ProjectRef): Promise<string[]> {
  if (agent.kind !== "task") return [];
  const n = numberOf("T", agent.taskId);
  const [own] = n === undefined ? [] : await tx<{ kind: string | null }[]>`select data ->> 'kind' as kind from tasks where n = ${n}`;
  if (own?.kind === "review") return [];
  return await botNotes(tx, r, service.clock.now());
}

const hhmm = (ms: number) => new Date(ms).toISOString().slice(11, 16);

/**
 * What each running task whose run hasn't begun says to its lead, by task id: the machine's stream says its active
 * run is still starting, or its start on fleetd's computers is under way (its step, the setup command running,
 * a failed try's reason and the next try). Without this, the lead sees only `running` even during a long setup.
 */
export async function startingOf(tx: Tx, tasks: Task[], nowMs: number): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const running = tasks.filter((t): t is Task & { threadRef: NonNullable<Task["threadRef"]> } => t.state === "running" && t.threadRef !== undefined);
  if (running.length === 0) return out;
  const hostedIds = [...new Set(running.filter((t) => t.threadRef.machineId === RUNNER_ID).map((t) => t.threadRef.threadId))];
  const threadKeys = running.map((t) => ({ m: t.threadRef.machineId, t: t.threadRef.threadId }));
  // Every running task's in one round trip, not two statements each.
  const [startBy, trackedRows] = await Promise.all([
    hostedIds.length === 0 ? Promise.resolve(new Map<string, ComputerStart>()) : startsOf(tx, hostedIds),
    tx<{ m: string; t: string; starting: boolean | null }[]>`
      select k.m, k.t, (th.tracked ->> 'activeRunStarting')::boolean as starting
      from jsonb_to_recordset(${threadKeys}::jsonb) as k(m text, t text)
      join threads th on th.machine_id = k.m and th.thread_id = k.t
      where th.tracked is not null`,
  ]);
  const trackedBy = new Map(trackedRows.map((r) => [`${r.m}\u0000${r.t}`, r.starting === true]));
  for (const task of running) {
    const r = task.threadRef;
    const start = r.machineId === RUNNER_ID ? startBy.get(r.threadId) : undefined;
    if (!start) {
      if (trackedBy.get(`${r.machineId}\u0000${r.threadId}`) === true) out.set(task.taskId, "Still starting, not at work yet: its run hasn't begun on its machine.");
      continue;
    }
    const { doing, setup, firstMs, nextMs } = start;
    const step = `${doing.charAt(0).toLowerCase()}${doing.slice(1)}${setup ? `, running its setup \`${setup}\`` : ""}`;
    const since = `since ${hhmm(firstMs)} UTC (${Math.max(0, Math.round((nowMs - firstMs) / 60_000))} min)`;
    // At capacity it waits in line, never failed for it: said so, not as a failure.
    const failed =
      (start.failed === undefined && start.inLine === undefined) || nextMs <= nowMs
        ? ""
        : start.inLine !== undefined
          ? ` ${start.inLine}. It waits in line, starts by itself and doesn't fail for it.`
          : ` Its last try failed (${start.failed}); the next is at ${hhmm(nextMs)} UTC, by itself.`;
    out.set(task.taskId, `Still starting, not at work yet: ${step}, ${since}.${failed}`);
  }
  return out;
}

/** The tasks, each still starting with what `startingOf` says of it. */
const withStarting = (tasks: Task[], starting: Map<string, string>) => tasks.map((t) => (starting.has(t.taskId) ? { ...t, starting: starting.get(t.taskId) } : t));

/** A writer's files changed so far, as its node reads its worktree; undefined when the node didn't say in time. */
async function changing(service: Service, team: string, task: Task): Promise<string | undefined> {
  if (task.kind !== "write" || !task.threadRef) return undefined;
  let paths: string[];
  try {
    const out = await executors(service).call(team, task.threadRef.machineId, "read", { op: "changes", sessionId: task.threadRef.threadId }, OBSERVE_TIMEOUT_MS);
    if (out.kind !== "changes") return undefined;
    paths = out.paths;
  } catch {
    // An offline machine or a slow node: the line is left out, as on the hub.
    return undefined;
  }
  const id = task.taskId;
  if (paths.length === 0) return `${id} has changed no files yet.`;
  if (paths.length > SHOWN) return `${id} changes: ${paths.slice(0, SHOWN).join(", ")}, +${paths.length - SHOWN} more.`;
  return `${id} changes: ${paths.join(", ")}.`;
}

/** Fallback for ended hosted tasks whose `full_result` column is null (or holds only a cut "…" string): recover from its stored messages. */
async function hostedFullFallback(tx: Tx, task: Task, storedCut?: string): Promise<string | undefined> {
  if (!task.result || task.threadRef?.machineId !== RUNNER_ID) return undefined;
  const raw = storedCut ?? task.result.tail;
  if (!cutReply(raw)) return undefined;
  const rawTail = raw.trim();
  const refsAt = rawTail.lastIndexOf("\n\nRefs: ");
  const body = refsAt >= 0 && !rawTail.slice(refsAt + 8).includes("\n") ? rawTail.slice(0, refsAt).trimEnd() : rawTail;
  const ends = endsOf(body);
  let reply = ends ? await wholeReply(tx, task.threadRef.threadId, ends) : undefined;
  if (reply === undefined) {
    const latest = await wholeReply(tx, task.threadRef.threadId);
    if (latest) {
      const latestTrim = latest.trim();
      const probe = jsSuffix(latestTrim, Math.min(ends.length || 200, latestTrim.length));
      if (probe && body.includes(probe)) reply = latest;
    }
  }
  if (reply === undefined) return undefined;
  const replyTrim = reply.trim();
  if (replyTrim.length <= TAIL_MAX) return undefined;
  const probe = jsSuffix(replyTrim, Math.min(200, replyTrim.length));
  const idx = probe ? body.lastIndexOf(probe) : -1;
  const after = idx >= 0 ? body.slice(idx + probe.length).trim() : "";
  const combined = after ? `${replyTrim}\n\n${after}` : replyTrim;
  return fullResultText(combined);
}

/** Explains when `fullResult` was capped at `FULL_RESULT_CAP` or is missing for a cut `result.tail`. */
function fullResultNote(task: Task, fullResult: string | undefined, caller: LeadCaller): string | undefined {
  const askTool = caller.agent.kind === "task" ? "agent_message" : "message_agent";
  if (fullResult !== undefined) {
    if (!isCappedFullResult(fullResult)) return undefined;
    const capKb = FULL_RESULT_CAP / 1024;
    return `fullResult is capped at ${capKb} KB (its end and Refs are in result.tail); ask ${task.taskId} with ${askTool} to publish the rest as an artifact (artifact_read) if you need it.`;
  }
  if (!task.result || !isCutTail(task.result.tail)) return undefined;
  const where = task.threadRef?.machineId === RUNNER_ID ? "its hosted session" : (task.threadRef?.machineId ?? "its machine");
  return `fullResult is not stored for ${task.taskId}: only the cut tail in result.tail was kept from ${where}. Ask ${task.taskId} with ${askTool} to resend or publish as an artifact if you need the start.`;
}

/** `agents`: the lead's project's tasks, newest first, or the one `taskId` names with its whole result. */
export async function taskList(service: Service, team: string, caller: LeadCaller, call: Record<string, unknown>): Promise<Record<string, unknown>> {
  const r = caller.projectRef;
  const self = caller.agent.kind === "task" ? caller.agent.taskId : undefined;
  if (self && await service.db.transaction(team, (tx) => isReviewer(tx, self))) {
    throw new ToolError("forbidden", "Review independently. Only review_read provides earlier open findings.");
  }
  if (typeof call.taskId === "string") {
    const taskId = call.taskId;
    const read = await service.db.transaction(team, async (tx) => {
      const n = numberOf("T", taskId);
      const [row] = n === undefined ? [] : await tx<{ data: Task; full_result: string | null; turn_reports: TurnReports | null }[]>`select data, full_result, turn_reports from tasks where n = ${n}`;
      if (!row || !sameProject(row.data.projectRef, r)) {
        throw new ToolError("not_found", `There is no task ${taskId} in your bot.`, "Call `agents` without taskId.");
      }
      const storedFull = row.full_result && !row.full_result.trimStart().startsWith("…") ? row.full_result : undefined;
      const [[task], next, starting, fallback] = await Promise.all([
        decoded(tx, r, [row.data]),
        listNext(tx, r, [row.data]),
        startingOf(tx, [row.data], service.clock.now()),
        storedFull === undefined ? hostedFullFallback(tx, row.data, row.full_result ?? undefined) : Promise.resolve(undefined),
      ]);
      const missing = row.turn_reports?.prior.some(p => p.cut);
      return { task: task as Task, fullResult: wholeResult(row.turn_reports, storedFull ?? fallback, row.data.result), next, starting, missing };
    });
    const earlier = read.missing ? "An earlier report was cut on the machine. Its fullResult is not stored." : undefined;
    const parts = [read.next, earlier, fullResultNote(read.task, read.fullResult, caller), await changing(service, team, read.task)].filter((p): p is string => p !== undefined);
    return {
      tasks: withStarting([read.task], read.starting),
      // Its whole result, when the tail cuts it: only this per-task read carries it.
      ...(read.fullResult !== undefined ? { fullResult: read.fullResult } : {}),
      ...(parts.length > 0 ? { next: parts.join(" ") } : {}),
    };
  }
  const state = typeof call.state === "string" ? (call.state as TaskState) : undefined;
  const workstreamId = typeof call.workstreamId === "string" ? call.workstreamId : undefined;
  return await service.db.transaction(team, async (tx) => {
    const clauses = ["machine_id = $1", "project_id = $2"];
    const args: unknown[] = [r.machineId, r.projectId];
    if (state !== undefined) {
      args.push(state);
      clauses.push(`state = $${args.length}`);
    }
    if (workstreamId !== undefined) {
      args.push(workstreamId);
      clauses.push(`workstream_id = $${args.length}`);
    }
    const [rows, notes] = await Promise.all([
      tx.unsafe<{ data: Task }[]>(`select data from tasks where ${clauses.join(" and ")} order by n desc limit ${TASK_LIST_LIMIT + 1}`, args),
      notesFor(tx, service, caller.agent, r),
    ]);
    const listed = rows.map((row) => row.data);
    const truncated = listed.length > TASK_LIST_LIMIT;
    const raw = listed.slice(0, TASK_LIST_LIMIT);
    const [shown, next, starting] = await Promise.all([
      decoded(tx, r, raw),
      listNext(tx, r, raw),
      startingOf(tx, raw, service.clock.now()),
    ]);
    // A copy of each row is cut, never what is stored: launches, resumes and reviews read the task's own row.
    // A row with no prompt is left as it is.
    const long = (task: Task) => typeof task.prompt === "string" && task.prompt.length > LIST_PROMPT_MAX;
    const cut = shown.some(long);
    const cutRows = shown.map((task) => (long(task) ? { ...task, prompt: `${jsPrefix(task.prompt, LIST_PROMPT_MAX)}…` } : task));
    const said = [next, cut ? PROMPTS_CUT : undefined].filter((p): p is string => p !== undefined);
    // The bot's notes go first, where an agent reads them before the list.
    return { ...(notes.length > 0 ? { notes } : {}), tasks: withStarting(cutRows, starting), ...(truncated ? { truncated: true } : {}), ...(said.length > 0 ? { next: said.join(" ") } : {}) };
  });
}
