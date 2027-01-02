// The app's `snapshot` while no area serves fleetd_status (the hub builds it from that tool): the team's machines
// and projects as their rows hold them, the ones the key may read, and the cursor the app streams events from. What
// the hub adds beyond (attention, chats, the slot board) comes with the status area; until then those are empty or
// absent, as an older hub's are.
import type { FleetStatus, Machine, ProjectSummary } from "fleetd/contracts";
import { allows, type Caller, type Tx } from "../area.ts";

/** Only what the asker sees: an app lists the bots of whoever opens it. */
export async function snapshot(tx: Tx, caller: Caller): Promise<FleetStatus> {
  const [top] = await tx<{ value: string }[]>`select value from counters where name = 'events'`;
  const machines = (await tx<{ data: Machine }[]>`select data from machines order by machine_id`).map((row) => row.data).filter((m) => allows(caller, "read", m.machineId));
  // A bot being deleted is in no list from its Delete on (src/projects/remove.ts).
  const projects = (await tx<{ data: ProjectSummary }[]>`
    select data from projects p
    where not exists (select 1 from project_erases e where e.machine_id = p.machine_id and e.project_id = p.project_id)
    order by machine_id, project_id`)
    .map((row) => row.data)
    .filter((p) => allows(caller, "read", p.machineId));
  return { attention: [], cursor: Number(top?.value ?? 0), machines, projects };
}
