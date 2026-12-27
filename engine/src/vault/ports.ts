// What the vault needs of the projects area that it doesn't export yet, each behind one function, and this file goes
// when it does; none of it holds a value the vault doesn't: a machine's projects, and what the 1Password card list
// asks of a project.
import type { ProjectRef } from "fleetd/contracts";
import type { Tx } from "../area.ts";

/**
 * What the 1Password card list asks of a project (the hub's `isProject` and `hasOwnToken`): whether it has an
 * `OP_SERVICE_ACCOUNT_TOKEN` secret of its own. Undefined: no such project, or it is archived.
 */
export async function projectTokenUse(tx: Tx, r: ProjectRef): Promise<{ ownToken: boolean } | undefined> {
  const [row] = await tx<{ own_token: boolean }[]>`
    select exists (
      select 1 from project_env e where e.machine_id = p.machine_id and e.project_id = p.project_id
        and e.name = 'OP_SERVICE_ACCOUNT_TOKEN' and e.kind = 'secret') as own_token
    from projects p left join project_settings s on s.machine_id = p.machine_id and s.project_id = p.project_id
    where p.machine_id = ${r.machineId} and p.project_id = ${r.projectId} and s.archived_ms is null`;
  return row ? { ownToken: row.own_token } : undefined;
}

/** The machine's projects, by id (the hub store's `projectsList`). */
export async function projectIds(tx: Tx, machineId: string): Promise<string[]> {
  return (await tx<{ project_id: string }[]>`select project_id from projects where machine_id = ${machineId} order by project_id collate "C"`).map((x) => x.project_id);
}
