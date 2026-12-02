// The workspace's own daily copy of hub.sqlite: `PRAGMA quick_check` first, then `VACUUM INTO` a file of its own in
// <home>/backups, the newest KEEP kept. Both run on a read worker (store/reader.ts), the check on a read-only
// connection opened for it and the copy on the worker's own, so the seconds they take on a big database never stall
// the event loop, and writes go on meanwhile (WAL). A damaged database is never copied over a good copy; a disk
// without room for one more copy keeps the ones it has. The doctor reads the last outcome (`backups(hub).state`).
import { chmodSync, mkdirSync, readdirSync, renameSync, rmSync, statfsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Hub } from "../api/hub.ts";
import { every } from "../sweep/index.ts";

/** Copies kept, newest first: a few days to go back to, at a copy's size each. */
export const KEEP = 3;
export const BACKUP_EVERY_MS = 24 * 3_600_000;
/** How often the loop looks whether a copy is due; the first look is a few minutes after the workspace starts. */
export const LOOK_EVERY_MS = 3_600_000;
export const FIRST_LOOK_MS = 3 * 60_000;
/** What a copy leaves free at least, on top of its own size: a copy never fills the disk the workspace writes to. */
export const SPARE_BYTES = 512 * 1024 * 1024;

const NAME = /^hub-(\d{4}-\d{2}-\d{2})\.sqlite$/;

export type Copy = { file: string; at: number; bytes: number };

/** The last look's outcome; undefined before the first. */
export type BackupState = {
  /** When the database was last checked, and what `quick_check` said ("ok", or its first problems). */
  checked?: { at: number; ok: boolean; detail: string };
  /** The newest copy on disk. */
  newest?: Copy;
  /** Why the last copy that was due wasn't made. */
  problem?: { at: number; why: string };
};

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

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** The bytes free for this user where `path` lives; undefined when it can't be read. */
export function freeBytes(path: string): number | undefined {
  try {
    const s = statfsSync(path);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return undefined;
  }
}

/** The database's size with its write-ahead log, which a copy holds too. */
function dbBytes(path: string): number {
  let total = 0;
  for (const f of [path, `${path}-wal`]) {
    try {
      total += statSync(f).size;
    } catch {}
  }
  return total;
}

export class Backups {
  state: BackupState = {};
  private running: Promise<void> | undefined;

  constructor(private readonly hub: Hub) {
    const path = hub.db.path;
    const newest = path === undefined ? undefined : copies(backupDir(path))[0];
    if (newest) this.state.newest = newest;
  }

  /** A check and a copy when the newest copy is a day old, or there is none; one at a time. `run` checks always,
   * and copies only when one is due. */
  runIfDue(): Promise<void> {
    const newest = this.state.newest;
    if (newest !== undefined && this.hub.clock.now() - newest.at < BACKUP_EVERY_MS) return Promise.resolve();
    return this.run();
  }

  run(): Promise<void> {
    this.running ??= this.once().finally(() => (this.running = undefined));
    return this.running;
  }

  private async once(): Promise<void> {
    const path = this.hub.db.path;
    // An in-memory database (tests) has no file to copy.
    if (path === undefined) return;
    const now = this.hub.clock.now();
    const failed = (why: string) => {
      this.state.problem = { at: now, why };
      console.warn(`backup: no copy of ${path}: ${why}`);
    };
    let rows: { quick_check?: unknown }[];
    try {
      // On a connection of its own: on the read worker's long-lived one, FTS5's part of the check said "fts5: checksum
      // mismatch for table chat_find" of a sound database once the chat had written a message since that connection
      // first read the search index, so no copy was made until the workspace restarted.
      rows = await this.hub.db.read<{ quick_check?: unknown }>("PRAGMA quick_check(5)", [], { fresh: true });
    } catch (error) {
      // SQLite refuses a file it can't read as a database at all.
      const why = (error as Error).message;
      this.state.checked = { at: now, ok: false, detail: why };
      return failed(`the database check failed: ${why}`);
    }
    const said = rows.map((r) => String(r.quick_check ?? "")).filter((s) => s !== "");
    const ok = said.length === 1 && said[0] === "ok";
    // SQLite's report comes as lines, under a "*** in database main ***" heading.
    const detail = said.join("\n").replace(/^\*\*\*.*\*\*\*$/gm, "").split("\n").filter((l) => l.trim() !== "").join("; ");
    this.state.checked = { at: now, ok, detail: ok ? "ok" : detail.slice(0, 400) };
    if (!ok) return failed("the database is damaged, so the copies from before stay as they are");
    // A check at start makes no second copy the same day.
    const newest = this.state.newest;
    if (newest !== undefined && now - newest.at < BACKUP_EVERY_MS) return;
    const dir = backupDir(path);
    const need = dbBytes(path) + SPARE_BYTES;
    const free = freeBytes(dirname(path));
    if (free !== undefined && free < need) {
      return failed(`${Math.floor(free / 2 ** 20)} MB is free where the workspace keeps its data, and a copy needs ${Math.ceil(need / 2 ** 20)} MB`);
    }
    const file = join(dir, `hub-${day(now)}.sqlite`);
    const tmp = join(dir, `.hub-${day(now)}.sqlite.tmp`);
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      rmSync(tmp, { force: true });
      await this.hub.db.read("VACUUM INTO ?", [tmp]);
      // Sealed items are in it, as in hub.sqlite: for this user only.
      chmodSync(tmp, 0o600);
      renameSync(tmp, file);
    } catch (error) {
      rmSync(tmp, { force: true });
      return failed((error as Error).message);
    }
    const kept = copies(dir);
    for (const old of kept.slice(KEEP)) rmSync(old.file, { force: true });
    if (kept[0]) this.state.newest = kept[0].file === file ? { ...kept[0], at: now } : kept[0];
    delete this.state.problem;
  }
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
  const newest = copies(backupDir(dbPath))[0];
  const home = dirname(dbPath);
  const restore =
    newest === undefined
      ? "it has no daily copy yet: export what can still be read with fleetd export, and import that into a fresh workspace"
      : `put its newest copy (${day(newest.at)}) in place: cd ${home} && mv hub.sqlite hub.sqlite.damaged && rm -f hub.sqlite-wal hub.sqlite-shm && cp ${newest.file} hub.sqlite`;
  return `the workspace's database ${dbPath} is damaged (${(error as Error).message}). Fix: stop the workspace; ${restore}; then start it again (docs: Moving a workspace › Restore from a daily copy)`;
}

const all = new WeakMap<Hub, Backups>();

export function backups(hub: Hub): Backups {
  let b = all.get(hub);
  if (!b) {
    b = new Backups(hub);
    all.set(hub, b);
  }
  return b;
}

/** The loop: a look every hour, the first a few minutes after start; stops on `hub.shutdown`. */
export function start(hub: Hub): void {
  if (hub.db.path === undefined || hub.db.readonly) return;
  const b = backups(hub);
  const look = () => b.runIfDue();
  // The first look checks the database even when no copy is due: a restart is when damage shows.
  const first = setTimeout(() => {
    void b.run().catch((error) => console.warn("backup failed:", error));
    every(hub, LOOK_EVERY_MS, look);
  }, FIRST_LOOK_MS);
  hub.shutdown.signal.addEventListener("abort", () => clearTimeout(first), { once: true });
}
