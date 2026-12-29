// A task's own `ask_lead` and `brief_read` (the hub's hub/tasks/calls.ts and its Tasks' `askLead` and `briefRead`),
// and the question's state other paths read.
//
// What the hub keeps in memory, and where it is here:
// - `asking`, the tasks whose run asked and waits on its lead's answer: a continue is held back and a cap's pause
//   passes it by. Here the task row's `asking`.
// - `asked`, the tasks whose question no message has answered, with when they asked; it outlives the run's end.
//   Here the task row's `asked_ms`, with each outstanding question kept separately in task_questions.
// The hub drops them from its sets wherever it ends a run, recovers a task, continues or cancels it. Here a trigger
// on the task's row clears `asking` and `asked_ms` with the row's own write, and what answers a
// question (a matching receipt) calls `answered` (./question.ts) in its transaction.
// - The hub's one lock, under which a run's end and its question come one after the other. Here the question may
//   reach one instance after another's follower wrote that run's end, with nothing left to end its wait: so the ask
//   takes the task's row and keeps `asking` only for a task that is live or whose thread still runs, and the
//   follower ends the wait of a queued task when it meets its run's end (../follow.ts). A task never waits queued
//   on a question whose run is gone.
import type { Task } from "fleetd/contracts";
import { check } from "fleetd/hub/lead_calls/policy";
import type { CallerAgent, LeadCaller } from "fleetd/hub/lead_calls/types";
import { agentBrief } from "fleetd/hub/leads/steps_text";
import { taskWaitingLines } from "fleetd/hub/tasks/render";
import { ToolError } from "fleetd/shared/errors";
import { numberOf, type Service, type Tx } from "../../area.ts";
import { wakeLead } from "../../leads/lead_wakes.ts";
import { workstreamGet } from "../../orders/workstreams.ts";
import * as store from "../executor/store.ts";

const ASKED_NEXT =
  "Asked. Carry on with what you can; your lead's answer arrives as a message. If you can't go on without it, end your turn with what you have: the answer continues this thread.";

/** The policy's refusal of a task's own call from no task (the dispatcher checked it already; this is its fallback). */
export function refusedFor(agent: CallerAgent, op: string): never {
  check(agent, op);
  throw new ToolError("forbidden", `${op} comes from a task's own session.`);
}

/** The task as its row has it; `lock` takes the row. */
export async function taskRow(tx: Tx, taskId: string, lock = false): Promise<Task | undefined> {
  const n = numberOf("T", taskId);
  if (n === undefined) return undefined;
  const [row] = await (lock ? tx<{ data: Task }[]>`select data from tasks where n = ${n} for update` : tx<{ data: Task }[]>`select data from tasks where n = ${n}`);
  return row?.data;
}

/** `ask_lead`: the lead is woken with the question, and the task waits on its answer; `message_agent` answers. */
export async function askLead(service: Service, team: string, caller: LeadCaller, call: Record<string, unknown>): Promise<Record<string, unknown>> {
  const agent = caller.agent;
  if (agent.kind !== "task") return refusedFor(agent, "ask_lead");
  const question = String(call.question);
  return await service.db.transaction(team, async (tx) => {
    const task = await taskRow(tx, agent.taskId, true);
    if (!task) throw new ToolError("not_found", `No task ${agent.taskId}.`);
    const n = numberOf("T", task.taskId);
    // Its run waits on the answer while it is there: the end of a live task's run is still to be written, and ends
    // the wait. One whose end the follower wrote before its question got here waits on nothing, unless its thread
    // runs on: the question stands for a message to answer, and holds the task's going on back no longer.
    const live = task.state === "running" || task.state === "idle";
    const waits = live || (task.threadRef !== undefined && (await store.thread(tx, task.threadRef))?.thread.status === "running");
    const questionId = crypto.randomUUID();
    const now = service.clock.now();
    await tx`insert into task_questions (task_id, question_id, asked_ms, question) values (${task.taskId}, ${questionId}, ${now}, ${question})`;
    const set = await tx`update tasks set asking = ${waits}, asked_ms = ${now} where n = ${n ?? null} returning 1`;
    if (set.length !== 1) throw new Error(`task ${task.taskId}'s question was not kept`);
    const text = `${taskWaitingLines(task.taskId, task.title, question)}\nAnswer with message_agent, answerTo: ${questionId}.`;
    await wakeLead(tx, service.clock, task.projectRef, { kind: "line", line: "task_waiting", workstreamId: task.workstreamId, text });
    return { taskId: task.taskId, questionId, next: ASKED_NEXT };
  });
}

/** `brief_read`: the task's workstream's brief, whole but for its hidden steps, which never reach an agent. */
export async function briefRead(service: Service, team: string, caller: LeadCaller): Promise<Record<string, unknown>> {
  const agent = caller.agent;
  if (agent.kind !== "task") return refusedFor(agent, "brief_read");
  return await service.db.transaction(team, async (tx) => {
    const task = await taskRow(tx, agent.taskId);
    if (!task) throw new ToolError("not_found", `No task ${agent.taskId}.`);
    const w = await workstreamGet(tx, task.workstreamId);
    if (!w) throw new ToolError("not_found", `No workstream ${task.workstreamId}.`);
    return {
      workstreamId: w.workstreamId,
      title: w.title,
      ...(w.brief ? { brief: agentBrief(w.brief) } : { next: "Your workstream has no brief yet: your task message is all there is." }),
    };
  });
}
