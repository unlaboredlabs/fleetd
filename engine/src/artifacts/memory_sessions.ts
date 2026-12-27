// An import, refresh or tidy is the service's own session, not a bot conversation. The temporary job row goes away
// at completion. Record the session's scope before launch, in the same durable log as its later transitions.
// This carries neither the person's identity nor any memory content, and works across instances and restarts.
import type { ProjectRef, ThreadRef } from "fleetd/contracts";
import { unknownThread } from "fleetd/hub/api/refusals";
import type { Clock } from "fleetd/shared/clock";
import { append, type Tx } from "../area.ts";

export const PRIVATE_SESSION = "memory.private_session";

export async function markMemorySession(tx: Tx, clock: Clock, r: ProjectRef, threadId: string): Promise<void> {
  await append(tx, clock, {
    type: PRIVATE_SESSION, at: new Date(clock.now()).toISOString(), machineId: r.machineId, projectId: r.projectId, threadId,
    summary: "Private memory session",
  });
}

export const sessionKey = (r: ThreadRef) => `${r.machineId}\0${r.threadId}`;

/** One batched lookup using events_by_thread_id. The service launch titles are a deny-only fallback for
 * sessions from before the marker: no title, model output or text match can confer ownership. */
export async function memorySessions(tx: Tx, refs: ThreadRef[]): Promise<Set<string>> {
  if (!refs.length) return new Set();
  const keys = refs.map((r) => ({ m: r.machineId, t: r.threadId }));
  const rows = await tx<ThreadRef[]>`
    select k.m as "machineId", k.t as "threadId" from jsonb_to_recordset(${keys}::jsonb) as k(m text, t text)
    where exists (select 1 from events e where e.machine_id = k.m and e.thread_id = k.t and e.type = ${PRIVATE_SESSION})
       or exists (select 1 from threads th where th.machine_id = k.m and th.thread_id = k.t
         and (th.data ->> 'title' in ('fleetd memory import', 'fleetd memory tidy') or th.data ->> 'title' like 'fleetd memory refresh:%'))`;
  return new Set(rows.map(sessionKey));
}

/** Check before following a live transcript as well as before serving a cached tail. */
export async function requireSharedSession(tx: Tx, r: ThreadRef): Promise<void> {
  if ((await memorySessions(tx, [r])).size) throw unknownThread(r);
}
