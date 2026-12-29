// `thread_window` (the hub's hub/time/tools.ts): a session's transcript around one item, as the machine's node keeps
// it, read through the executor's views (src/tasks/executor), which cross to the instance holding the machine's
// socket. It waits on the machine, so it holds no transaction (`outside`); a failure is the hub's own words
// (fleetd/hub/link/node_errors `fromExecutor`).
import type { ToolMap } from "fleetd/contracts";
import { fromExecutor } from "fleetd/hub/link/node_errors";
import { type Call, requireRole } from "../area.ts";
import { executors } from "../tasks/executor/index.ts";
import { requireSeenSession } from "../tasks/reads/session.ts";

/** Rows a window answers at most: the item and 25 on each side. */
const ROWS_MAX = 51;

export async function threadWindow({ service, team, caller }: Omit<Call, "tx">, input: ToolMap["thread_window"]["input"]): Promise<ToolMap["thread_window"]["output"]> {
  requireRole(caller, "read", input.machineId);
  const r = { machineId: input.machineId, threadId: input.threadId };
  await service.db.transaction(team, (tx) => requireSeenSession(tx, r));
  let rows;
  let focus;
  try {
    [rows, focus] = await executors(service).views.window(team, r, input.itemId, input.before ?? 10, input.after ?? 10);
  } catch (error) {
    throw fromExecutor(error);
  }
  return {
    ...(focus === undefined ? {} : { focus: Math.max(0, focus) }),
    items: rows.slice(0, ROWS_MAX) as never,
    next: "thread_tail shows the newest entries.",
  };
}
