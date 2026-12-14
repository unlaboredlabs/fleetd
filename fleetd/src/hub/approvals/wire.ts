// Approvals' ports over the real hub: the node link's secret and
// gated-run commands, the hub's store, the lead's wake with a request's outcome, and the hooks other areas fill.
import type { HumanRequest, McpServer, ProjectRef } from "../../shared/contracts.ts";
import { CAP_GATED_TASK_RUN, CAP_SECRET_SINK_CHECK } from "../../shared/node_link.ts";
import type { Hub } from "../api/hub.ts";
import { leadWakes } from "../api/leads.ts";
import { requestOrder } from "../chat/about.ts";
import { readWorkstream } from "../leads/records.ts";
import { getOn } from "../people/store.ts";
import { steerTasks } from "../steer/index.ts";
import { TaskRecords } from "../tasks/records.ts";
import { nodePort } from "../link/node_port.ts";
import { mcpServers } from "../mcp_servers/index.ts";
import { events } from "../store/events.ts";
import { store } from "../store/hub_store.ts";
import type { ApprovalsDeps } from "./index.ts";
import { wakeLine } from "./outcome.ts";
import {
  type ApprovalHub,
  type ApprovalNodes,
  type ApprovalHooks,
  defaultHooks,
  type GatedOutcome,
  NodeCommandError,
  type PendingPermission,
} from "./ports.ts";
import { checkedTaskRun, enrolledIdentity } from "./task_target.ts";
import { FOLDER_REMOVED, ORDER_CLOSED } from "./rules.ts";
import { Requests } from "./store.ts";

/** A node that keeps an approved command's result for a `gated_resume` (node_link.rs `CAP_GATED_RESUME`). */
const CAP_GATED_RESUME = "gated_resume";

/** A node command's failure in approvals' terms: the link's own error carries its reason. */
function nodeError(e: unknown): NodeCommandError {
  if (e instanceof NodeCommandError) return e;
  const reason = (e as { reason?: unknown } | undefined)?.reason;
  const message = e instanceof Error ? e.message : String(e);
  return new NodeCommandError(typeof reason === "string" ? reason : "failed", message);
}

const offline = (m: string) => new NodeCommandError("offline", `${m} isn't connected to the workspace`);

function gatedOutcome(result: Record<string, unknown>): GatedOutcome {
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  return {
    ...(typeof result.exitCode === "number" ? { exitCode: result.exitCode } : {}),
    outputTail: str(result.outputTail) ?? "",
    timedOut: result.timedOut === true,
    ...(str(result.error) !== undefined ? { error: str(result.error) } : {}),
    ...(str(result.unknown) !== undefined ? { unknown: str(result.unknown) } : {}),
  };
}

export function linkNodes(hub: Hub): ApprovalNodes {
  const ask = async (m: string, frame: Record<string, unknown>) => {
    try {
      return await nodePort(hub).request(m, { ...frame, id: "pending" });
    } catch (e) {
      throw nodeError(e);
    }
  };
  return {
    async checkSecretSink(m, sink) {
      if (store(hub).machineGet(m)?.agentsMac) return `${m} is the agents' Mac and takes no secrets.`;
      if (!nodePort(hub).onLink(m)) throw offline(m);
      if (!nodePort(hub).can(m, CAP_SECRET_SINK_CHECK)) return undefined;
      const result = await ask(m, { t: "node_action", action: "secret_sink_check", sink });
      return result.ok === true ? undefined : String(result.message || `Could not check the sink on ${m}.`);
    },
    async deliverSecret(m, input) {
      const result = await ask(m, { t: "secret_deliver", ...input });
      return {
        ...(typeof result.fingerprint === "string" ? { fingerprint: result.fingerprint } : {}),
        ...(typeof result.error === "string" ? { error: result.error } : {}),
      };
    },
    async runGated(m, input) {
      return gatedOutcome(await ask(m, { t: "gated_run", ...input }));
    },
    async resumeGated(m, requestId, timeoutSec) {
      const port = nodePort(hub);
      const saved = new Requests(hub.db).record(requestId);
      if (saved?.request.taskGated && (!saved.route || saved.route.machineId !== m || !port.can(m, CAP_GATED_TASK_RUN) ||
          saved.route.enrollment !== enrolledIdentity(hub, m))) {
        throw new NodeCommandError("old", "the linked computer changed or no longer supports this command");
      }
      // Between links, the hub may see the node's sessions before its new hello: it is not back yet.
      if (!port.onLink(m)) throw offline(m);
      if (!port.can(m, CAP_GATED_RESUME)) throw new NodeCommandError("old", `fleetd on ${m} is too old to keep a command's result`);
      return gatedOutcome(await ask(m, { t: "gated_resume", requestId, timeoutSec }));
    },
    async isLinked(m) {
      return nodePort(hub).linked(m);
    },
    async answerPermission(m, threadId, requestId, decision, by) {
      try {
        await nodePort(hub).call(m, "answer", { op: "answer", sessionId: threadId, requestId, decision, ...(by ? { by } : {}) }, 15_000);
      } catch (e) {
        // executor_error: offline, not found, or the node's own failure.
        const kind = (e as { kind?: string }).kind;
        throw new NodeCommandError(kind === "not_connected" ? "offline" : kind === "thread_not_found" ? "not_found" : "failed", (e as Error).message);
      }
    },
    async pendingPermission(m, threadId) {
      return nodePort(hub).pending(m, threadId);
    },
  };
}

/** An order named on a card is a routing hint. A follow-up needs a prompt from that order's actual
 * task, or a positive answer from its active starter. A denial or withdrawal never grants access. */
function verifiedRequest(hub: Hub, request: HumanRequest, order: string): boolean {
  const r = request.projectRef;
  if (request.permission) {
    if (request.state !== "approved") return false;
    const task = TaskRecords.byThread(hub.db.conn, { machineId: r.machineId, threadId: request.permission.threadId })?.task;
    return task?.workstreamId === order && task.projectRef.machineId === r.machineId && task.projectRef.projectId === r.projectId;
  }
  if (!((request.gated || request.taskGated) && (request.state === "ran" || request.state === "failed")) && !(request.secret && request.state === "stored")) return false;
  const person = request.answeredByPerson && getOn(hub.db.conn, request.answeredByPerson.personId);
  return !!person && !person.removedAt && readWorkstream(hub.db.conn, order)?.startedBy?.personId === person.personId;
}

export function storeHub(hub: Hub, mcpServers: (project: ProjectRef) => Promise<McpServer[]>): ApprovalHub {
  const runTarget = (project: ProjectRef): { machineId: string; projectId: string; workspaceRoot?: string } => {
    const lead = hub.db.conn
      .query<{ m: string }, [string, string]>("SELECT coalesce(thread_machine, machine_id) AS m FROM leads WHERE machine_id = ? AND project_id = ?")
      .get(project.machineId, project.projectId);
    const machineId = lead?.m ?? project.machineId;
    const checkout = store(hub).checkoutGet(project, machineId, "");
    const workspaceRoot =
      checkout?.workspaceRoot ?? store(hub).workspaceRootOn(project, machineId) ?? store(hub).projectGet(project)?.workspaceRoot;
    return {
      machineId,
      projectId: checkout?.nodeProjectId ?? project.projectId,
      ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
    };
  };
  return {
    async boxKey(machineId) {
      const machine = store(hub).machineGet(machineId);
      if (!machine) return undefined;
      return machine.boxPubKey ?? null;
    },
    async workspaceRoot(project) {
      return runTarget(project).workspaceRoot;
    },
    taskClosure(orderId, taskId) {
      if (readWorkstream(hub.db.conn, orderId)?.state !== "open") return ORDER_CLOSED;
      return TaskRecords.worktreeRemoved(hub.db.conn, taskId) ? FOLDER_REMOVED : undefined;
    },
    async wakeRequest(request: HumanRequest) {
      const workstreamId = requestOrder(hub, request);
      const text = wakeLine(request);
      const verified = !!workstreamId && verifiedRequest(hub, request, workstreamId);
      leadWakes(hub).trigger(request.projectRef, {
        kind: "line", line: "request", text,
        ...(workstreamId ? { workstreamId } : {}),
        ...(verified ? { verifiedRequest: true } : {}),
      });
      if (verified && request.taskGated && request.state === "ran") {
        const { taskId } = request.taskGated;
        const task = TaskRecords.get(hub.db.conn, taskId)?.task;
        const route = new Requests(hub.db).record(request.requestId)?.route;
        if (task?.state === "done" && task.workstreamId === workstreamId && route && task.threadRef?.threadId === route.threadId &&
            task.threadRef.machineId === route.machineId && !TaskRecords.worktreeRemoved(hub.db.conn, taskId) && !steerTasks(hub).closedOrder(taskId)) {
          await steerTasks(hub).message({ projectRef: request.projectRef, by: request.answeredBy ?? "fleetd" }, taskId, text);
        }
      }
    },
    mcpServers,
    runTarget,
    resolveBot(runMachineId, nodeProjectId, threadId) {
      const byLead = hub.db.conn
        .query<{ machine_id: string; project_id: string }, [string, string]>(
          "SELECT machine_id, project_id FROM leads WHERE coalesce(thread_machine, machine_id) = ? AND thread_id = ? LIMIT 1",
        )
        .get(runMachineId, threadId);
      if (byLead) return { machineId: byLead.machine_id, projectId: byLead.project_id };
      return store(hub).botForNodeProject(runMachineId, nodeProjectId) ?? { machineId: runMachineId, projectId: nodeProjectId };
    },
    promptCurrent(project, threadId) {
      return hub.db.conn.query("SELECT 1 FROM leads WHERE machine_id = ? AND project_id = ? AND thread_id = ? AND switch_due < 3")
        .get(project.machineId, project.projectId, threadId) !== null;
    },
    threadMachine(project, threadId) {
      const lead = hub.db.conn
        .query<{ m: string }, [string, string, string]>(
          "SELECT coalesce(thread_machine, machine_id) AS m FROM leads WHERE machine_id = ? AND project_id = ? AND thread_id = ? LIMIT 1",
        )
        .get(project.machineId, project.projectId, threadId);
      return lead?.m ?? project.machineId;
    },
  };
}

/**
 * The hooks as the project-lead area fills them: each call peeks at `hub.area("project_hooks")` (its `projectHooks(hub)`,
 * D355) at runtime, so this builds before that lands and whichever starts first; a hook it doesn't fill keeps the default. An
 * area that sets `approvals(hub).deps.hooks.<name>` itself replaces the lookup for that hook.
 */
export function hooksFilled(hub: Hub, base: ApprovalHooks): ApprovalHooks {
  const filled = () => hub.peek<Partial<ApprovalHooks>>("project_hooks");
  const out = {} as Record<keyof ApprovalHooks, unknown>;
  for (const name of Object.keys(base) as (keyof ApprovalHooks)[]) {
    out[name] = (...args: unknown[]) => {
      const fill = filled()?.[name] as ((...a: unknown[]) => unknown) | undefined;
      return (fill ?? (base[name] as (...a: unknown[]) => unknown))(...args);
    };
  }
  return out as ApprovalHooks;
}

/** The real hub's approvals deps; other areas set `approvals(hub).deps.hooks` fields to theirs (D348). */
export function hubDeps(hub: Hub): ApprovalsDeps {
  const deps: ApprovalsDeps = {
    requests: new Requests(hub.db),
    prepareTask(request, route, personId) {
      const input = checkedTaskRun(hub, request, route, personId);
      return async () => gatedOutcome(await nodePort(hub).request(input.machineId, { ...input, t: "gated_task_run" }));
    },
    nodes: linkNodes(hub),
    hub: storeHub(hub, async (r) => {
      try {
        return mcpServers(hub).serversFor(r);
      } catch (e) {
        console.warn("approvals: the project's MCP servers were not read:", e);
        return [];
      }
    }),
    hooks: hooksFilled(hub, defaultHooks()),
    events: events(hub),
    clock: hub.clock,
    signal: hub.shutdown.signal,
  };
  return deps;
}
