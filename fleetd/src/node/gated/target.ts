// Only the linked node can say which directory its worker is actually using. Resolve it again
// immediately before running: a session moved, recreated or replaced at the same path isn't it.
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, statSync } from "node:fs";
import { confine } from "../cmd/index.ts";
import type { GatedResult, GatedTaskTarget, GatedTaskRun } from "../../shared/node_link.ts";
import type { GatedRun } from "../wire.ts";
import type { SessionRow } from "../sessions/store.ts";

// A fresh node instance cannot inherit outstanding approvals from another computer with the same name.
const instance = randomUUID();

type NodeLocation = { machineId: string; roots: string[]; hubId: string; fingerprint?: string | undefined };

function taskLocation(row: SessionRow, node: NodeLocation, dispatch: boolean) {
  const { local, summary } = row;
  const finished = dispatch && summary.status === "idle" && summary.latestRun?.status === "completed";
  if ((!finished && summary.status !== "running") || local.role !== "worker" || local.superseded || local.hosted || local.allowedOnly || !local.started) return;
  if (!local.baseRef || !local.branch || summary.worktreePath !== local.cwd) return;
  if (!lstatSync(local.cwd).isDirectory()) return;
  const cwd = confine(local.cwd, node.roots);
  if (typeof cwd !== "string") return;
  const stat = statSync(cwd, { bigint: true });
  const binding = createHash("sha256").update(JSON.stringify([
    instance, node.hubId, node.machineId, node.fingerprint, local.branch, summary.sessionId, summary.projectId, summary.createdAt, local.orderId, local.workspaceRoot, local.cwd,
    cwd, String(stat.dev), String(stat.ino), String(stat.birthtimeNs),
  ])).digest("hex");
  return { cwd, binding };
}

export type TaskFrame = ({ t: "gated_task_target" } & GatedTaskTarget) | ({ t: "gated_task_run" } & GatedTaskRun);
type Directory = {
  session(id: string): SessionRow | undefined;
  project(id: string): { workspaceRoot: string } | undefined;
};

export async function taskCommand(
  frame: TaskFrame, node: NodeLocation, store: Directory | undefined,
  run: (command: GatedRun) => Promise<GatedResult>,
): Promise<GatedResult> {
  const { id, machineId, projectId, orderId, threadId } = frame;
  const reply = { id, exitCode: null, timedOut: false, outputTail: "" };
  const refused = { ...reply, error: "The linked agent or its working folder has changed or is unavailable." };
  if (!node.hubId || !store || machineId !== node.machineId || !projectId || !threadId || !orderId || "secretEnv" in frame) return refused;
  let target;
  try {
    const row = store.session(threadId);
    if (!row || row.summary.sessionId !== threadId || row.summary.projectId !== projectId || row.local.orderId !== orderId ||
        store.project(projectId)?.workspaceRoot !== row.local.workspaceRoot) return refused;
    target = taskLocation(row, node, frame.t === "gated_task_run");
  } catch {
    return refused;
  }
  if (!target) return refused;
  if (frame.t === "gated_task_target") return { ...reply, ...target };
  const { argv, cwd, timeoutSec, requestId, binding } = frame;
  if (target.cwd !== cwd || target.binding !== binding || !/^Q[1-9][0-9]*$/.test(requestId)) return refused;
  // Whitelist the executable fields: no order, project, secret or environment lookup on this route.
  return run({ id, argv, cwd, timeoutSec, requestId });
}
