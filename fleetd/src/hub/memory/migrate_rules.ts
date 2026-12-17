import { readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { Hub } from "../api/hub.ts";
import { SHIPPED_GUIDE } from "../projects/picks.ts";
import { parseFile, projectKey, promptsDir } from "../prompts/store.ts";
import { store } from "../store/hub_store.ts";
import { activePeople, Memory, projectTarget, type Target, userTarget } from "./index.ts";

function attempt(source: string, run: () => void): void {
  try {
    run();
  } catch (error) {
    console.warn(`memory: retained ${source}; correct the source and restart to retry:`, error instanceof Error ? error.message : error);
  }
}

export function migrateRules(hub: Hub, people = activePeople(hub.db)): void {
  const dir = promptsDir(hub.db);
  if (!dir) return;
  const memory = Memory.of(hub);
  const bots = hub.db.all<{ machine_id: string; project_id: string }>(
    `SELECT machine_id, project_id FROM projects UNION SELECT machine_id, project_id FROM project_settings`,
  ).map(row => ({ machineId: row.machine_id, projectId: row.project_id }));
  const shared = people.length > 1 ? bots.map(bot => projectTarget(bot)) : [userTarget(people[0]?.personId)];
  if (!shared.length) {
    store(hub).onFirstProjects = () => attempt("team rules", () => migrateRules(hub, people));
    return;
  }
  const move = (targets: Target[], text: string) => {
    for (const target of targets) memory.migrateRules(target, text);
  };
  const file = (path: string, targets: Target[]) => attempt(path, () => {
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    move(targets, parseFile(raw).text);
    unlinkSync(path);
  });
  file(join(dir, "instructions.md"), shared);
  const conn = hub.db.conn;
  const guide = conn.query<{ guide: string }, []>("SELECT guide FROM profile_guide WHERE id = 1").get()?.guide;
  if (guide !== undefined) attempt("profile_guide", () => {
    if (guide.trim() && guide.trim() !== SHIPPED_GUIDE) move(shared, guide);
    conn.run("DELETE FROM profile_guide");
  });
  for (const bot of bots) {
    file(join(dir, "projects", projectKey(bot), "instructions.md"), [projectTarget(bot)]);
  }
  for (const row of hub.db.all<{ machine_id: string; project_id: string; profile_guide: string }>(
    "SELECT machine_id, project_id, profile_guide FROM project_settings WHERE profile_guide IS NOT NULL",
  )) {
    attempt(`project_settings.profile_guide for ${row.machine_id}/${row.project_id}`, () => {
      memory.migrateRules(projectTarget({ machineId: row.machine_id, projectId: row.project_id }), row.profile_guide);
      conn.query("UPDATE project_settings SET profile_guide = NULL WHERE machine_id = ? AND project_id = ?").run(row.machine_id, row.project_id);
    });
  }
}
