// A linked task is identified by its current thread, not by the bot's home or its lead's
// current machine. Never accept a computer, node project or directory from the lead.
import type { HumanRequest, ProjectRef } from "../../shared/contracts.ts";
import { CAP_GATED_TASK_RUN, type GatedTaskRun } from "../../shared/node_link.ts";
import { ToolError } from "../../shared/errors.ts";
import type { Hub } from "../api/hub.ts";
import { executors } from "../executor/index.ts";
import type { LeadCaller } from "../lead_calls/types.ts";
import { requireOrderAccount } from "../leads/order_account.ts";
import { leadOrigin } from "../leads/inputs.ts";
import { readWorkstream } from "../leads/records.ts";
import { nodePort } from "../link/node_port.ts";
import { getOn } from "../people/store.ts";
import { archived } from "../project_lead/store.ts";
import * as repos from "../repos/store.ts";
import { LOCAL } from "../slots/board.ts";
import { slots } from "../slots/index.ts";
import { store } from "../store/hub_store.ts";
import { TaskRecords } from "../tasks/records.ts";

const same = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;
const unavailable = () => new ToolError("invalid", "This agent no longer has a verified folder on a linked computer.",
  "Check the agent and its order, then ask for a new approval. Nothing was sent to run.");

/** Re-read at approval, synchronously with dispatch. A previously valid task id isn't authority. */
function taskTarget(hub: Hub, bot: ProjectRef, orderId: string, taskId: string) {
  const db = hub.db.conn;
  const project = store(hub).projectGet(bot);
  const order = readWorkstream(db, orderId);
  const task = TaskRecords.get(db, taskId)?.task;
  if (!project || archived(db, bot) || repos.holders(db, bot).length || !order || order.state !== "open" || order.workstreamId !== orderId || !same(order.projectRef, bot) ||
      !task || task.taskId !== taskId || task.workstreamId !== orderId || !same(task.projectRef, bot) || !task.threadRef ||
      task.screens || task.helperOf || task.kind !== "write" || task.state !== "running") throw unavailable();
  const starter = order.startedBy?.personId;
  if (starter) {
    const person = getOn(db, starter);
    if (!person || person.removedAt) throw unavailable();
  }
  const { machineId, threadId } = task.threadRef;
  const machine = store(hub).machineGet(machineId);
  const place = slots(hub).placeOf(taskId);
  if (!machine || machine.runner || machine.agentsMac || machine.status !== "online" || (place && place !== LOCAL) ||
      !nodePort(hub).linked(machineId) || !nodePort(hub).can(machineId, CAP_GATED_TASK_RUN)) throw unavailable();
  const thread = executors(hub).synchronizedThread(task.threadRef)?.summary;
  if (!thread || thread.machineId !== machineId || thread.threadId !== threadId || thread.status !== "running" || TaskRecords.byThread(db, task.threadRef)?.task.taskId !== taskId) throw unavailable();
  const found = task.repoId ? repos.get(db, task.repoId) : undefined;
  if (task.repoId && (!found || !same(found.project, bot))) throw unavailable();
  const repo = found?.repo;
  const original = repo?.checkout ?? bot;
  const checkout = store(hub).checkoutGet(bot, machineId, repo && !same(original, bot) ? repo.name : "");
  const projectId = checkout?.nodeProjectId ?? (original.machineId === machineId ? original.projectId : undefined);
  const workspaceRoot = checkout?.workspaceRoot ?? store(hub).projectGet(original)?.workspaceRoot;
  if (!workspaceRoot || !projectId || projectId !== thread.projectId) throw unavailable();
  return { machineId, machineName: machine.name, projectId, workspaceRoot, threadId, orderId, taskId, attempt: task.attempt, starter };
}

export type TaskRoute = ReturnType<typeof taskTarget> & { binding: string };

/** Only an attributed lead turn may ask. Recheck after the read-only probe, before storing the card. */
export async function resolveTask(hub: Hub, caller: LeadCaller, order: string, taskId: string) {
  const bot = caller.projectRef;
  const resolve = () => {
    const origin = leadOrigin(hub, bot, caller.threadId);
    if (caller.agent.kind !== "lead" || !caller.threadId || !(origin.kind === "person" ||
        (origin.kind === "order" && origin.workstreamId === order) ||
        (origin.kind === "background" && origin.continuations?.includes(order)))) {
      throw new ToolError("forbidden", "Only the lead working on this order can request a command on its writer's computer.");
    }
    requireOrderAccount(hub, bot, order, caller.agent, origin);
    const route = taskTarget(hub, bot, order, taskId);
    if (!route.starter) throw unavailable();
    return route;
  };
  const route = resolve();
  const { machineId, projectId, threadId, orderId } = route;
  const result = await nodePort(hub).request(machineId, { t: "gated_task_target", machineId, projectId, threadId, orderId })
    .catch(() => { throw unavailable(); });
  const { cwd, binding } = result;
  if (result.error || typeof cwd !== "string" || typeof binding !== "string" || !binding ||
      JSON.stringify(route) !== JSON.stringify(resolve())) throw unavailable();
  return { cwd, route: { ...route, binding } };
}

/** Called in the same synchronous transition as the person's approval. Nothing is queued for later delivery. */
export function checkedTaskRun(hub: Hub, r: HumanRequest, saved: TaskRoute, personId?: string): Omit<GatedTaskRun, "id"> {
  const spec = r.gated;
  const target = spec?.target;
  if (!target || !spec.cwd || spec.secretEnv || !r.workstreamId || !saved.binding) throw unavailable();
  const { binding, ...scope } = saved;
  const current = taskTarget(hub, r.projectRef, r.workstreamId, target.taskId);
  if (!personId || current.starter !== personId) throw new ToolError("forbidden", "Only the person who started the order can approve this command.");
  if (target.machineId !== current.machineId || target.machineName !== current.machineName ||
      JSON.stringify(scope) !== JSON.stringify(current)) throw unavailable();
  const { machineId, projectId, threadId, orderId } = current;
  return { machineId, projectId, threadId, orderId, binding, cwd: spec.cwd, requestId: r.requestId, argv: spec.argv, timeoutSec: spec.timeoutSec };
}
