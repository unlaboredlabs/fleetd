import type { HubEvent, ProjectRef } from "fleetd/contracts";
import { creditsGone, limitOfEvent } from "fleetd/hub/usage/classify";
import { capacityAlternatives, companyOf, type RunsOn, shortName } from "fleetd/shared/ai_models";
import type { Clock } from "fleetd/shared/clock";
import { EFFORTS } from "fleetd/shared/efforts";
import type { Tx } from "../area.ts";
import { continueId } from "../tasks/usage/port.ts";
import type { ServedModels } from "./models.ts";
import { outageWait } from "./outage.ts";
import { offered, profileFor, runsOn } from "./picks.ts";

export type CapacitySwitch = {
  original: string;
  thread: string;
  limited: { provider: string; model?: string; until?: string }[];
  profile: RunsOn & { name: string };
  line: string;
};

export function reset(change: CapacitySwitch, clock: Clock): boolean {
  const until = change.limited[0]?.until;
  return until !== undefined && Date.parse(until) <= clock.now();
}

export async function replacement(
  tx: Tx, clock: Clock, event: HubEvent, bot: ProjectRef, role: "agents" | "leads",
  current: { model?: string; effort?: string }, original: string, previous: CapacitySwitch | null,
  served: ServedModels | undefined, usable: (profile: CapacitySwitch["profile"]) => Promise<boolean>,
): Promise<CapacitySwitch | undefined> {
  const effort = EFFORTS.find((level) => level === current.effort);
  if (!event.threadId || !current.model || !effort || companyOf(current.model) === "xai") return;
  if (await outageWait(tx, event) !== undefined) return;
  const limit = limitOfEvent(event);
  const until = limit?.resumeAt;
  if (until && Date.parse(until) <= clock.now()) return;
  if (limit && event.machineId) {
    const retry = continueId({ machineId: event.machineId, threadId: event.threadId }, event.at);
    const [alreadyContinuing] = await tx`select 1 from queued_writes where client_request_id = ${retry}
      union all select 1 from events where machine_id = ${event.machineId} and thread_id = ${event.threadId}
        and seq > ${event.seq} and type = 'write.delivered' and data #>> '{data,clientRequestId}' = ${retry}
      union all select 1 from events where machine_id = ${event.machineId} and seq > ${event.seq} and type = 'usage.resumed'
        and data #> '{data,threads}' @> ${[{ threadId: event.threadId, limitSeq: event.seq, queued: true }]}::jsonb limit 1`;
    if (alreadyContinuing) return;
  }
  const model = limit?.model && !creditsGone(event) ? current.model : undefined;
  const outage = { provider: companyOf(current.model), model, until };
  const limited = [...(previous?.limited ?? []).filter((item, index) => index === 0 || (item.until && Date.parse(item.until) > clock.now())), outage];
  const other = await runsOn(tx, bot, role === "agents" ? "leads" : "agents", served);
  for (const candidate of capacityAlternatives({ model: current.model, effort }, other, await offered(tx, served))) {
    if (companyOf(candidate.model) === "xai") continue;
    if (limited.some((item) => (item === outage || (item.until && Date.parse(item.until) > clock.now())) &&
      (item.model ? item.model === candidate.model : item.provider === companyOf(candidate.model)))) continue;
    const profile = { ...candidate, name: await profileFor(tx, clock, candidate) };
    if (!(await usable(profile))) continue;
    const who = role === "agents" ? "The agent" : "The lead";
    const line = `${shortName(current.model)} ran out of capacity. ${who} switched to ${shortName(profile.model)} at ${profile.effort} effort.`;
    return { original: previous?.original ?? original, thread: event.threadId, limited, profile, line };
  }
  return;
}
