// What is in the folders, as an index in the place's database: one row for each file, folder and link, with the lot of
// ours that its newest change belongs to. What isn't there any more keeps its row, as "gone", until the keeper has heard.
// The notices say where to look, and only the difference between the disk and the row is a change. So our own writing is
// none: its row is written with it.
import type { Stats } from "node:fs";
import { type Entry, HOME, named } from "../../shared/managed/files.ts";
import { type Most, type Part, PARTS } from "../../shared/managed/parts.ts";
import { LIMITS } from "../../shared/managed/wire.ts";
import { denied, isBadFd } from "./libc.ts";
import { hashAt } from "./out.ts";
import { overlaps, type State } from "./state.ts";
import { type Change, MAPPED, NAMED, type Notices, TOUCHED, WRITTEN } from "./notices.ts";
import { ignored, toolFolder, trackedIn } from "./tools.ts";
import type { Owner } from "./user.ts";
import { sameMtime, sameMtimeProof, split, type Root, type Tree } from "./tree.ts";

export type Kind = "dir" | "file" | "link" | "gone";
/** `young`: it had changed only just before it was looked at, so one more change may have left the same time. `hash`: of
 * the file's bytes or the link target, when known. `lot`: the lot of ours with its newest change, 0 if it never had one,
 * and `bytes` the one with its newest content. `held`: not brought back, see below.
 * `went`: of a folder, the newest lot of ours that said it was gone or something else. */
export type Row = { dir: string; name: string; kind: Kind; ino: number; size: number; mode: number; mtime: number; ctime: number; young: number; hash: string | null; lot: number; bytes: number; held: number; went: number };

/** Too much to bring back; it can't be read, which a command's end has still to say; or has said. A folder is one whose list
 * can't be had: itself it is brought back. */
const MUCH = 1;
const UNREAD = 2;
const SAID = 3;
/** In a folder that is kept in part: it changed, and `fit` has still to say whether it goes; it stays here; it is in
 * something that does; or it came with a new disk's home, so the other side has its own, and it is no news. */
const WAITS = 4;
const STAYS = 5;
const INSIDE = 6;
const CAME = 7;
/** Pending a check by Git, or the keeper's next request. Like WAITS these refuse conflicting incoming edits even
 * after the rest of their lot was acknowledged. A fresh lot carries their content when released. */
const LATER = 8;
const RELEASE = `UPDATE file SET held = 0, lot = $lot, bytes = $lot WHERE held = ${LATER}`;
const unreadable = (held: number | undefined): boolean => held === UNREAD || held === SAID;
/** With which rows are of what is in it, but for a folder of ours that lies inside. */
type Kept = Part & { rows: string };
const BLOCK = 4_096;
const largeFolders = (candidates: Map<string, number>): string[] => [...candidates].filter(([, size]) => size >= 1 << 20).map(([path]) => path);
/** A request for more tool output should leave time for command results and incoming edits. */
const COMPARE_MS = 100;
// Only rebuildable package trees may wait unseen. Other ignored output (vendor,
// .cache, etc.) still needs a walk before we decide which bytes can wait.
const PACKAGE = /\/(?:node_modules|\.pnpm(?:-store)?|\.yarn\/(?:cache|unplugged)|\.venv|venv)$/;
type Look = { changed: boolean; folders?: Set<string>; localLeft?: number };
type Deferred = { path: string; bytes: number; things: number; dirty?: boolean };
type Range = { sql: string; params: string[] };
const compareUtf8 = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));

/** Disjoint SQLite `dir` ranges covering everything outside `IN_IT(dir)` for every `dir` in `dirs` (UTF-8 / BINARY order). */
function outside(dirs: Iterable<string>): Range[] {
  type Span = { lo: string; loClosed: boolean; hi: string; hiClosed: boolean };
  const spans: Span[] = [];
  for (const path of dirs) {
    spans.push({ lo: path, loClosed: true, hi: path, hiClosed: true });
    spans.push({ lo: path + "/", loClosed: false, hi: path + "0", hiClosed: false });
  }
  if (!spans.length) return [{ sql: "", params: [] }];
  spans.sort((a, b) => compareUtf8(a.lo, b.lo) || Number(b.loClosed) - Number(a.loClosed));
  const merged: Span[] = [];
  for (const span of spans) {
    const prev = merged[merged.length - 1];
    if (!prev) {
      merged.push(span);
      continue;
    }
    const cmp = compareUtf8(span.lo, prev.hi);
    if (cmp < 0 || (cmp === 0 && (prev.hiClosed || span.loClosed))) {
      const hiCmp = compareUtf8(span.hi, prev.hi);
      if (hiCmp > 0 || (hiCmp === 0 && span.hiClosed)) {
        prev.hi = span.hi;
        prev.hiClosed = span.hiClosed;
      }
    } else {
      merged.push(span);
    }
  }
  const ranges: Range[] = [];
  let prev: Span | undefined;
  for (const span of merged) {
    const clauses: string[] = [];
    const params: string[] = [];
    if (prev) {
      clauses.push(`dir ${prev.hiClosed ? ">" : ">="} ?`);
      params.push(prev.hi);
    }
    clauses.push(`dir ${span.loClosed ? "<" : "<="} ?`);
    params.push(span.lo);
    ranges.push({ sql: ` AND ${clauses.join(" AND ")}`, params });
    prev = span;
  }
  if (prev) ranges.push({ sql: ` AND dir ${prev.hiClosed ? ">" : ">="} ?`, params: [prev.hi] });
  return ranges;
}

/** What was put somewhere, as far as it is known. */
export type Like = { kind: Exclude<Kind, "gone">; ino?: number; size?: number; mode?: number; mtimeMs?: number };

/** One thing in a folder that came whole, by its path below that. */
export type Here = { at: string; kind: Exclude<Kind, "gone">; ino: number; size: number; mode: number; mtime: number; ctime: number; hash?: string | null };

/** What an incoming lot already put on disk, in case its SQLite row rolled back or hadn't run before an error. */
export type Placed =
  | { kind: "file"; size: number; mode: number; mtime: number; hash: string | null; unhashed?: true; seen: number }
  | { kind: "link"; size: number; hash: string; seen: number }
  | { kind: "dir"; mode: number; seen: number }
  | { kind: "gone"; seen: number };

const isSqliteError = (e: unknown): boolean => {
  const code = (e as NodeJS.ErrnoException | undefined)?.code ?? "";
  return code.startsWith("SQLITE_") || /database or disk is full/.test(String(e));
};

/** A file is brought back while a command runs once it was left alone for this long: a large one costs more if it comes
 * twice, as a program does that is linked in several goes. */
const QUIET_MS = 200;
const LARGE = 4 << 20;
const LARGE_QUIET_MS = 3_000;
/** The time of a file's change comes in steps of a few milliseconds. */
export const YOUNG_MS = 20;
/** This process has more to do: links to answer, output to pass on. */
const TURN_MS = 8;

export const pathOf = (row: { dir: string; name: string }): string => `${row.dir}/${row.name}`;

// A checkout can rewrite these without changing which commit or files are checked out.
// Refusing just HEAD would leave the new index and worktree on the old branch.
const checkoutFile = (path: string) => /\/\.git\/(?:HEAD$|index$|refs\/)/.test(path);

const kindOf = (st: Stats): Kind | undefined => (st.isFile() ? "file" : st.isDirectory() ? "dir" : st.isSymbolicLink() ? "link" : undefined);
/** Whether a post-hash `lstat` reflects only unchanged/hydrated metadata for the bytes just hashed. */
const hydrated = (before: Stats, after: Stats | undefined, kind: Kind, mode: number): after is Stats =>
  !!after &&
  kindOf(after) === kind &&
  after.size === before.size &&
  (kind === "link"
    ? after.ino === before.ino && after.ctimeMs === before.ctimeMs
    : (after.mode & 0o777) === mode &&
      sameMtimeProof(before.mtimeMs, after.mtimeMs, before.ctimeMs, after.ctimeMs) &&
      (after.ctimeMs === before.ctimeMs || before.mtimeMs !== after.mtimeMs));
/** The rows of what is in the folder `$path`, however deep. "0" is what comes after "/". */
const IN_IT = "(dir = $path OR (dir > $path || '/' AND dir < $path || '0'))";
const inIt = (path: string): string => IN_IT.replaceAll("$path", `'${path.replaceAll("'", "''")}'`);
// An incoming removal or replacement covers unsent deletions too. Only removals already sent
// but not yet seen by the keeper must survive for replay.
const DROPPED = `(kind != 'gone' OR held = ${LATER} OR lot <= $seen) AND ((dir = $dir AND name = $name) OR ${IN_IT})`;

export class Files {
  /** The number that lots up to are sent, or being sent: what changes now belongs to a later one. */
  #sealed: number;
  running = () => false;
  detached = () => false;

  /** A launching shell can have reported its end while its children still write. */
  get writers(): boolean {
    return this.running() || this.detached();
  }

  resting(path: string): boolean {
    return this.notices.resting(path);
  }

  #busy: Promise<unknown> = Promise.resolve();
  /** The files that commands may have written to through a memory map since the last look at everything. That comes with no
   * notice, and often with no new time either, so only their bytes say whether they changed. */
  readonly #mapped = new Set<number>();
  /** Those of the folders that are kept in part. */
  readonly #parts: Kept[];
  /** What stays there that the agent hasn't heard of. */
  readonly #stay = new Set<string>();
  /** Incoming entries already placed on disk whose SQLite rows haven't committed yet. */
  readonly #placed = new Map<string, Placed>();
  /** Paths whose `put`/`drop` ran in the current `steps` transaction slice. */
  readonly #inSlice = new Set<string>();
  /** Where each comparison stopped. Only cold wake scans can release small edits before they finish. */
  readonly #waking = new Map<string, { walk: Generator<void | "entry" | "chunk">; cold: boolean }>();
  /** Keep a clean result for queued replies and replayed ends, even after the last batch. */
  #cleanWake = false;
  /** Already-walked deferred folders skipped by per-command `#checkSource` until the final pass before `#waking` clears. */
  readonly #deferredChecked = new Set<string>();
  /** Resumable `#checkSource` iterator paused between slices so arriving commands never wait for a full source pass. */
  #sourceCheck?: Generator<void>;
  #sourceCheckFor?: string;
  /** Incremented each time `#compare` starts or resumes so a hash paused mid-file revalidates before continuing. */
  #compareResume = 0;
  /** Cached exact `IN_IT(path)` totals for untouched waking folders so `fitWork` avoids scanning deferred pages. */
  readonly #wakingSize = new Map<string, Most>();
  /** Outermost tool folders whose rows changed since `saveDeferred`; refreshed incrementally before sleep. */
  readonly #dirtyTools = new Set<string>();
  #deferredStale: boolean;
  /** Highest lot from before a cold wake while deferred folders are still unwalked; pre-wake `LATER` rows wait for `#waking`. */
  #wakeLot = 0;
  tools?: Root;
  ignored = false;
  unchecked = false;
  work?: { root: Root; most: Most; part?: Most };
  /** Set during a look when a vanished file was replaced or a dead directory was healed, so `look(true)` does one more pass. */
  #retry = false;
  readonly #get;
  readonly #put;
  readonly #names;
  readonly #inIt;
  readonly #byIno;

  constructor(
    readonly state: State,
    readonly tree: Tree,
    readonly notices: Notices,
    /** The file's hash, for one of the size it had. */
    readonly hashOf: (path: string) => Generator<void, string | undefined>,
    /** The numbers of the files that commands may have written to through a memory map since this was asked last. */
    readonly mapped: () => number[],
    /** Whether disk space has margin for index writes (`essential`: saving edits may use root's reserve). */
    readonly room?: (essential: boolean) => boolean,
  ) {
    const { db } = state;
    this.#sealed = state.meta.own;
    notices.running = () => this.running();
    notices.detached = () => this.detached();
    tree.resting = (path) => this.resting(path);
    this.#parts = PARTS.filter(({ path }) => tree.roots.includes(path)).map((part) => ({
      ...part,
      rows: `(${[inIt(part.path), ...tree.roots.filter((root) => root.startsWith(`${part.path}/`)).map((root) => `NOT ${inIt(root)}`)].join(" AND ")})`,
    }));
    this.#get = db.query<Row, [string, string]>("SELECT * FROM file WHERE dir = ? AND name = ?");
    this.#put = db.query<null, Row>(
      "INSERT OR REPLACE INTO file(dir, name, kind, ino, size, mode, mtime, ctime, young, hash, lot, bytes, held, went) VALUES ($dir, $name, $kind, $ino, $size, $mode, $mtime, $ctime, $young, $hash, $lot, $bytes, $held, $went)",
    );
    this.#names = db.query<{ name: string }, [string]>("SELECT name FROM file WHERE dir = ? AND kind != 'gone'");
    this.#inIt = db.query<Row, { path: string; seen: number }>(`SELECT * FROM file WHERE (lot > $seen OR held IN (${MUCH}, ${UNREAD}, ${WAITS}, ${LATER})) AND kind != 'gone' AND ${IN_IT} LIMIT 1`);
    this.#byIno = db.query<{ dir: string; name: string }, [string]>("SELECT dir, name FROM file WHERE kind = 'file' AND ino IN (SELECT value FROM json_each(?))");
    this.#deferredStale = state.meta.closed !== 1;
  }

  get #workChanged(): boolean {
    return this.state.meta.fit !== 0;
  }
  #needFit(): void {
    if (!this.state.meta.fit) this.state.set({ fit: 1 });
  }

  #touch(path: string, dir?: string, selfUnchanged = false): void {
    const work = this.tree.roots[0];
    if (!work) return;
    let folder = toolFolder(work, dir ?? split(path).dir);
    if (!folder && !selfUnchanged) folder = toolFolder(work, path);
    // toolFolder skips Git metadata, but fitWork counts it inside a waiting folder.
    if (!folder && this.#waking.size) {
      const git = path.indexOf("/.git/", work.length);
      if (git > work.length) folder = toolFolder(work, path.slice(0, git));
    }
    if (folder) {
      this.#dirtyTools.add(folder);
      this.#wakingSize.delete(folder);
    }
  }

  #save(row: Row): void {
    const path = pathOf(row);
    const work = this.tree.roots[0];
    let selfUnchanged = false;
    // Updating only a tool folder's own row (inode on restore, or mode which moves held 0 -> WAITS under workMost)
    // does not change IN_IT(folder) or STAYS/INSIDE status.
    if (row.kind === "dir" && work && !toolFolder(work, row.dir) && toolFolder(work, path)) {
      const prev = this.#get.get(row.dir, row.name);
      selfUnchanged = prev?.kind === "dir" && (prev.held === row.held || (prev.held === 0 && row.held === WAITS));
    }
    if (row.kind !== "dir") {
      for (const root of this.notices.ignored.keys()) if (root === path || root.startsWith(path + "/")) this.notices.ignored.delete(root);
    }
    this.#put.run(row);
    this.#touch(path, row.dir, selfUnchanged);
  }

  #invalidateAncestors(path: string): void {
    for (const p of this.#waking.keys()) if (overlaps(p, path)) this.#wakingSize.delete(p);
    if (path === this.tree.roots[0]) {
      this.#deferredStale = true;
      return;
    }
    const cached = this.#cachedDeferred();
    if (cached) for (const entry of cached) if (overlaps(entry.path, path)) this.#dirtyTools.add(entry.path);
  }

  /** A scan can yield to the sender. Hold candidates until Git has checked them, even on a tick
   * before the next command starts. Never hold loose files in the root or Git's own files. */
  #candidate(dir: string): boolean {
    const work = this.tools?.path;
    if (!work) return false;
    const tool = !!toolFolder(work, dir);
    if (tool) this.#cleanWake = false;
    if (!this.ignored) return tool;
    if (!dir.startsWith(work + "/") || (dir.slice(work.length) + "/").includes("/.git/")) return false;
    this.unchecked = true;
    return true;
  }

  /** One at a time: a look at the folders, or a lot of the keeper's on its way into them. */
  alone<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#busy.then(work);
    this.#busy = next.catch(() => {});
    return next;
  }

  #hasRoom(essential = false): boolean {
    return !this.room || this.room(essential);
  }

  isMapped(ino: number): boolean {
    this.#ask();
    return this.#mapped.has(ino);
  }

  placed(path: string, entry: Placed): void {
    this.#placed.set(path, entry);
    this.#inSlice.delete(path);
  }
  unplaced(path: string): void {
    this.#placed.delete(path);
  }
  /** Records the exact paths removed by `tree.clear(path)` so a rollback drops only those rows and never a later file. */
  cleared(path: string, seen: number): void {
    const rows = this.state.db
      .query<{ dir: string; name: string }, { path: string; seen: number; dir: string; name: string }>(
        `SELECT dir, name FROM file WHERE ${DROPPED}`,
      )
      .all({ path, seen, ...split(path) });
    this.placed(path, { kind: "gone", seen });
    for (const row of rows) this.placed(pathOf(row), { kind: "gone", seen });
  }
  clearPlaced(): void {
    this.#placed.clear();
  }
  isUnreadable(path: string): boolean {
    return unreadable(this.get(path)?.held);
  }

  /** Releases any held folder and heals any suspected dead FUSE directories. */
  heal(): void {
    this.tree.healSuspects((path) => {
      this.notices.add(path, NAMED);
      this.#retry = true;
    });
  }

  /** Long work, a few milliseconds at a time. Each part is kept as a whole. False when stopped early for disk room.
   * With `keepOnError`, non-SQLite failures still commit the rows of disk mutations that already completed in the slice. */
  async steps(work: Iterable<void>, bounded: false | "optional" | "essential" = false, keepOnError = false): Promise<boolean> {
    const all = this.#settled(work, true);
    const essential = bounded === "essential";
    let room = true;
    let failed: unknown;
    let hasError = false;
    let caught: unknown;
    const part = this.state.db.transaction((until: number): boolean => {
      this.#inSlice.clear();
      for (let n = 0; ; n++) {
        let next: IteratorResult<void>;
        try {
          next = all.next();
        } catch (e) {
          if (!keepOnError || isSqliteError(e)) throw e;
          failed = e;
          hasError = true;
          return true;
        }
        if (next.done) return true;
        if ((n & 63) === 63 && bounded && !this.#hasRoom(essential)) return !(room = false);
        if (performance.now() >= until) return false;
      }
    });
    try {
      for (;;) {
        if (bounded && !this.#hasRoom(essential)) {
          this.notices.lost = true;
          return false;
        }
        const done = part(performance.now() + TURN_MS);
        for (const path of this.#inSlice) this.#placed.delete(path);
        this.#inSlice.clear();
        if (hasError) {
          this.notices.lost = true;
          throw failed;
        }
        if (done) break;
        this.heal();
        await new Promise(setImmediate);
      }
    } catch (e) {
      caught = e;
      this.#inSlice.clear();
      // What was looked at in the part that failed isn't in the rows: everything is looked at again.
      this.notices.lost = true;
      throw e;
    } finally {
      all.return(undefined);
      try {
        if (!isBadFd(caught)) this.heal();
        else this.tree.forget(caught);
      } catch (e) {
        this.tree.forget(caught ?? e);
        if (caught === undefined) throw e;
      }
    }
    if (!room) this.notices.lost = true;
    return room;
  }

  /** Does `work` once what was begun and not ended is: the rows still speak of what was taken from its place for that. */
  *#settled(work: Iterable<void> = [], force = false): Generator<void> {
    yield* this.tree.settle((path, at) => this.known(path, at), force);
    yield* work;
  }

  get(path: string): Row | undefined {
    const { dir, name } = split(path);
    return this.#get.get(dir, name) ?? undefined;
  }

  /** Outermost non-root ancestor directory of `path` missing a live folder row (or `path` itself when `self`). */
  missingDir(path: string, self = false): string | undefined {
    let missing: string | undefined;
    for (let at = self ? path : split(path).dir; at && !this.tree.roots.includes(at) && !this.#around(at); at = split(at).dir) {
      if (self && this.#leftOut(at)) return undefined;
      if (this.get(at)?.kind !== "dir") missing = at;
    }
    return missing;
  }

  /** Whether the row is of a change that who has our lots up to `seen` hasn't heard of. */
  newer(row: Row, seen: number): boolean {
    return row.lot > seen || row.held === MUCH || row.held === UNREAD || row.held === WAITS || row.held === LATER;
  }

  /** One thing in the folder `path` that is there and is that. */
  changedIn(path: string, seen: number): Row | undefined {
    return this.#inIt.get({ path, seen }) ?? undefined;
  }

  #next(): number {
    return this.#sealed + 1;
  }
  /** The lot that a change found now belongs to. */
  lot(): number {
    if (this.state.meta.own === this.#sealed) this.state.set({ own: this.#next() });
    return this.state.meta.own;
  }
  /** A change on disk can alter what fits. Merely sending another batch of a previous change can't. */
  readonly #changed = () => {
    this.#needFit();
    return this.lot();
  };
  /** Whether any unsealed owed path is ready to be included in the next lot. */
  get owedReady(): boolean {
    return this.state.pendingOwed().some((path) => !this.#waitsOwed(path));
  }
  /** It is being sent from now on, with what it owes. Its number. */
  seal(): number {
    const pending = this.state.pendingOwed().filter((path) => !this.#waitsOwed(path));
    if (pending.length) {
      this.state.db.transaction(() => {
        const lot = this.lot();
        for (const path of pending) {
          this.#whole(path);
          this.state.sealOwed(path, lot);
        }
      })();
    }
    return (this.#sealed = this.state.meta.own);
  }
  #waitsOwed(path: string): boolean {
    if (this.resting(path)) return true;
    const row = this.get(path);
    if (!row) return false;
    if (row.held === WAITS) return true;
    if (row.kind !== "dir") return false;
    for (const dir of this.notices.ignored.keys()) if (dir.startsWith(path + "/") && this.resting(dir)) return true;
    return !!this.state.db.query<unknown, { path: string }>(`SELECT 1 FROM file WHERE held = ${WAITS} AND ${IN_IT} LIMIT 1`).get({ path });
  }

  /** What is there already when a disk is new, isn't a change: it was made with it. True if this was that. */
  async first(): Promise<boolean> {
    if (this.state.meta.indexed) return false;
    this.state.db.run("DELETE FROM file");
    this.notices.read();
    this.notices.take(true);
    await this.steps(this.#walks(true, () => 0));
    this.notices.read();
    this.notices.take(true);
    for (const { path, rows } of this.#parts) if (path === HOME) this.state.db.run(`UPDATE file SET held = ${CAME} WHERE ${rows}`);
    this.#deferredStale = true;
    this.state.set({ indexed: 1, also: this.#parts.reduce((bits, { bit }) => bits | bit, 0), fit: 1 });
    if (!this.notices.blind) this.notices.lost = false;
    return true;
  }

  #isDeferred(path: string): boolean {
    for (const dir of this.#waking.keys()) if (path === dir || path.startsWith(dir + "/")) return true;
    return false;
  }

  #clearSourceCheck(): void {
    this.#sourceCheck?.return(undefined);
    this.#sourceCheck = undefined;
    this.#sourceCheckFor = undefined;
  }

  #clearWaking(): void {
    this.#cleanWake = false;
    for (const { walk } of this.#waking.values()) walk.return(undefined);
    this.#waking.clear();
    this.#wakingSize.clear();
    this.#deferredChecked.clear();
    this.#clearSourceCheck();
  }

  #doneWaking(): void {
    if (!this.#waking.size && !this.#deferredChecked.size && !this.#retry && (!this.notices.lost || this.notices.blind) && !this.notices.paused) {
      this.#wakeLot = 0;
      this.#wakingSize.clear();
      this.state.walked();
    }
  }

  #checkFile(row: Pick<Row, "dir" | "name" | "ino" | "size" | "mode" | "mtime" | "ctime" | "young">): void {
    const path = pathOf(row);
    if ((this.notices.paths.get(path) ?? -1) >= WRITTEN) return;
    if (this.notices.fuse.size && (this.notices.queued(path) || this.resting(path))) {
      this.notices.add(path, WRITTEN);
      return;
    }
    let st: Stats | undefined;
    try {
      st = this.tree.stat(path);
    } catch (e) {
      if (!denied(e)) throw e;
      this.notices.add(path, WRITTEN);
      return;
    }
    if (!st || !st.isFile() || st.ino !== row.ino || st.size !== row.size || (st.mode & 0o777) !== row.mode || st.mtimeMs !== row.mtime || st.ctimeMs !== row.ctime || row.young) {
      this.notices.add(path, WRITTEN);
    }
  }

  /** Checks a single non-deferred file against disk in case a command wrote to it through a hard link in an unwatched deferred folder. */
  #checkOne(path: string): void {
    if ((this.notices.paths.get(path) ?? -1) >= WRITTEN || this.#isDeferred(path)) return;
    const row = this.get(path);
    if (!row || row.kind !== "file" || row.held === INSIDE) return;
    this.tree.forget();
    this.#checkFile(row);
  }

  #sourceSkipped(includeDeferredChecked: boolean): string[] {
    const skipped = [...this.#waking.keys()];
    if (!includeDeferredChecked) for (const path of this.#deferredChecked) skipped.push(path);
    for (const path of this.notices.ignored.keys()) if (this.resting(path)) skipped.push(path);
    return skipped;
  }

  /** Stats non-deferred files while deferred folders lack subdirectory watches so writes through hard links to source files never go unnoticed. */
  *#checkSource(includeDeferredChecked = false): Generator<void> {
    this.tree.forget();
    let seen = 0;
    for (const range of outside(this.#sourceSkipped(includeDeferredChecked))) {
      const rows = this.state.db
        .query<Pick<Row, "dir" | "name" | "ino" | "size" | "mode" | "mtime" | "ctime" | "young">, string[]>(
          `SELECT dir, name, ino, size, mode, mtime, ctime, young FROM file WHERE kind = 'file' AND held != ${INSIDE}${range.sql}`,
        )
        .all(...range.params);
      for (const row of rows) {
        this.#checkFile(row);
        if ((++seen & 15) === 0) yield;
      }
    }
  }

  /** Runs `#checkSource()` in resumable slices when `stop` or `until` is given so arriving commands can interrupt it without weakening hard-link checks. */
  *#sliceSourceCheck(includeDeferredChecked: boolean, stop?: () => boolean, onStop?: () => void, until?: number): Generator<void, boolean> {
    const key = `${includeDeferredChecked ? "1" : "0"}:${this.#sourceSkipped(includeDeferredChecked).sort().join("\0")}`;
    if (!this.#sourceCheck || this.#sourceCheckFor !== key) {
      this.#clearSourceCheck();
      this.#sourceCheck = this.#checkSource(includeDeferredChecked);
      this.#sourceCheckFor = key;
    }
    this.tree.forget();
    for (;;) {
      if (stop?.()) {
        onStop?.();
        return false;
      }
      const part = this.#sourceCheck.next();
      if (part.done) {
        this.#sourceCheck = undefined;
        this.#sourceCheckFor = undefined;
        return true;
      }
      if (until !== undefined && performance.now() >= until) return false;
      if (stop?.()) {
        onStop?.();
        return false;
      }
      yield;
    }
  }

  /** Finds what changed. `all`: everything up to now; otherwise what has been left alone a while. False when stopped early for disk room or an unknown Git check. */
  async look(
    all: boolean,
    wake?: { work: Root; owner?: Owner },
    later?: { owner?: Owner },
    slice?: { stop: () => boolean; onStop?: () => void },
  ): Promise<boolean> {
    const mode = all ? "essential" : "optional";
    const work = later && this.tools;
    const git: Look = { changed: false, folders: work ? new Set() : undefined };
    if (work && !this.notices.fuse.has(work.path)) git.localLeft = 4_096;
    const search = { seen: new Set<string>(), checkouts: new Set<string>(), left: 1_000 };
    const dropUnignored = async (): Promise<boolean> => {
      git.changed = false;
      const keep = await this.#ignored(wake!.work, wake!.owner, [...this.#waking.keys()]);
      if (!keep) {
        this.notices.lost = true;
        return false;
      }
      const drop = [...this.#waking.keys()].filter((path) => !keep.has(path));
      if (!drop.length) return true;
      try {
        if (!(await this.steps(this.#compare(drop, false), mode))) return false;
        this.notices.read();
      } finally {
        if (this.notices.lost) {
          for (const { walk } of this.#waking.values()) walk.return(undefined);
          this.#clearSourceCheck();
        }
      }
      return true;
    };
    // A second full pass only if needed. Repeat for another overflow while
    // a cached Git verdict is outstanding, or a replaced or healed directory.
    for (let round = 0; round < 8; round++) {
      this.#retry = false;
      const at = Date.now();
      this.notices.read();
      // Consume this overflow before asking Git. Another one during the query
      // or the walk needs a fresh answer, even if the rows already changed.
      const walked = all && this.notices.lost && (round < 2 || this.notices.ignored.size > 0 || search.checkouts.size > 0);
      if (walked) this.notices.lost = false;
      if (all && (walked || this.notices.recheck)) await this.#recheckIgnored(walked || this.notices.recheck === "rules");
      for (const path of this.notices.open()) this.notices.add(path, NAMED);
      if (walked) {
        git.changed = false;
        this.notices.take(true);
        // Restart the comparison. The walk queues any still-resting folder by
        // name, so it gets a complete scan as soon as the writer lets go.
        this.#clearWaking();
        if (wake && !round && !this.notices.blind && !(await this.#defer(wake.work, wake.owner))) {
          this.notices.lost = true;
          return false;
        }
        if (!(await this.steps(this.#walks(all, this.#changed, git), mode))) return false;
        // Drain our own walk's open/close notices before they can overflow on the next command.
        this.notices.read();
        if (wake && git.changed && this.#waking.size && !(await dropUnignored())) return false;
        this.clearPlaced();
      }
      const checkSource = all && !walked && (this.#waking.size || this.notices.paused || this.#deferredChecked.size);
      if (checkSource) {
        const includeDeferred = !this.#waking.size && this.#deferredChecked.size > 0;
        if (slice) {
          let paused = false;
          const ok = await this.steps(
            this.#sliceSourceCheck(includeDeferred, slice.stop, () => {
              paused = true;
              slice.onStop?.();
            }),
            mode,
          );
          if (!ok) {
            this.#clearSourceCheck();
            return false;
          }
          if (paused) return false;
        } else {
          this.#clearSourceCheck();
          if (!(await this.steps(this.#checkSource(includeDeferred), mode))) return false;
        }
        if (includeDeferred) this.#deferredChecked.clear();
      }
      if (all) {
        this.#ask();
        if (this.#mapped.size) for (const row of this.#byIno.all(JSON.stringify([...this.#mapped]))) this.notices.add(pathOf(row), MAPPED);
      }
      if (this.notices.paths.size && !(await this.steps(this.#noticed(all, git), mode))) return false;
      if (work && git.folders?.size) {
        const folders = [...git.folders];
        git.folders.clear();
        const keep = await this.#ignored(work, later?.owner, folders);
        for (const path of folders) {
          // A replacement invalidates the old iterator, even if FUSE reused the inode.
          this.#waking.get(path)?.walk.return(undefined);
          const folder = this.get(path)?.kind === "dir";
          // A lost watch can require another walk before the checkout has a .git row.
          if (folder && keep?.has(path) && !search.checkouts.has(path)) {
            this.#cleanWake = false;
            this.#waking.set(path, { walk: this.#wakeScan(path), cold: false });
            this.#deferredChecked.delete(path);
            // A tick can find an empty folder while the installer is filling it.
            // Group later child notices with the folder until the writer finishes.
            if (this.resting(path)) this.notices.add(path, NAMED);
          } else {
            this.#waking.delete(path);
            this.#wakingSize.delete(path);
            if (folder && !(await this.steps(this.#walk(path, all, this.#changed), mode))) return false;
          }
        }
        // The first deferred folder can hide a write through a hard link, even
        // one created and removed in this command. Check and drain source notices too.
        if (all && !walked && !checkSource && this.#waking.size) this.#retry = true;
      }
      if (all && !this.#retry && this.notices.packageDirs.size && !(await this.steps(this.#checkPackages(search), mode))) return false;
      // Removing the last waking folder outside `#compare` still owes the final source check over `#deferredChecked`.
      if (all && !this.#waking.size && this.#deferredChecked.size) this.#retry = true;
      if (all) this.#mapped.clear();
      if (wake && git.changed && this.#waking.size) {
        if (!(await dropUnignored())) return false;
        if (this.notices.paths.size) this.#retry = true;
      }
      // Those that nobody has any more by now were written to for the last time before their bytes are read to be sent.
      this.#ask();
      if (all && (this.notices.ignored.size || search.checkouts.size)) {
        this.notices.read();
        if (this.notices.recheck || (this.notices.lost && !this.notices.blind)) continue;
      }
      if (all && !this.#retry) {
        this.#doneWaking();
        if (!this.notices.lost && this.#hasRoom(false)) this.state.db.query("UPDATE file SET young = 0 WHERE young = 1 AND ctime < ?").run(at - YOUNG_MS);
      }
      if (!all || (!this.#retry && (!this.notices.lost || this.notices.blind || round >= 1))) return true;
    }
    if (this.#retry && all && !this.notices.blind) this.notices.lost = true;
    return true;
  }

  #ask(): void {
    for (const ino of this.mapped()) this.#mapped.add(ino);
  }

  /** Looks at once at what the notices name: between two moves of a lot on its way in. */
  *caughtUp(path?: string): Iterator<void> & Iterable<void> {
    yield* this.#settled();
    this.notices.read();
    if (path && (this.#waking.size || this.notices.paused || this.#deferredChecked.size)) this.#checkOne(path);
    if (this.notices.paths.size) yield* this.#noticed(true);
  }

  *#noticed(all: boolean, git?: Look): Iterator<void> & Iterable<void> {
    // A folder comes before what is in it.
    const paths = this.notices.take(all).sort(([a], [b]) => (a < b ? -1 : 1));
    this.tree.forget();
    for (const [path, change, due] of paths) {
      // A replacement needs one comparison, even if every old child reported a deletion.
      if (git?.folders?.size && this.tools && change !== MAPPED) {
        const root = toolFolder(this.tools.path, path);
        if (root && root !== path && git.folders.has(root)) continue;
      }
      for (const _ of this.#one(path, change, all || due, this.#changed, true, git)) yield;
      yield;
    }
  }

  *#walks(all: boolean, lot: () => number, git?: Look): Iterator<void> & Iterable<void> {
    this.tree.forget();
    const seen = { count: 0 };
    for (const root of this.tree.roots) yield* this.#walk(root, all, lot, true, seen, git);
  }

  /** Everything in the folder `path`. */
  *#walk(path: string, all: boolean, lot: () => number, defer = false, seen = { count: 0 }, git?: Look, skipped?: Set<string>): Generator<void> {
    for (const _ of this.#scan(path, all, lot, defer, seen, git, skipped)) yield;
  }

  /** If the computer is lost before the first background batch, a package checkout
   * can be lost when a huge new install exhausts the one-second search budget
   * or when another command or program was running as the checkout was made. */
  *#checkPackages(search: { seen: Set<string>; checkouts: Set<string>; left: number }): Generator<void> {
    // External Git directories and excludes files can leave a deferred root
    // without a cached ignore rule. Keep its search queued while writers run.
    if (this.writers) return;
    const changed = new Map<string, string>();
    const roots = new Map<string, string>();
    for (const [path, root] of this.notices.packageDirs) {
      this.notices.packageDirs.delete(path);
      if (PACKAGE.test(root) && (this.#waking.has(root) || this.notices.ignored.has(root))) {
        (path === root ? roots : changed).set(path, root);
      }
    }
    // Search noticed children of saved folders before whole new installs.
    const found = new Set<string>();
    const until = performance.now() + search.left;
    for (const queue of [changed, roots]) for (const [path, root] of queue) {
      if (performance.now() >= until) break;
      if (found.has(root) || search.seen.has(path)) continue;
      if (this.writers) {
        this.notices.packageDir(path, root);
        continue;
      }
      search.seen.add(path);
      try {
        const names = this.tree.names(path, undefined, true);
        if (names?.includes(".git")) found.add(root);
        else for (const name of names ?? []) queue.set(path + "/" + name, root);
      } finally {
        this.tree.forget();
      }
      yield;
    }
    // Saving one checkout can take longer than the entire search budget.
    search.left = until - performance.now();
    for (const root of found) {
      if (this.writers) {
        this.notices.packageDir(root, root);
        continue;
      }
      search.checkouts.add(root);
      this.notices.ignored.delete(root);
      this.#waking.get(root)?.walk.return(undefined);
      this.#waking.delete(root);
      this.#wakingSize.delete(root);
      for (const _ of this.#one(root, NAMED, true, this.#changed)) yield;
    }
  }

  *#scan(path: string, all: boolean, lot: () => number, defer = false, seen = { count: 0 }, git?: Look, skipped?: Set<string>): Generator<void | "entry" | "chunk"> {
    if (defer && this.#waking.has(path)) return;
    if (this.notices.ignored.size && this.detached()) this.notices.read();
    // Keep the deferred iterator at this folder if a fresh notice paused it.
    while (skipped && this.resting(path)) yield;
    if (this.resting(path)) {
      this.notices.add(path, NAMED);
      return;
    }
    // Stop at the root, including on first install. Ask Git once the rest of the
    // checkout is known and use the same resumable comparison as on cold wake.
    // Without watches every batch would restart the comparison from the top.
    if (git?.folders && this.tools && !this.notices.blind) {
      const root = toolFolder(this.tools.path, path);
      if (git.localLeft !== undefined) {
        if (root && git.folders.has(root)) return;
      } else if (root && PACKAGE.test(root) && (root === path || this.notices.ignored.has(root))) {
        try {
          if (root !== path || this.tree.has(path, (folder) => this.notices.watch(path, folder, !all))) {
            this.notices.packageDir(path, root);
            git.folders.add(root);
            return;
          }
        } catch (e) {
          if (!denied(e)) throw e;
        }
      }
    }
    // First the watch, then the list: what comes in between is in both.
    let watched: boolean | undefined;
    const list = this.tree.names(path, (folder) => {
      watched = this.notices.watch(path, folder, !all);
    });
    if (watched === false && !this.notices.blind) {
      this.tree.forget();
      if (this.tree.roots.includes(path)) this.notices.lost = true;
      else if (skipped) skipped.add(path);
      else this.#retry = true;
      return;
    }
    if (!all && this.notices.fuse.size && this.notices.queued(path)) return;
    const held = this.get(path)?.held ?? 0;
    // Nothing new is known of one that was so before.
    if (!list) return unreadable(held) ? undefined : this.#unread(path, lot());
    if (unreadable(held)) this.state.db.query("UPDATE file SET held = 0 WHERE dir = $dir AND name = $name").run(split(path));
    const names = new Set(list);
    const folders: string[] = [];
    for (const name of names) {
      if (yield* this.#one(`${path}/${name}`, WRITTEN, all, lot, false, git, skipped)) folders.push(name);
      if ((++seen.count & 255) === 0) this.notices.read();
      yield "entry";
    }
    for (const { name } of this.#names.all(path)) if (!names.has(name)) {
      yield* this.#one(`${path}/${name}`, NAMED, all, lot, true, git, skipped);
      if ((++seen.count & 255) === 0) this.notices.read();
      yield "entry";
    }
    for (const name of folders) yield* this.#scan(`${path}/${name}`, all, lot, defer, seen, git, skipped);
  }

  /** Deferred folder scan: retries any subfolder whose watch vanished before reporting done,
   * so `#waking` and `state.moved` stay intact until every surviving subfolder is watched and scanned. */
  *#wakeScan(path: string): Generator<void | "entry" | "chunk"> {
    const skipped = new Set<string>();
    const seen = { count: 0 };
    yield* this.#scan(path, true, this.#changed, false, seen, undefined, skipped);
    for (let round = 0; skipped.size && round < 8; round++) {
      const retry = [...skipped].sort((a, b) => (a < b ? -1 : 1));
      skipped.clear();
      this.tree.forget();
      for (const one of retry) {
        if (this.notices.lost && !this.notices.blind) return;
        const change = Math.max(this.notices.paths.get(one) ?? NAMED, NAMED) as Change;
        this.notices.paths.delete(one);
        if (yield* this.#one(one, change, true, this.#changed, false, undefined, skipped)) {
          yield* this.#scan(one, true, this.#changed, false, seen, undefined, skipped);
        }
        yield "entry";
      }
    }
    if (skipped.size) this.notices.lost = true;
  }

  /** Compares one name with its row. Goes into a folder that may be another than it was; with `into` false it only says it is one. */
  *#one(path: string, change: Change, all: boolean, lot: () => number, into = true, git?: Look, skipped?: Set<string>): Generator<void | "entry" | "chunk", boolean> {
    if (this.#leftOut(path)) return false;
    // A parent walk can reach a name still held back by its own notices.
    if (this.resting(path) || (!all && this.notices.fuse.size && this.notices.queued(path))) {
      this.notices.add(path, change);
      return false;
    }
    // It is there for as long as ours is: only what lies beside that is looked at.
    if (this.#around(path)) {
      if (into) yield* this.#walk(path, all, lot, false, undefined, git, skipped);
      return true;
    }
    const { dir, name } = split(path);
    // On local disks keep small edits immediate, but bound both a tick and
    // the final look. A replacement can arrive as a walk, thousands of old
    // child notices, or both. Compare the entire root later if Git agrees.
    if (git?.folders && git.localLeft !== undefined && this.tools && change !== MAPPED && !this.notices.blind) {
      const root = toolFolder(this.tools.path, dir);
      if (root && PACKAGE.test(root) && --git.localLeft < 0) {
        if (git.folders.has(root)) return false;
        if (this.get(root)?.kind === "dir") {
          this.notices.packageDir(root, root);
          git.folders.add(root);
          return false;
        }
      }
    }
    const sameRow = (a: Row | undefined, b: Row | undefined): boolean =>
      a === b ||
      (!!a &&
        !!b &&
        a.kind === b.kind &&
        a.ino === b.ino &&
        a.size === b.size &&
        a.mode === b.mode &&
        a.mtime === b.mtime &&
        a.ctime === b.ctime &&
        a.young === b.young &&
        a.hash === b.hash &&
        a.lot === b.lot &&
        a.bytes === b.bytes &&
        a.held === b.held &&
        a.went === b.went);
    for (let attempt = 0; ; attempt++) {
      const row = this.#get.get(dir, name) ?? undefined;
      let st: Stats | undefined;
      try {
        st = this.tree.stat(path);
      } catch (e) {
        if (!denied(e)) throw e;
        // Something changed there, and nobody can say what.
        this.#unread(dir, lot());
        return false;
      }
      const kind = st && kindOf(st);
      const placed = this.#placed.get(path);
      const vanish = (): false => {
        if (placed?.kind === "gone" && (!row || !this.newer(row, placed.seen))) {
          this.drop(path, placed.seen);
          return false;
        }
        if (placed) this.#inSlice.add(path);
        if (row && row.kind !== "gone") this.#gone(path, row, lot());
        return false;
      };
      if (!st || !kind) return vanish();
      const now = Date.now();
      if (kind === "file" && !all && now - st.ctimeMs < (st.size > LARGE ? LARGE_QUIET_MS : QUIET_MS)) {
        this.notices.add(path, change);
        return false;
      }
      const missing = into || (!this.tree.roots.includes(dir) && !this.#around(dir) && this.get(dir)?.kind !== "dir") ? this.missingDir(path) : undefined;
      if (missing) {
        yield* this.#one(missing, NAMED, all, lot, true, git, skipped);
        return false;
      }
      const gonePlaced = placed?.kind === "gone" && (!row || !this.newer(row, placed.seen));
      const was = gonePlaced ? undefined : row?.kind === kind ? row : undefined;
      if (name === ".git" && !was) {
        if (git) git.changed = true;
        // A new subdirectory may not have had a watch when Git initialized it.
        for (const root of this.notices.ignored.keys()) if (overlaps(root, dir)) this.notices.ignored.delete(root);
      }
      const sameFile = was?.ino === st.ino && was.size === st.size;
      const mode = st.mode & 0o777;
      const next = { ...(was ?? { dir, name, kind, hash: null, lot: 0, bytes: 0, held: 0, went: row?.lot ?? 0 }), ino: st.ino, size: kind === "dir" ? 0 : st.size, mode, mtime: st.mtimeMs, ctime: st.ctimeMs, young: now - st.ctimeMs < YOUNG_MS ? 1 : 0 };
      const waits = !!this.#part(path);
      const work = this.work && (kind === "dir" ? path : dir).startsWith(this.work.root.path + "/") && !path.includes("/.git/");
      if (kind === "dir") {
        if (placed?.kind === "dir" && (!row || !this.newer(row, placed.seen)) && placed.mode === mode) {
          this.#inSlice.add(path);
          const held = was?.held === STAYS || was?.held === INSIDE ? was.held : 0;
          this.#needFit();
          this.notices.gitChanged(path);
          this.#save({ dir, name, kind, ino: st.ino, size: 0, mode, mtime: st.mtimeMs, ctime: st.ctimeMs, young: 0, hash: null, lot: 0, bytes: 0, held, went: 0 });
          if (into) yield* this.#walk(path, all, lot, false, undefined, git, skipped);
          return true;
        }
        if (placed) this.#inSlice.add(path);
        if (was?.mode !== mode) {
          next.lot = next.bytes = lot();
          const owed = this.state.isOwed(path);
          if (waits) next.held = WAITS;
          else if (!owed && !next.held && next.lot && this.#candidate(dir)) next.held = LATER;
          else if (work && next.lot && !next.held) next.held = WAITS;
          if (owed && next.lot && next.held !== LATER) this.state.reowe(path);
        }
        if (!was || was.mode !== mode || was.ino !== st.ino) {
          this.notices.gitChanged(path);
          this.#save(next);
        }
        // A new folder may well get the number of the one before it.
        if (into && (change !== TOUCHED || was?.ino !== st.ino || unreadable(was.held))) yield* this.#walk(path, all, lot, false, undefined, git, skipped);
        return true;
      }
      // A restore gives files new numbers and change times. Even an exact mtime can have been put back by a writer.
      // Only the bytes (for a link, its target) can vouch for a match. Folder times never matter.
      const moved = this.state.moved && !into;
      const sameTimes = !moved && sameFile && was.mtime === st.mtimeMs && was.ctime === st.ctimeMs && (kind === "link" || was.mode === mode);
      // While deferred subfolders are unwatched, a hard link inside one can rewrite a file without firing MODIFY here;
      // do not trust a TOUCHED notice alone to skip hashing until every deferred folder is watched.
      const touchedOnly = change === TOUCHED && !this.#waking.size && !this.notices.ignored.size;
      if (sameTimes && change !== MAPPED && !(was.young && !touchedOnly)) {
        if (placed && !(was.young && !was.hash && placed.kind === "file" && placed.unhashed)) this.#inSlice.add(path);
        return false;
      }
      const unread = unreadable(was?.held);
      const touched = !moved && touchedOnly && sameFile && !unread && !checkoutFile(path);
      let contentHash: string | undefined;
      let hashedContent = false;
      let stale = false;
      const snap = st;
      const stillSame = (): boolean => {
        if (!sameRow(this.#get.get(dir, name) ?? undefined, row)) return false;
        if (this.#placed.get(path) !== placed) return false;
        let cur: Stats | undefined;
        try {
          cur = this.tree.stat(path);
        } catch (e) {
          if (!denied(e)) throw e;
          return false;
        }
        return !!cur && kindOf(cur) === kind && cur.ino === snap.ino && cur.size === snap.size && (cur.mode & 0o777) === mode && cur.mtimeMs === snap.mtimeMs && cur.ctimeMs === snap.ctimeMs;
      };
      const getHash = function* (this: Files, chunked = false): Generator<void | "chunk", string | undefined> {
        if (!hashedContent) {
          hashedContent = true;
          if (kind === "link") {
            contentHash = this.tree.link(path)?.toString("base64");
          } else if (!chunked) {
            contentHash = yield* this.hashOf(path);
          } else {
            const startResume = this.#compareResume;
            const iter = this.hashOf(path);
            for (;;) {
              const step = iter.next();
              if (step.done) {
                contentHash = step.value;
                break;
              }
              const resume = this.#compareResume;
              yield "chunk";
              // Revalidate after any slice boundary so edits or row updates while paused discard the partial hash.
              if (this.#compareResume !== resume && !stillSame()) {
                iter.return(undefined);
                stale = true;
                return undefined;
              }
            }
            if (this.#compareResume !== startResume && (!sameRow(this.#get.get(dir, name) ?? undefined, row) || this.#placed.get(path) !== placed)) {
              stale = true;
              return undefined;
            }
          }
        }
        return contentHash;
      }.bind(this);
      // A skipped outgoing file (ino <= 0) may never have reached the keeper, even if it is empty again.
      const sameBytes = touched || (!unread && was && was.ino > 0 && was.held !== INSIDE && was.size === st.size && (st.size === 0 || (!!was.hash && (yield* getHash(!!skipped)) === was.hash)));
      if (stale) {
        if (attempt > 0) {
          this.notices.add(path, WRITTEN);
          this.#retry = true;
          return false;
        }
        yield "entry";
        continue;
      }
      // A restore can change all the times. Even while awake, Git freshens existing objects when adding
      // the same content again, and FUSE or a failed attempt can drift inode/ctime or reveal subsecond mtime on hydration.
      if (
        sameBytes &&
        (kind === "link" ||
          (was!.mode === mode &&
            // After hello even a full walk following lost notices must preserve a command's timestamp changes.
            ((moved && (this.state.meta.closed !== 0 || sameMtime(st.mtimeMs, was!.mtime))) ||
              (!touched && st.size > 0 && sameMtime(was!.mtime, st.mtimeMs)) ||
              sameMtimeProof(was!.mtime, st.mtimeMs, was!.ctime, st.ctimeMs) ||
              checkoutFile(path) ||
              (!was!.bytes && path.includes("/.git/objects/")))))
      ) {
        if (hashedContent) {
          // Reading an unhydrated file on lazy-restored FUSE can hydrate it and reveal its real subsecond mtime (or new ctime/ino).
          // Re-stat so SQLite records the post-hydration metadata instead of the stale pre-read stat.
          try {
            const after = this.tree.stat(path);
            if (hydrated(st, after, kind, mode)) {
              next.ino = after.ino;
              next.mtime = after.mtimeMs;
              next.ctime = after.ctimeMs;
              next.young = now - after.ctimeMs < YOUNG_MS ? 1 : 0;
            }
          } catch (e) {
            if (!denied(e)) throw e;
          }
        }
        if (placed) this.#inSlice.add(path);
        this.#save(next);
        return false;
      }
      if (
        placed &&
        (!row || !this.newer(row, placed.seen)) &&
        ((kind === "file" &&
          placed.kind === "file" &&
          placed.size === st.size &&
          placed.mode === mode &&
          (st.size > 0 ? sameMtime(placed.mtime, st.mtimeMs) : sameMtimeProof(placed.mtime, st.mtimeMs, undefined, st.ctimeMs))) ||
          (kind === "link" && placed.kind === "link" && placed.size === st.size))
      ) {
        const hash = st.size === 0 ? null : placed.hash === null ? null : (yield* getHash(!!skipped)) ?? null;
        if (stale) {
          if (attempt > 0) {
            this.notices.add(path, WRITTEN);
            this.#retry = true;
            return false;
          }
          yield "entry";
          continue;
        }
        if (st.size === 0 || (placed.hash !== null && hash === placed.hash)) {
          if (hashedContent) {
            try {
              const after = this.tree.stat(path);
              if (hydrated(st, after, kind, mode)) st = after;
            } catch (e) {
              if (!denied(e)) throw e;
            }
          }
          this.#inSlice.add(path);
          if (row?.kind === "dir") this.drop(path, placed.seen);
          const storedHash = placed.kind === "file" && placed.unhashed ? null : hash;
          this.#needFit();
          this.notices.gitChanged(path);
          this.#save({ dir, name, kind, ino: st.ino, size: st.size, mode, mtime: st.mtimeMs, ctime: st.ctimeMs, young: now - st.ctimeMs < YOUNG_MS ? 1 : 0, hash: storedHash, lot: 0, bytes: 0, held: 0, went: 0 });
          return false;
        }
      }
      const retryIfChanged = (ifSameKeep: boolean): boolean => {
        let after: Stats | undefined;
        try {
          after = this.tree.stat(path);
        } catch (e) {
          if (!denied(e)) throw e;
          this.#unread(dir, lot());
          return true;
        }
        const same = !!after && kindOf(after) === kind && after.ino === st.ino && after.size === st.size && after.mtimeMs === st.mtimeMs && after.ctimeMs === st.ctimeMs;
        if (after && same && ifSameKeep && !this.tree.readable(path, after)) return false;
        if (after && kindOf(after)) {
          this.notices.add(path, WRITTEN);
          this.#retry = true;
        } else vanish();
        return true;
      };
      if (hashedContent && contentHash === undefined && retryIfChanged(kind !== "link")) return false;
      if (!touched && sameTimes && sameBytes) {
        if (placed) this.#inSlice.add(path);
        return false;
      }
      const nextLot = lot === this.#changed ? (this.state.meta.own === this.#sealed ? this.#next() : this.state.meta.own) : 0;
      if (kind === "file" && (touched || sameBytes ? next.bytes : nextLot) > this.state.meta.got) {
        if (!this.tree.readable(path, st)) {
          if (retryIfChanged(true)) return false;
          next.held = UNREAD;
        } else if (unread) next.held = 0;
      }
      if (placed) this.#inSlice.add(path);
      if (row?.kind === "dir") this.#gone(path, row, lot());
      const changed = !touched || was.mode !== mode || was.mtime !== st.mtimeMs;
      if (touched) {
        // Its rights or time, or only how many names it has.
        if (changed) next.lot = lot();
      } else {
        const number = lot();
        next.lot = number;
        if (!sameBytes) Object.assign(next, { bytes: number, hash: null });
        // The initial walk has no outgoing lot to remember the original bytes for us.
        if (!number && kind === "file" && checkoutFile(path)) next.hash = (yield* getHash()) ?? null;
        // Its other names have the new bytes too, and no notice says so. During a deferred walk
        // this name can still have its pre-restore inode while another already has the new one.
        if (kind === "file" && st.nlink > 1 && was && ((this.#waking.size && this.state.moved) || (was.ino === st.ino && was.mtime !== st.mtimeMs))) this.notices.lost = true;
      }
      const owed = this.state.isOwed(path);
      if (waits && next.held !== UNREAD) next.held = WAITS;
      else if (!sameBytes && !owed && !next.held && next.lot && this.#candidate(dir)) next.held = LATER;
      else if (!sameBytes && work && changed && !next.held && next.lot) next.held = WAITS;
      if (owed && changed && next.lot && next.held !== LATER) this.state.reowe(path);
      if (!sameBytes && next.lot && this.notices.gitChanged(path) && next.held !== UNREAD && st.size > 0) next.hash = (yield* getHash()) ?? null;
      this.#save(next);
      return false;
    }
  }

  /** Nobody may know what is in the folder `dir`, or in one above it that is the first to forbid it. What was found there
   * before stays, and all is looked at once that can be. One that a new disk came with is no news. */
  #unread(dir: string, lot: number): void {
    let at = dir;
    for (;;) {
      const { roots } = this.tree;
      if (roots.includes(at)) return;
      try {
        this.tree.stat(at);
        break;
      } catch (e) {
        if (!denied(e)) throw e;
        at = split(at).dir;
      }
    }
    this.state.db.query("UPDATE file SET held = $held WHERE dir = $dir AND name = $name AND kind = 'dir'").run({ held: lot ? UNREAD : SAID, ...split(at) });
  }

  /** What changed and can't be read, once each time. */
  unread(): string[] {
    return this.state.db.query<{ dir: string; name: string }, []>(`SELECT dir, name FROM file WHERE held = ${UNREAD} ORDER BY dir, name`).all().map(pathOf);
  }
  said(): void {
    this.state.db.run(`UPDATE file SET held = ${SAID} WHERE held = ${UNREAD}`);
  }

  #gone(path: string, row: Row, lot: number): void {
    this.notices.gitChanged(path);
    const { db } = this.state;
    const owed = this.state.isOwed(path);
    // Include the folder itself. During a long rm we may see its children disappear first.
    const held = !owed && this.#candidate(row.kind === "dir" ? path : row.dir) ? LATER : 0;
    // A parent removed outside the tool folder takes its pending removals with it.
    const set = `UPDATE file SET kind = 'gone', lot = $lot, bytes = $lot, hash = NULL, held = ${held}, size = ${held ? "size" : 0}, ino = 0 WHERE (kind != 'gone' OR held = ${LATER}) AND`;
    db.query(`${set} dir = $dir AND name = $name`).run({ lot, dir: row.dir, name: row.name });
    if (row.kind === "dir") {
      db.query(`${set} ${IN_IT}`).run({ lot, path });
      for (const d of this.#deferredChecked) if (this.#waking.size ? overlaps(d, path) : d === path || d.startsWith(path + "/")) this.#deferredChecked.delete(d);
      this.#invalidateAncestors(path);
    }
    if (owed && lot) this.state.reowe(path);
    this.#touch(path, row.kind === "dir" ? path : row.dir);
  }

  /** Whether what was `path`, and is at `at` by now, out of every command's way, is what the rows say with all that is in it.
   * Where there is no row, only what is never brought back is known of: a pipe, say. */
  *known(path: string, at: string): Generator<void, boolean> {
    try {
      return yield* this.#same(path, at);
    } catch (e) {
      if (denied(e) || ["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "")) return false;
      throw e;
    }
  }
  *#same(path: string, at: string): Generator<void, boolean> {
    if (this.#leftOut(path)) return true;
    const row = this.get(path);
    const there = row?.kind === "gone" ? undefined : row;
    const st = this.tree.peek(at);
    const kind = st && kindOf(st);
    if (!kind || !there) return !kind && !there;
    if (there.kind !== kind || (kind !== "link" && there.mode !== (st.mode & 0o777))) return false;
    if (kind === "file") {
      if (there.size !== st.size) return false;
      if (there.ino === st.ino && there.mtime === st.mtimeMs && (there.mtime % 1000 !== 0 || !there.hash)) return true;
      if (!sameMtime(there.mtime, st.mtimeMs) && !checkoutFile(path)) return false;
      return (there.size === 0 && sameMtimeProof(there.mtime, st.mtimeMs, there.ctime, st.ctimeMs)) || (!!there.hash && (yield* hashAt(this.tree, at)) === there.hash);
    }
    if (kind === "link") {
      if (there.size !== st.size) return false;
      if (there.ino === st.ino && sameMtimeProof(there.mtime, st.mtimeMs, there.ctime, st.ctimeMs)) return true;
      return there.size === 0 || (!!there.hash && this.tree.linkAt(at)?.toString("base64") === there.hash);
    }
    if (there.ino !== st.ino) return false;
    const names = new Set([...this.tree.list(at), ...this.#names.all(path).map(({ name }) => name)]);
    for (const name of names) {
      yield;
      if (!(yield* this.#same(`${path}/${name}`, `${at}/${name}`))) return false;
    }
    return true;
  }

  /** The keeper's lot put this there: no change of ours. Never young: whoever writes it anew gives it the time of that,
   * and this one has the time that came with it. One that only got its time set (`young`) had the same bytes until then. */
  put(path: string, like: Like, young = 0, hash: string | null = null): void {
    this.#needFit();
    const had = this.notices.paths.has(path);
    if (like.kind !== "dir") this.notices.read();
    this.notices.gitChanged(path);
    const st = this.tree.stat(path);
    const is = st && kindOf(st) === like.kind && (Object.keys(like) as (keyof Like)[]).every((key) => key === "kind" || like[key] === (key === "mode" ? st.mode & 0o777 : st[key]));
    // A folder that stays here takes the keeper's file, and stays.
    const was = like.kind === "dir" ? this.get(path)?.held : undefined;
    const held = was === STAYS || was === INSIDE ? was : 0;
    const row = { ...split(path), kind: like.kind, hash: is ? hash : null, lot: 0, bytes: 0, held, went: 0 };
    if (is) {
      if (like.kind !== "dir" && !had) {
        const change = this.notices.paths.get(path);
        if (change !== undefined && change <= (young ? TOUCHED : NAMED)) this.notices.paths.delete(path);
      }
      this.#save({ ...row, ino: st.ino, size: like.kind === "dir" ? 0 : st.size, mode: st.mode & 0o777, mtime: st.mtimeMs, ctime: st.ctimeMs, young });
      const placed = this.#placed.get(path);
      if (!(young && !hash && placed?.kind === "file" && placed.unhashed)) this.#inSlice.add(path);
      return;
    }
    // Something else was done to it in this moment, and the keeper has what we put there.
    this.#save({ ...row, ino: 0, size: 0, mode: like.mode ?? 0, mtime: 0, ctime: 0, young: 0 });
    this.#inSlice.add(path);
    this.notices.add(path, NAMED);
  }

  /** Whether the index has anything of `path` or what is in it, gone or not. */
  knows(path: string): boolean {
    return !!this.state.db.query(`SELECT 1 FROM file WHERE (dir = $dir AND name = $name) OR ${IN_IT} LIMIT 1`).get({ path, ...split(path) });
  }

  /** The keeper's lot put a whole folder there this moment. Every notice but that of its own name is of someone else. */
  arrived(path: string, ino: number): void {
    this.#needFit();
    this.#deferredStale = true;
    this.notices.read();
    if (this.tree.stat(path)?.ino === ino) this.notices.came(path);
  }

  /** The rows of what came in it. No notice of it may be read before all of them are there: each tells what it changed from. */
  putAll(path: string, all: readonly Here[]): void {
    for (const { at, kind, ino, size, mode, mtime, ctime, hash = null } of all) {
      this.#put.run({ ...split(path + at), kind, ino, size, mode, mtime, ctime, young: 0, hash, lot: 0, bytes: 0, held: 0, went: 0 });
    }
  }

  /** What went out for it may not be what the row speaks of, as something else had its place in that moment, or nothing. */
  unsure(row: Row): void {
    // A reconnect can resend this lot before the next scan. Keep the scanned inode for that
    // check, negative so it cannot count as a clean match. A newer lot has its own scan.
    const ino = this.work && row.kind === "file" ? -Math.abs(row.ino) : 0;
    this.state.db.query("UPDATE file SET ino = ?, hash = NULL WHERE dir = ? AND name = ? AND lot = ? AND ino = ?").run(ino, row.dir, row.name, row.lot, row.ino);
    const path = pathOf(row);
    this.state.reowe(path);
    this.notices.add(path, NAMED);
  }

  /** The keeper's lot took it away, or something else takes its place. What went here past `seen` the keeper has still to hear. */
  drop(path: string, seen: number): void {
    this.notices.gitChanged(path);
    this.#needFit();
    this.state.db.query(`DELETE FROM file WHERE ${DROPPED}`).run({ path, seen, ...split(path) });
    for (const d of this.#deferredChecked) if (this.#waking.size ? overlaps(d, path) : d === path || d.startsWith(path + "/")) this.#deferredChecked.delete(d);
    this.#touch(path);
    this.#invalidateAncestors(path);
    const prefix = `${path}/`;
    for (const [p, entry] of this.#placed) {
      if (entry.kind === "gone" && (p === path || p.startsWith(prefix))) this.#inSlice.add(p);
    }
  }

  /** Stays as it is here though the keeper's lot had something else, which it has recorded: our next lot says all of it.
   * Until that is made, only what really changed there does. */
  keep(path: string): void {
    this.state.owe(path);
    this.lot();
  }

  /** A refused edit needs the file itself now. On a refused directory deletion the keeper gets the directory
   * and the contents it could already see. Unsent descendants still come in their own short lots. */
  #whole(path: string): void {
    const lot = this.lot();
    this.#needFit();
    let covers: string | undefined;
    for (let at = path; !this.tree.roots.includes(at) && !this.#around(at); at = split(at).dir) {
      const row = this.get(at);
      if (row?.kind === "dir") break;
      covers = at;
      if (row && row.kind !== "gone") this.#save({ ...row, hash: null, lot, bytes: lot, held: row.held === CAME || row.held === LATER ? 0 : row.held });
      else this.#save({ ...split(at), kind: "gone", ino: 0, size: 0, mode: 0, mtime: 0, ctime: 0, young: 0, hash: null, lot, bytes: lot, held: 0, went: 0 });
    }
    if (covers) this.#releaseGone(covers, lot);
    const rows = this.#parts.find((part) => part.path === path)?.rows ?? inIt(path);
    this.state.db.query(`UPDATE file SET lot = $lot, bytes = $lot, hash = NULL, held = CASE WHEN held = ${LATER} THEN 0 ELSE held END WHERE held != ${CAME} AND ((dir = $dir AND name = $name) OR (held != ${LATER} AND ${rows}))`).run({ lot, ...split(path) });
  }

  /** Those that are there and that `names` doesn't have. */
  others(names: ReadonlySet<string>): string[] {
    const rows = this.state.db.query<{ dir: string; name: string }, []>(`SELECT dir, name FROM file WHERE kind != 'gone' AND held < ${STAYS}${this.#not(({ bit }) => !(this.state.meta.also & bit))} ORDER BY dir, name`).all();
    return rows.map(pathOf).filter((path) => !names.has(path));
  }

  /** The keeper knows of all that went in our lots up to `lot`. */
  forgetGone(lot: number): void {
    this.state.db.query(`DELETE FROM file WHERE lot > 0 AND lot <= ? AND kind = 'gone' AND held != ${LATER}`).run(lot);
  }

  *#content(path: string, kind: Kind): Generator<void, string | undefined> {
    return kind === "link" ? this.tree.link(path)?.toString("base64") : yield* this.hashOf(path);
  }

  /** Before sleep, fill in what wasn't hashed on its way out, including the original checkout and incoming files.
   * Don't attach bytes to an old row if something changed after the last look. */
  *remember(stop?: () => boolean): Generator<void> {
    const ranges = this.#waking.size ? outside(this.#waking.keys()) : [{ sql: "", params: [] as string[] }];
    let seen = 0;
    for (const range of ranges) {
      if (stop?.()) break;
      const rows = this.state.db
        .query<Row, string[]>(`SELECT * FROM file WHERE kind IN ('file','link') AND hash IS NULL AND size > 0 AND held NOT IN (${LATER}, ${INSIDE})${range.sql}`)
        .all(...range.params);
      for (const row of rows) {
        if (stop?.()) {
          if (seen) this.notices.read();
          return;
        }
        if (row.young || this.isMapped(row.ino)) continue;
        const path = pathOf(row);
        if (this.#isDeferred(path)) continue;
        const before = this.tree.stat(path);
        if (!before || kindOf(before) !== row.kind || before.ino !== row.ino || before.size !== row.size || before.ctimeMs !== row.ctime || before.mtimeMs !== row.mtime) continue;
        const hash = yield* this.#content(path, row.kind);
        if (!hash) continue;
        const st = this.tree.stat(path);
        if (!st || kindOf(st) !== row.kind || st.size !== row.size || this.isMapped(row.ino)) continue;
        if (st.ino === row.ino && st.ctimeMs === row.ctime && st.mtimeMs === row.mtime) this.sent(row, hash);
        else if (row.kind === "file" && st.ino === row.ino && (st.mode & 0o777) === row.mode && row.mtime % 1000 === 0 && st.mtimeMs % 1000 !== 0 && sameMtime(row.mtime, st.mtimeMs) && Date.now() - st.mtimeMs > 1000 && this.#hasRoom()) {
          this.state.db.query("UPDATE file SET hash = ?, mtime = ?, ctime = ? WHERE dir = ? AND name = ? AND ino = ? AND bytes = ?").run(hash, st.mtimeMs, st.ctimeMs, row.dir, row.name, row.ino, row.bytes);
        }
        if ((++seen & 255) === 0) this.notices.read();
        yield;
      }
    }
    if (seen) this.notices.read();
  }

  /** Whether the hash of what is sent for it is worth keeping: it saves sending the same again. */
  hashed(_row: Row, size: number): boolean {
    return size > 0;
  }
  /** The hash of what was sent, if that is still what the row speaks of. */
  sent(row: Row, hash: string): void {
    if (!this.#hasRoom()) return;
    this.state.db.query("UPDATE file SET hash = ? WHERE dir = ? AND name = ? AND ino = ? AND bytes = ?").run(hash, row.dir, row.name, row.ino, row.bytes);
  }
  /** Records hashes of a piece's sent entries in one transaction so small files don't commit one WAL frame each. */
  sentMany(entries: readonly { row: Row; hash: string }[]): void {
    if (!entries.length || !this.#hasRoom()) return;
    const update = this.state.db.query("UPDATE file SET hash = ? WHERE dir = ? AND name = ? AND ino = ? AND bytes = ?");
    this.state.db.transaction(() => {
      for (const { row, hash } of entries) update.run(hash, row.dir, row.name, row.ino, row.bytes);
    })();
  }

  /** What has changed in a lot past `after`; a folder comes before what is in it. */
  changes(after: number): string[] {
    const goes = `(held = 0 OR (kind = 'dir' AND held < ${WAITS}) OR held = ${STAYS})${this.#not(({ bit }) => !(this.state.meta.also & bit))}`;
    return this.state.db.query<{ dir: string; name: string }, [number]>(`SELECT dir, name FROM file INDEXED BY file_changed WHERE lot > ? AND lot > 0 AND ${goes} ORDER BY dir, name`).all(after).map(pathOf);
  }
  /** What the other side is to have in its place: the same, nothing, or what it has, until `fit` or `weigh` says more. */
  goes(row: Row): "as it is" | "gone" | undefined {
    if (row.held === STAYS) return "gone";
    if (row.held && (row.kind !== "dir" || row.held >= WAITS)) return;
    return row.kind === "gone" ? "gone" : "as it is";
  }

  get pending(): boolean {
    return !!this.#waking.size || !!this.#deferredChecked.size || this.#later || this.notices.paused;
  }

  /** Whether a tools message can still describe this wake as comparison only. */
  get comparing(): boolean {
    if (!this.#cleanWake || this.#later || this.state.pendingOwed().length) return false;
    // A write can arrive after the last batch while the reply waits behind a lot.
    this.notices.read();
    if (this.#retry || this.notices.lost || this.notices.recheck || this.notices.paused) return false;
    for (const path of this.notices.paths.keys()) {
      if (this.tools && toolFolder(this.tools.path, path)) return false;
      for (const root of this.#waking.keys()) if (overlaps(root, path)) return false;
      for (const root of this.notices.ignored.keys()) if (overlaps(root, path)) return false;
    }
    return true;
  }

  get #later(): boolean {
    return !!this.state.db.query(`SELECT 1 FROM file WHERE held = ${LATER} LIMIT 1`).get();
  }

  /** Put files skipped by an in-flight outgoing lot back in the package queue.
   * A newer row belongs to its own lot and must not be changed here. */
  defer(rows: readonly Row[], after: number): void {
    if (!rows.length) return;
    this.#cleanWake = false;
    const { db } = this.state;
    const defer = db.query(`UPDATE file SET held = ${LATER} WHERE dir = ? AND name = ? AND lot = ? AND held = 0`);
    db.transaction(() => {
      let moved = false;
      for (const row of rows) {
        if (!defer.run(row.dir, row.name, row.lot).changes) continue;
        this.state.reowe(pathOf(row));
        moved = true;
      }
      if (moved) this.state.rehold(after);
    })();
  }

  /** Whether another package batch would make no progress until the writer stops or the folder settles. */
  get toolsPaused(): boolean {
    if (this.#waking.size && this.notices.fuse.size && this.running()) return true;
    if (!this.notices.ignored.size || !this.writers) return false;
    this.notices.read();
    if (this.notices.lost && this.notices.paused) return true;
    if (this.#waking.size) return [...this.#waking.keys()].every((path) => this.resting(path));
    const head = this.state.db.query<{ dir: string; name: string }, []>(`SELECT dir, name FROM file WHERE held = ${LATER} ORDER BY dir, name LIMIT 1`).get();
    return head ? this.resting(pathOf(head)) : this.notices.paused;
  }

  /** Bytes and entry counts of each non-stayed tool folder at rest, matching `fitWork`'s `IN_IT` total. */
  #candidatesWithCounts(work: Root): Map<string, Most> {
    const { db } = this.state;
    const candidates = new Map<string, Most>();
    for (const { dir, bytes, things } of db
      .query<{ dir: string; bytes: number; things: number }, []>(
        "SELECT dir, coalesce(sum(size), 0) AS bytes, count(*) AS things FROM file WHERE kind != 'gone' GROUP BY dir",
      )
      .iterate()) {
      const path = toolFolder(work.path, dir);
      if (!path) continue;
      const prev = candidates.get(path);
      if (prev) {
        prev.bytes += bytes;
        prev.things += things;
      } else {
        candidates.set(path, { bytes, things });
      }
    }
    for (const path of candidates.keys()) {
      const row = this.get(path);
      if (!row || row.kind !== "dir" || row.held === STAYS || row.held === INSIDE) candidates.delete(path);
    }
    return candidates;
  }

  #cachedDeferred(): Deferred[] | undefined {
    const raw = this.state.meta.deferred;
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed as Deferred[];
    } catch {}
  }

  /** Persists the large non-stayed tool folders and their counts in `meta.deferred` so cold wake avoids scanning `file`. */
  saveDeferred(work: Root): void {
    const cached = this.#cachedDeferred();
    // An unwalked replacement can still have the old directory's counts and no LATER rows.
    const dirty = (path: string) => !this.#cleanWake && this.#waking.has(path);
    if (cached && !this.#deferredStale && !this.#dirtyTools.size && cached.every((entry) => entry.dirty === dirty(entry.path))) return;
    const entries = new Map<string, Deferred>();
    if (!cached || this.#deferredStale) {
      for (const [path, { bytes, things }] of this.#candidatesWithCounts(work)) {
        if (bytes + things * BLOCK >= 1 << 20) entries.set(path, { path, bytes, things });
      }
    } else {
      for (const entry of cached) {
        const row = this.get(entry.path);
        if (row?.kind === "dir" && row.held !== STAYS && row.held !== INSIDE) entries.set(entry.path, entry);
      }
      const measure = this.state.db.query<Most, { path: string }>(
        `SELECT coalesce(sum(size), 0) AS bytes, count(*) AS things FROM file WHERE kind != 'gone' AND ${IN_IT}`,
      );
      for (const path of this.#dirtyTools) {
        const row = this.get(path);
        if (!row || row.kind !== "dir" || row.held === STAYS || row.held === INSIDE) {
          entries.delete(path);
          continue;
        }
        const { bytes, things } = measure.get({ path })!;
        if (bytes + things * BLOCK >= 1 << 20) entries.set(path, { path, bytes, things });
        else entries.delete(path);
      }
    }
    for (const entry of entries.values()) entry.dirty = dirty(entry.path);
    this.state.set({ deferred: JSON.stringify([...entries.values()]) });
    this.#dirtyTools.clear();
    this.#deferredStale = false;
  }

  #ignoreGit?: { work: Root; owner?: Owner };

  async #recheckIgnored(rules: boolean): Promise<void> {
    const cache = this.notices.ignored;
    this.notices.recheck = undefined;
    if (rules && this.#waking.size) this.#deferredChecked.clear();
    if (!cache.size || !this.#ignoreGit) return;
    const { work, owner } = this.#ignoreGit;
    const roots = [...cache.keys()];
    // Keep an outstanding notice through the awaits, without walking a folder
    // just because Git refreshed an unrelated index entry.
    for (const root of roots) if (this.resting(root)) this.notices.add(root, rules ? NAMED : TOUCHED);
    const local = new Set<string>();
    const tracked = await trackedIn(work, owner, roots);
    let keep: Set<string> | undefined;
    if (rules) {
      this.tree.forget();
      const ask: string[] = [];
      try {
        for (const root of roots) {
          try {
            const st = this.tree.stat(root);
            const parent = split(root).dir;
            if (st) {
              if (st.isDirectory()) ask.push(root);
            } else if (parent === work.path || this.tree.stat(parent)?.isDirectory()) {
              ask.push(root + "/");
            }
          } catch (e) {
            if (!denied(e)) throw e;
          }
        }
      } finally {
        this.heal();
      }
      keep = await ignored(work, owner, ask, local);
    }
    for (const root of roots) {
      if (tracked && !tracked.some((path) => overlaps(root, path)) && (!rules || (keep?.has(root) && local.has(root)))) continue;
      cache.delete(root);
      this.notices.add(root, NAMED);
    }
  }

  async #ignored(work: Root, owner: Owner | undefined, paths: string[], sizes?: Map<string, number>): Promise<Set<string> | undefined> {
    if (!paths.length) return new Set();
    let git: Stats | undefined;
    try {
      git = this.tree.stat(`${work.path}/.git`);
      if (!git) return new Set();
    } catch (e) {
      if (!denied(e)) throw e;
      return;
    }
    // A nested checkout has its own index and ignore rules, even if this command removed it too.
    const nested = this.state.db.query<{ dir: string }, []>("SELECT dir FROM file WHERE name = '.git'").all().filter(({ dir }) => dir !== work.path);
    const folders: string[] = [];
    const removed = new Set<string>();
    for (const path of paths) {
      // A file or link replacing the folder goes first and already removes everything inside.
      const kind = this.get(path)?.kind;
      if ((kind !== "dir" && kind !== "gone") || nested.some(({ dir }) => overlaps(path, dir))) {
        this.notices.ignored.delete(path);
        continue;
      }
      folders.push(path);
      if (kind === "gone") removed.add(path);
    }
    // The trailing slash belongs only to Git's query, never to a cache key.
    const names = (paths: string[]) => paths.map((path) => removed.has(path) ? path + "/" : path);
    // A worktree's .git file can point to an index outside the watched roots.
    if (!this.notices.fuse.has(work.path) || !git.isDirectory()) return ignored(work, owner, names(folders));
    // check-ignore itself stats the directory. Reuse a watched rule until a
    // change invalidates it, and always ask again when there are no writers.
    const reuse = this.writers && this.notices.ignored.size > 0 && !this.notices.recheck && !this.notices.lost;
    const ask = reuse ? folders.filter((path) => !this.notices.ignored.has(path)) : folders;
    const local = new Set<string>();
    const keep = await ignored(work, owner, names(ask), local);
    if (!keep) return;
    this.#ignoreGit = { work, owner };
    for (const path of ask) {
      if (!keep.has(path) || !local.has(path)) this.notices.ignored.delete(path);
      // A stream can still be below the size threshold. Pausing it here would
      // block the small changes that have to go with the next command's end.
      else if (!this.notices.ignored.has(path) && (!sizes || sizes.get(path)! >= 1 << 20)) {
        this.notices.ignored.set(path, { first: Date.now(), last: Date.now() });
      }
    }
    if (reuse) for (const path of folders) if (this.notices.ignored.has(path)) keep.add(path);
    return keep;
  }

  /** Defer large, wholly ignored folders per folder on a cold wake so the command doesn't wait.
   * Keep the disk marked as moving until the last comparison, even across a helper crash or short rest. */
  async #defer(work: Root, owner: Owner | undefined): Promise<boolean> {
    const cached = !this.#deferredStale && !this.#dirtyTools.size ? this.#cachedDeferred() : undefined;
    const sizes = new Map<string, Most>();
    const paths: string[] = [];
    if (cached) {
      for (const { path, bytes, things } of cached) {
        const row = this.get(path);
        if (row?.kind === "dir" && row.held !== STAYS && row.held !== INSIDE) {
          paths.push(path);
          sizes.set(path, { bytes, things });
        }
      }
    } else {
      for (const [path, most] of this.#candidatesWithCounts(work)) {
        if (most.bytes + most.things * BLOCK >= 1 << 20) {
          paths.push(path);
          sizes.set(path, most);
        }
      }
    }
    const keep = await this.#ignored(work, owner, paths);
    if (!keep) return false;
    if (!keep.size) return true;
    const owed = this.state.owed();
    const { closed, got, own } = this.state.meta;
    const deferred: string[] = [];
    try {
      for (const path of keep) {
        if (this.notices.blind) break;
        if (owed.some((one) => overlaps(path, one))) continue;
        // Watch only the deferred folder root now; `#scan` watches each subdirectory right before reading it.
        // A missing or unreadable folder needs the full walk.
        let watched = false;
        try {
          if (this.tree.has(path, (held) => {
            watched = this.notices.watch(path, held);
          }) && watched) deferred.push(path);
        } catch (e) {
          if (!denied(e)) throw e;
        }
      }
    } finally {
      this.heal();
    }
    if (this.notices.blind || !deferred.length) return true;
    if (closed !== 0 && own > got) {
      const rows = this.state.db
        .query<{ dir: string; name: string; held: number }, { got: number }>("SELECT dir, name, held FROM file WHERE lot > $got AND lot > 0")
        .all({ got });
      const toRehold = rows.filter((row) => {
        if (row.held !== 0) return false;
        const p = pathOf(row);
        return deferred.some((d) => p === d || p.startsWith(d + "/"));
      });
      if (toRehold.length) {
        const mark = this.state.db.query<null, [string, string]>(`UPDATE file SET held = ${LATER} WHERE dir = ? AND name = ?`);
        this.state.db.transaction(() => {
          for (const row of toRehold) mark.run(row.dir, row.name);
          this.state.rehold(got);
        })();
      }
    }
    // Older caches did not record unfinished walks. In that case outstanding commands are ambiguous.
    const left = this.state.left().length > 0;
    this.#cleanWake = !this.#later && !(cached?.some((entry) => entry.dirty ?? left) ?? left);
    for (const path of deferred) {
      this.#waking.set(path, { walk: this.#wakeScan(path), cold: true });
      const most = sizes.get(path);
      if (most) this.#wakingSize.set(path, most);
    }
    if (closed !== 0) this.#wakeLot = Math.max(this.#wakeLot, own);
    this.tools = work;
    return true;
  }

  /** A batch can end between files; a sleep-gate slice can also pause between chunks of a large hash or during the
   * final source check, revalidating before resuming. The watch precedes each listing as in a full walk. Changes before
   * it are in the comparison, later ones are in the notices. Forget the held folder between slices since it may have moved. */
  *#compare(paths: string[], batch: boolean, stop?: () => boolean, onStop?: () => void, deferCheck = true): Generator<void> {
    this.#compareResume++;
    this.tree.forget();
    const until = performance.now() + COMPARE_MS;
    let entries = 0;
    let canStop = true;
    folders: for (const path of paths) {
      const { walk } = this.#waking.get(path)!;
      for (;;) {
        if (this.resting(path) || (batch && this.notices.fuse.size && this.running())) continue folders;
        if (canStop && stop?.()) {
          onStop?.();
          return;
        }
        const part = walk.next();
        if (part.done) break;
        const atBoundary = part.value === "entry";
        canStop = atBoundary || part.value === "chunk";
        if (batch && ((atBoundary && ++entries >= 1024) || (canStop && performance.now() >= until))) return;
        if (canStop && stop?.()) {
          onStop?.();
          return;
        }
        yield;
      }
      this.notices.read();
      if (this.notices.lost && !this.notices.blind) return;
      if (stop?.()) {
        onStop?.();
        return;
      }
      // An unwatched package could have had a hard link to source. Check once before the
      // last batch drops the guard that makes a foreground look verify those files.
      if (this.#waking.size === 1) {
        if (!(yield* this.#sliceSourceCheck(true, stop, onStop, batch ? until : undefined))) return;
        this.#deferredChecked.clear();
      } else if (deferCheck) {
        this.#deferredChecked.add(path);
      }
      this.#waking.delete(path);
      this.#wakingSize.delete(path);
      canStop = true;
    }
    this.notices.read();
    this.#doneWaking();
  }

  /** Finish before a conflicting edit (including a parent removal), a full gate, or a change to Git's rules.
   * Other edits, gates and command ends can pass between requests for the next batch. */
  async compare(
    when: "all" | { next: true; owner?: Owner } | { edits: readonly { entry: Entry }[] } | { owner?: Owner },
    slice?: { stop: () => boolean; looked?: boolean; onStop?: () => void; onLooked?: () => void },
  ): Promise<boolean> {
    // An incoming edit needs the current local bytes for conflict detection.
    const edits = typeof when !== "string" && "edits" in when;
    if (edits) {
      for (const path of this.notices.ignored.keys()) {
        if (when.edits.some(({ entry }) => overlaps(path, entry.path))) this.notices.ignored.delete(path);
      }
      // Recheck completed deferred folders covered by an incoming edit before accepting a deletion or replacement.
      if (this.#waking.size) {
        for (const path of this.#deferredChecked) {
          if (when.edits.some(({ entry }) => overlaps(path, entry.path))) this.#deferredChecked.delete(path);
        }
      }
    }
    if (!this.#waking.size && !this.#deferredChecked.size) return true;
    // A background batch drains notices below. Leave changes outside the walk queued for the
    // ordinary tick or command end, so each batch doesn't force a look into actively remade folders.
    const batch = typeof when !== "string" && "next" in when;
    const stop = when === "all" ? slice?.stop : undefined;
    const onStop = when === "all" ? slice?.onStop : undefined;
    const skipLook = batch || (when === "all" && !!slice?.looked && (this.#waking.size > 0 || !this.#deferredChecked.size));
    this.notices.read();
    const later = typeof when !== "string" && !edits ? when : undefined;
    if (!skipLook || this.notices.lost) {
      const lookSlice = stop ? { stop, onStop } : undefined;
      if (!(await this.look(true, undefined, later, lookSlice))) return false;
      slice?.onLooked?.();
    }
    for (const [path, { walk }] of this.#waking) {
      if (this.get(path)?.kind === "dir") continue;
      walk.return(undefined);
      // A batch still visits the finished iterator below, including the final source check.
      if (batch || (this.#waking.size === 1 && this.#deferredChecked.size)) continue;
      this.#waking.delete(path);
      this.#wakingSize.delete(path);
      this.#clearSourceCheck();
      this.#doneWaking();
    }
    if (!this.#waking.size) {
      if (!this.#deferredChecked.size) return true;
      const complete = await this.steps(
        (function* (self: Files) {
          if (!(yield* self.#sliceSourceCheck(true, undefined, undefined, performance.now() + COMPARE_MS))) return;
          self.#deferredChecked.clear();
          self.notices.read();
          if (self.notices.paths.size) yield* self.#noticed(true);
          self.#doneWaking();
        })(this),
        "essential",
      );
      this.notices.read();
      return complete;
    }
    let paths = [...this.#waking.keys()];
    if (typeof when !== "string" && !batch) {
      if (edits) paths = paths.filter((path) => when.edits.some(({ entry }) => overlaps(path, entry.path)));
      else {
        const keep = await this.#ignored(this.tools!, when.owner, paths);
        if (!keep) return false;
        paths = paths.filter((path) => !keep.has(path));
      }
    }
    if (!paths.length) return true;
    let stopped = false;
    try {
      const complete = await this.steps(
        this.#compare(
          paths,
          batch,
          stop,
          () => {
            stopped = true;
            onStop?.();
          },
          !edits,
        ),
        "essential",
      );
      // The comparison opens files too. Don't let their notices overflow the queue between batches.
      this.notices.read();
      return complete && !stopped;
    } finally {
      // If steps stopped for disk space mid-hash, close its file. The next look walks everything.
      if (this.notices.lost) {
        for (const { walk } of this.#waking.values()) walk.return(undefined);
        this.#clearSourceCheck();
      }
    }
  }

  /** Decide before sealing an end, including for previously held rows. A new index or ignore rule can bring the
   * whole directory forward. Small changes go with the command even when they are ignored. */
  async prioritize(owner: Owner | undefined, later: boolean, stream = false): Promise<boolean> {
    this.unchecked = false;
    if (!this.#later) {
      if (this.owedReady) this.lot();
      return true;
    }
    const { db } = this.state;
    const work = this.tools;
    if (!later || !work) {
      db.transaction(() => {
        db.query(RELEASE).run({ lot: this.lot() });
      })();
      return true;
    }
    const postWake = new Map<string, { dir: string; name: string }[]>();
    // A folder can be large in aggregate even if each of its children is small.
    // The last command still waits for everything outside known tool folders.
    const all = this.ignored && this.writers;
    const candidates = new Map<string, number>();
    const dirs: string[] = [];
    for (const range of outside(this.#waking.keys())) {
      for (const { dir, size } of db
        .query<{ dir: string; size: number }, string[]>(`SELECT dir, sum(size) + count(*) * ${BLOCK} AS size FROM file WHERE held = ${LATER}${range.sql} GROUP BY dir`)
        .iterate(...range.params)) {
        dirs.push(dir);
        if (all) {
          // A familiar name like vendor may be visible with only its output ignored.
          // Don't have Git stat descendants of a folder already paused on FUSE.
          for (let path = dir; path.startsWith(work.path + "/"); path = split(path).dir) {
            if (this.resting(split(path).dir)) continue;
            candidates.set(path, (candidates.get(path) ?? 0) + size);
          }
        } else {
          const tool = toolFolder(work.path, dir);
          if (tool) candidates.set(tool, (candidates.get(tool) ?? 0) + size);
        }
      }
    }
    if (this.#waking.size) {
      // A partial install scan is not a small edit. Keep its rows together until the scan finishes.
      if (!this.notices.fuse.has(work.path) && [...this.#waking.values()].some((scan) => scan.cold)) for (const row of db
        .query<{ dir: string; name: string; size: number }, { wakeLot: number }>(
          `SELECT dir, name, size FROM file WHERE lot > $wakeLot AND lot > 0 AND held = ${LATER}`,
        )
        .iterate({ wakeLot: this.#wakeLot })) {
        const path = toolFolder(work.path, row.dir) ?? toolFolder(work.path, pathOf(row));
        if (!path || !this.#waking.get(path)?.cold) continue;
        candidates.set(path, (candidates.get(path) ?? 0) + row.size + BLOCK);
        const list = postWake.get(path) ?? [];
        list.push({ dir: row.dir, name: row.name });
        postWake.set(path, list);
      }
    }
    // Before an end, let a steady stream of small writes accumulate across ticks.
    const paths = stream ? [...candidates.keys()] : largeFolders(candidates);
    const keep = await this.#ignored(work, owner, paths, stream ? candidates : undefined);
    if (!keep) return false;
    if (keep.size) this.#cleanWake = false;
    db.transaction(() => {
      if (!keep.size && !this.#waking.size) db.query(RELEASE).run({ lot: this.lot() });
      else {
        // A parent may contain both ordinary changes and a deferred subtree. Release
        // direct children only, keeping a removed root with its own descendants.
        const held = new Set([...keep, ...this.#waking.keys()]);
        const release = dirs.filter((dir) => {
          for (let path = dir; path; path = split(path).dir) if (held.has(path)) return false;
          return true;
        });
        if (release.length && db.query(`${RELEASE} AND dir IN (SELECT value FROM json_each($dirs))
          AND dir || '/' || name NOT IN (SELECT value FROM json_each($held))`).run({
          lot: this.#next(), dirs: JSON.stringify(release), held: JSON.stringify([...held]),
        }).changes) this.lot();
        if (postWake.size) {
          const releaseDir = db.query(`${RELEASE} AND kind = 'dir' AND dir = $dir AND name = $name`);
          const releaseOne = db.query(`${RELEASE} AND dir = $dir AND name = $name`);
          for (const [path, rows] of postWake) {
            if (keep.has(path)) continue;
            const parents = new Set<string>();
            for (const { dir } of rows) {
              for (let d = dir; d === path || d.startsWith(path + "/"); d = split(d).dir) {
                if (parents.has(d)) break;
                parents.add(d);
              }
            }
            const lot = this.lot();
            for (const dir of parents) releaseDir.run({ lot, ...split(dir) });
            for (const row of rows) releaseOne.run({ ...row, lot });
          }
        }
      }
      if (this.owedReady) this.lot();
    })();
    return true;
  }

  /** One outgoing entry covers the whole removal, including when a refused edit brings it
   * forward. Keep its rows in that lot for replay if a cut is followed by a partial reinstall. */
  #releaseGone(path: string, lot: number): void {
    this.state.db.query(`${RELEASE} AND kind = 'gone' AND ${IN_IT}`).run({ lot, path });
  }

  /** One short lot, or one file if larger. Commit its number and rows together so a cut repeats at most this lot. */
  nextTools(): { path: string; lot: number } | undefined {
    if (this.owedReady) this.lot();
    if (this.#waking.size) return;
    const { db } = this.state;
    const rows = db.query<Pick<Row, "dir" | "name" | "size" | "kind">, []>(`SELECT dir, name, size, kind FROM file WHERE held = ${LATER} ORDER BY dir, name LIMIT 1024`).all();
    const update = db.query(`${RELEASE} AND dir = $dir AND name = $name`);
    return db.transaction(() => {
      if (!rows.length) return;
      const lot = this.lot();
      let bytes = 0;
      for (const { dir, name, size, kind } of rows) {
        if (this.resting(pathOf({ dir, name }))) continue;
        if (kind === "gone") {
          if (update.run({ lot, dir, name }).changes) this.#releaseGone(pathOf({ dir, name }), lot);
          continue;
        }
        if (bytes && bytes + size > 4 << 20) break;
        bytes += size;
        update.run({ lot, dir, name });
        // Resting rows were skipped above. Track any large file we actually send,
        // including FUSE worktrees where Git's answer cannot be cached.
        if (this.ignored && kind === "file" && size > LIMITS.dataBytes) return { path: pathOf({ dir, name }), lot };
      }
    })();
  }

  /** Only the file just released for background copying, or its newer, still pending version. */
  rehold({ path, lot }: { path: string; lot: number }): boolean {
    return !!this.state.db.query(`UPDATE file SET held = ${LATER} WHERE dir = $dir AND name = $name
      AND ((kind = 'file' AND held = 0 AND lot = $lot) OR held = ${LATER})`).run({ ...split(path), lot }).changes;
  }

  /** The folder kept in part that `path` is in. */
  #part(path: string): Kept | undefined {
    if (!this.#parts.length) return undefined;
    const root = this.tree.roots.find((one) => path.startsWith(`${one}/`));
    return this.#parts.find((part) => part.path === root);
  }
  /** Without what is in those of them. */
  #not(which: (part: Part) => boolean): string {
    return this.#parts.filter(which).map(({ rows }) => ` AND NOT ${rows}`).join("");
  }
  #leftOut(path: string): boolean {
    return this.tree.roots.includes(path) || !!this.#part(path)?.not.test(path);
  }
  /** Whether it is on the way to one of our folders, which lies in another. */
  #around(path: string): boolean {
    return this.tree.roots.some((root) => root.startsWith(`${path}/`));
  }

  /** The folders kept in part whose changes the keeper takes. One that does after one that didn't gets all of it. */
  also(takes: readonly string[]): void {
    for (const { path, bit } of this.#parts) {
      const { also } = this.state.meta;
      if (takes.includes(path) === !!(also & bit)) continue;
      this.state.db.transaction(() => {
        if (takes.includes(path)) this.keep(path);
        this.state.set({ also: also ^ bit, fit: 1 });
      })();
    }
  }

  /** Count the whole snapshot, including earlier lots and pending tool batches. Only ask Git once the total
   * is too large. A tracked child or a checkout inside a folder rules it out, as for deferred tool output. */
  async fitWork(owner: Owner | undefined): Promise<boolean> {
    if (!this.work) return true;
    // A touched /tmp or home file waits for its own limit but may still occupy space in the record.
    this.fit(this.work.part);
    if (!this.#workChanged) return true;
    const { root, most } = this.work;
    const { db } = this.state;
    const rows = inIt(root.path);
    const notAlso = this.#not(({ bit }) => !(this.state.meta.also & bit));
    let total: Most;
    if (this.#waking.size) {
      total = { bytes: 0, things: 0 };
      for (const range of outside(this.#waking.keys())) {
        const part = db
          .query<Most, string[]>(
            `SELECT coalesce(sum(size), 0) AS bytes, count(*) AS things FROM file WHERE kind != 'gone' AND (held < ${WAITS} OR ${rows})${notAlso}${range.sql}`,
          )
          .get(...range.params)!;
        total.bytes += part.bytes;
        total.things += part.things;
      }
      const measure = db.query<Most, { path: string }>(`SELECT coalesce(sum(size), 0) AS bytes, count(*) AS things FROM file WHERE kind != 'gone' AND ${IN_IT}`);
      for (const path of this.#waking.keys()) {
        let part = this.#wakingSize.get(path);
        if (!part) {
          part = measure.get({ path })!;
          this.#wakingSize.set(path, part);
        }
        total.bytes += part.bytes;
        total.things += part.things;
      }
    } else {
      total = db.query<Most, []>(`SELECT coalesce(sum(size), 0) AS bytes, count(*) AS things FROM file
        WHERE kind != 'gone' AND (held < ${WAITS} OR ${rows})${notAlso}`).get()!;
    }
    const over = () => total.bytes > most.bytes || total.things > most.things;
    const leave = new Set<string>();
    const git = this.get(root.path + "/.git");
    if (over() && git && git.kind !== "gone") {
      // Ask one level at a time. Git need never check the thousands of directories inside an ignored install.
      const children = db.query<{ name: string }, [string]>("SELECT name FROM file WHERE dir = ? AND kind = 'dir' AND name != '.git'");
      const size = db.query<Most, { path: string }>(`SELECT coalesce(sum(size), 0) AS bytes, count(*) + 1 AS things FROM file WHERE kind != 'gone' AND ${IN_IT}`);
      const candidates = [];
      let parents = [root.path];
      while (parents.length) {
        const folders = parents.flatMap((dir) => children.all(dir).map(({ name }) => dir + "/" + name));
        parents = [];
        for (let at = 0; at < folders.length; at += 1024) {
          const batch = folders.slice(at, at + 1024);
          const omit = await this.#ignored(root, owner, batch);
          // Keep the previous decision and all pending rows for the next look if Git could not answer.
          if (!omit) return false;
          for (const path of batch) {
            if (omit.has(path)) candidates.push({ path, ...size.get({ path })! });
            else parents.push(path);
          }
        }
      }
      // If only the entry count is over, drop the folders with the most entries first.
      const byBytes = total.bytes > most.bytes;
      for (const one of candidates.sort((a, b) => byBytes ? b.bytes - a.bytes || b.things - a.things : b.things - a.things || b.bytes - a.bytes)) {
        if (!over()) break;
        leave.add(one.path);
        total.bytes -= one.bytes;
        total.things -= one.things;
      }
    }

    // A restart sees either the previous decision or the new one, including the lot that removes the old copy.
    db.transaction(() => {
      for (const path of this.#workStays()) if (!leave.has(path)) this.#bring(path);
      for (const path of leave) this.#leave(path);
      // A scan can yield to the sender before Git has answered. Release only the rows it can now send.
      if (db.query(`UPDATE file SET held = 0, lot = $lot, bytes = $lot WHERE held = ${WAITS} AND ${rows}`).run({ lot: this.#next() }).changes) this.lot();
      this.state.set({ fit: 0 });
    })();
    return true;
  }

  #bring(path: string): void {
    const { db } = this.state;
    if (!db.query(`UPDATE file SET held = 0, lot = $lot, bytes = $lot WHERE held >= ${WAITS} AND kind != 'gone' AND ((dir = $dir AND name = $name) OR ${IN_IT})`).run({ lot: this.#next(), path, ...split(path) }).changes) return;
    this.lot();
    const work = this.tree.roots[0];
    if (work) {
      const folder = toolFolder(work, path);
      if (folder) this.#dirtyTools.add(folder);
      else if (overlaps(path, work)) this.#deferredStale = true;
    }
  }

  #leave(path: string): void {
    const { db } = this.state;
    const changed = db.query(`UPDATE file SET held = ${INSIDE} WHERE kind != 'gone' AND held != ${INSIDE} AND ${IN_IT}`).run({ path }).changes;
    if (!changed && this.get(path)?.held === STAYS) return;
    const lot = this.lot();
    this.#releaseGone(path, lot);
    db.query(`UPDATE file SET held = ${STAYS}, lot = $lot WHERE dir = $dir AND name = $name`).run({ lot, ...split(path) });
    this.state.reowe(path);
    this.#stay.add(path);
    this.#touch(path, path);
    this.#invalidateAncestors(path);
  }

  /** Decides what of each folder kept in part goes to the other side, thing by thing, each whole or not at all: first the
   * small ones, then those that are there already, then the smallest. The rest stays here. `most`: instead of each one's limit. */
  fit(most?: Most): void {
    if (!this.#parts.length || !this.state.db.query(`SELECT 1 FROM file WHERE held = ${WAITS}${this.work ? ` AND NOT ${inIt(this.work.root.path)}` : ""} LIMIT 1`).get()) return;
    for (const part of this.#parts) this.#fit(part, most);
  }
  #fit({ rows, thing, small, most }: Kept, set?: Most): void {
    const { db } = this.state;
    const all = new Map<string, { path: string; bytes: number; things: number; there: boolean; waits: boolean; came: boolean; way: boolean }>();
    for (const row of db.query<Pick<Row, "dir" | "name" | "kind" | "size" | "held">, []>(`SELECT dir, name, kind, size, held FROM file WHERE kind != 'gone' AND ${rows}`).iterate()) {
      const path = thing(pathOf(row));
      // One that others lie in goes always: without it they couldn't.
      const way = row.kind === "dir" && thing(`${path}/x`) !== path;
      const one = all.get(path) ?? { path, bytes: 0, things: 0, there: false, waits: false, came: true, way };
      one.bytes += row.size;
      one.things++;
      if (row.held !== CAME) one.came = false;
      if (row.held === WAITS) one.waits = true;
      else if (row.held < WAITS) one.there = true;
      all.set(path, one);
    }
    const things = [...all.values()].filter(({ came }) => !came).map((one) => ({ ...one, small: one.bytes + one.things * BLOCK < small }));
    const left = new Map<Most, Most>();
    db.transaction(() => {
      for (const one of things.sort((a, b) => Number(b.small) - Number(a.small) || Number(b.there) - Number(a.there) || a.bytes - b.bytes)) {
        const its = set ?? most(one.path);
        const free = left.get(its) ?? its;
        if (one.way || (one.bytes <= free.bytes && one.things <= free.things)) {
          left.set(its, { bytes: free.bytes - one.bytes, things: free.things - one.things });
          this.#bring(one.path);
        } else if (one.there || one.waits) this.#leave(one.path);
      }
      this.#needFit();
    })();
  }
  #workStays(): string[] {
    if (!this.work) return [];
    return this.state.db.query<Pick<Row, "dir" | "name">, []>(`SELECT dir, name FROM file WHERE held = ${STAYS} AND ${inIt(this.work.root.path)} ORDER BY dir, name`).all().map(pathOf);
  }

  /** What stays here of the folders kept in part, if the keeper takes the rest. */
  stays(): string[] {
    const heard = this.#parts.filter(({ bit }) => this.state.meta.also & bit).map(({ rows }) => rows);
    const paths = this.#workStays();
    if (!heard.length) return named(paths);
    const rest = this.state.db.query<Pick<Row, "dir" | "name">, []>(`SELECT dir, name FROM file WHERE held = ${STAYS} AND (${heard.join(" OR ")}) ORDER BY kind, dir, name`).all().map(pathOf);
    return named([...paths, ...rest]);
  }
  /** Those of them that changed, once each time, by the folder they are in. */
  stayed(interrupted = false): { folder: string; paths: string[] }[] {
    // The helper may have died after committing the removal and before telling the interrupted command.
    if (interrupted) for (const path of this.#workStays()) this.#stay.add(path);
    const all = this.#parts.filter(({ bit }) => this.state.meta.also & bit).map(({ path: folder }) => ({ folder, paths: [...this.#stay].filter((path) => this.#part(path)?.path === folder && this.get(path)?.held === STAYS).sort() }));
    if (this.work) {
      const folder = this.work.root.path;
      all.push({ folder, paths: [...this.#stay].filter((path) => path.startsWith(folder + "/") && this.get(path)?.held === STAYS).sort() });
    }
    this.#stay.clear();
    return all.filter(({ paths }) => paths.length);
  }

  /**
   * Leaves the least that keeps what goes back under `most` bytes: one folder, or one file. True if anything is left
   * here. What was left before and fits now goes with the next lot.
   */
  weigh(most: number): boolean {
    const { db, meta } = this.state;
    const notPart = this.#not(() => true);
    const much = `held = ${MUCH} AND kind = 'file' AND lot > 0${notPart}`;
    const unsent = `lot > $got AND lot > 0 AND held = 0 AND kind = 'file' AND bytes > $got${notPart}`;
    const muchBytes = db.query<{ bytes: number | null }, []>(`SELECT sum(size) AS bytes FROM file WHERE ${much}`).get()!.bytes ?? 0;
    const unsentBytes = db.query<{ bytes: number | null }, { got: number }>(`SELECT sum(size) AS bytes FROM file WHERE ${unsent}`).get({ got: meta.got })!.bytes ?? 0;
    const over = muchBytes + unsentBytes - most;
    if (over <= 0 && !db.query(`SELECT 1 FROM file WHERE held = ${MUCH} LIMIT 1`).get()) return false;
    let left: string | undefined;
    if (over > 0) {
      const sizes = new Map<string, number>();
      const add = (row: Row) => {
        for (let path = pathOf(row); path; path = split(path).dir) sizes.set(path, (sizes.get(path) ?? 0) + row.size);
      };
      for (const row of db.query<Row, []>(`SELECT * FROM file WHERE ${much}`).iterate()) add(row);
      for (const row of db.query<Row, { got: number }>(`SELECT * FROM file WHERE ${unsent}`).iterate({ got: meta.got })) add(row);
      for (const [path, size] of sizes) if (size >= over && (left === undefined || size < sizes.get(left)! || (size === sizes.get(left) && path.length > left.length))) left = path;
    }
    db.transaction(() => {
      const inLeft = `((dir = $dir AND name = $name) OR ${IN_IT})`;
      const where = left === undefined ? {} : { path: left, ...split(left) };
      if (left !== undefined) {
        db.query(`UPDATE file SET held = ${MUCH} WHERE ${much} AND ${inLeft}`).run(where);
        db.query(`UPDATE file SET held = ${MUCH} WHERE ${unsent} AND ${inLeft}`).run({ got: meta.got, ...where });
      }
      const free = `UPDATE file SET held = 0, lot = $lot, bytes = $lot WHERE held = ${MUCH}${left === undefined ? "" : ` AND NOT ${inLeft}`}`;
      if (db.query(free).run({ lot: this.#next(), ...where }).changes) this.lot();
    })();
    return left !== undefined;
  }
}
