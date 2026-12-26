// The bots on the team's own computers that have work on fleetd's computers (the machine RUNNER_ID) now: agents that
// were placed there when their own computer was at its limit. What such an agent runs with is kept there while its bot
// is one of these, and no longer once it isn't: its variables (../vault/deliver.ts) and its MCP servers' keys
// (../mcp_servers/hosted.ts).
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { Tx } from "../area.ts";

/**
 * The bots on the team's own computers with work on fleetd's computers, by their bot machine: a slot held there, an
 * agent not ended whose thread is there, a lead running there (`leads.thread_machine`), or a lead staged to launch
 * there (`project_checkouts`, so `beforeLaunch` delivers its variables and its MCP servers' keys before it starts).
 * The states of an agent not ended are named, not those of an ended one: only so the index by state finds them, and
 * the rest, nearly all a team ever had, isn't read.
 */
export async function guests(tx: Tx): Promise<Map<string, Set<string>>> {
  const rows = await tx<{ machine_id: string; project_id: string }[]>`
    select machine_id, project_id from slot_claims where machine_id <> ${RUNNER_ID} and state = 'held' and coalesce(place, 'local') <> 'local'
    union
    select machine_id, project_id from tasks where machine_id <> ${RUNNER_ID} and state in ('queued', 'running', 'idle')
      and data #>> '{threadRef,machineId}' = ${RUNNER_ID}
    union
    select machine_id, project_id from leads where thread_machine = ${RUNNER_ID} and machine_id <> ${RUNNER_ID}
    union
    select bot_machine_id as machine_id, bot_project_id as project_id from project_checkouts
    where run_machine_id = ${RUNNER_ID} and bot_machine_id <> ${RUNNER_ID}
    order by 1, 2`;
  const out = new Map<string, Set<string>>();
  for (const r of rows) out.set(r.machine_id, (out.get(r.machine_id) ?? new Set()).add(r.project_id));
  return out;
}

/**
 * Bots keyed under another `projectRef.machineId` whose work runs on machine `m`: on `RUNNER_ID`, all agents and
 * leads running there (`guests`); on any own machine, leads running there (`leads.thread_machine = m`) or checkouts
 * prepared there (`project_checkouts.run_machine_id = m`) so vault delivery runs before launch.
 */
export async function guestsOn(tx: Tx, m: string): Promise<Map<string, Set<string>>> {
  if (m === RUNNER_ID) return await guests(tx);
  const rows = await tx<{ machine_id: string; project_id: string }[]>`
    select machine_id, project_id from leads where thread_machine = ${m} and machine_id <> ${m}
    union
    select bot_machine_id as machine_id, bot_project_id as project_id from project_checkouts
    where run_machine_id = ${m} and bot_machine_id <> ${m}
    order by 1, 2`;
  const out = new Map<string, Set<string>>();
  for (const r of rows) out.set(r.machine_id, (out.get(r.machine_id) ?? new Set()).add(r.project_id));
  return out;
}
