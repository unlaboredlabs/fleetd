// `chat_reads_get` and `chat_reads_set`: how far a person has read each chat and which they marked unread by hand, the same on
// each of their devices. A set that changes a mark announces `chat.reads`, which only that person's devices see.
import type { ChatRead, ChatReadsSetInput, ProjectRef } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller, Registry } from "../api/registry.ts";
import { allows, isoMs } from "../auth/index.ts";
import { me } from "../sidebar_order/store.ts";
import { events } from "../store/events.ts";
import { putRead, readOf, readsOf } from "./store.ts";

const id = (r: ProjectRef) => `${r.machineId}/${r.projectId}`;

/** The chats `caller` has: every bot still there on a machine the key reads. */
function theirs(hub: Hub, caller: Caller): (r: ProjectRef) => boolean {
  const there = new Set(
    hub.db.conn
      .query<{ machine_id: string; project_id: string }, []>("SELECT machine_id, project_id FROM projects")
      .all()
      .map((p) => `${p.machine_id}/${p.project_id}`),
  );
  return (r) => there.has(id(r)) && allows(caller, "read", r.machineId);
}

export function register(tools: Registry): void {
  tools.add("chat_reads_get", (hub, caller) => {
    const person = me(hub, caller);
    if (person === undefined) return { reads: [] };
    const has = theirs(hub, caller);
    return { reads: readsOf(hub.db.conn, person).filter((r) => has(r.projectRef)) };
  });

  tools.add("chat_reads_set", (hub, caller, input: ChatReadsSetInput) => {
    const person = me(hub, caller);
    if (person === undefined) {
      throw new ToolError(
        "forbidden",
        "Only a person has read marks, from one of their own devices.",
        "Pair the app as yourself, then open a chat.",
      );
    }
    const has = theirs(hub, caller);
    const { reads, moved } = hub.db.transaction((conn) => {
      const newest = conn.query<{ seq: number | null }, [string, string]>(
        "SELECT MAX(seq) AS seq FROM chat_messages WHERE machine_id = ? AND project_id = ?",
      );
      let moved = false;
      const kept = new Map<string, ChatRead>();
      for (const { projectRef: r, seq, unread } of input.reads) {
        if (!has(r)) continue;
        // Never past what the chat holds: a mark from before the hub was restored would hide what comes next.
        const upTo = Math.min(seq, newest.get(r.machineId, r.projectId)?.seq ?? 0);
        if (putRead(conn, person, r, upTo, unread)) moved = true;
        kept.set(id(r), readOf(conn, person, r) ?? { projectRef: { machineId: r.machineId, projectId: r.projectId }, seq: upTo });
      }
      return { reads: [...kept.values()], moved };
    });
    if (moved) {
      try {
        events(hub).append({
          at: isoMs(hub.clock.now()),
          type: "chat.reads",
          summary: "Read marks moved",
          data: { personId: person },
        });
      } catch (error) {
        console.warn(`chat.reads event not recorded for ${person}:`, error);
      }
    }
    return { reads };
  });
}
