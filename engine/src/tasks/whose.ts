import type { Tx } from "../area.ts";
import { workstreamGet } from "../orders/workstreams.ts";
import type { Whose } from "../plugs/tasks.ts";

/** Whose work an order's task is: its bot, and the person who started the order. */
export async function whoseTask(tx: Tx, task: { projectRef: { projectId: string }; workstreamId: string }): Promise<Whose> {
  const person = (await workstreamGet(tx, task.workstreamId))?.startedBy?.personId;
  return { projectId: task.projectRef.projectId, ...(person ? { personId: person } : {}) };
}
