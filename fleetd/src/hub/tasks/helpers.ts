// Helpers, behind a bot's cheap-helpers switch (tasks/ladder.ts): a writer hands its looking (searching code, reading
// files and logs, running tests) to a helper with `start_helper` (`helper_start`) and keeps every edit and decision.
// A helper is a fleetd read task like any other, in the writer's order, on Haiku, in a detached worktree of its own,
// with Read, Grep, Glob and Bash alone: it can't touch the writer's files, start agents or call fleetd. Its result goes
// back to the writer as a message from it, which wakes the writer if it has ended its turn; its lead isn't woken.
import type { Task } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import type { Hub } from "../api/hub.ts";
import type { LeadCaller } from "../lead_calls/types.ts";
import { cheapHelpersOn } from "../project_lead/store.ts";
import { offered } from "../projects/picks.ts";
import type { Tasks } from "./index.ts";
import { HELPER_MODEL, HELPERS_OPEN_MAX, helperNext, helperPrompt, helperTitle, modelOff } from "./cheap_rules.ts";

const LIVE = new Set<Task["state"]>(["queued", "running", "idle"]);

/** Starts a helper for the writer that calls, and says how its answer comes back. */
export async function startHelper(hub: Hub, t: Tasks, caller: LeadCaller, question: string) {
  const agent = caller.agent;
  if (agent.kind !== "task") throw new ToolError("invalid", "start_helper is a writer's call, and this call comes from no task.");
  const writer = t.get(agent.taskId);
  if (!writer) throw new ToolError("not_found", `No task ${agent.taskId}.`);
  if (writer.kind !== "write" || writer.helperOf !== undefined) {
    throw new ToolError("forbidden", `${writer.taskId} is a ${writer.helperOf !== undefined ? "helper" : writer.kind} task, and only writers start helpers.`, "Do the looking yourself.");
  }
  const r = writer.projectRef;
  if (!cheapHelpersOn(hub.db.conn, r)) {
    throw new ToolError("forbidden", "Cheap helpers are off for this bot.", "Do the looking yourself.");
  }
  const off = modelOff(offered(hub), HELPER_MODEL, "helpers run on it");
  if (off !== undefined) throw new ToolError("invalid", `${off}.`, "Do the looking yourself, and tell your lead.");
  const open = t.list({ projectRef: r, workstreamId: writer.workstreamId, limit: 500 }).filter((x) => x.helperOf === writer.taskId && LIVE.has(x.state));
  if (open.length >= HELPERS_OPEN_MAX) {
    throw new ToolError(
      "forbidden",
      `${writer.taskId} has ${open.length} helpers at work (${open.map((x) => x.taskId).join(", ")}), the most at once.`,
      "Wait for their answers (end your turn: each wakes you), or do this looking yourself.",
    );
  }
  const repo = writer.repoId !== undefined ? t.reposOf(r).find((x) => x.repoId === writer.repoId)?.name : undefined;
  const task = await t.spawn(
    { projectRef: r, by: caller.by },
    {
      workstreamId: writer.workstreamId,
      title: helperTitle(question),
      kind: "read",
      prompt: helperPrompt(question, writer),
      model: HELPER_MODEL,
      helperOf: writer.taskId,
      ...(repo !== undefined ? { repo } : {}),
    },
  );
  if (task.state === "failed") throw new ToolError("failed", `${task.taskId} didn't start: ${task.result?.tail ?? "no reason given"}`, "Do the looking yourself.");
  return {
    taskId: task.taskId,
    next: helperNext(task.taskId),
  };
}
