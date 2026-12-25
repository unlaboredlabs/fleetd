// `fleetd export`: a hub's data as one file (format.ts), read beside a running hub. The rows come from one read
// transaction on a read-only connection, so they are the database as it was at one moment while the hub writes on
// (WAL); the files are copied after it, the ones those rows name. Nothing is held whole: rows go out in parts as they
// are read, files in the chunks they are read in.
import type { Database } from "bun:sqlite";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { MIGRATIONS } from "../../gen/migrations.ts";
import type {
  HubExportArea,
  HubExportFile,
  HubExportHeader,
  HubExportMachine,
  HubExportManifest,
  HubExportRow,
  HubExportTable,
  HubExportTablePart,
} from "../../shared/contracts.ts";
import { openSealed, secretFromPem } from "../../shared/sealed_box_core.ts";
import { HubDb } from "../store/db.ts";
import {
  encodeValue,
  filePartPath,
  FORMAT,
  FORMAT_VERSION,
  HEADER_PATH,
  jsonBytes,
  MANIFEST_PATH,
  MANIFEST_SUM_PATH,
  PartWriter,
  sha256Hex,
  tablePartPath,
  TransferError,
} from "./format.ts";
import { EXPORT_KEY_ID, itemToExport, newSecrets, sealValue } from "./seal.ts";
import { AREAS, CARRIED, fateOf, machineRow, MOVE_HISTORY, RETIRED, ROWS_LEFT_OUT, SEALED, type SealedColumns, SECRET_TABLES, VAULT_ITEMS } from "./tables.ts";
import { TarError, TarWriter } from "./tar.ts";

/** The hub's box key as its home keeps it; undefined when the home has none. Never made here. */
export function boxKeyAt(home: string): Uint8Array | undefined {
  const path = join(home, "node-box-key.pem");
  return existsSync(path) ? (secretFromPem(readFileSync(path, "utf8")) ?? undefined) : undefined;
}

export type ExportSecrets = {
  /** What the person typed: the export's key is wrapped under it. */
  passphrase: string;
  /** The hub's box key (`boxKeyAt`). */
  box: Uint8Array | undefined;
  /** The vault's root key of that id, from its unlocked key set. */
  root: (keyId: string) => Uint8Array | undefined;
  /** scrypt's cost, for tests. */
  kdfN?: number;
};

export type ExportOptions = {
  home: string;
  /** Takes the file's bytes in order. A chunk is its to read until the promise it returns resolves, not after. */
  write: (chunk: Uint8Array) => void | Promise<void>;
  /** The fleetd version writing it. */
  fleetd: string;
  now: () => number;
  /** Absent: the export leaves the secrets out (`--no-secrets`). */
  secrets?: ExportSecrets;
  /**
   * False: the screen recordings' files stay behind (their sessions' rows still go), counted in the summary's
   * `recordingsLeft`. Move to the cloud sends them on their own once the import is done; a backup keeps them.
   */
  recordings?: boolean;
  /** Told as the export goes: tables written of all, then the files' bytes copied of all. */
  progress?: (p: ExportProgress) => void;
  /**
   * One of a move's two files (MOVE_HISTORY), split at `cutMs` for the `tables` the cloud takes in a history: "core",
   * every table but those rows from before the cut, and the files but the attachments' from before it; "history",
   * those rows and those attachments, every other table listed with no rows. Absent: the whole workspace.
   */
  part?: { kind: "core" | "history"; cutMs: number; tables: readonly string[] };
  /**
   * A read transaction on the hub's database that the caller began and ends: the export reads in it and leaves it
   * open, so a move's two files are cut from one state of the workspace and each split row is in exactly one of them
   * (a rule that reads other rows, an order's state, may say otherwise a moment later). Absent: a transaction of its own.
   */
  snapshot?: Database;
  /** What a damaged database didn't give up (salvage.ts), a line each: the file says it is incomplete, and lacks these. */
  lost?: string[];
};

/** How far an export is: `rows`, tables written of all; `files`, bytes of the files copied of all. */
export type ExportProgress = { step: "rows" | "files"; done: number; total: number };

export type ExportSummary = {
  tables: number;
  rows: number;
  files: { area: HubExportArea; files: number; bytes: number }[];
  machines: HubExportMachine[];
  secrets: boolean;
  /** What didn't make it into the file, a line each. */
  skipped: string[];
  /** With `recordings: false`: the recordings' files left behind, and their bytes. */
  recordingsLeft?: { files: number; bytes: number };
};

type Sealing = { key: Uint8Array; box: Uint8Array | undefined; root: (keyId: string) => Uint8Array | undefined };
type Raw = Record<string, unknown>;

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** A row of a table with sealed values as the file carries it; undefined when one of them doesn't open. */
function sealedRow(table: string, spec: SealedColumns, raw: Raw, s: Sealing): HubExportRow | undefined {
  const at = (column: string) => ({ table, column, row: spec.key.map((k) => raw[k] as string | number | null) });
  const reseal = (column: string, boxed: Uint8Array) => {
    const plain = s.box ? openSealed(s.box, boxed) : null;
    return plain ? sealValue(s.key, at(column), plain) : undefined;
  };
  const row: HubExportRow = {};
  for (const [column, value] of Object.entries(raw)) row[column] = encodeValue(value);
  for (const column of [...(spec.blob ?? []), ...(spec.base64 ?? [])]) {
    const value = raw[column];
    if (value === null || value === undefined) continue;
    const boxed = typeof value === "string" ? new Uint8Array(Buffer.from(value, "base64")) : (value as Uint8Array);
    const sealed = reseal(column, boxed);
    if (sealed === undefined) return undefined;
    row[column] = { $sealed: sealed };
  }
  for (const { column, paths } of spec.json ?? []) {
    if (typeof raw[column] !== "string") continue;
    const doc = JSON.parse(raw[column]) as Record<string, unknown>;
    for (const path of paths) {
      let holder: Record<string, unknown> | undefined = doc;
      for (const part of path.slice(0, -1)) holder = holder?.[part] as Record<string, unknown> | undefined;
      const last = path[path.length - 1]!;
      const value = holder?.[last];
      if (typeof holder !== "object" || holder === null || typeof value !== "string") continue;
      const sealed = reseal(`${column}:${path.join(".")}`, new Uint8Array(Buffer.from(value, "base64")));
      if (sealed === undefined) return undefined;
      holder[last] = { $sealed: sealed };
    }
    row[column] = JSON.stringify(doc);
  }
  return row;
}

/** A row as the file carries it; undefined for one whose secret doesn't open with this hub's keys. */
function carry(table: string, raw: Raw, s: Sealing | undefined): HubExportRow | undefined {
  if (table === "machines") return { ...raw, data: machineRow(raw.data as string) } as HubExportRow;
  const spec = SEALED[table];
  if (spec && s) return sealedRow(table, spec, raw, s);
  const row: HubExportRow = {};
  for (const [column, value] of Object.entries(raw)) row[column] = encodeValue(value);
  if (table === VAULT_ITEMS && s) {
    const root = s.root(raw.key_id as string);
    const sealed = root && itemToExport(root, s.key, { itemId: raw.item_id as string, version: raw.version as number }, raw.sealed as Uint8Array);
    if (!sealed) return undefined;
    row.sealed = encodeValue(sealed);
    row.key_id = EXPORT_KEY_ID;
  }
  return row;
}

/** Fast serializer for plain tables when every value in `raw` is already a JSON-ready SQLite primitive. */
function fastPlainLine(raw: Raw): string | undefined {
  for (const k in raw) {
    const v = raw[k];
    if (v !== null && typeof v !== "string" && typeof v !== "number") return undefined;
  }
  return JSON.stringify(raw);
}

const yieldTick = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Which of a table's rows go in `part`: an SQL condition and its values; undefined for all of them. */
function partRows(name: string, part: ExportOptions["part"]): { where: string; values: (string | number)[] } | undefined {
  if (part === undefined) return undefined;
  const split = part.tables.includes(name) ? MOVE_HISTORY[name] : undefined;
  if (split === undefined) return part.kind === "core" ? undefined : { where: "0", values: [] };
  const values = Array.from(split.recent.match(/\?/g) ?? [], () => part.cutMs);
  // In SQL WHERE, a NULL predicate already excludes the row (same as coalesce(..., 0)); keeping `core` unwrapped lets
  // SQLite use indexes on split tables, while `history` wraps in coalesce so NULL rows always go into history.
  return { where: part.kind === "core" ? `(${split.recent})` : `NOT coalesce((${split.recent}), 0)`, values };
}

type TableInfoCol = { name: string; type: string; pk: number };

/**
 * The highest key a table's rows have, all of them, when it is one INTEGER column: a core without the older rows still
 * gives the cloud's counter the whole table's, so nothing it numbers meets a row its history brings.
 */
function topKey(conn: Database, name: string, info: TableInfoCol[]): number | undefined {
  const keys = info.filter((c) => c.pk > 0);
  if (keys.length !== 1 || keys[0]?.type.toUpperCase() !== "INTEGER") return undefined;
  return conn.query<{ n: number | null }, []>(`SELECT max(${quoted(keys[0].name)}) AS n FROM ${quoted(name)}`).get()?.n ?? undefined;
}

async function writeTable(conn: Database, tar: TarWriter, name: string, s: Sealing | undefined, skipped: string[], part?: ExportOptions["part"]): Promise<HubExportTable> {
  const info = conn.query<TableInfoCol, []>(`PRAGMA table_info(${quoted(name)})`).all();
  const columns = info.map((c) => c.name);
  const only = partRows(name, part);
  if (only?.where === "0") {
    const counted = conn.query<{ seq: number }, [string]>("SELECT seq FROM sqlite_sequence WHERE name = ?").get(name)?.seq;
    return { name, columns, rows: 0, parts: [], ...(counted === undefined ? {} : { sequence: counted }) };
  }
  const writer = new PartWriter();
  const parts: HubExportTablePart[] = [];
  let rows = 0;
  let unopened = 0;
  const put = async (finished: { gz: Uint8Array; rows: number } | undefined) => {
    if (!finished) return;
    const path = tablePartPath(name, parts.length + 1);
    parts.push({ path, rows: finished.rows, ...(await tar.entry(path, finished.gz.length, finished.gz)) });
  };
  const left = ROWS_LEFT_OUT[name];
  const where = [...(left ? [`NOT (${left.where})`] : []), ...(only ? [only.where] : [])];
  const plainTable = name !== "machines" && SEALED[name] === undefined && !(name === VAULT_ITEMS && s);
  let lastYield = performance.now();
  let sinceYield = 0;
  for (const raw of conn.query<Raw, (string | number)[]>(`SELECT * FROM ${quoted(name)}${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""}`).iterate(...(only?.values ?? []))) {
    let line: string | undefined;
    if (plainTable) line = fastPlainLine(raw);
    if (line === undefined) {
      const row = carry(name, raw, s);
      if (!row) {
        unopened++;
        continue;
      }
      line = JSON.stringify(row);
    }
    rows++;
    const finished = writer.addLine(line);
    if (finished) {
      await put(finished);
      await yieldTick();
      sinceYield = 0;
      lastYield = performance.now();
    } else if (++sinceYield >= 1000) {
      sinceYield = 0;
      const now = performance.now();
      if (now - lastYield >= 5) {
        await yieldTick();
        lastYield = performance.now();
      }
    }
  }
  await put(writer.end());
  if (unopened > 0) skipped.push(`${plural(unopened, "row")} of ${name}: this workspace's keys don't open ${unopened === 1 ? "its secret" : "their secrets"}`);
  const counted = conn.query<{ seq: number }, [string]>("SELECT seq FROM sqlite_sequence WHERE name = ?").get(name)?.seq;
  const top = only !== undefined && part?.kind === "core" ? topKey(conn, name, info) : undefined;
  const sequence = top === undefined ? counted : Math.max(counted ?? 0, top);
  return { name, columns, rows, parts, ...(sequence === undefined ? {} : { sequence }) };
}

/** Every plain file under `dir`, as paths from it with `/` between their parts, in order; links and temporary files left. */
function* walk(dir: string, under = ""): Generator<string> {
  let names: string[];
  try {
    names = readdirSync(join(dir, under)).sort();
  } catch {
    return;
  }
  for (const name of names) {
    const rel = under ? `${under}/${name}` : name;
    const stat = lstatSync(join(dir, rel), { throwIfNoEntry: false });
    if (stat?.isDirectory()) yield* walk(dir, rel);
    else if (stat?.isFile() && !name.endsWith(".tmp") && !name.endsWith(".part")) yield rel;
  }
}

/**
 * A file's bytes, a buffer's worth at a time. Every chunk is `buffer` itself, good until the next one is asked for:
 * what reads them holds one buffer however large the file is.
 */
export async function* fileChunks(path: string, buffer = new Uint8Array(1024 * 1024)): AsyncGenerator<Uint8Array> {
  const file = await open(path, "r");
  try {
    for (;;) {
      const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) return;
      yield buffer.subarray(0, bytesRead);
    }
  } finally {
    await file.close();
  }
}

/**
 * Writes the export of the hub at `o.home` to `o.write`. Throws TransferError for a hub this fleetd can't export
 * (its database is a newer fleetd's), and whatever the sink throws.
 */
export async function exportHub(o: ExportOptions): Promise<ExportSummary> {
  const db = o.snapshot ? undefined : HubDb.openReadonly(o.home);
  const conn = o.snapshot ?? (db as HubDb).conn;
  const tar = new TarWriter(o.write);
  const skipped: string[] = [];
  const createdAt = new Date(o.now()).toISOString();
  const made = o.secrets ? newSecrets(o.secrets.passphrase, o.secrets.kdfN) : undefined;
  const sealing: Sealing | undefined = made && o.secrets ? { key: made.key, box: o.secrets.box, root: o.secrets.root } : undefined;
  const header: HubExportHeader = { createdAt, fleetd: o.fleetd, format: FORMAT, ...(made ? { secrets: made.secrets } : {}), version: FORMAT_VERSION };
  const tables: HubExportTable[] = [];
  let manifest: Omit<HubExportManifest, "files">;
  let attachments: string[];
  let recordings: string[];
  if (!o.snapshot) conn.run("BEGIN");
  try {
    const present = new Set(
      conn.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((t) => t.name),
    );
    const ran = new Map(conn.query<{ name: string; sha256: string }, []>("SELECT name, sha256 FROM migrations_applied").all().map((m) => [m.name, m.sha256]));
    const known = new Set(MIGRATIONS.map((m) => m.name));
    const newer = [...present].filter((t) => !fateOf(t)).concat([...ran.keys()].filter((m) => !known.has(m)));
    if (newer.length > 0) {
      throw new TransferError("newer", `A newer fleetd wrote this workspace's database (${newer[0]} is new to this one). Update fleetd (fleetd update), then export again.`);
    }
    const headerBytes = jsonBytes(header);
    const headerPart = { path: HEADER_PATH, ...(await tar.entry(HEADER_PATH, headerBytes.length, headerBytes)) };
    const names = [...CARRIED, ...Object.keys(RETIRED)].filter((name) => present.has(name) && (sealing || !SECRET_TABLES.includes(name)));
    o.progress?.({ step: "rows", done: 0, total: names.length });
    for (const name of names) {
      tables.push(await writeTable(conn, tar, name, sealing, skipped, o.part));
      o.progress?.({ step: "rows", done: tables.length, total: names.length });
    }
    const machines = conn
      .query<{ data: string }, []>("SELECT data FROM machines ORDER BY machine_id")
      .all()
      .map((m) => JSON.parse(m.data) as HubExportMachine)
      .map((m) => ({ machineId: m.machineId, name: m.name }));
    // A move's core carries the attachments' files from the cut on (a file named again since is a recent one), its
    // history the older ones.
    const named = o.part === undefined ? "" : o.part.kind === "core" ? " HAVING max(created_ms) >= ?" : " HAVING max(created_ms) < ?";
    attachments = conn
      .query<{ sha256: string }, number[]>(`SELECT sha256 FROM attachments GROUP BY sha256${named} ORDER BY sha256`)
      .all(...(o.part ? [o.part.cutMs] : []))
      .map((a) => a.sha256);
    recordings = conn.query<{ session_id: string }, []>("SELECT session_id FROM browser_sessions WHERE state = 'recorded' ORDER BY session_id").all().map((r) => r.session_id);
    manifest = {
      createdAt,
      fleetd: o.fleetd,
      format: FORMAT,
      header: headerPart,
      ...(o.lost ? { incomplete: o.lost } : {}),
      machines,
      ...(o.part ? { part: o.part.kind } : {}),
      // In the order fleetd runs them.
      schema: MIGRATIONS.filter((m) => ran.has(m.name)).map((m) => ({ name: m.name, sha256: ran.get(m.name)! })),
      ...(sealing ? {} : { secretsLeftOut: true }),
      tables,
      version: FORMAT_VERSION,
    };
  } finally {
    made?.key.fill(0);
    if (db) {
      try {
        conn.run("COMMIT");
      } catch {}
      db.close();
    }
  }

  // The files are listed and sized first, so their progress has a total from the start.
  type Listed = { rel: string; path: string; size: number; mtimeMs: number };
  const list = (name: HubExportArea, names: Iterable<string>): { name: HubExportArea; files: Listed[]; missing: number } => {
    const dir = join(o.home, AREAS[name]);
    const files: Listed[] = [];
    let missing = 0;
    for (const rel of names) {
      const stat = lstatSync(join(dir, rel), { throwIfNoEntry: false });
      if (stat?.isFile()) files.push({ rel, path: join(dir, rel), size: stat.size, mtimeMs: stat.mtimeMs });
      else missing++;
    }
    return { name, files, missing };
  };
  const recordingFiles = recordings.flatMap((id) => [...walk(join(o.home, AREAS.recordings, id))].map((f) => `${id}/${f}`));
  const keepRecordings = o.recordings !== false && o.part?.kind !== "history";
  const left = keepRecordings || o.part?.kind === "history" ? undefined : list("recordings", recordingFiles);
  // A move's history holds the older attachments alone: the rest went with its core.
  const others = o.part?.kind !== "history";
  const none = (name: HubExportArea) => ({ name, files: [], missing: 0 });
  const areas = [
    list("attachments", attachments),
    keepRecordings ? list("recordings", recordingFiles) : none("recordings"),
    others ? list("memory", walk(join(o.home, AREAS.memory))) : none("memory"),
    others ? list("skills", walk(join(o.home, AREAS.skills))) : none("skills"),
    others ? list("prompts", walk(join(o.home, AREAS.prompts))) : none("prompts"),
  ];
  const total = areas.reduce((sum, a) => sum + a.files.reduce((s2, f) => s2 + f.size, 0), 0);
  let copied = 0;
  o.progress?.({ step: "files", done: 0, total });

  let n = 0;
  const buffer = new Uint8Array(1024 * 1024);
  const files: HubExportManifest["files"] = [];
  for (const a of areas) {
    const out: HubExportFile[] = [];
    for (const f of a.files) {
      const path = filePartPath(++n);
      try {
        out.push({ name: f.rel, path, modifiedAt: new Date(Math.floor(f.mtimeMs)).toISOString(), ...(await tar.entry(path, f.size, fileChunks(f.path, buffer))) });
      } catch (e) {
        if (e instanceof TarError) throw new TransferError("refused", `${join(AREAS[a.name], f.rel)} changed while it was read. Export again.`);
        throw e;
      }
      copied += f.size;
      o.progress?.({ step: "files", done: copied, total });
    }
    if (a.missing > 0) skipped.push(`${plural(a.missing, "file")} of the ${a.name} that the workspace's home no longer has`);
    files.push({ area: a.name, files: out });
  }

  const manifestBytes = jsonBytes({ ...manifest, files } satisfies HubExportManifest);
  await tar.entry(MANIFEST_PATH, manifestBytes.length, manifestBytes);
  const sum = Buffer.from(`${sha256Hex(manifestBytes)}\n`);
  await tar.entry(MANIFEST_SUM_PATH, sum.length, sum);
  await tar.end();
  return {
    tables: tables.length,
    rows: tables.reduce((sum, t) => sum + t.rows, 0),
    files: files.map((f) => ({ area: f.area, files: f.files.length, bytes: f.files.reduce((sum, x) => sum + x.bytes, 0) })),
    machines: manifest.machines,
    secrets: sealing !== undefined,
    skipped,
    ...(left === undefined ? {} : { recordingsLeft: { files: left.files.length, bytes: left.files.reduce((sum, f) => sum + f.size, 0) } }),
  };
}
