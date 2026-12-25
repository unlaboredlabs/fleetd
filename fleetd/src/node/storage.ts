import type { Database } from "bun:sqlite";
import { constants, lstatSync, realpathSync, renameSync, rmSync } from "node:fs";
import { lstat, open, readdir, rm } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { protectStorage, scratchBusy } from "./storage_guard.ts";
import { exec } from "./util.ts";

type Kind = "worktree" | "scratch" | "home" | "transfer" | "node-temp" | "profile" | "held-profile" | "recording" | "downloads" | "bun-cache";
type Entry = { path: string; owner: string; kind: Kind; identity: string; trash: string | null };

const nodes = new Map<string, Storage>();
const RECEIPT_SAMPLE = 8;
const RECEIPTS_KEPT = 10_000;

export function storageAt(path: string): Storage | undefined {
  for (let dir = resolve(path); dir !== dirname(dir); dir = dirname(dir)) {
    const node = nodes.get(dir);
    if (node) return node;
  }
  return undefined;
}

function identity(path: string): string | undefined {
  const info = lstatSync(path, { throwIfNoEntry: false, bigint: true });
  if (!info) return;
  if (!info.isDirectory()) throw new Error(`Not an owned directory: ${path}`);
  return `${info.dev}:${info.ino}:${info.birthtimeNs}:${realpathSync(dirname(path))}`;
}

async function writableDirectories(dir: string, device: number): Promise<void> {
  const handle = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (info.dev !== device || info.uid !== process.getuid?.()) return;
    if ((info.mode & 0o700) !== 0o700) await handle.chmod((info.mode & 0o777) | 0o700);
  } finally {
    await handle.close();
  }
  for (const child of await readdir(dir, { withFileTypes: true })) {
    if (child.isDirectory()) await writableDirectories(join(dir, child.name), device);
  }
}

async function removeTrash(path: string, expected: string): Promise<void> {
  try {
    await rm(path, { recursive: true, force: true });
  } catch (error) {
    if (!["EACCES", "EPERM", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "") || identity(path) !== expected) throw error;
    await writableDirectories(path, lstatSync(path).dev);
    await rm(path, { recursive: true, force: true });
  }
}

export class Storage {
  readonly recording = new Set<string>();
  readonly removing = new Set<string>();
  private readonly draining = new Map<string, Promise<void>>();
  private readonly canonical: string;
  private cursor = "";
  private volumeCursor = "";

  constructor(readonly home: string, readonly db: Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS storage_paths (
        path TEXT PRIMARY KEY, owner TEXT NOT NULL, kind TEXT NOT NULL, identity TEXT NOT NULL, trash TEXT UNIQUE
      );
      CREATE INDEX IF NOT EXISTS storage_by_owner ON storage_paths(owner);
      CREATE TABLE IF NOT EXISTS storage_leases (
        owner TEXT NOT NULL, holder TEXT NOT NULL, PRIMARY KEY(owner, holder)
      );
      CREATE TABLE IF NOT EXISTS storage_ended (owner TEXT PRIMARY KEY, sessions TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS storage_deferred (owner TEXT PRIMARY KEY, retry_at INTEGER NOT NULL);
      -- What was put off before packages and builds were told from work: due again once, at the update.
      DROP TABLE IF EXISTS storage_retry;
      CREATE TABLE IF NOT EXISTS storage_freed (owner TEXT NOT NULL, kind TEXT NOT NULL, path TEXT NOT NULL, freed_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS storage_pending (trash TEXT PRIMARY KEY, paths TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS storage_outputs (root TEXT PRIMARY KEY, files BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS storage_ignored (owner TEXT PRIMARY KEY, ended INTEGER NOT NULL);
    `);
    nodes.set(resolve(home), this);
    this.canonical = realpathSync(home);
    nodes.set(this.canonical, this);
  }

  async close(): Promise<void> {
    if (nodes.get(resolve(this.home)) === this) nodes.delete(resolve(this.home));
    if (nodes.get(this.canonical) === this) nodes.delete(this.canonical);
    await Promise.allSettled(this.draining.values());
  }

  entries(owner?: string): Entry[] {
    return owner === undefined ? this.db.query<Entry, []>("SELECT * FROM storage_paths").all()
      : this.db.query<Entry, [string]>("SELECT * FROM storage_paths WHERE owner = ?").all(owner);
  }

  entry(path: string): Entry | null {
    return this.db.query<Entry, [string]>("SELECT * FROM storage_paths WHERE path = ?").get(path);
  }

  claim(path: string, kind: Kind, owner: string): void {
    if (!resolve(path).startsWith(`${resolve(this.home)}/`) || realpathSync(dirname(path)) !== join(realpathSync(this.home), relative(this.home, dirname(path))))
      throw new Error(`Not an owned parent: ${path}`);
    const id = identity(path);
    if (!id) return;
    this.db.run("DELETE FROM storage_deferred WHERE owner = ?", [owner]);
    this.db.run("DELETE FROM storage_ignored WHERE owner = ?", [owner]);
    const previous = this.entry(path);
    if (previous) {
      if (previous.identity !== id || previous.trash || previous.kind !== kind || previous.owner !== owner)
        throw new Error(`Storage owner changed for ${path}`);
      return;
    }
    this.db.run("INSERT INTO storage_paths(path, owner, kind, identity) VALUES (?, ?, ?, ?)", [path, owner, kind, id]);
  }

  lease(owner: string, holder: string): void {
    if (this.removing.has(owner)) throw new Error(`Storage removal in progress for ${owner}`);
    this.db.run("INSERT OR IGNORE INTO storage_leases VALUES (?, ?)", [owner, holder]);
  }

  leaseCheckout(cwd: string, holder: string): void {
    for (let path = resolve(cwd); path !== dirname(path); path = dirname(path)) {
      const entry = this.entry(path) ?? (path.startsWith(`${this.canonical}/`) ? this.entry(join(this.home, relative(this.canonical, path))) : null);
      if (entry?.kind === "worktree") return this.lease(entry.owner, holder);
    }
  }

  release(holder: string): void {
    this.db.run("DELETE FROM storage_deferred WHERE owner IN (SELECT owner FROM storage_leases WHERE holder = ?)", [holder]);
    this.db.run("DELETE FROM storage_leases WHERE holder = ?", [holder]);
  }

  macLogs(root: string): string[] {
    const rows = this.db.query<{ holder: string }, []>("SELECT DISTINCT holder FROM storage_leases WHERE holder GLOB 'mac:*'").all();
    return rows.map(({ holder }) => holder.slice(4)).filter((log) => log.startsWith(`${root}/`));
  }

  retire(owner: string, sessions: string[]): void {
    this.db.run("INSERT OR REPLACE INTO storage_ended VALUES (?, ?)", [owner, JSON.stringify(sessions)]);
  }

  async dropScratch(owner: string, live?: () => boolean): Promise<boolean> {
    if (this.held(owner)) throw new Error(`Storage held by ${owner}`);
    const entries = this.entries(owner);
    const verified = new Map<string, string[]>();
    for (const entry of entries) {
      if (entry.kind !== "scratch" && entry.kind !== "home") continue;
      verified.set(entry.path, entry.trash ? [] : await protectStorage(entry.path));
    }
    if (await scratchBusy([...verified.keys()], 500, entries.find(entry => entry.kind === "worktree")?.path)) return false;
    for (const [path, nested] of verified) {
      if (live?.()) return false;
      await this.erase(path, nested);
    }
    return true;
  }

  async releaseRetired(live: (id: string) => boolean): Promise<void> {
    for (const { owner, sessions } of this.db.query<{ owner: string; sessions: string }, []>("SELECT * FROM storage_ended").all()) {
      const ids = JSON.parse(sessions) as string[];
      if (this.held(owner) || ids.some(live)) continue;
      try {
        if (!await this.dropScratch(owner, () => ids.some(live))) continue;
      } catch (error) {
        console.warn(`Storage kept ${owner}: ${error}`);
        continue;
      }
      this.db.run("DELETE FROM storage_ended WHERE owner = ?", [owner]);
    }
  }

  held(owner: string): boolean {
    return !!this.db.query("SELECT 1 FROM storage_leases WHERE owner = ? LIMIT 1").get(owner);
  }

  forget(path: string): void {
    this.db.run("DELETE FROM storage_outputs WHERE root = ?", [path]);
    this.db.run("DELETE FROM storage_paths WHERE path = ? AND trash IS NULL", [path]);
  }

  freed(entry: Pick<Entry, "owner" | "kind">, paths: string[]): void {
    const record = this.db.query("INSERT INTO storage_freed VALUES (?, ?, ?, ?)");
    const at = Date.now();
    this.db.transaction(() => {
      for (const path of paths.slice(0, RECEIPT_SAMPLE)) record.run(entry.owner, entry.kind, path, at);
      this.pruneReceipts();
    })();
  }

  private pruneReceipts(): void {
    this.db.run(`DELETE FROM storage_freed WHERE rowid IN (
      SELECT rowid FROM storage_freed WHERE rowid <= (SELECT max(rowid) FROM storage_freed) - ? LIMIT 4096
    )`, [RECEIPTS_KEPT]);
  }

  releaseIgnored(owner: string, now = Date.now()): boolean {
    this.db.run("INSERT OR IGNORE INTO storage_ignored(owner, ended) VALUES (?, ?)", [owner, now]);
    const held = this.db.query<{ ended: number }, [string]>("SELECT ended FROM storage_ignored WHERE owner = ?").get(owner)!;
    return !this.held(owner) && now >= held.ended + 7 * 24 * 60 * 60_000;
  }

  canArchive(path: string, owner: string): boolean {
    const entry = this.entry(path);
    return this.removing.has(owner) && entry?.kind === "worktree" && entry.owner === owner && !entry.trash
      && entry.identity === identity(path) && this.releaseIgnored(owner);
  }

  /** The hub isn't offered `owner`'s session for removal again within `hours`. */
  deferScan(owner: string, now: number, hours = 24): void {
    this.db.run("INSERT OR REPLACE INTO storage_deferred VALUES (?, ?)", [owner, now + hours * 60 * 60_000]);
  }

  scanned(owner: string): void {
    if (!this.entries(owner).some((entry) => !entry.trash)) {
      this.db.run("DELETE FROM storage_deferred WHERE owner = ?", [owner]);
      this.db.run("DELETE FROM storage_ignored WHERE owner = ?", [owner]);
    }
  }

  sessions(limit = 32, now = Date.now()): string[] {
    const page = (cursor: string, count: number, prefix: string) => {
      const rows = this.db.query<{ owner: string }, [string, number, string, number]>(`
        SELECT DISTINCT owner FROM storage_paths WHERE owner > ? AND owner GLOB 'session:*' AND trash IS NULL
        AND owner NOT IN (SELECT owner FROM storage_deferred WHERE retry_at > ?)
        AND owner NOT IN (SELECT owner FROM storage_leases) AND instr(path, ?) = 1
        ORDER BY owner LIMIT ?`).all(cursor, now, prefix, count);
      return rows.map(({ owner }) => owner);
    };
    const reserved = Math.floor(limit / 2);
    const volume = page(this.volumeCursor, reserved, join(this.home, "worktrees", ".cow") + "/");
    this.volumeCursor = volume.length === reserved ? volume.at(-1) ?? "" : "";
    const all = page(this.cursor, limit - volume.length, "");
    this.cursor = all.length + volume.length === limit ? all.at(-1) ?? "" : "";
    return [...new Set([...volume, ...all])].map((owner) => owner.slice("session:".length));
  }

  private detach(entry: Entry, nested: string[]): string | undefined {
    const { path, owner, kind } = entry;
    if (kind === "worktree" || this.held(owner)) throw new Error(`${path} still held by ${owner}`);
    if (entry.trash && identity(entry.trash) === entry.identity) {
      this.db.run("UPDATE storage_paths SET path = trash WHERE path = ?", [path]);
      return entry.trash;
    }
    const id = identity(path);
    if (!id) {
      if (entry.trash) this.complete(entry, entry.trash);
      else this.db.run("DELETE FROM storage_paths WHERE path = ?", [path]);
      return;
    }
    if (id !== entry.identity) throw new Error(`Storage path replaced: ${path}`);
    const trash = entry.trash ?? join(dirname(path), `.fleetd-trash-${crypto.randomUUID()}`);
    if (identity(trash)) throw new Error(`Storage destination occupied: ${trash}`);
    this.db.transaction(() => {
      this.db.run("INSERT OR IGNORE INTO storage_pending VALUES (?, ?)", [trash, JSON.stringify([path, ...nested.slice(0, RECEIPT_SAMPLE - 1)])]);
      this.db.run("UPDATE storage_paths SET trash = ? WHERE path = ?", [trash, path]);
    })();
    renameSync(path, trash);
    this.db.run("UPDATE storage_paths SET path = trash WHERE path = ?", [path]);
    return trash;
  }

  async erase(path: string, nested: string[] = []): Promise<void> {
    const running = this.draining.get(path);
    if (running) return running;
    const entry = this.entry(path);
    if (!entry) return;
    const trash = this.detach(entry, nested);
    if (!trash) return;
    const done = removeTrash(trash, entry.identity).then(() => {
      this.complete(entry, trash);
    }).finally(() => this.draining.delete(trash));
    this.draining.set(trash, done);
    return done;
  }

  private complete(entry: Entry, trash: string): void {
    this.db.transaction(() => {
      const pending = this.db.query<{ paths: string }, [string]>("SELECT paths FROM storage_pending WHERE trash = ?").get(trash);
      this.freed(entry, pending ? JSON.parse(pending.paths) : [entry.path]);
      this.db.run("DELETE FROM storage_pending WHERE trash = ?", [trash]);
      this.db.run("DELETE FROM storage_paths WHERE trash = ?", [trash]);
    })();
  }

  async pruneBunCaches(live: (id: string) => boolean, limitKiB = 4 * 1024 ** 2): Promise<void> {
    for (const entry of this.entries()) {
      if (entry.kind !== "bun-cache" || entry.trash) continue;
      const { path } = entry;
      try {
        if (identity(path) !== entry.identity) continue;
        const usage = await exec(["/usr/bin/du", "-skx", path], 60_000);
        if (usage.error || !(parseInt(usage.stdout, 10) > limitKiB)) continue;
        const nested = await protectStorage(path);
        const busy = this.entries().some(other => other.kind === "worktree" && dirname(other.path) === dirname(path) &&
          (this.held(other.owner) || !other.owner.startsWith("session:") || live(other.owner.slice("session:".length))));
        if (busy || this.entry(path)?.identity !== entry.identity) continue;
        await this.erase(path, nested);
      } catch (error) {
        console.warn(`Storage kept ${path}: ${error}`);
      }
    }
  }

  /** At a start, moves what only the node before this one used out of the way; `reconcile` deletes it. */
  setAside(): void {
    for (const entry of this.entries()) {
      if (entry.trash || !["profile", "transfer", "node-temp"].includes(entry.kind) || entry.path === process.env.TMPDIR) continue;
      try {
        this.detach(entry, []);
      } catch (error) {
        console.warn(`Storage kept ${entry.path}: ${error}`);
      }
    }
  }

  async reconcile(stopping: () => boolean = () => false): Promise<void> {
    this.pruneReceipts();
    this.db.exec("PRAGMA incremental_vacuum(128)");
    for (const entry of this.entries()) {
      if (stopping()) return;
      try {
        if (entry.kind === "bun-cache" && entry.trash && entry.path !== entry.trash && identity(entry.path) === entry.identity) {
          this.db.transaction(() => {
            this.db.run("DELETE FROM storage_pending WHERE trash = ?", [entry.trash]);
            this.db.run("UPDATE storage_paths SET trash = NULL WHERE path = ?", [entry.path]);
          })();
          continue;
        }
        if (entry.trash) {
          await this.erase(entry.path);
        } else {
          const info = await lstat(entry.path).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
          });
          if (info && !info.isDirectory()) throw new Error(`Not an owned directory: ${entry.path}`);
          if (!info && !identity(entry.path)) this.forget(entry.path);
        }
      } catch (error) {
        console.warn(`Storage kept ${entry.path}: ${error}`);
      }
    }
  }
}

export function discard(path: string): void {
  const storage = storageAt(path);
  if (!storage) return rmSync(path, { recursive: true, force: true });
  void storage.erase(path).catch((error) => console.warn(`Storage kept ${path}: ${error}`));
}
