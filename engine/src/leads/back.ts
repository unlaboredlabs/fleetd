// Orphaned thread cleanup when a machine reconnects after its leads moved elsewhere.
//
// Sticky placement: leads NEVER move back when an offline machine returns. Instead, `onBack` runs on `machine.linked`
// and `machine.online` solely to stop displaced lead sessions and displaced agent threads left behind on that machine
// (`lead_orphans`, plus any legacy `lead_moves` rows), so at most one lead holds a bot and no
// old agent writes beside its replacement. Once cleared, the machine immediately accepts new agents and future leads.
//
// `BACK_JOB` ("leads.back") stays registered as a no-op handler, so an older queued job drains without an error.
import type { ProjectRef } from "fleetd/contracts";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { addJob, type Job, outsideJob, type Tx } from "../area.ts";
import { STOP } from "../tasks/tasks.ts";
import { leadGet, threadOf } from "./lead_wakes.ts";

export const BACK_JOB = "leads.back";

/**
 * On `machine.linked` or `machine.online`: stops any displaced lead or agent threads left on `machine` when leads moved
 * off it (`lead_orphans`, and legacy `lead_moves` rows), then deletes those records. Never
 * moves any lead back.
 */
export async function onBack(tx: Tx, machine: string): Promise<void> {
  if (machine === RUNNER_ID) return;
  const orphans = await tx<{ thread_id: string }[]>`
    delete from lead_orphans where machine_id = ${machine} returning thread_id`;
  for (const o of orphans) {
    // Safety guard: never stop a thread that is still a bot's active lead on this machine.
    const [live] = await tx`
      select 1 from leads where coalesce(thread_machine, machine_id) = ${machine} and thread_id = ${o.thread_id} limit 1`;
    if (!live) await addJob(tx, STOP, { thread: { machineId: machine, threadId: o.thread_id }, gone: true });
  }
  // Legacy `lead_moves` rows: stop displaced threads and drop the rows (no move-back).
  const legacy = await tx<{ project_id: string; from_thread: string; agents: { machineId: string; threadId: string }[] }[]>`
    delete from lead_moves where machine_id = ${machine} returning project_id, from_thread, agents`;
  for (const m of legacy) {
    const lead = await leadGet(tx, { machineId: machine, projectId: m.project_id });
    const live = lead !== undefined && threadOf(lead).machineId === machine && lead.threadId === m.from_thread;
    const old = live ? [] : [{ machineId: machine, threadId: m.from_thread }];
    for (const thread of [...old, ...m.agents]) await addJob(tx, STOP, { thread, gone: true });
  }
}

/** Legacy `leads.back` job handler: safe no-op for in-flight jobs queued before sticky placement deployed. */
export const backJob = outsideJob(
  async (_run, _job: Job) => {},
  { key: (job) => `${BACK_JOB}:${(job.data as { projectRef?: ProjectRef }).projectRef?.machineId ?? ""}/${(job.data as { projectRef?: ProjectRef }).projectRef?.projectId ?? ""}` },
);
