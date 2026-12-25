import { constants, lstatSync, readdirSync, realpathSync } from "node:fs";
import { lstat, open, readdir, rename, rm } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import type { Ledger } from "./sessions/store.ts";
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
  /** The folders being deleted, by their identity, as deleting one first moves it. */
  private readonly draining = new Map<string, Promise<void>>();
  /** The folders on their way out of their place. */
  private readonly leaving = new Map<string, Promise<unknown>>();
  private readonly canonical: string;
  /** Moved out of the way, but holding what only another user can delete: left alone until the node next starts. */
  private readonly stuck = new Set<string>();
  private cursor = "";
  private volumeCursor = "";

  constructor(readonly home: string, readonly db: Ledger, private readonly remove = removeTrash) {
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
    const at = Date.now();
    this.db.transaction(() => {
      for (const path of paths.slice(0, RECEIPT_SAMPLE)) this.db.run("INSERT INTO storage_freed VALUES (?, ?, ?, ?)", [entry.owner, entry.kind, path, at]);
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

  /** Done once no folder is on its way out of `path`: it can be made again then, and not before. */
  async left(path: string): Promise<void> {
    await this.leaving.get(path)?.catch(() => {});
  }

  /** Moves the folder out of the way, off the event loop: a rename waits for as long as the disk is busy. */
  private detach(entry: Entry, nested: string[]): Promise<string | undefined> {
    const leaving = this.moveAside(entry, nested).finally(() => this.leaving.delete(entry.path));
    this.leaving.set(entry.path, leaving);
    return leaving;
  }

  private async moveAside(entry: Entry, nested: string[]): Promise<string | undefined> {
    const { path, owner, kind } = entry;
    if (kind === "worktree" || this.held(owner)) throw new Error(`${path} still held by ${owner}`);
    const id = identity(path);
    const moved = entry.trash ?? (id ? undefined : this.moved(entry));
    if (moved && identity(moved) === entry.identity) {
      this.db.run("UPDATE storage_paths SET path = ?, trash = ? WHERE path = ?", [moved, moved, path]);
      return moved;
    }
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
    await rename(path, trash);
    this.db.run("UPDATE storage_paths SET path = trash WHERE path = ?", [path]);
    return trash;
  }

  /** Where `detach` moved a folder, if the node stopped before its database heard. */
  private moved({ path, identity: id }: Entry): string | undefined {
    const parent = dirname(path);
    if (!identity(parent)) return undefined;
    return readdirSync(parent).filter((name) => name.startsWith(".fleetd-trash-")).map((name) => join(parent, name))
      .find((trash) => lstatSync(trash, { throwIfNoEntry: false })?.isDirectory() && identity(trash) === id);
  }

  async erase(path: string, nested: string[] = []): Promise<void> {
    const entry = this.entry(path);
    if (!entry) return;
    const running = this.draining.get(entry.identity);
    if (running) return running;
    const done = this.drain(entry, nested).finally(() => this.draining.delete(entry.identity));
    this.draining.set(entry.identity, done);
    return done;
  }

  private async drain(entry: Entry, nested: string[]): Promise<void> {
    const trash = await this.detach(entry, nested);
    if (!trash || this.stuck.has(trash)) return;
    try {
      await this.remove(trash, entry.identity);
    } catch (error) {
      const { code, message } = error as NodeJS.ErrnoException;
      if (code !== "EACCES" && code !== "EPERM") throw error;
      this.stuck.add(trash);
      console.warn(`${trash} holds another user's files, which fleetd can't delete: ${message}`);
      return;
    }
    this.complete(entry, trash);
  }

  /** The folders only a person can delete, for the workspace's Doctor. */
  undeletable(): string[] {
    for (const trash of this.stuck) if (!lstatSync(trash, { throwIfNoEntry: false })) this.stuck.delete(trash);
    return [...this.stuck];
  }

  private complete(entry: Entry, trash: string): void {
    this.db.transaction(() => {
      const pending = this.db.query<{ paths: string }, [string]>("SELECT paths FROM storage_pending WHERE trash = ?").get(trash);
      this.freed(entry, pending ? JSON.parse(pending.paths) : [entry.path]);
      this.db.run("DELETE FROM storage_pending WHERE trash = ?", [trash]);
      this.db.run("DELETE FROM storage_paths WHERE trash = ?", [trash]);
    })();
  }

  /** `inUse`: whether any of these sessions still is. */
  async pruneBunCaches(inUse: (ids: string[]) => Promise<boolean>, limitKiB = 4 * 1024 ** 2): Promise<void> {
    for (const entry of this.entries()) {
      if (entry.kind !== "bun-cache" || entry.trash) continue;
      const { path } = entry;
      try {
        if (identity(path) !== entry.identity) continue;
        const usage = await exec(["/usr/bin/du", "-skx", path], 60_000);
        if (usage.error || !(parseInt(usage.stdout, 10) > limitKiB)) continue;
        const nested = await protectStorage(path);
        const beside = () => this.entries().filter((other) => other.kind === "worktree" && dirname(other.path) === dirname(path)).map((other) => other.owner);
        const busy = await inUse(beside().filter((owner) => owner.startsWith("session:")).map((owner) => owner.slice("session:".length)))
          || beside().some((owner) => this.held(owner) || !owner.startsWith("session:"));
        if (busy || this.entry(path)?.identity !== entry.identity) continue;
        await this.erase(path, nested);
      } catch (error) {
        console.warn(`Storage kept ${path}: ${error}`);
      }
    }
  }

  /** At a start, moves what only the node before this one used out of the way; `reconcile` deletes it. */
  async setAside(): Promise<void> {
    for (const entry of this.entries()) {
      if (entry.trash || !["profile", "transfer", "node-temp"].includes(entry.kind) || entry.path === process.env.TMPDIR) continue;
      try {
        await this.detach(entry, []);
      } catch (error) {
        console.warn(`Storage kept ${entry.path}: ${error}`);
      }
    }
  }

  async reconcile(stopping: () => boolean = () => false): Promise<void> {
    this.pruneReceipts();
    this.db.shrink();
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
          if (!info && !identity(entry.path)) {
            if (this.moved(entry)) await this.erase(entry.path);
            else this.forget(entry.path);
          }
        }
      } catch (error) {
        console.warn(`Storage kept ${entry.path}: ${error}`);
      }
    }
  }
}

/** Deletes a folder of the node's: done once it is out of the way, its files going behind that. */
export async function discard(path: string): Promise<void> {
  const storage = storageAt(path);
  const kept = (error: unknown) => console.warn(`Storage kept ${path}: ${error}`);
  if (!storage) return rm(path, { recursive: true, force: true }).catch(kept);
  storage.erase(path).catch(kept);
  await storage.left(path);
}
