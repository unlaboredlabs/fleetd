// What is in the folders, as an index in the place's database: one row for each file, folder and link, with the lot of
// ours that its newest change belongs to. What isn't there any more keeps its row, as "gone", until the keeper has heard.
// The notices say where to look, and only the difference between the disk and the row is a change. So our own writing is
// none: its row is written with it.
import type { Stats } from "node:fs";
import type { State } from "./state.ts";
import { type Change, MAPPED, NAMED, type Notices, TOUCHED, WRITTEN } from "./notices.ts";
import { split, type Tree } from "./tree.ts";

export type Kind = "dir" | "file" | "link" | "gone";
/** `young`: it had changed only just before it was looked at, so one more change may have left the same time. `hash`: of
 * a larger or mapped file's bytes, as they were last sent. `lot`: the lot of ours with its newest change, 0 if it never had one,
 * and `bytes` the one with its newest content. `held`: too much to bring back.
 * `went`: of a folder, the newest lot of ours that said it was gone or something else. */
export type Row = { dir: string; name: string; kind: Kind; ino: number; size: number; mode: number; mtime: number; ctime: number; young: number; hash: string | null; lot: number; bytes: number; held: number; went: number };

/** What was put somewhere, as far as it is known. */
export type Like = { kind: Exclude<Kind, "gone">; ino?: number; size?: number; mode?: number; mtimeMs?: number };

/** A file is brought back while a command runs once it was left alone for this long: a large one costs more if it comes
 * twice, as a program does that is linked in several goes. */
const QUIET_MS = 200;
const LARGE = 4 << 20;
const LARGE_QUIET_MS = 3_000;
/** The time of a file's change comes in steps of a few milliseconds. */
const YOUNG_MS = 20;
/** This process has more to do: links to answer, output to pass on. */
const TURN_MS = 8;

export const pathOf = (row: { dir: string; name: string }): string => `${row.dir}/${row.name}`;
const HASHED_FROM = 64 << 10;

const kindOf = (st: Stats): Kind | undefined => (st.isFile() ? "file" : st.isDirectory() ? "dir" : st.isSymbolicLink() ? "link" : undefined);
/** The rows of what is in the folder `$path`, however deep. "0" is what comes after "/". */
const IN_IT = "(dir = $path OR (dir > $path || '/' AND dir < $path || '0'))";

export class Files {
  /** The number that lots up to are sent, or being sent: what changes now belongs to a later one. */
  #sealed: number;
  #busy: Promise<unknown> = Promise.resolve();
  /** The files that commands had in a memory map since the last look at everything. A write to them comes with no notice, and
   * often with no new time either, so only their bytes say whether they changed. */
  #mapped = new Set<number>();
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
    readonly hashOf: (path: string) => string | undefined,
    /** The numbers of the files that commands may write to through a memory map now. */
    readonly mapped: () => Set<number>,
  ) {
    const { db } = state;
    this.#sealed = state.meta.own;
    this.#get = db.query<Row, [string, string]>("SELECT * FROM file WHERE dir = ? AND name = ?");
    this.#put = db.query<null, Row>(
      "INSERT OR REPLACE INTO file(dir, name, kind, ino, size, mode, mtime, ctime, young, hash, lot, bytes, held, went) VALUES ($dir, $name, $kind, $ino, $size, $mode, $mtime, $ctime, $young, $hash, $lot, $bytes, $held, $went)",
    );
    this.#names = db.query<{ name: string }, [string]>("SELECT name FROM file WHERE dir = ? AND kind != 'gone'");
    this.#inIt = db.query<Row, { path: string; seen: number }>(`SELECT * FROM file WHERE lot > $seen AND kind != 'gone' AND ${IN_IT} LIMIT 1`);
    this.#byIno = db.query<{ dir: string; name: string }, [string]>("SELECT dir, name FROM file WHERE kind = 'file' AND ino IN (SELECT value FROM json_each(?))");
  }

  /** One at a time: a look at the folders, or a lot of the keeper's on its way into them. */
  alone<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#busy.then(work);
    this.#busy = next.catch(() => {});
    return next;
  }

  /** Long work, a few milliseconds at a time. Each part is kept as a whole. */
  async steps(work: Iterator<void>): Promise<void> {
    const part = this.state.db.transaction((until: number): boolean => {
      while (!work.next().done) if (performance.now() >= until) return false;
      return true;
    });
    try {
      while (!part(performance.now() + TURN_MS)) await new Promise(setImmediate);
    } catch (e) {
      // What was looked at in the part that failed isn't in the rows: everything is looked at again.
      this.notices.lost = true;
      throw e;
    }
  }

  get(path: string): Row | undefined {
    const { dir, name } = split(path);
    return this.#get.get(dir, name) ?? undefined;
  }

  /** One thing in the folder `path` that is there and has changed in a lot of ours past `seen`. */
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
  /** That one is being sent. */
  seal(): void {
    this.#sealed = this.state.meta.own;
  }

  /** What is there already when a disk is new, isn't a change: it was made with it. True if this was that. */
  async first(): Promise<boolean> {
    if (this.state.meta.indexed) return false;
    this.state.db.run("DELETE FROM file");
    this.notices.read();
    this.notices.paths.clear();
    await this.steps(this.#walks(true, () => 0));
    this.state.set({ indexed: 1 });
    this.notices.lost = false;
    return true;
  }

  /** Finds what changed. `all`: everything up to now; otherwise what has been left alone a while. */
  async look(all: boolean): Promise<void> {
    // A second round only if the first found a reason to: that is rare, and what changes meanwhile needn't be in it.
    for (let round = 0; round < 2; round++) {
      const at = Date.now();
      this.notices.read();
      for (const path of this.notices.open()) this.notices.add(path, NAMED);
      if (this.notices.lost && all) {
        this.notices.lost = false;
        this.notices.paths.clear();
        await this.steps(this.#walks(all, () => this.lot()));
      }
      if (all) {
        for (const ino of this.mapped()) this.#mapped.add(ino);
        if (this.#mapped.size) for (const row of this.#byIno.all(JSON.stringify([...this.#mapped]))) this.notices.add(pathOf(row), MAPPED);
        this.#mapped.clear();
      }
      if (this.notices.paths.size) await this.steps(this.#noticed(all));
      // Those that nobody has any more by now were written to for the last time before their bytes are read to be sent.
      for (const ino of this.mapped()) this.#mapped.add(ino);
      this.state.db.query("UPDATE file SET young = 0 WHERE young = 1 AND ctime < ?").run(at - YOUNG_MS);
      if (!all || !this.notices.lost) return;
    }
  }

  /** Looks at once at what the notices name: between two moves of a lot on its way in. */
  *caughtUp(): Iterator<void> & Iterable<void> {
    this.notices.read();
    if (this.notices.paths.size) yield* this.#noticed(true);
  }

  *#noticed(all: boolean): Iterator<void> & Iterable<void> {
    // A folder comes before what is in it.
    const paths = [...this.notices.paths].sort(([a], [b]) => (a < b ? -1 : 1));
    this.notices.paths.clear();
    this.tree.forget();
    for (const [path, change] of paths) {
      yield* this.#one(path, change, all, () => this.lot());
      yield;
    }
  }

  *#walks(all: boolean, lot: () => number): Iterator<void> & Iterable<void> {
    this.tree.forget();
    for (const root of this.tree.roots) yield* this.#walk(root, all, lot);
  }

  /** Everything in the folder `path`. */
  *#walk(path: string, all: boolean, lot: () => number): Iterator<void> & Iterable<void> {
    const folder = this.tree.folder(path);
    if (folder === undefined) return;
    // First the watch, then the list: what comes in between is in both.
    this.notices.watch(path, folder);
    const names = new Set(this.tree.names(path));
    const folders: string[] = [];
    for (const name of names) {
      if (yield* this.#one(`${path}/${name}`, WRITTEN, all, lot, false)) folders.push(name);
      yield;
    }
    for (const { name } of this.#names.all(path)) if (!names.has(name)) yield* this.#one(`${path}/${name}`, NAMED, all, lot);
    for (const name of folders) yield* this.#walk(`${path}/${name}`, all, lot);
  }

  /** Compares one name with its row. Goes into a folder that may be another than it was; with `into` false it only says it is one. */
  *#one(path: string, change: Change, all: boolean, lot: () => number, into = true): Generator<void, boolean> {
    const { dir, name } = split(path);
    const row = this.#get.get(dir, name) ?? undefined;
    const st = this.tree.stat(path);
    const kind = st && kindOf(st);
    if (!st || !kind) {
      if (row && row.kind !== "gone") this.#gone(path, row, lot());
      return false;
    }
    if (row?.kind === "dir" && kind !== "dir") this.#gone(path, row, lot());
    const now = Date.now();
    if (kind === "file" && !all && now - st.ctimeMs < (st.size > LARGE ? LARGE_QUIET_MS : QUIET_MS)) {
      this.notices.add(path, change);
      return false;
    }
    const was = row?.kind === kind ? row : undefined;
    const sameFile = was?.ino === st.ino && was.size === st.size;
    const mode = st.mode & 0o777;
    const next = { ...(was ?? { dir, name, kind, hash: null, lot: 0, bytes: 0, held: 0, went: row?.lot ?? 0 }), ino: st.ino, size: kind === "dir" ? 0 : st.size, mode, mtime: st.mtimeMs, ctime: st.ctimeMs, young: now - st.ctimeMs < YOUNG_MS ? 1 : 0 };
    if (kind === "dir") {
      if (was?.mode !== mode) next.lot = next.bytes = lot();
      if (!was || was.mode !== mode || was.ino !== st.ino) this.#put.run(next);
      // A new folder may well get the number of the one before it.
      if (into && (change !== TOUCHED || was?.ino !== st.ino)) yield* this.#walk(path, all, lot);
      return true;
    }
    const sameTimes = sameFile && was.mtime === st.mtimeMs && was.ctime === st.ctimeMs && (kind === "link" || was.mode === mode);
    if (sameTimes && change !== MAPPED && !(was.young && change !== TOUCHED)) return false;
    if (sameFile && change === TOUCHED) {
      // Its rights or time, or only how many names it has.
      if (was.mode !== mode || was.mtime !== st.mtimeMs) next.lot = lot();
    } else {
      const sameBytes = !!was?.hash && was.size === st.size && this.hashOf(path) === was.hash;
      if (sameTimes && sameBytes) return false;
      const number = lot();
      next.lot = number;
      if (!sameBytes) Object.assign(next, { bytes: number, hash: null });
      // Its other names have the new bytes too, and no notice says so.
      if (kind === "file" && st.nlink > 1 && was?.ino === st.ino && was.mtime !== st.mtimeMs) this.notices.lost = true;
    }
    this.#put.run(next);
    return false;
  }

  #gone(path: string, row: Row, lot: number): void {
    const { db } = this.state;
    const set = "UPDATE file SET kind = 'gone', lot = $lot, bytes = $lot, hash = NULL, held = 0, size = 0, ino = 0 WHERE kind != 'gone' AND";
    db.query(`${set} dir = $dir AND name = $name`).run({ lot, dir: row.dir, name: row.name });
    if (row.kind === "dir") db.query(`${set} ${IN_IT}`).run({ lot, path });
  }

  /** The keeper's lot put this there: no change of ours. Never young: whoever writes it anew gives it the time of that,
   * and this one has the time that came with it. One that only got its time set (`young`) had the same bytes until then. */
  put(path: string, like: Like, young = 0): void {
    const st = this.tree.stat(path);
    const is = st && kindOf(st) === like.kind && (Object.keys(like) as (keyof Like)[]).every((key) => key === "kind" || like[key] === (key === "mode" ? st.mode & 0o777 : st[key]));
    const row = { ...split(path), kind: like.kind, hash: null, lot: 0, bytes: 0, held: 0, went: 0 };
    if (is) return void this.#put.run({ ...row, ino: st.ino, size: like.kind === "dir" ? 0 : st.size, mode: st.mode & 0o777, mtime: st.mtimeMs, ctime: st.ctimeMs, young });
    // Something else was done to it in this moment, and the keeper has what we put there.
    this.#put.run({ ...row, ino: 0, size: 0, mode: like.mode ?? 0, mtime: 0, ctime: 0, young: 0 });
    this.notices.add(path, NAMED);
  }

  /** What went out for it may not be what the row speaks of, as something else had its place in that moment, or nothing. */
  unsure(row: Row): void {
    this.state.db.query("UPDATE file SET ino = 0 WHERE dir = ? AND name = ? AND kind != 'gone'").run(row.dir, row.name);
    this.notices.add(pathOf(row), NAMED);
  }

  /** The keeper's lot took it away, or something else takes its place. What went here past `seen` the keeper has still to hear. */
  drop(path: string, seen: number): void {
    this.state.db.query(`DELETE FROM file WHERE (kind != 'gone' OR lot <= $seen) AND ((dir = $dir AND name = $name) OR ${IN_IT})`).run({ path, seen, ...split(path) });
  }

  /** Stays as it is here though the keeper's lot had something else, which it has recorded: our next lot says all of it.
   * With a file it has recorded the folders to it: those that aren't here are gone too, or are what is here. */
  keep(path: string): void {
    const { db } = this.state;
    const lot = this.lot();
    for (let at = path; !this.tree.roots.includes(at); at = split(at).dir) {
      const row = this.get(at);
      if (row?.kind === "dir") break;
      if (row && row.kind !== "gone") this.#put.run({ ...row, hash: null, lot, bytes: lot });
      else this.#put.run({ ...split(at), kind: "gone", ino: 0, size: 0, mode: 0, mtime: 0, ctime: 0, young: 0, hash: null, lot, bytes: lot, held: 0, went: 0 });
    }
    db.query(`UPDATE file SET lot = $lot, bytes = $lot, hash = NULL WHERE (dir = $dir AND name = $name) OR ${IN_IT}`).run({ lot, path, ...split(path) });
  }

  /** Those that are there and that `names` doesn't have. */
  others(names: ReadonlySet<string>): string[] {
    const rows = this.state.db.query<{ dir: string; name: string }, []>("SELECT dir, name FROM file WHERE kind != 'gone' ORDER BY dir, name").all();
    return rows.map(pathOf).filter((path) => !names.has(path));
  }

  /** The keeper knows of all that went in our lots up to `lot`. */
  forgetGone(lot: number): void {
    this.state.db.query("DELETE FROM file WHERE lot > 0 AND lot <= ? AND kind = 'gone'").run(lot);
  }

  /** Whether the hash of what is sent for it is worth keeping: it saves sending the same again. */
  hashed(row: Row, size: number): boolean {
    return size >= HASHED_FROM || this.#mapped.has(row.ino);
  }
  /** The hash of what was sent, if that is still what the row speaks of. */
  sent(row: Row, hash: string): void {
    this.state.db.query("UPDATE file SET hash = ? WHERE dir = ? AND name = ? AND ino = ? AND bytes = ?").run(hash, row.dir, row.name, row.ino, row.bytes);
  }

  /** What has changed in a lot past `after`; a folder comes before what is in it. */
  changes(after: number): string[] {
    return this.state.db.query<{ dir: string; name: string }, [number]>("SELECT dir, name FROM file WHERE lot > ? AND lot > 0 AND held = 0 ORDER BY dir, name").all(after).map(pathOf);
  }

  /**
   * Leaves the least that keeps what goes back under `most` bytes: one folder, or one file. True if anything is left
   * here. What was left before and fits now goes with the next lot.
   */
  weigh(most: number): boolean {
    const { db, meta } = this.state;
    const waiting = "kind = 'file' AND lot > 0 AND (held = 1 OR (lot > $got AND bytes > $got))";
    const { bytes } = db.query<{ bytes: number | null }, { got: number }>(`SELECT sum(size) AS bytes FROM file WHERE ${waiting}`).get({ got: meta.got })!;
    const over = (bytes ?? 0) - most;
    let left: string | undefined;
    if (over > 0) {
      const sizes = new Map<string, number>();
      for (const row of db.query<Row, { got: number }>(`SELECT * FROM file WHERE ${waiting}`).iterate({ got: meta.got })) {
        for (let path = pathOf(row); path; path = split(path).dir) sizes.set(path, (sizes.get(path) ?? 0) + row.size);
      }
      for (const [path, size] of sizes) if (size >= over && (left === undefined || size < sizes.get(left)! || (size === sizes.get(left) && path.length > left.length))) left = path;
    }
    db.transaction(() => {
      const inLeft = `((dir = $dir AND name = $name) OR ${IN_IT})`;
      const where = left === undefined ? {} : { path: left, ...split(left) };
      if (left !== undefined) db.query(`UPDATE file SET held = 1 WHERE ${waiting} AND ${inLeft}`).run({ got: meta.got, ...where });
      const free = `UPDATE file SET held = 0, lot = $lot, bytes = $lot WHERE held = 1${left === undefined ? "" : ` AND NOT ${inLeft}`}`;
      if (db.query(free).run({ lot: this.#next(), ...where }).changes) this.lot();
    })();
    return left !== undefined;
  }
}
