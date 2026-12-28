// Helpers (the hub's tasks/helpers.ts), behind a bot's cheap-helpers switch (./ladder.ts): a writer hands its looking
// (searching code, reading files and logs, running tests) to a helper with `start_helper` (`helper_start`) and keeps
// every edit and decision. A helper is a read task like any other, in the writer's order, on Haiku, in a detached
// worktree of its own, with Read, Grep, Glob and Bash alone (./launch.ts): it can't touch the writer's files, start
// agents or call fleetd. Its end goes back to the writer as a message from it, which wakes the writer if it has ended
// its turn; its lead isn't woken by it (./follow.ts `end`). The rules and texts are the hub's (`cheap_rules`).
//
// What the hub does in memory, and what does here: its answer is sent from the end itself. Here the end adds a job
// (`tasks.helper_answer`) in its own transaction, so it is sent once per end; it waits a few seconds for a long reply's
// read whole (./kept.ts) when the end had only its last part.
import type { Task, TaskResult } from "fleetd/contracts";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { HELPER_MODEL, HELPERS_OPEN_MAX, helperAnswer, helperNext, helperPrompt, helperTitle, modelOff } from "fleetd/hub/tasks/cheap_rules";
import { ToolError } from "fleetd/shared/errors";
import { numberOf, outsideJob, type Service } from "../area.ts";
import { sendMessage } from "../leads/dm.ts";
import { steering, steerTasks } from "../leads/steer.ts";
import { offered } from "../projects/picks.ts";
import { cheapHelpersOn, repos } from "../projects/store.ts";
import { openHelpers } from "./message_wake.ts";
import { spawn } from "./spawn.ts";

export { answerLater, HELPER_ANSWER } from "./helper_answer.ts";

/** `helper_start`: starts a helper for the writer that calls, and says how its answer comes back. */
export async function startHelper(service: Service, team: string, caller: LeadCaller, question: string): Promise<Record<string, unknown>> {
  const agent = caller.agent;
  if (agent.kind !== "task") throw new ToolError("invalid", "start_helper is a writer's call, and this call comes from no task.");
  const r = caller.projectRef;
  const asked = await service.db.transaction(team, async (tx) => {
    const writer = await steerTasks(service).tasks.task(tx, agent.taskId);
    if (!writer) throw new ToolError("not_found", `No task ${agent.taskId}.`);
    if (writer.kind !== "write" || writer.helperOf !== undefined) {
      throw new ToolError("forbidden", `${writer.taskId} is a ${writer.helperOf !== undefined ? "helper" : writer.kind} task, and only writers start helpers.`, "Do the looking yourself.");
    }
    if (!(await cheapHelpersOn(tx, r))) throw new ToolError("forbidden", "Cheap helpers are off for this bot.", "Do the looking yourself.");
    const off = modelOff(await offered(tx), HELPER_MODEL, "helpers run on it");
    if (off !== undefined) throw new ToolError("invalid", `${off}.`, "Do the looking yourself, and tell your lead.");
    const open = await openHelpers(tx, writer.taskId);
    if (open.length >= HELPERS_OPEN_MAX) {
      throw new ToolError(
        "forbidden",
        `${writer.taskId} has ${open.length} helpers at work (${open.join(", ")}), the most at once.`,
        "Wait for their answers (end your turn: each wakes you), or do this looking yourself.",
      );
    }
    const repo = writer.repoId !== undefined ? (await repos.of(tx, r)).find((x) => x.repoId === writer.repoId)?.name : undefined;
    return { writer, repo };
  });
  const { writer, repo } = asked;
  const { task } = await spawn(service, team, r, {
    workstreamId: writer.workstreamId,
    title: helperTitle(question),
    kind: "read",
    prompt: helperPrompt(question, writer),
    model: HELPER_MODEL,
    helperOf: writer.taskId,
    ...(repo !== undefined ? { repo } : {}),
  });
  if (task.state === "failed") throw new ToolError("failed", `${task.taskId} didn't start: ${task.result?.tail ?? "no reason given"}`, "Do the looking yourself.");
  return { taskId: task.taskId, next: helperNext(task.taskId) };
}

/** `tasks.helper_answer`: the helper's result, whole when it has one, as a message from it to its writer. */
export const helperAnswerJob = outsideJob(async ({ service, team }, job) => {
  const { task: taskId, at } = job.data as { task: string; at: string };
  await steering(service, team, async (run) => {
    const [row] = await run.tx<{ data: Task; full: string | null }[]>`select data, full_result as full from tasks where n = ${numberOf("T", taskId) ?? 0}`;
    const helper = row?.data;
    // Continued and ended again since: that end has its own job.
    if (!helper?.helperOf || helper.endedAt !== at || !helper.result) return;
    const result: TaskResult = helper.result;
    const sent = await sendMessage(run, helper, [helper.helperOf], helperAnswer(helper, result, row?.full ?? undefined));
    const refused = sent.to.find((x) => x.outcome === "refused");
    if (refused) console.warn(`tasks: ${taskId}'s answer not taken by ${helper.helperOf}: ${refused.detail ?? "refused"}`);
  });
});
