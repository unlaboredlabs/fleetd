// The `orders.incident` job (./incident.ts): one open incident order looked at, its lead woken once if a step of it
// stalled, and its next check armed. The wake is a line of the lead's like a task's result, through the leads area's
// coalesced triggers, folded per order so a newer stall stands in for one still pending.
import type { Job, Run } from "../area.ts";
import { openRequests } from "../chat/requests.ts";
import { wakeLead } from "../leads/lead_wakes.ts";
import { armIncident, claimWake, dueCheck, INCIDENT_LINE, incidentMotion, isIncident, nextCheckMs } from "./incident.ts";
import { incidentStall } from "fleetd/hub/leads/incident_rules";

export { INCIDENT_LINE };

export async function incidentCheck({ tx, clock }: Run, job: Job): Promise<void> {
  const { workstreamId, at } = job.data as { workstreamId: string; at?: number };
  const due = await dueCheck(tx, workstreamId, at);
  // Closed, stopped, or no longer an incident: no wake, and no next check.
  if (!due || !isIncident(due.w)) return;
  const { w } = due;
  const nowMs = clock.now();
  const motion = await incidentMotion(tx, w, await openRequests(tx, 200, w.projectRef), nowMs);
  const stall = incidentStall(motion, nowMs);
  if (stall && stall.key !== due.woken && (await claimWake(tx, w.workstreamId, stall.key))) {
    console.info(`orders: incident ${w.workstreamId} stalled (${stall.step}), back to its lead`);
    await wakeLead(tx, clock, w.projectRef, { kind: "line", line: INCIDENT_LINE, workstreamId: w.workstreamId, text: stall.line, fold: `incident:${w.workstreamId}` });
  }
  await armIncident(tx, clock, w.workstreamId, nextCheckMs(motion, nowMs));
}
