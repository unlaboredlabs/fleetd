import { readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { Hub } from "../api/hub.ts";
import { SHIPPED_GUIDE } from "../projects/picks.ts";
import { parseFile, projectKey, promptsDir } from "../prompts/store.ts";
import { activePeople, Memory, projectTarget, type Target, userTarget } from "./index.ts";

export function migrateRules(hub: Hub): void {
  const dir = promptsDir(hub.db);
  if (!dir) return;
  const memory = Memory.of(hub);
  const people = activePeople(hub.db);
  const bots = hub.db.all<{ machine_id: string; project_id: string }>(
    `SELECT machine_id, project_id FROM projects UNION SELECT machine_id, project_id FROM project_settings`,
  ).map(row => ({ machineId: row.machine_id, projectId: row.project_id }));
  const shared = people.length > 1 ? bots.map(bot => projectTarget(bot)) : [userTarget(people[0]?.personId)];
  const move = (targets: Target[], text: string) => {
    if (text.trim() && !targets.length) throw new Error("No bots yet for shared rules");
    for (const target of targets) memory.migrateRules(target, text);
  };
  const file = (folder: string, targets: Target[]) => {
    const path = join(folder, "instructions.md");
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    move(targets, parseFile(raw).text);
    unlinkSync(path);
  };
  file(dir, shared);
  const conn = hub.db.conn;
  const guide = conn.query<{ guide: string }, []>("SELECT guide FROM profile_guide WHERE id = 1").get()?.guide;
  if (guide?.trim() && guide.trim() !== SHIPPED_GUIDE) move(shared, guide);
  if (guide !== undefined) conn.run("DELETE FROM profile_guide");
  for (const bot of bots) {
    file(join(dir, "projects", projectKey(bot)), [projectTarget(bot)]);
  }
  for (const row of hub.db.all<{ machine_id: string; project_id: string; profile_guide: string }>(
    "SELECT machine_id, project_id, profile_guide FROM project_settings WHERE profile_guide IS NOT NULL",
  )) {
    memory.migrateRules(projectTarget({ machineId: row.machine_id, projectId: row.project_id }), row.profile_guide);
    conn.query("UPDATE project_settings SET profile_guide = NULL WHERE machine_id = ? AND project_id = ?").run(row.machine_id, row.project_id);
  }
}
