// Share links' loop: ended links' rows go a week after they end. Also registers the agents' `share_port` lead call,
// tells each machine as it links which of its ports agents' links keep (./kept.ts), and ends an agent's links when its
// order closes or it is stopped (./tools.ts endFor), which stops the servers fleetd ran for them.
import type { Hub } from "../api/hub.ts";
import { shareLinks } from "./store.ts";
import { start as startKept } from "./kept.ts";
import { endFor, registerLeadCalls } from "./tools.ts";
import { events } from "../store/events.ts";

const PRUNE_EVERY_MS = 3600_000;

export function start(hub: Hub): void {
  registerLeadCalls(hub);
  startKept(hub);
  const timer = setInterval(() => {
    try {
      shareLinks(hub).prune();
    } catch (error) {
      console.warn("share links not pruned:", error);
    }
  }, PRUNE_EVERY_MS);
  const unsubscribe = events(hub).subscribe((e) => {
    try {
      if (e.type === "task.cancelled" && e.threadId !== undefined) endFor(hub, [e.threadId], "its agent was stopped");
      const data = e.data as { workstreamId?: unknown; state?: unknown } | undefined;
      const closed = e.type === "workstream.done" || (e.type === "workstream.state" && data?.state !== "open");
      if (closed && typeof data?.workstreamId === "string" && e.machineId !== undefined && e.projectId !== undefined) {
        const threads = hub.db.conn
          .query<{ t: string }, [string, string, string]>(
            "SELECT thread_id AS t FROM tasks WHERE machine_id = ? AND project_id = ? AND workstream_id = ? AND thread_id IS NOT NULL",
          )
          .all(e.machineId, e.projectId, data.workstreamId)
          .map((r) => r.t);
        endFor(hub, threads, "its order closed");
      }
    } catch (error) {
      console.warn("share links not ended with their agent:", error);
    }
  });
  hub.shutdown.signal.addEventListener("abort", () => {
    clearInterval(timer);
    unsubscribe();
  });
}
