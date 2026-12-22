// The note a recovered task goes on with in its own thread (`task.recover`): Tasks sends it, and the private benchmark's
// controller, which has no Tasks, sends the same one.
import type { TaskRecovery, ThreadRef } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { prompts } from "../prompts/store.ts";
import { store } from "../store/hub_store.ts";
import { used } from "./recovery.ts";
import { oneLine } from "./render.ts";

/** What a dead run was doing: `last`, its thread's last action, else the thread's headline. */
export function doing(hub: Hub, thread: ThreadRef, last: string | undefined): string {
  let d = last;
  if (d === undefined) {
    try {
      d = store(hub).threadGet(thread)?.thread.headline.trim() || undefined;
    } catch (error) {
      console.warn("tasks: a dead run's headline not read:", error);
    }
  }
  return d === undefined ? "nothing it said" : oneLine(d, 200);
}

/** What `task.recover` says: why the run ended, what it was doing, and the recoveries used. */
export const recoverFields = (rec: TaskRecovery, doing: string) => ({ cause: rec.lastCauseText, doing, used: used(rec) });

export const recoverNote = (hub: Hub, thread: ThreadRef, fields: ReturnType<typeof recoverFields>) =>
  prompts(hub.db).forThread(thread.machineId, thread.threadId).render("task.recover", fields);
