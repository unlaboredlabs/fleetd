import type { Database } from "bun:sqlite";
import type { ProjectRef, Task } from "../../shared/contracts.ts";
import type { SessionChanges } from "../../shared/sessions.ts";
import type { Hub } from "../api/hub.ts";
import type { TaskPorts } from "../tasks/ports.ts";
import { TaskRecords } from "../tasks/records.ts";
import { work } from "./index.ts";
import { overlapNote, splitEnabled } from "./overlap.ts";
import { landingsSince, sameScope, scopeOfTask } from "./store.ts";

export function splitWork(db: Database, project: ProjectRef): boolean {
  const setting = db.query<{ value: string }, [string, string]>(
    "SELECT value FROM project_env WHERE machine_id = ? AND project_id = ? AND name = 'SPEED_SPLIT_WORK' AND kind = 'plain'",
  ).get(project.machineId, project.projectId);
  return splitEnabled(setting?.value, process.env.FLEETD_SPLIT_WORK);
}

export async function awareness(
  hub: Hub, task: Task, ours: SessionChanges, order: TaskPorts["workstream"], read: (peer: Task) => Promise<SessionChanges | undefined>,
): Promise<string | undefined> {
  const db = hub.db.conn;
  const scope = scopeOfTask(db, task);
  if (!scope) return overlapNote(ours, [], []);
  const owner = (peer: Task) => `${order(peer.workstreamId)?.title ?? peer.workstreamId} / ${peer.title} (${peer.taskId})`;
  const take = (id: string) => TaskRecords.get(db, id)?.task;
  const pending = new Set(work(hub).inFlightStored(scope).flatMap((item) => item.taskId ? [item.taskId] : []));
  const peers = await Promise.all([...pending].map(async (id) => {
    const peer = take(id);
    if (!peer || peer.kind !== "write" || peer.workstreamId === task.workstreamId || order(peer.workstreamId)?.state !== "open" ||
        !sameScope(scopeOfTask(db, peer), scope)) return;
    const changes = await read(peer);
    return changes && { owner: owner(peer), changes };
  }));
  const since = Date.parse(task.base?.fetchedAt ?? task.startedAt ?? task.createdAt);
  const landed = ours.upstream?.diff.length ? landingsSince(db, scope, since, 100, false).map((entry) => {
    const writer = entry.taskId && take(entry.taskId);
    return { ...entry, owner: writer ? owner(writer) : entry.prUrl ?? entry.subject };
  }) : [];
  return overlapNote(ours, peers.filter((peer) => peer !== undefined), landed);
}
