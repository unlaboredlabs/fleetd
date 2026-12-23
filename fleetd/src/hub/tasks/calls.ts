// The task lead calls (tools.rs `lead_call`): the lead's spawn_agent,
// agents, message_agent and stop_agent, and a task's own ask_lead, brief_read, wait_ci and start_helper.
import type { ProjectRef, Task, TaskState } from "../../shared/contracts.ts";
import { internalError, ToolError } from "../../shared/errors.ts";
import type { Hub } from "../api/hub.ts";
import { leadCalls } from "../lead_calls/index.ts";
import { type LaunchAt, requireTurnAccount } from "../leads/order_account.ts";
import { orderChips } from "../leads/chips.ts";
import { modelOf } from "./ports.ts";
import { check } from "../lead_calls/policy.ts";
import type { LeadCall, LeadCaller } from "../lead_calls/types.ts";
import { sortedJson } from "../mcp/rpc.ts";
import { notes as botNotes } from "../steer/dm.ts";
import { QUEUED_AT_START } from "../steer/index.ts";
import { jsPrefix } from "../../shared/text.ts";
import { line as baseLine } from "./base.ts";
import { openCiWaits, waitCi, waitsNote } from "./ci_wait.ts";
import { pullRequest } from "./pull_request.ts";
import { startHelper } from "./helpers.ts";
import { ledRoutine } from "./ladder.ts";
import { type SpawnInput, type Tasks, tasks as tasksOf } from "./index.ts";

const TASK_LIST_LIMIT = 50;
/** A task's prompt in a list, at most. */
export const LIST_PROMPT_MAX = 300;

export const LEAD_CALL_OPS = [
  "task_spawn",
  "task_list",
  "task_message",
  "task_cancel",
  "ask_lead",
  "brief_read",
  "wait_ci",
  "pull_request",
  "helper_start",
] as const;

const sameProject = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;

/** What a task's `repoId` names, when the project has several repos: `Repos: R1 api, R4 web.` */
function reposLine(t: Tasks, r: ProjectRef): string | undefined {
  const repos = t.reposOf(r);
  return repos.length > 1 ? `Repos: ${repos.map((repo) => `${repo.repoId} ${repo.name}`).join(", ")}.` : undefined;
}

/** `agents`' next: the project's repos, and each done task's open waits, so the lead leaves its wake to wait_ci. */
function listNext(hub: Hub, t: Tasks, r: ProjectRef, listed: Task[]): string | undefined {
  const open = openCiWaits(hub.db.conn);
  const waits = listed.filter((x) => x.state === "done").flatMap((x) => {
    const urls = open.get(x.taskId);
    return urls ? [waitsNote(x.taskId, urls)] : [];
  });
  const parts = [reposLine(t, r), ...waits].filter((p): p is string => p !== undefined);
  return parts.length === 0 ? undefined : parts.join(" ");
}

/** The bot's notes (`agent_message` to the bot) for a task's `agents`, a review's aside: none for a lead, which has
 * each one's quiet copy already. */
function notesFor(hub: Hub, t: Tasks, agent: LeadCaller["agent"], r: ProjectRef): string[] {
  if (agent.kind !== "task" || t.get(agent.taskId)?.kind === "review") return [];
  return botNotes(hub.db, r, hub.clock.now());
}

/** The policy's refusal of a task's own call from no task (the registry checked it already; this is its fallback). */
function refusedFor(agent: LeadCaller["agent"], op: string): never {
  check(agent, op);
  throw new ToolError("forbidden", `${op} comes from a task's own session.`);
}

const frame = (task: Task, next?: string) => ({ task, ...(next !== undefined ? { next } : {}) });

const internal = (error: unknown) => {
  if (error instanceof ToolError) return error;
  console.error("task lead call failed:", error);
  return internalError(error);
};

/** One task lead call, attributed: the result without its `op`. */
export async function leadCall(hub: Hub, t: Tasks, caller: LeadCaller, call: LeadCall): Promise<Record<string, unknown>> {
  const agent = caller.agent;
  const c = call as Record<string, unknown>;
  switch (call.op) {
    case "ask_lead": {
      if (agent.kind !== "task") return refusedFor(agent, "ask_lead");
      const ask = t.askLead(agent.taskId, String(c.question));
      return {
        ...ask,
        next: "Asked. Carry on with what you can; your lead's answer arrives as a message. If you can't go on without it, end your turn with what you have: the answer continues this thread.",
      };
    }
    case "brief_read":
      if (agent.kind !== "task") return refusedFor(agent, "brief_read");
      return t.briefRead(agent.taskId);
    case "pull_request":
      if (agent.kind !== "task") return refusedFor(agent, "pull_request");
      return pullRequest(t, caller, agent.taskId, c);
    case "wait_ci":
      if (agent.kind !== "task") return refusedFor(agent, "wait_ci");
      try {
        return waitCi(t, hub.db.conn, hub.clock.now(), agent.taskId, String(c.url), c.merged === true);
      } catch (error) {
        throw internal(error);
      }
    case "helper_start":
      if (agent.kind !== "task") return refusedFor(agent, "helper_start");
      return await startHelper(hub, t, caller, String(c.question));
  }
  const lead = { projectRef: caller.projectRef, by: caller.by };
  const r = lead.projectRef;
  switch (call.op) {
    case "task_spawn": {
      const { op: _op, ...input } = c;
      const spawn = input as unknown as SpawnInput;
      const chips = orderChips(hub, spawn.workstreamId);
      if (chips.length) spawn.chipBound = true;
      else if (ledRoutine(hub.db.conn, r, spawn)) spawn.routine = true;
      requireTurnAccount(hub, caller, spawn.workstreamId, undefined, await spawnLaunch(hub, t, r, spawn));
      const asked = !chips.length && spawn.kind === "review" && (spawn.model !== undefined || spawn.reasoning !== undefined || spawn.profile !== undefined);
      const spawnKey = new Bun.CryptoHasher("sha256").update(sortedJson(call)).digest("hex");
      const spawned = await t.spawnNoted({ ...lead, chips }, spawn, spawnKey, caller.missingSpawn);
      const task = spawned.task;
      if ("reused" in spawned) return frame(task, "An identical request already created this agent in the last five minutes. No second agent was started.");
      const based = task.base ? `Its worktree is ${baseLine(task.base, t.nowIso())}.` : undefined;
      const also = await t.alsoWriting(task, spawned.observed);
      // With several repos, which one it works in.
      const repos = t.reposOf(r);
      const repo = repos.length > 1 ? repos.find((x) => x.repoId === task.repoId) : undefined;
      const requested = [spawn.size && `size ${spawn.size}`, spawn.fresh && "fresh"].filter(Boolean).join(" and ");
      const ignored = requested ? `This workspace runs agents on its own machines: ${requested} ignored.` : undefined;
      const parts = [ignored, repo ? `It works in repo ${repo.name}.` : undefined, based, t.queuedNext(task), also, spawned.note].filter(
        (p): p is string => p !== undefined,
      );
      let next = parts.length > 0 ? parts.join(" ") : undefined;
      if (asked) {
        const why = "A manual review uses the bot's Agents pick. Assign train reviewers on the writer.";
        next = next !== undefined ? `${why} ${next}` : why;
      }
      return frame(task, next);
    }
    case "task_list": {
      if (agent.kind === "task" && hub.db.conn.query("SELECT 1 FROM review_tasks WHERE task_id = ?").get(agent.taskId)) {
        throw new ToolError("forbidden", "Review independently. Only review_read provides earlier open findings.");
      }
      try {
        if (typeof c.taskId === "string") {
          const task = t.get(c.taskId);
          if (!task || !sameProject(task.projectRef, r)) {
            throw new ToolError("not_found", `There is no task ${c.taskId} in your bot.`, "Call `agents` without taskId.");
          }
          const changing = await t.changing(task, agent.kind === "task" && agent.taskId === task.taskId);
          const parts = [listNext(hub, t, r, [task]), changing].filter((p): p is string => p !== undefined);
          const next = parts.length > 0 ? parts.join(" ") : undefined;
          // Its whole result, when the tail cuts it: only this per-task read carries it.
          const fullResult = t.fullResult(task.taskId);
          const pendingQuestions = agent.kind === "lead" ? t.questions(task.taskId) : [];
          return { tasks: [task], ...(pendingQuestions.length ? { pendingQuestions } : {}), ...(fullResult !== undefined ? { fullResult } : {}), ...(next !== undefined ? { next } : {}) };
        }
        const listed = t.list({
          projectRef: r,
          ...(typeof c.state === "string" ? { state: c.state as TaskState } : {}),
          ...(typeof c.workstreamId === "string" ? { workstreamId: c.workstreamId } : {}),
          limit: TASK_LIST_LIMIT + 1,
        });
        const truncated = listed.length > TASK_LIST_LIMIT;
        const shown = listed.slice(0, TASK_LIST_LIMIT);
        const next = listNext(hub, t, r, shown);
        // The bot's notes go first, where an agent reads them before the list.
        const notes = notesFor(hub, t, agent, r);
        // A list cuts each prompt (reviews' run to thousands of characters): one task by taskId has its prompt whole.
        const cut = shown.some((task) => task.prompt.length > LIST_PROMPT_MAX);
        const rows = shown.map((task) => (task.prompt.length > LIST_PROMPT_MAX ? { ...task, prompt: `${jsPrefix(task.prompt, LIST_PROMPT_MAX)}…` } : task));
        const said = [next, cut ? `Prompts past ${LIST_PROMPT_MAX} characters are cut: agents with taskId gives one whole.` : undefined].filter((p): p is string => p !== undefined);
        return { ...(notes.length > 0 ? { notes } : {}), tasks: rows, ...(truncated ? { truncated: true } : {}), ...(said.length > 0 ? { next: said.join(" ") } : {}) };
      } catch (error) {
        throw internal(error);
      }
    }
    case "task_message": {
      const target = t.get(String(c.taskId));
      if (!target || !sameProject(r, target.projectRef)) throw new ToolError("not_found", `No task ${String(c.taskId)} in this bot.`, "Call `agents`.");
      requireTurnAccount(hub, caller, target.workstreamId, target);
      // This fallback has no steer receipt and cannot settle an ask.
      if (c.answerTo !== undefined) throw new ToolError("failed", "Answer delivery is unavailable until steering starts.");
      const task = await t.message(lead, String(c.taskId), String(c.message));
      return frame(task, task.state === "queued" && !task.threadRef ? QUEUED_AT_START : undefined);
    }
    case "task_cancel": {
      const { task, said } = await t.stop(lead, String(c.taskId), typeof c.reason === "string" ? c.reason : undefined);
      return frame(task, said);
    }
    default:
      throw new ToolError("invalid", "Not a task call.", "Use spawn_agent, agents, message_agent or stop_agent.");
  }
}

/** Registers the task lead calls on the hub's registry (wire.rs `register_lead_calls`). */
export function registerLeadCalls(hub: Hub): void {
  const calls = leadCalls(hub);
  for (const op of LEAD_CALL_OPS) {
    // The steer area's `task_message` goes through its steers, as the Rust hub's steer::wire replaces this one.
    if (op === "task_message" && calls.handler(op)) continue;
    calls.register(op, (caller, call) => leadCall(hub, tasksOf(hub), caller, call));
  }
}

/** Where a spawn's agent would launch: the model of the profile it would get, on the machine its checkout is on (the
 * lead's, once the bot moved); undefined when that can't be read yet (the spawn then refuses on its own). */
async function spawnLaunch(hub: Hub, t: Tasks, r: ProjectRef, spawn: SpawnInput): Promise<LaunchAt | undefined> {
  try {
    const profile = t.ports.spawnProfile(r, spawn);
    const model = modelOf(hub, r, profile);
    return model === undefined ? undefined : { model, machine: await t.spawnMachine(r, spawn) };
  } catch {
    return undefined;
  }
}
