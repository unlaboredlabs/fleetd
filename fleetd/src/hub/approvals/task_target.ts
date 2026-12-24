// A linked task is identified by its current thread, not by the bot's home or its lead's
// current machine. Never accept a computer, node project or directory from the lead.
import type { HumanRequest, ProjectRef } from "../../shared/contracts.ts";
import { CAP_GATED_TASK_RUN, type GatedTaskRun } from "../../shared/node_link.ts";
import { ToolError } from "../../shared/errors.ts";
import type { Hub } from "../api/hub.ts";
import { sha256 } from "../auth/allows.ts";
import { executors } from "../executor/index.ts";
import type { LeadCaller } from "../lead_calls/types.ts";
import { requireOrderAccount } from "../leads/order_account.ts";
import { leadOrigin } from "../leads/inputs.ts";
import { ownTurn } from "../leads/own_turn.ts";
import { LeadRecords, readWorkstream, threadOf } from "../leads/records.ts";
import { NodeCommandError } from "../link/commands.ts";
import { nodePort } from "../link/node_port.ts";
import { getOn } from "../people/store.ts";
import { archived } from "../project_lead/store.ts";
import * as repos from "../repos/store.ts";
import { LOCAL } from "../slots/board.ts";
import { slots } from "../slots/index.ts";
import { store } from "../store/hub_store.ts";
import { TaskRecords } from "../tasks/records.ts";

const same = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;
const unavailable = (message = "This agent no longer has a verified folder on a linked computer.") => new ToolError("invalid", message,
  "Check the agent and its order, then ask for a new approval. Nothing was sent to run.");

export function enrolledIdentity(hub: Hub, machineId: string) {
  const key = hub.auth.nodes.nodePubKey(machineId);
  return key && sha256(JSON.stringify([key, hub.auth.nodes.nodeFingerprint(machineId)]));
}

/** Re-read at approval, synchronously with dispatch. A previously valid task id isn't authority. */
function taskTarget(hub: Hub, bot: ProjectRef, orderId: string, taskId: string) {
  const db = hub.db.conn;
  const project = store(hub).projectGet(bot);
  const lead = new LeadRecords(hub.db).leadGet(bot);
  const order = readWorkstream(db, orderId);
  const task = TaskRecords.get(db, taskId)?.task;
  if (!lead || !project || archived(db, bot) || repos.holders(db, bot).length) throw unavailable();
  if (!order || order.state !== "open" || order.workstreamId !== orderId || !same(order.projectRef, bot)) throw unavailable();
  const finished = task?.state === "done" && !TaskRecords.worktreeRemoved(db, taskId);
  if (!task || task.taskId !== taskId || task.workstreamId !== orderId || !same(task.projectRef, bot) || !task.threadRef ||
      task.screens || task.helperOf || task.kind !== "write" || (!finished && task.state !== "running")) throw unavailable();
  const starter = order.startedBy?.personId;
  const person = starter && getOn(db, starter);
  if (!person || person.removedAt) throw unavailable();
  const { machineId, threadId } = task.threadRef;
  const machine = store(hub).machineGet(machineId);
  const enrollment = enrolledIdentity(hub, machineId);
  const expectedPlace = finished ? undefined : LOCAL;
  if (!enrollment || !machine || machine.runner || machine.agentsMac || slots(hub).placeOf(taskId) !== expectedPlace || slots(hub).placeOfThread(task.threadRef) !== expectedPlace) throw unavailable();
  if (machine.status !== "online" || !nodePort(hub).linked(machineId)) throw unavailable(`${machineId} isn't connected. Try again when it's online.`);
  if (!nodePort(hub).can(machineId, CAP_GATED_TASK_RUN)) throw unavailable(`Update fleetd on ${machineId} to run a command in this agent's folder.`);
  const thread = executors(hub).synchronizedThread(task.threadRef)?.summary;
  if (!thread) throw unavailable(`${machineId} hasn't synchronized the agent's session yet. Try again once it has.`);
  if (thread.machineId !== machineId || thread.threadId !== threadId || TaskRecords.byThread(db, task.threadRef)?.task.taskId !== taskId) throw unavailable();
  if (thread.status !== "completed" && (finished || thread.status !== "running")) throw unavailable(`The agent's session on ${machineId} doesn't match its task state.`);
  const found = task.repoId ? repos.get(db, task.repoId) : undefined;
  if (task.repoId && (!found || !same(found.project, bot))) throw unavailable();
  const repo = found?.repo;
  const original = repo?.checkout ?? bot;
  const checkout = store(hub).checkoutGet(bot, machineId, repo && !same(original, bot) ? repo.name : "");
  const projectId = checkout?.nodeProjectId ?? (original.machineId === machineId ? original.projectId : undefined);
  const workspaceRoot = checkout?.workspaceRoot ?? store(hub).projectGet(original)?.workspaceRoot;
  if (!workspaceRoot || !projectId || projectId !== thread.projectId) throw unavailable();
  return {
    enrollment, machineId, machineName: machine.name, version: machine.nodeVersion, projectId, workspaceRoot,
    threadId, orderId, taskId, starter, lead: threadOf(lead), generation: lead.sessionGeneration,
  };
}

export type TaskRoute = ReturnType<typeof taskTarget> & { binding: string; folderRemoved?: true };

/** Only an attributed lead turn may ask. Recheck after the read-only probe, before storing the card. */
export async function resolveTask(hub: Hub, caller: LeadCaller, order: string, taskId: string) {
  const bot = caller.projectRef;
  const resolve = () => {
    const origin = leadOrigin(hub, bot, caller.threadId);
    if (caller.agent.kind !== "lead" || !caller.threadId || !(origin.kind === "person" ||
        (origin.kind === "order" && origin.workstreamId === order) ||
        (origin.kind === "background" && origin.continuations?.includes(order)))) {
      throw (caller.agent.kind === "lead" && caller.threadId && ownTurn(hub, bot, caller.threadId)) || new ToolError("forbidden", "Only the lead working on this order can request a command on its writer's computer.");
    }
    requireOrderAccount(hub, bot, order);
    const route = taskTarget(hub, bot, order, taskId);
    if (route.lead.machineId !== caller.via || route.lead.threadId !== caller.threadId) throw unavailable();
    // A command on a personal order's writer's computer is asked in its starter's own turn, not another person's.
    if (origin.kind === "person" && route.starter && origin.person.personId !== route.starter) {
      throw new ToolError("forbidden", "Only the order's starter can ask for a command on its writer's computer.");
    }
    return route;
  };
  const route = resolve();
  const { machineId, projectId, threadId, orderId } = route;
  const result = await nodePort(hub).request(machineId, { t: "gated_task_target", machineId, projectId, threadId, orderId })
    .catch((error) => {
      if (error instanceof NodeCommandError && error.reason === "no_reply") throw unavailable(`${machineId} didn't answer the folder check in time.`);
      throw unavailable(`Couldn't reach ${machineId} to verify the agent's folder.`);
    });
  const { cwd, binding } = result;
  if (result.error !== undefined || result.unknown !== undefined || typeof cwd !== "string" || typeof binding !== "string" || !binding) {
    throw unavailable(`${machineId} couldn't verify the agent's working folder.`);
  }
  if (JSON.stringify(route) !== JSON.stringify(resolve())) throw unavailable();
  return { cwd, route: { ...route, binding } };
}

/** Called in the same synchronous transition as the person's approval. Nothing is queued for later delivery. */
export function checkedTaskRun(hub: Hub, r: HumanRequest, saved: TaskRoute, personId?: string): Omit<GatedTaskRun, "id"> {
  const spec = r.taskGated;
  if (!spec || !spec.cwd || r.gated || !r.workstreamId || !saved.binding) throw unavailable();
  const { binding, ...scope } = saved;
  if ("attempt" in scope) delete scope.attempt;
  const current = taskTarget(hub, r.projectRef, r.workstreamId, spec.taskId);
  if (!personId || current.starter !== personId) throw new ToolError("forbidden", "Only the person who started the order can approve this command.");
  if (spec.machineId !== current.machineId || spec.machineName !== current.machineName ||
      JSON.stringify(scope) !== JSON.stringify(current)) throw unavailable();
  const { machineId, projectId, threadId, orderId } = current;
  return { machineId, projectId, threadId, orderId, binding, cwd: spec.cwd, requestId: r.requestId, argv: spec.argv, timeoutSec: spec.timeoutSec };
}
