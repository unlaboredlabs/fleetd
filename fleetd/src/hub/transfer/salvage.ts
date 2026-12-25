// What a damaged database still gives up, for `fleetd export`. SQLite stops a whole read at the first page it can't
// make out; here each carried table is read past those pages into a clean database of the same schema, which the export
// then reads like any other. What couldn't be read is said table by table: the file carries those lines
// (`incomplete`), so it never passes for a whole one.
import { Database } from "bun:sqlite";
import { closeSync, copyFileSync, existsSync, openSync, readSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { MIGRATIONS } from "../../gen/migrations.ts";
import { unreadable } from "../backup/trouble.ts";
import { migrate, userVersion } from "../store/migrations.ts";
import { TransferError } from "./format.ts";
import { CARRIED, RETIRED, SEALED } from "./tables.ts";

type Raw = Record<string, string | number | bigint | Uint8Array | null>;

/** How many ids in a row are tried one by one past a damaged page, before the steps double. */
const NEAR = 5_000;

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;

/**
 * Opens the database at `path` for reading. SQLite refuses one whose list of tables (sqlite_schema) has a damaged page,
 * whatever its tables hold: then a copy at `copy` is read, that page's entries struck from its list, and the indexes'
 * with them, as one without its table is refused too.
 */
function openPast(path: string, copy: string): Database {
  const open = (file: string) => {
    const conn = new Database(file, { readonly: true });
    try {
      conn.run("PRAGMA busy_timeout = 5000");
      conn.run("PRAGMA cell_size_check = ON");
      conn.run("BEGIN");
      conn.query("SELECT count(*) FROM sqlite_schema").get();
      return conn;
    } catch (error) {
      conn.close();
      throw error;
    }
  };
  try {
    return open(path);
  } catch (error) {
    if (!unreadable(error)) throw error;
  }
  closeSync(openSync(copy, "wx", 0o600));
  copyFileSync(path, copy);
  if (existsSync(`${path}-wal`)) {
    copyFileSync(`${path}-wal`, `${copy}-wal`);
    const conn = new Database(copy);
    try {
      // A checkpoint asked for reads the list of tables first; the one as the last connection closes doesn't.
      conn.run("BEGIN IMMEDIATE");
      conn.run("COMMIT");
    } finally {
      conn.close();
    }
  }
  const fd = openSync(copy, "r+");
  try {
    strikeSchema(fd);
  } finally {
    closeSync(fd);
  }
  return open(copy);
}

/** Leaves only the tables' readable entries in the list of tables of the database file `fd` (SQLite's file format, 1.6). */
function strikeSchema(fd: number): void {
  const head = Buffer.alloc(100);
  readSync(fd, head, 0, 100, 0);
  const size = head.readUInt16BE(16) === 1 ? 65536 : head.readUInt16BE(16);
  if (size < 512 || (size & (size - 1)) !== 0) return;
  const varint = (page: Buffer, at: number): [value: number, next: number] => {
    let value = 0;
    for (let i = 0; i < 9; i++) {
      const byte = page[at + i] ?? 0;
      value = value * 128 + (byte & 127);
      if (byte < 128) return [value, at + i + 1];
    }
    return [value, at + 9];
  };
  /** Whether the entry at `at` is a table's: its record's first value is "table". */
  const isTable = (page: Buffer, at: number) => {
    const record = varint(page, varint(page, at)[1])[1];
    const [headerBytes, types] = varint(page, record);
    return varint(page, types)[0] === 13 + 2 * "table".length && page.toString("latin1", record + headerBytes, record + headerBytes + 5) === "table";
  };
  const seen = new Set<number>();
  /** Strikes page `no` and those under it; whether an entry is left in it. SQLite allows no empty page but the first. */
  const strike = (no: number): boolean => {
    if (seen.has(no)) return false;
    seen.add(no);
    const page = Buffer.alloc(size);
    if (readSync(fd, page, 0, size, (no - 1) * size) !== size) return false;
    // Page 1 starts with the file's header.
    const at = no === 1 ? 100 : 0;
    const inner = page[at] === 5;
    if (!inner && page[at] !== 13) return false;
    const pointers = at + (inner ? 12 : 8);
    const cells = Array.from({ length: Math.min(page.readUInt16BE(at + 3), (size - pointers) >> 1) }, (_, i) => page.readUInt16BE(pointers + 2 * i)).filter((c) => c > pointers && c < size - 4);
    const child = (c: number) => page.readUInt32BE(c);
    const kept = cells.filter((c) => (inner ? strike(child(c)) : isTable(page, c)));
    if (inner && !strike(page.readUInt32BE(at + 8))) {
      const last = kept.pop();
      if (last === undefined) return false;
      page.writeUInt32BE(child(last), at + 8);
    } else if (!inner && kept.length === 0) return false;
    page.writeUInt16BE(kept.length, at + 3);
    kept.forEach((c, i) => page.writeUInt16BE(c, pointers + 2 * i));
    writeSync(fd, page, 0, size, (no - 1) * size);
    return true;
  };
  strike(1);
}

/** Reads `table` past its damaged pages, each row handed to `row`; whether it met any. */
function readPast(conn: Database, table: string, row: (raw: Raw) => void): boolean {
  const name = quoted(table);
  const withoutRowid = conn.query<{ wr: number }, [string]>("SELECT wr FROM pragma_table_list WHERE schema = 'main' AND name = ?").get(table)?.wr === 1;
  if (withoutRowid) {
    // Its key isn't a number to step past a page by: from its start to the first damage, then from its end.
    const info = conn.query<{ name: string; pk: number }, []>(`PRAGMA table_info(${name})`).all();
    const keys = info.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk);
    const all = (way: string) => {
      try {
        for (const raw of conn.query<Raw, []>(`SELECT * FROM ${name} NOT INDEXED ORDER BY ${keys.map((k) => `${quoted(k.name)} ${way}`).join(", ")}`).iterate()) row(raw);
        return true;
      } catch (error) {
        if (!unreadable(error)) throw error;
        return false;
      }
    };
    if (all("ASC")) return false;
    all("DESC");
    return true;
  }

  const sql = `SELECT _rowid_ AS "_rowid_ ", * FROM ${name} NOT INDEXED WHERE _rowid_ >= ? ORDER BY _rowid_`;
  const from = conn.query<Raw, [number]>(sql);
  const first = conn.query<Raw, [number]>(`${sql} LIMIT 1`);
  /** Whether a read from row id `id` on gets anywhere: a row, or the table's end. */
  const reads = (id: number) => {
    try {
      first.get(id);
      return true;
    } catch (error) {
      if (!unreadable(error)) throw error;
      return false;
    }
  };
  /** The next row id past the damage at `id` that a read gets on from. */
  const past = (id: number): number | undefined => {
    for (const end = id + NEAR; id < end; id++) if (reads(id)) return id;
    let bad = id - 1;
    for (let step = NEAR; bad + step < Number.MAX_SAFE_INTEGER; step *= 2) {
      let good = bad + step;
      if (!reads(good)) {
        bad = good;
        continue;
      }
      while (good - bad > 1) {
        const mid = Math.floor((bad + good) / 2);
        if (reads(mid)) good = mid;
        else bad = mid;
      }
      return good;
    }
    return undefined;
  };
  let met = false;
  let at: number | undefined = Number.MIN_SAFE_INTEGER;
  while (at !== undefined) {
    let next: number = Math.max(at, 0);
    try {
      for (const { "_rowid_ ": id, ...raw } of from.iterate(at)) {
        next = Math.max(next, (id as number) + 1);
        row(raw);
      }
      break;
    } catch (error) {
      if (!unreadable(error)) throw error;
      met = true;
    }
    at = past(next);
  }
  return met;
}

/** How many rows `table` has by one of its indexes, when that can be read: what a table's own damage doesn't touch. */
function counted(conn: Database, table: string): number | undefined {
  try {
    return conn.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${quoted(table)}`).get()?.n;
  } catch (error) {
    if (!unreadable(error)) throw error;
    return undefined;
  }
}

/** The migrations the database is at, by its own list or, that unread, by how many it counts to have run. */
function ranIn(conn: Database): Set<string> {
  let ran: string[];
  try {
    ran = conn.query<{ name: string }, []>("SELECT name FROM migrations_applied").all().map((m) => m.name);
  } catch {
    const n = userVersion(conn);
    ran = n > MIGRATIONS.length ? ["a migration"] : MIGRATIONS.slice(0, n).map((m) => m.name);
  }
  const known = new Set(MIGRATIONS.map((m) => m.name));
  const newer = ran.find((name) => !known.has(name));
  if (newer !== undefined) {
    throw new TransferError("newer", `A newer fleetd wrote this workspace's database (${newer} is new to this one). Update fleetd (fleetd update), then export again.`);
  }
  return new Set(ran);
}

/**
 * Copies what can be read of `home`'s damaged database into a clean one at `to`, for the caller to close and remove:
 * its secrets are sealed as in the workspace's own. `lost` says what it couldn't read, a line a table. Throws
 * SQLite's own error when nothing can be read.
 */
export function salvage(home: string, to: string): { conn: Database; lost: string[] } {
  const copy = `${to}.damaged`;
  let from: Database | undefined;
  let clean: Database | undefined;
  try {
    const source = (from = openPast(join(home, "hub.sqlite"), copy));
    const there = new Set(source.query<{ name: string }, []>("SELECT name FROM pragma_table_list WHERE schema = 'main'").all().map((t) => t.name));
    const ran = ranIn(source);
    if (ran.size === 0) throw new TransferError("damaged", "its list of tables can't be read");
    closeSync(openSync(to, "wx", 0o600));
    clean = new Database(to, { strict: true });
    for (const pragma of ["synchronous = OFF", "journal_mode = MEMORY"]) clean.run(`PRAGMA ${pragma}`);
    migrate(clean, MIGRATIONS.filter((m) => ran.has(m.name)));
    const lost: string[] = [];
    for (const table of [...CARRIED, ...Object.keys(RETIRED)]) {
      const columns = clean.query<{ name: string }, []>(`PRAGMA table_info(${quoted(table)})`).all().map((c) => c.name);
      // A table a later migration makes, or one dropped since.
      if (columns.length === 0) continue;
      const json = columns.filter((c) => c === "data" || SEALED[table]?.json?.some((j) => j.column === c));
      const into = clean.query(`INSERT OR IGNORE INTO ${quoted(table)} (${columns.map(quoted).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`);
      let kept = 0;
      let dropped = 0;
      const row = (raw: Raw) => {
        // A row that would stop the import whole is left behind: garbled, or one its table can't hold twice.
        if (json.some((c) => typeof raw[c] === "string" && !isJson(raw[c]))) dropped++;
        else kept += into.run(...columns.map((c) => raw[c] ?? null)).changes;
      };
      const met = clean.transaction(() => {
        clean!.run(`DELETE FROM ${quoted(table)}`);
        return there.has(table) ? readPast(source, table, row) : true;
      })();
      const all = met && there.has(table) ? counted(source, table) : undefined;
      if (all !== undefined && all > kept) lost.push(`${all - kept} of the ${all} rows of ${table}`);
      else if (met && kept === 0) lost.push(`the whole of ${table}`);
      else if (met) lost.push(`some rows of ${table} (${kept} were read)`);
      else if (dropped > 0) lost.push(`${dropped} garbled ${dropped === 1 ? "row" : "rows"} of ${table}`);
    }
    // The numbers its newest rows had, lost ones too, so the workspace it loads into gives none of them out again.
    try {
      const top = clean.query("UPDATE sqlite_sequence SET seq = max(seq, ?) WHERE name = ?");
      for (const { name, seq } of source.query<{ name: string; seq: number }, []>("SELECT name, seq FROM sqlite_sequence").all()) top.run(seq, name);
    } catch (error) {
      if (!unreadable(error)) throw error;
    }
    if (lost.length === 0) lost.push("nothing known: every row found was read, but a damaged database can hide others");
    const conn = clean;
    clean = undefined;
    return { conn, lost };
  } finally {
    clean?.close();
    from?.close();
    for (const file of [copy, `${copy}-wal`, `${copy}-shm`]) rmSync(file, { force: true });
  }
}

function isJson(value: unknown): boolean {
  try {
    JSON.parse(value as string);
    return true;
  } catch {
    return false;
  }
}
