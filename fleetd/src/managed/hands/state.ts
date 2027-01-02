// What a place keeps through a restart of its own, in one SQLite file outside the folders it watches.
//
// Nothing here waits for the disk to have it, and the files of the commands never do either: written is written for any
// other process, whatever becomes of this one. Only a machine that goes down hard loses it. Such a disk is `Lost` as a
// whole, even if most of it is there, and the agent goes on from the record on another one.
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import type { End, Two } from "../../shared/managed/operation.ts";

/** This disk isn't what it was when its place last ran, or is another's: it can't be used under this name again. */
export class Lost extends Error {}

export const overlaps = (a: string, b: string): boolean => a === b || a.startsWith(b + "/") || b.startsWith(a + "/");

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta(
  one INTEGER PRIMARY KEY CHECK(one = 1),
  disk TEXT NOT NULL,
  kernel TEXT NOT NULL,
  closed INTEGER NOT NULL DEFAULT 0,
  boot INTEGER NOT NULL DEFAULT 0,
  indexed INTEGER NOT NULL DEFAULT 0,
  holder INTEGER NOT NULL DEFAULT 0,
  us INTEGER NOT NULL,
  own INTEGER NOT NULL DEFAULT 0,
  got INTEGER NOT NULL DEFAULT 0,
  also INTEGER NOT NULL DEFAULT 1,
  roots TEXT NOT NULL DEFAULT '',
  deferred TEXT NOT NULL DEFAULT '',
  fit INTEGER NOT NULL DEFAULT 1
) STRICT;
CREATE TABLE IF NOT EXISTS op(
  op TEXT PRIMARY KEY,
  asked TEXT NOT NULL,
  passed1 INTEGER,
  passed2 INTEGER,
  end TEXT,
  saved INTEGER NOT NULL DEFAULT 0,
  left INTEGER NOT NULL DEFAULT 0
) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS refused(no INTEGER PRIMARY KEY, paths TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS coming(path TEXT NOT NULL, folder TEXT NOT NULL, ino INTEGER NOT NULL, rows TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS owed(path TEXT PRIMARY KEY, lot INTEGER NOT NULL DEFAULT 0) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS file(
  dir TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  ino INTEGER NOT NULL DEFAULT 0,
  size INTEGER NOT NULL DEFAULT 0,
  mode INTEGER NOT NULL DEFAULT 0,
  mtime REAL NOT NULL DEFAULT 0,
  ctime REAL NOT NULL DEFAULT 0,
  young INTEGER NOT NULL DEFAULT 0,
  hash TEXT,
  lot INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0,
  held INTEGER NOT NULL DEFAULT 0,
  went INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(dir, name)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS file_changed ON file(lot, dir, name) WHERE lot > 0;
CREATE INDEX IF NOT EXISTS file_young ON file(young) WHERE young = 1;
CREATE INDEX IF NOT EXISTS file_held ON file(held) WHERE held = 1;
CREATE INDEX IF NOT EXISTS file_unread ON file(held) WHERE held = 2;
CREATE INDEX IF NOT EXISTS file_later ON file(dir, name) WHERE held = 8;
CREATE INDEX IF NOT EXISTS file_waits ON file(held) WHERE held = 4;
`;
/** Created on brand-new databases and lazily before sleep on existing ones so the first command never waits for a full-table index build. */
const LAZY_INDEXES = `
CREATE INDEX IF NOT EXISTS file_git ON file(dir) WHERE name = '.git';
CREATE INDEX IF NOT EXISTS file_stays ON file(dir, name) WHERE held = 5;
CREATE INDEX IF NOT EXISTS file_gone ON file(lot) WHERE kind = 'gone' AND lot > 0;
`;

/** `closed`: 0 in use, 1 synced and at rest, 2 synced at the cutoff with only background writers left. `us` and `own`: the newest lot of ours it holds, and of
 * its own. `got`: the newest of its own that the keeper has. `also`: which folders kept in part the keeper of those
 * took the changes of too, a bit for each (./files.ts). `roots`: which the folders were for the system. `fit`: 1 while
 * `fitWork()` is still owed since the last change to `file` or `also`. A disk that was made before there was one of
 * these has its default. */
type Meta = { disk: string; kernel: string; closed: number; boot: number; indexed: number; holder: number; us: number; own: number; got: number; also: number; roots: string; deferred: string; fit: number };
/** An operation, by the hash of what was asked. `passed`: how much of its output goes out, once that is less than all.
 * `end`: until that is saved; `ended` stays true. */
export type Op = { op: string; asked: string; passed?: Two; ended: boolean; end?: End; saved: boolean; left: boolean };
type OpRow = { op: string; asked: string; passed1: number | null; passed2: number | null; end: string | null; saved: number; left: number };

const kernel = (): string => readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
const op = (r: OpRow): Op => ({
  op: r.op,
  asked: r.asked,
  ...(r.passed1 === null ? {} : { passed: [r.passed1, r.passed2!] }),
  ...(r.end === null ? {} : { end: JSON.parse(r.end) as End }),
  ended: r.end !== null || r.saved === 1,
  saved: r.saved === 1,
  left: r.left === 1,
});

/** Before opening a used disk for writing: what was restored could be just the SQLite header without its log. */
export function hasRecord(file: string, disk: string): boolean {
  const db = new Database(file, { readonly: true });
  try {
    return !!db.query("SELECT 1 FROM sqlite_schema WHERE name = 'meta'").get() && !!db.query("SELECT 1 FROM meta WHERE disk = ? AND indexed = 1").get(disk);
  } finally {
    db.close();
  }
}

/** Whether a command there has no end yet, asked by another process than the place, which may be another release's. */
export function busy(file: string): boolean {
  const db = new Database(file, { readonly: true });
  try {
    return db.query("SELECT 1 FROM op WHERE end IS NULL AND saved = 0").get() !== null;
  } finally {
    db.close();
  }
}

export class State {
  readonly db: Database;
  readonly #readMeta;
  readonly #readOwed;
  readonly #reowe;
  readonly #pendingOwed;
  #meta: Meta;
  #dirty = false;
  #owed: readonly string[];
  #owedDirty = false;
  /** The disk is on another machine than before, or seen another way: each file has another number and time of its last
   * change there, though nothing was done to it. Until all of it was looked at once. */
  get moved(): boolean {
    return this.meta.roots !== this.roots;
  }
  walked(): void {
    if (this.moved) this.set({ roots: this.roots });
  }

  /** `base`: the newest lot of the keeper's that a new disk was made with. `roots`: the folders, by their numbers now. */
  constructor(file: string, disk: string, base: number, private readonly roots: string) {
    this.db = new Database(file, { create: true, strict: true });
    this.db.run("PRAGMA journal_mode = WAL");
    this.db.run("PRAGMA wal_autocheckpoint = 256");
    this.db.run("PRAGMA synchronous = FULL");
    this.db.run(SCHEMA);
    if (!this.db.query("SELECT 1 FROM pragma_table_info('meta') WHERE name = 'roots'").get()) this.db.run("ALTER TABLE meta ADD COLUMN roots TEXT NOT NULL DEFAULT ''");
    if (!this.db.query("SELECT 1 FROM pragma_table_info('owed') WHERE name = 'lot'").get()) this.db.run("ALTER TABLE owed ADD COLUMN lot INTEGER NOT NULL DEFAULT 0");
    if (!this.db.query("SELECT 1 FROM pragma_table_info('meta') WHERE name = 'deferred'").get()) this.db.run("ALTER TABLE meta ADD COLUMN deferred TEXT NOT NULL DEFAULT ''");
    if (!this.db.query("SELECT 1 FROM pragma_table_info('meta') WHERE name = 'fit'").get()) this.db.run("ALTER TABLE meta ADD COLUMN fit INTEGER NOT NULL DEFAULT 1");
    this.db.query("INSERT OR IGNORE INTO meta(one, disk, kernel, us) VALUES (1, ?, ?, ?)").run(disk, kernel(), base);
    this.#readMeta = this.db.query<Meta, []>("SELECT * FROM meta");
    this.#meta = this.#readMeta.get()!;
    if (!this.#meta.indexed) this.db.run(LAZY_INDEXES);
    const cold = this.#meta.kernel !== kernel();
    const unsafe = cold && (!this.#meta.closed || this.open().some((op) => !op.ended));
    const why = this.#meta.disk !== disk ? `this disk is ${this.#meta.disk}` : unsafe ? "its machine went down while it was in use" : undefined;
    if (why) {
      this.db.close();
      throw new Lost(why);
    }
    this.#readOwed = this.db.query<{ path: string }, []>("SELECT path FROM owed ORDER BY path");
    this.#reowe = this.db.query<null, [string]>("UPDATE owed SET lot = 0 WHERE path = ? AND lot > 0");
    this.#pendingOwed = this.db.query<{ path: string }, []>("SELECT path FROM owed WHERE lot = 0 ORDER BY path");
    this.#owed = this.#readOwed.all().map(({ path }) => path);
    const moved = cold || (this.#meta.roots !== "" && this.#meta.roots !== roots);
    // Reopening a rested disk does not put it in use. Only a successful greeting does.
    // A restart mid-walk must still compare the remaining files by content, even on the same kernel and mounts.
    this.set({ boot: this.#meta.boot + 1, kernel: kernel(), roots: moved ? "moving" : roots });
    if (!this.#meta.closed) this.db.run("PRAGMA synchronous = OFF");
  }

  get meta(): Readonly<Meta> {
    if (this.#dirty) {
      this.#meta = this.#readMeta.get()!;
      if (!this.db.inTransaction) this.#dirty = false;
    }
    return this.#meta;
  }
  set(some: Partial<Meta>): void {
    const names = Object.keys(some) as (keyof Meta)[];
    this.db.query(`UPDATE meta SET ${names.map((n) => `${n} = ?`).join(", ")}`).run(...names.map((n) => some[n]!));
    if (this.db.inTransaction) this.#dirty = true;
    else this.#meta = { ...this.meta, ...some };
  }

  op(name: string): Op | undefined {
    const row = this.db.query("SELECT * FROM op WHERE op = ?").get(name) as OpRow | null;
    return row ? op(row) : undefined;
  }
  /** Those that aren't saved yet. */
  open(): Op[] {
    return (this.db.query("SELECT * FROM op WHERE saved = 0").all() as OpRow[]).map(op);
  }
  /** Those that left something here. */
  left(): string[] {
    return (this.db.query("SELECT op FROM op WHERE left = 1").all() as { op: string }[]).map((r) => r.op);
  }
  begun(name: string, asked: string): void {
    this.db.query("INSERT INTO op(op, asked) VALUES (?, ?)").run(name, asked);
  }
  passed(name: string, [out, err]: Two): void {
    this.db.query("UPDATE op SET passed1 = ?, passed2 = ? WHERE op = ?").run(out, err, name);
  }
  /** Whether we are only comparing files is decided afresh each time the end goes out. */
  ended({ comparing: _, ...end }: End): void {
    this.db.query("UPDATE op SET end = ?, left = ? WHERE op = ?").run(JSON.stringify(end), end.left ? 1 : 0, end.op);
  }
  saved(name: string): void {
    this.db.query("UPDATE op SET saved = 1, end = NULL WHERE op = ?").run(name);
  }
  /** What it left is gone, and what it changed is in the lots up to `lot`. An end that isn't saved yet says so. */
  home(name: string, lot: number): void {
    const { end } = this.op(name)!;
    // Keep negative `-lot` until the keeper acknowledges `lot` so re-holding unacked files on wake can reopen it.
    const left = lot > this.meta.got ? -lot : 0;
    if (end) {
      const next: End = { ...end, left: undefined, tools: undefined, lot };
      this.db.query("UPDATE op SET end = ?, left = ? WHERE op = ?").run(JSON.stringify(next), left, name);
    } else {
      this.db.query("UPDATE op SET left = ? WHERE op = ?").run(left, name);
    }
  }
  /** A folder that is built aside, with the number `ino`, comes into its place `path`. Its rows are `rows`, in JSON. Said
   * before it moves: from then on a command can change what is in it, though this process may end before the index has it. */
  comes(path: string, folder: string, ino: number, rows: string): void {
    this.db.query("INSERT INTO coming VALUES (?, ?, ?, ?)").run(path, folder, ino, rows);
  }
  /** Those that the index may not have all of yet. */
  coming(): { path: string; folder: string; ino: number }[] {
    return this.db.query("SELECT DISTINCT path, folder, ino FROM coming").all() as { path: string; folder: string; ino: number }[];
  }
  /** Their rows, some at a time. */
  *rowsOf(path: string): Generator<string> {
    const ids = this.db.query<{ rowid: number }, [string]>("SELECT rowid FROM coming WHERE path = ?").all(path);
    for (const { rowid } of ids) yield this.db.query<{ rows: string }, [number]>("SELECT rows FROM coming WHERE rowid = ?").get(rowid)!.rows;
  }
  /** The index has all of it, or it never came. */
  came(path: string): void {
    this.db.query("DELETE FROM coming WHERE path = ?").run(path);
  }

  /** Refused paths whose present state the keeper still has to acknowledge. */
  owed(): readonly string[] {
    if (this.#owedDirty) {
      this.#owed = this.#readOwed.all().map(({ path }) => path);
      if (!this.db.inTransaction) this.#owedDirty = false;
    }
    return this.#owed;
  }
  /** Whether `path` equals, contains, or lies inside an unacknowledged owed path. */
  isOwed(path: string): boolean {
    const owed = this.owed();
    return owed.length > 0 && owed.some((one) => overlaps(path, one));
  }
  owe(path: string): void {
    this.db.query("INSERT OR REPLACE INTO owed(path, lot) VALUES (?, 0)").run(path);
    this.#owedDirty = true;
  }
  /** Marks any overlapping owed row unsealed so the next `seal()` stamps it with the lot carrying its new state. */
  reowe(path: string): void {
    const owed = this.owed();
    if (!owed.length) return;
    for (const one of owed) if (overlaps(path, one)) this.#reowe.run(one);
  }
  pendingOwed(): string[] {
    if (!this.owed().length) return [];
    return this.#pendingOwed.all().map(({ path }) => path);
  }
  sealOwed(path: string, lot: number): void {
    this.db.query("UPDATE owed SET lot = ? WHERE path = ? AND lot = 0").run(lot, path);
  }
  /** The keeper has our lots up to `no`. */
  got(no: number): void {
    const { got, own } = this.meta;
    const next = Math.min(no, own);
    if (next <= got) return;
    this.db.transaction(() => {
      this.db.query("UPDATE op SET left = 0 WHERE left < 0 AND -left <= ?").run(next);
      if (this.db.query("DELETE FROM owed WHERE lot > 0 AND lot <= ?").run(next).changes) this.#owedDirty = true;
      this.set({ got: next });
    })();
  }
  /** Unacknowledged files were put back in `LATER`: reopen ops that waited on lots past `got`. */
  rehold(got: number): void {
    this.db.transaction(() => {
      this.db.query("UPDATE op SET left = 1 WHERE left < 0 AND -left > ?").run(got);
      for (const one of this.open()) {
        if (one.end && !one.end.left && one.end.lot > got) this.ended({ ...one.end, left: "size", tools: true });
      }
    })();
  }

  /** The keeper's lot `no` is in its place, but for these paths. They are kept: a command may ask for it again long after. */
  took(no: number, paths: readonly string[]): void {
    this.db.transaction(() => {
      if (paths.length) this.db.query("INSERT OR REPLACE INTO refused VALUES (?, ?)").run(no, JSON.stringify(paths));
      this.set({ us: no });
    })();
  }
  refused(after: number, to = Number.MAX_SAFE_INTEGER): { no: number; refused: string[] }[] {
    const rows = this.db.query("SELECT no, paths FROM refused WHERE no > ? AND no <= ? ORDER BY no").all(after, to) as { no: number; paths: string }[];
    return rows.map(({ no, paths }) => ({ no, refused: JSON.parse(paths) as string[] }));
  }

  /** Builds partial indexes used by cold wakes and command ends once, while idle before sleep. */
  ensureIndexes(): void {
    const have = this.db.query<{ c: number }, []>("SELECT count(*) AS c FROM sqlite_schema WHERE type = 'index' AND name IN ('file_git', 'file_stays', 'file_gone')").get()!.c;
    if (have < 3) this.db.run(LAZY_INDEXES);
  }

  /** Only when the whole disk is written: the next machine may use it, until this one does again. */
  rest(background = false): void {
    this.db.run("PRAGMA synchronous = FULL");
    this.set({ closed: background ? 2 : 1 });
    this.db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  }
  wake(holder: number): void {
    const { closed: rested, holder: current } = this.meta;
    if (!rested && holder === current) return;
    this.set({ holder, closed: 0 });
    if (rested) this.db.run("PRAGMA synchronous = OFF");
  }
  /** `closed` as for `rest`. */
  close(closed = false): void {
    try {
      if (closed) this.rest();
    } finally {
      this.db.close();
    }
  }
}
