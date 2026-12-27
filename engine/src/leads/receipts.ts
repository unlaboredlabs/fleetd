// A launch acknowledgement can precede runner Init, and a later resume can also report a different model.
// A mismatch latches against that session alone: freeze its writes and calls, discard its output, stop it and
// leave the choice in place until the person retries. This is not a request to repeat the same failed launch.
import type { Clock } from "fleetd/shared/clock";
import { isoMs } from "fleetd/hub/store/time";
import { addJob, append, type Tx } from "../area.ts";

export const WRONG_MODEL = "The computer reported a different model. Check the provider, then choose the model again.";

export async function checkReceipts(tx: Tx, clock: Clock, machine: string, receipts: ReadonlyMap<string, string>): Promise<void> {
  const reported = [...receipts].map(([id, model]) => ({ id, model }));
  const rejected = await tx<{ machine_id: string; project_id: string; thread_id: string }[]>`
    -- Keep an in-progress replacement, but never let cancellation revive a rejected session.
    update leads l set switch_due = case when l.switch_due = 0 then 3 else 1 end,
      switch_error = ${WRONG_MODEL}, model_rejected = true
    from jsonb_to_recordset(${reported}::jsonb) as receipt(id text, model text)
    where coalesce(l.thread_machine, l.machine_id) = ${machine} and l.thread_id = receipt.id
      and l.model_handoff <> receipt.model and not l.model_rejected
    returning l.machine_id, l.project_id, l.thread_id`;
  for (const row of rejected) {
    const projectRef = { machineId: row.machine_id, projectId: row.project_id };
    await addJob(tx, "leads.switch", { projectRef, rejected: { machineId: machine, threadId: row.thread_id } });
    await append(tx, clock, { type: "ai_picks.changed", at: isoMs(clock.now()), ...projectRef, summary: WRONG_MODEL, data: { projectRef, part: "leads" } });
  }
}
