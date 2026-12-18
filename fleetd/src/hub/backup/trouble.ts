// Backup directory helpers and plain-English SQLite failure messages shared with the CLI without pulling the hub graph.
import { readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

const NAME = /^hub-(\d{4}-\d{2}-\d{2})\.sqlite$/;

export type Copy = { file: string; at: number; bytes: number };

/** `<home>/backups`, beside hub.sqlite. */
export const backupDir = (dbPath: string) => join(dirname(dbPath), "backups");

/** The copies in `dir`, newest first; `at` is each file's time. */
export function copies(dir: string): Copy[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: Copy[] = [];
  for (const name of names) {
    if (!NAME.test(name)) continue;
    try {
      const st = statSync(join(dir, name));
      out.push({ file: join(dir, name), at: st.mtimeMs, bytes: st.size });
    } catch {}
  }
  // By name, the day each was made: a clock moved back or a copied file's time doesn't reorder them.
  return out.sort((a, b) => (a.file < b.file ? 1 : a.file > b.file ? -1 : 0));
}

export const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** What to say when SQLite refuses the database at `dbPath` (`error`) for a reason no retry gets past: its disk is
 * full, with where to free space; or it can't read it as a database, with the commands that put the newest copy in
 * its place. Undefined for any other error. */
export function databaseTrouble(error: unknown, dbPath: string): string | undefined {
  const code = String((error as { code?: unknown } | undefined)?.code ?? "");
  if (code.startsWith("SQLITE_FULL")) {
    return `the disk where the workspace keeps its data (${dirname(dbPath)}) is full, so it can't save anything. Fix: free space there (df -h ${dirname(dbPath)} shows it); the workspace carries on by itself once there is room`;
  }
  if (!code.startsWith("SQLITE_CORRUPT") && !code.startsWith("SQLITE_NOTADB")) return undefined;
  const newest = copies(backupDir(dbPath))[0];
  const home = dirname(dbPath);
  const restore =
    newest === undefined
      ? "it has no daily copy yet: export what can still be read with fleetd export, and import that into a fresh workspace"
      : `put its newest copy (${day(newest.at)}) in place: cd ${home} && mv hub.sqlite hub.sqlite.damaged && rm -f hub.sqlite-wal hub.sqlite-shm && cp ${newest.file} hub.sqlite`;
  return `the workspace's database ${dbPath} is damaged (${(error as Error).message}). Fix: stop the workspace; ${restore}; then start it again (docs: Moving a workspace › Restore from a daily copy)`;
}
