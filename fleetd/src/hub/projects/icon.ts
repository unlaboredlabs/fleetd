// A project's or project's built-in icon: a glass being's face on a field of a
// color, which its chat shows when it has no picture. One a person never picked is derived from its id, so each looks
// the same on every app and every launch.
import type { Database } from "bun:sqlite";
import type { ProjectIcon, ProjectRef, ProjectSummary } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { unknownProject } from "../api/refusals.ts";
import { events } from "../store/events.ts";
import { store } from "../store/hub_store.ts";
import { isoMs } from "../store/time.ts";
import { COLORS, derived, FACES } from "./derived_icon.ts";

export { derived } from "./derived_icon.ts";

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

/** The icon picked for the project, undefined while it wears its derived one. */
export function picked(db: Database, r: ProjectRef): ProjectIcon | undefined {
  return (
    db
      .query<{ face: string; color: string }, [string, string]>("SELECT face, color FROM project_icons WHERE machine_id = ? AND project_id = ?")
      .get(r.machineId, r.projectId) ?? undefined
  );
}

/** Puts a pick back as it was, or none, leaving the picture alone: a setup line's Undo. The caller says so in an event. */
export function restore(db: Database, r: ProjectRef, icon: ProjectIcon | undefined, at: number): void {
  if (icon === undefined) {
    db.query("DELETE FROM project_icons WHERE machine_id = ?1 AND project_id = ?2").run(r.machineId, r.projectId);
    return;
  }
  db.query(
    `INSERT INTO project_icons (machine_id, project_id, face, color, set_ms) VALUES (?1, ?2, ?3, ?4, ?5)
           ON CONFLICT (machine_id, project_id) DO UPDATE SET face = excluded.face, color = excluded.color,
             set_ms = excluded.set_ms`,
  ).run(r.machineId, r.projectId, icon.face, icon.color, at);
}

/** `project_icon_set`: picks the project's icon, which forgets its picture. */
export function set(hub: Hub, r: ProjectRef, icon: ProjectIcon): ProjectSummary {
  if (!store(hub).projectGet(r)) throw unknownProject(r);
  const at = hub.clock.now();
  hub.db.transaction((c) => {
    c.query(
      `INSERT INTO project_icons (machine_id, project_id, face, color, set_ms) VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT (machine_id, project_id) DO UPDATE SET face = excluded.face, color = excluded.color,
               set_ms = excluded.set_ms`,
    ).run(r.machineId, r.projectId, icon.face, icon.color, at);
    c.query("DELETE FROM project_avatars WHERE machine_id = ?1 AND project_id = ?2").run(r.machineId, r.projectId);
  });
  const project = store(hub).projectGet(r);
  if (!project) throw unknownProject(r);
  events(hub).append({
    at: isoMs(at),
    type: "project.settings",
    machineId: r.machineId,
    projectId: r.projectId,
    summary: `${project.title} has a new icon`,
    data: { icon, avatar: null },
  });
  return project;
}
