import type { ProjectRef, ThreadRef } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { THREAD_END_TYPES_SQL } from "../store/events.ts";
import { nowMs } from "../store/time.ts";

/**
 * What the unanswered check (chat/unanswered.ts) knows of one of the person's messages, kept in `chat_unanswered`, so a
 * restart, a queue the lead drained or ends read late never lose or repeat it: `deferred`, open as its turn ended while
 * the lead's next one ran, so that one's end asks for it; `queued`, its ask waits to reach the lead; `asked`, an ask's
 * run took it in; `said`, asked once and still unanswered, the chat said so; `checked`, a turn's end found it owed
 * nothing. None: no turn's end has checked it yet. Each fact is the message's current attempt's: sending a failed
 * message again drops it (`dropFact`).
 */
export type Fact = "deferred" | "queued" | "asked" | "said" | "checked";

/** The facts of the person's messages `ids` in the project: none for one no turn's end checked. */
export function factsOf(hub: Hub, r: ProjectRef, ids: readonly string[]): Map<string, Fact> {
  const out = new Map<string, Fact>();
  if (ids.length === 0) return out;
  const rows = hub.db.all<{ message_id: string; state: Fact }>(
    `SELECT message_id, state FROM chat_unanswered WHERE machine_id = ? AND project_id = ? AND message_id IN (SELECT value FROM json_each(?))`,
    [r.machineId, r.projectId, JSON.stringify(ids)],
  );
  for (const row of rows) out.set(row.message_id, row.state);
  return out;
}

/** Sets messages `ids`'s fact to `state` (`run`: the ask's run that took them in). */
export function setFact(hub: Hub, r: ProjectRef, ids: readonly string[], state: Fact, run?: string): void {
  const q = hub.db.conn.query(`INSERT INTO chat_unanswered (machine_id, project_id, message_id, state, run_id, at_ms) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT DO UPDATE SET state = excluded.state, run_id = excluded.run_id, at_ms = excluded.at_ms`);
  const at = nowMs(hub.clock);
  for (const id of ids) q.run(r.machineId, r.projectId, id, state, run ?? null, at);
}

/** A failed message sent again is a new attempt: no turn's end has checked it. */
export function dropFact(hub: Hub, r: ProjectRef, id: string): void {
  hub.db.conn.query("DELETE FROM chat_unanswered WHERE machine_id = ? AND project_id = ? AND message_id = ?").run(r.machineId, r.projectId, id);
}

export function confirmAsk(hub: Hub, r: ProjectRef, run: string): void {
  hub.db.conn.query(`UPDATE chat_unanswered SET state = 'asked', at_ms = ?
    WHERE machine_id = ? AND project_id = ? AND state = 'queued' AND run_id = ?`)
    .run(nowMs(hub.clock), r.machineId, r.projectId, run);
}

export function reconcileAsks(hub: Hub, r: ProjectRef, thread: ThreadRef, turnCompleted?: (run: string) => boolean): void {
  const pending = hub.db.all<{ run_id: string }>(`SELECT DISTINCT run_id FROM chat_unanswered
    WHERE machine_id = ? AND project_id = ? AND state = 'queued' AND run_id IS NOT NULL`, [r.machineId, r.projectId]);
  for (const { run_id } of pending) {
    const ran = turnCompleted?.(run_id) ?? hub.db.all(`SELECT 1 FROM events WHERE ${THREAD_END_TYPES_SQL}
      AND machine_id = ? AND json_extract(data, '$.threadId') = ? AND json_extract(data, '$.data.runId') = ? LIMIT 1`,
      [thread.machineId, thread.threadId, run_id]).length > 0;
    if (ran) confirmAsk(hub, r, run_id);
  }
}

/**
 * Whether the check keeps its facts for the project yet: a hub from before them knew nothing of its open messages, so
 * a turn's end first checking there (unanswered.ts `firstCheck`) marks those older than the end before it checked.
 */
export function factsKept(hub: Hub, r: ProjectRef): boolean {
  return hub.db.all("SELECT 1 FROM chat_unanswered WHERE machine_id = ? AND project_id = ? LIMIT 1", [r.machineId, r.projectId]).length > 0;
}

/** The lead wake trigger that asks for unanswered messages. */
export const isAsk = (t: { kind: string; line?: string }) => t.kind === "line" && t.line === "unanswered";

/** Whether the person's message `messageId` waits for an ask the lead hasn't had yet: deferred, or queued. */
export function askWaits(hub: Hub, r: ProjectRef, messageId: string): boolean {
  const fact = factsOf(hub, r, [messageId]).get(messageId);
  return fact === "deferred" || fact === "queued";
}

/**
 * Where the person's message stands for a reply naming none (chat/index.ts `reached`): `waits`, for an ask the lead
 * hasn't had; `unchecked`, no turn's end checked it yet (before a project's first check too), so a reply from another
 * turn doesn't answer it.
 */
export function standing(hub: Hub, r: ProjectRef, messageId: string): "waits" | "unchecked" | undefined {
  const fact = factsOf(hub, r, [messageId]).get(messageId);
  if (fact === "deferred" || fact === "queued") return "waits";
  return fact === undefined ? "unchecked" : undefined;
}
