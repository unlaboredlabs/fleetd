// Read-only avatar id lookups, kept free of hub/api imports so `hub_store.ts` doesn't pull the hub graph into the CLI.
import type { Database } from "bun:sqlite";
import type { ProjectRef } from "../../shared/contracts.ts";

/** The project's picture's id, for its summary. */
export function of(db: Database, r: ProjectRef): string | undefined {
  return (
    db
      .query<{ avatar: string }, [string, string]>("SELECT avatar FROM project_avatars WHERE machine_id = ? AND project_id = ?")
      .get(r.machineId, r.projectId)?.avatar ?? undefined
  );
}

/** All project picture ids in one query, keyed by `${machineId}\0${projectId}`. */
export function all(db: Database): Map<string, string> {
  const rows = db.query<{ machine_id: string; project_id: string; avatar: string }, []>("SELECT machine_id, project_id, avatar FROM project_avatars").all();
  const out = new Map<string, string>();
  for (const row of rows) out.set(`${row.machine_id}\0${row.project_id}`, row.avatar);
  return out;
}
