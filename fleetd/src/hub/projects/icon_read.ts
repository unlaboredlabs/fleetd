// Read-only project icon lookups, kept free of hub/api imports so `hub_store.ts` doesn't pull the hub graph into the CLI.
import type { Database } from "bun:sqlite";
import type { ProjectIcon, ProjectRef } from "../../shared/contracts.ts";
import { COLORS, derived, FACES } from "./derived_icon.ts";
export { derived };

/** The project's icon, for its summary: the one picked, else its derived one (also for a pick this build doesn't know). */
export function of(db: Database, r: ProjectRef): ProjectIcon {
  const picked = db
    .query<{ face: string; color: string }, [string, string]>(
      "SELECT face, color FROM project_icons WHERE machine_id = ? AND project_id = ?",
    )
    .get(r.machineId, r.projectId);
  const known = picked && (FACES as readonly string[]).includes(picked.face) && (COLORS as readonly string[]).includes(picked.color);
  return known ? { face: picked.face, color: picked.color } : derived(r);
}

/** All valid picked icons in one query, keyed by `${machineId}\0${projectId}`. */
export function all(db: Database): Map<string, ProjectIcon> {
  const rows = db.query<{ machine_id: string; project_id: string; face: string; color: string }, []>("SELECT machine_id, project_id, face, color FROM project_icons").all();
  const out = new Map<string, ProjectIcon>();
  for (const row of rows) {
    if ((FACES as readonly string[]).includes(row.face) && (COLORS as readonly string[]).includes(row.color)) {
      out.set(`${row.machine_id}\0${row.project_id}`, { face: row.face, color: row.color });
    }
  }
  return out;
}
