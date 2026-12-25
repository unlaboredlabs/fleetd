// Backup directory helpers and plain-English SQLite failure messages shared with the CLI without pulling the hub graph.
import { Database } from "bun:sqlite";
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

const q = (path: string) => (/^[\w/.,:@%+=-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`);

/** The command that puts the copy `file` in place of the database in `home`, whole: stopped before, started after. */
export const restoreCommand = (home: string, file: string) =>
  `fleetd workspace stop; cd ${q(home)} && mv hub.sqlite hub.sqlite.damaged && rm -f hub.sqlite-wal hub.sqlite-shm && cp ${q(file)} hub.sqlite && fleetd workspace restart`;

/** Whether SQLite (`error`) can't make out a part of the file: damaged, or on a disk that no longer reads it. */
export const unreadable = (error: unknown) => /^SQLITE_(CORRUPT|NOTADB|IOERR)/.test(String((error as { code?: unknown } | undefined)?.code ?? ""));

/** What SQLite's own check says is wrong with the database at `dbPath`; undefined for a sound one. */
export function damage(dbPath: string): string | undefined {
  let conn: Database | undefined;
  try {
    conn = new Database(dbPath, { readonly: true });
    conn.run("PRAGMA busy_timeout = 5000");
    return checkSays(conn.query<{ quick_check: string }, []>("PRAGMA quick_check(1)").all());
  } catch (error) {
    if (unreadable(error)) return (error as Error).message;
    throw error;
  } finally {
    conn?.close();
  }
}

/** What `PRAGMA quick_check`'s rows report, on one line; undefined when that is "ok". */
export function checkSays(rows: { quick_check?: unknown }[]): string | undefined {
  // SQLite's report comes as lines, under a "*** in database main ***" heading.
  const lines = rows.flatMap((r) => String(r.quick_check ?? "").split("\n")).filter((l) => l.trim() !== "" && !/^\*\*\*.*\*\*\*$/.test(l));
  return lines.length === 1 && lines[0] === "ok" ? undefined : lines.join("; ").slice(0, 400) || "its check says nothing";
}

/** What to do about the damaged database at `dbPath`; a newest copy to put back is the command at the end. */
export function damagedFix(dbPath: string): string {
  const newest = copies(backupDir(dbPath))[0];
  return newest === undefined
    ? "it has no daily copy yet: take out what can still be read with fleetd export, and import that into a fresh workspace (docs: Moving a workspace)"
    : `take out what is newer than its last daily copy (${day(newest.at)}) with fleetd export, if you need it; then put that copy in place: ${restoreCommand(dirname(dbPath), newest.file)}`;
}

/** What to say when SQLite refuses the database at `dbPath` (`error`) for a reason no retry gets past: its disk is
 * full, with where to free space; or it can't read it as a database, with the commands that put the newest copy in
 * its place. Undefined for any other error. */
export function databaseTrouble(error: unknown, dbPath: string): string | undefined {
  const code = String((error as { code?: unknown } | undefined)?.code ?? "");
  if (code.startsWith("SQLITE_FULL")) {
    return `the disk where the workspace keeps its data (${dirname(dbPath)}) is full, so it can't save anything. Fix: free space there (df -h ${dirname(dbPath)} shows it); the workspace carries on by itself once there is room`;
  }
  if (!code.startsWith("SQLITE_CORRUPT") && !code.startsWith("SQLITE_NOTADB")) return undefined;
  return damagedSaid((error as Error).message, dbPath);
}

export const damagedSaid = (what: string, dbPath: string) => `the workspace's database ${dbPath} is damaged (${what}). Fix: ${damagedFix(dbPath)}`;
