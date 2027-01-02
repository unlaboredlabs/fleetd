// The team's own computers that run agents, which of them can't now, and which take agents back from fleetd's.
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { together, type Tx } from "../area.ts";
import { forEveryBot } from "../hidden.ts";
import { pickOf, spills } from "../plugs/tasks.ts";

/** The team's own computers that run agents: neither its hosted runner, nor the agents' Mac, nor one set to screens only. */
export async function ownRunners(tx: Tx): Promise<string[]> {
  const rows = await tx<{ machine_id: string }[]>`
    select m.machine_id from machines m
    where m.machine_id <> ${RUNNER_ID} and coalesce(m.data ->> 'agentsMac', 'false') <> 'true'
      and not exists (select 1 from machine_roles r where r.machine_id = m.machine_id and r.agents = 0)
    order by m.machine_id`;
  return rows.map((r) => r.machine_id);
}

/**
 * The team's own computers that can't run agents now, each with why: one linked whose runner has a problem, as its
 * node last said ("claude is not logged in"), and one offline that a lead moved off (src/leads/failover.ts), while it
 * stays offline: once linked again its new agents go to it. Such a computer gets no slots of its own while the team's
 * agents may run elsewhere too (src/tasks/slots.ts), and no new bot goes to it. Nothing else may be sent on `tx`
 * meanwhile (`forEveryBot`).
 */
export async function cantRunAgents(tx: Tx): Promise<Map<string, string>> {
  const [ownList, rows] = await forEveryBot(tx, "a computer a lead moved off runs no bot's agents", () => together(
    ownRunners(tx),
    tx<{ machine_id: string; problem: string }[]>`
      select machine_id, runner ->> 'problem' as problem from machine_links
      where connection_id is not null and runner ->> 'problem' is not null
      union select distinct m.machine_id, ${OFFLINE_MOVED} as problem from lead_moves m
        where not exists (select 1 from machine_links l where l.machine_id = m.machine_id and l.connection_id is not null)
      union select distinct o.machine_id, ${OFFLINE_MOVED} as problem from lead_orphans o
        where not exists (select 1 from machine_links l where l.machine_id = o.machine_id and l.connection_id is not null)
      order by machine_id`,
  ));
  const own = new Set(ownList);
  return new Map(rows.filter((r) => own.has(r.machine_id)).map((r) => [r.machine_id, r.problem]));
}

/** Why a computer whose lead moved off it runs no agents (`cantRunAgents`). */
export const OFFLINE_MOVED = "it is offline";

/**
 * Whether `machineId`, offline, has its bots' agents run on fleetd's computers meanwhile: a lead moved off it, and
 * the team's pick is its own machines first. A start of one of its agents then goes to the board, which places it
 * there, rather than wait for the machine (src/tasks/tasks.ts).
 */
export async function spillsOffline(tx: Tx, machineId: string): Promise<boolean> {
  if (!(await spills(tx)) || (await pickOf(tx)) !== "own_first") return false;
  return (await cantRunAgents(tx)).get(machineId) === OFFLINE_MOVED;
}

/**
 * Whether the team's computer `machineId` takes back an agent of its bot whose start on fleetd's computers failed
 * (./box_failed.ts): only when the team's own machines come first, and only while this one runs agents. Else the agent
 * goes on trying there, never held for a computer that won't run it.
 */
export async function takesBack(tx: Tx, machineId: string): Promise<boolean> {
  if ((await pickOf(tx)) !== "own_first") return false;
  if (!(await ownRunners(tx)).includes(machineId)) return false;
  return !(await cantRunAgents(tx)).has(machineId);
}
