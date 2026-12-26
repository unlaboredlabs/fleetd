// `fleetd import`: an export (format.ts) into a fresh hub, all of it or none.
//
// 1. `checkExport` reads the whole file and checks every checksum, the version rule and that this fleetd has every
//    migration its rows are at. It writes nothing.
// 2. `importHub` refuses a hub that has data, then stages: the rows go into a database of their own under the home,
//    migrated exactly as far as the export's hub was, and this fleetd's later migrations run on it there, as they
//    would have on the old hub; the files go into a folder beside it. Each part is checked again as it is read.
// 3. One transaction on the hub's database replaces each carried table with the staged one and moves the files into
//    place. A failure before its commit leaves the hub as it was.
//
// The hub must not be running: it keeps much of this in memory. The caller checks (the CLI: who has the file open).
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { MIGRATIONS } from "../../gen/migrations.ts";
import type { HubExportArea, HubExportFile, HubExportMachine, HubExportRow, HubExportTable, HubExportValue } from "../../shared/contracts.ts";
import { seal } from "../../shared/sealed_box_core.ts";
import { HubDb } from "../store/db.ts";
import { migrate } from "../store/migrations.ts";
import { fileChunks } from "./export.ts";
import { damaged, decodeValue, MANIFEST_PATH, readPartAsync, sha256Hex, TransferError, type Verified, verifyExport } from "./format.ts";
import { itemFromExport, openSecrets, openValue } from "./seal.ts";
import { AREAS, CARRIED, DROPPED, fateOf, LEFT_OUT, MARKS_USE, RETIRED, SEALED, type SealedColumns, SECRET_TABLES, VAULT_ITEMS } from "./tables.ts";
import { bodyBytes, TarError, tarEntries } from "./tar.ts";

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Step 1: the export's header and manifest once every byte of `file` checked out. Throws TransferError. */
export async function checkExport(file: string): Promise<Verified> {
  const checked = await verifyExport(fileChunks(file));
  const known = new Set(MIGRATIONS.map((m) => m.name));
  const unknown = checked.manifest.schema.find((m) => !known.has(m.name));
  if (unknown) {
    throw new TransferError(
      "newer",
      `That export was written by fleetd ${checked.header.fleetd}, which is newer than this one (this fleetd lacks its migration ${unknown.name}). Update fleetd (fleetd update), then import it again.`,
    );
  }
  for (const t of checked.manifest.tables) {
    const fate = fateOf(t.name);
    if (fate && fate.fate !== "carried") throw damaged(`it holds the table ${t.name}, which an export doesn't carry`);
  }
  return checked;
}

/** The export's own key, from the passphrase it was written with; null for another passphrase. */
export const exportKey = (checked: Verified, passphrase: string): Uint8Array | null =>
  checked.header.secrets ? openSecrets(checked.header.secrets, passphrase) : null;

/** What import seals the secrets to: the new hub's own keys, read (or made, as its first start would) by the caller. */
export type TargetKeys = {
  /** The hub's box key's public half. */
  boxPublic: Uint8Array;
  /** The vault's active root key. */
  root: { id: string; key: Uint8Array };
};

export type ImportOptions = {
  file: string;
  home: string;
  checked: Verified;
  /**
   * The export's key (`exportKey`) and the hub's keys, asked for once the hub is known to be fresh. Absent: the
   * secrets are skipped (`--no-secrets`, or an export written without them).
   */
  secrets?: { key: Uint8Array; target: () => Promise<TargetKeys> };
};

export type ImportSummary = {
  tables: number;
  rows: number;
  files: { area: HubExportArea; files: number; bytes: number }[];
  /** The machines to join again; `mac`: the file's agents' Mac, which a join code made for that brings back as it. */
  machines: (HubExportMachine & { mac?: true })[];
  people: { personId: string; name: string; role: string }[];
  secrets: boolean;
  /** What the file held that wasn't loaded, a line each. */
  skipped: string[];
};

const tablesOf = (conn: Database, schema = "main") =>
  new Set(conn.query<{ name: string }, []>(`SELECT name FROM ${schema}.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all().map((t) => t.name));
const columnsOf = (conn: Database, table: string, schema = "main") =>
  conn.query<{ name: string }, []>(`PRAGMA ${schema}.table_info(${quoted(table)})`).all().map((c) => c.name);

function hasFiles(dir: string): boolean {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return false;
  }
  return names.some((name) => {
    const stat = lstatSync(join(dir, name), { throwIfNoEntry: false });
    return stat?.isDirectory() ? hasFiles(join(dir, name)) : stat !== undefined;
  });
}

/** What the hub already holds, as the refusal names it; empty for a fresh hub. */
function holds(conn: Database, home: string): string[] {
  const tables = tablesOf(conn);
  const out: string[] = [];
  for (const [table, what] of Object.entries(MARKS_USE)) {
    if (tables.has(table) && conn.query(`SELECT 1 FROM ${quoted(table)} LIMIT 1`).get()) out.push(what);
  }
  const people = conn.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM people").get()?.n ?? 0;
  if (people > 1) out.push("people");
  for (const area of ["memory", "skills", "prompts"] as const) if (hasFiles(join(home, AREAS[area]))) out.push(`files in ${join(home, AREAS[area])}`);
  return out;
}

/** The decisions' search index, filled again from the decisions (ledger/repo.ts writes it a row at a time). */
function rebuildDecisionsFts(conn: Database, schema: string): void {
  conn.run(`DELETE FROM ${schema}.decisions_fts`);
  conn.run(
    `INSERT INTO ${schema}.decisions_fts (rowid, key, value, why)
     SELECT n, key, COALESCE(json_extract(data, '$.value'), ''), COALESCE(json_extract(data, '$.why'), '') FROM ${schema}.decisions`,
  );
}

/** The chats' search index, emptied and marked to be filled again from every message while the new hub runs. */
function refillChatFind(conn: Database): void {
  conn.run("DELETE FROM chat_find");
  conn.run("DELETE FROM chat_find_built");
  conn.run("INSERT INTO chat_find_built (below) SELECT COALESCE(MAX(n), 0) + 1 FROM chat_messages");
}

type Loader = (row: HubExportRow) => (null | number | string | Uint8Array)[];

const yieldTick = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * A machine as an import takes it, whatever the file says of it: its id and name as an offline machine, with no box
 * key and no flag of its own (the agents' Mac, a runner, a Claude login). It joins again under its id, and its node's
 * hello says the rest.
 */
export function joinsAgain(machineId: unknown, data: string): string {
  let m: Record<string, unknown> | null;
  try {
    m = JSON.parse(data) as Record<string, unknown> | null;
  } catch {
    throw damaged("a row of machines doesn't read as a machine");
  }
  const text = (v: unknown, or: string) => (typeof v === "string" ? v : or);
  const id = text(machineId, "");
  return JSON.stringify({ machineId: id, name: text(m?.name, id), status: "offline", lastSeenAt: text(m?.lastSeenAt, new Date(0).toISOString()), nodeVersion: text(m?.nodeVersion, "") });
}

/** Whether the file's row of a machine says it was the workspace's agents' Mac: the code it joins again with is one made for that. */
function wasMac(data: unknown): boolean {
  try {
    return typeof data === "string" && (JSON.parse(data) as { agentsMac?: unknown } | null)?.agentsMac === true;
  } catch {
    return false;
  }
}

/** The loader of the machines table: each row as `joinsAgain` writes it, the file's agents' Mac noted in `macs`. */
function machineLoader(t: HubExportTable, load: Loader, macs: Set<string>): Loader {
  const [id, data] = [t.columns.indexOf("machine_id"), t.columns.indexOf("data")];
  return (row) => {
    const values = load(row);
    if (wasMac(row.data)) macs.add(String(row.machine_id));
    if (typeof values[data] === "string") values[data] = joinsAgain(values[id], values[data]);
    return values;
  };
}

/** How a row of `t` becomes the values to insert, its secrets sealed to the new hub's keys. */
function loader(t: HubExportTable, key: Uint8Array | undefined, target: TargetKeys | undefined): Loader {
  const spec: SealedColumns | undefined = SEALED[t.name];
  const cols = t.columns;
  const colCount = cols.length;
  const known = new Set(cols);
  const values = new Array<null | number | string | Uint8Array>(colCount);

  if (!spec && t.name !== VAULT_ITEMS) {
    return (row) => {
      for (const column in row) if (!known.has(column)) throw damaged(`a row of ${t.name} has a column its table doesn't: ${column}`);
      for (let i = 0; i < colCount; i++) {
        const v = row[cols[i]!];
        if (v === undefined || v === null) values[i] = null;
        else if (typeof v !== "object") values[i] = v;
        else if ("$bytes" in v) values[i] = decodeValue(v);
        else throw damaged(`a secret of ${t.name} is out of place`);
      }
      return values;
    };
  }

  const jsonByCol = new Map<string, string[][]>();
  for (const j of spec?.json ?? []) jsonByCol.set(j.column, j.paths);
  const base64Cols = new Set(spec?.base64 ?? []);
  const sealedIdx = t.name === VAULT_ITEMS ? cols.indexOf("sealed") : -1;
  const itemIdIdx = t.name === VAULT_ITEMS ? cols.indexOf("item_id") : -1;
  const versionIdx = t.name === VAULT_ITEMS ? cols.indexOf("version") : -1;
  const keyIdIdx = t.name === VAULT_ITEMS ? cols.indexOf("key_id") : -1;

  const opened = (column: string, row: HubExportRow, v: HubExportValue): Uint8Array => {
    if (v === null || typeof v !== "object" || !("$sealed" in v) || !spec || !key || !target) throw damaged(`a secret of ${t.name} is out of place`);
    const plain = openValue(key, { table: t.name, column, row: spec.key.map((k) => row[k] as string | number | null) }, v.$sealed);
    if (!plain) throw damaged(`a secret of ${t.name} doesn't open with the export's key`);
    return seal(target.boxPublic, plain);
  };

  return (row) => {
    for (const column in row) if (!known.has(column)) throw damaged(`a row of ${t.name} has a column its table doesn't: ${column}`);
    for (let i = 0; i < colCount; i++) {
      const column = cols[i]!;
      const v = row[column] ?? null;
      if (v === null || typeof v !== "object") {
        const paths = jsonByCol.get(column);
        if (!paths || typeof v !== "string") {
          values[i] = v;
          continue;
        }
        const doc = JSON.parse(v) as Record<string, unknown>;
        for (const path of paths) {
          let holder: Record<string, unknown> | undefined = doc;
          for (const part of path.slice(0, -1)) holder = holder?.[part] as Record<string, unknown> | undefined;
          const last = path[path.length - 1]!;
          const inner = holder?.[last];
          if (typeof holder !== "object" || holder === null || inner === undefined || inner === null) continue;
          holder[last] = Buffer.from(opened(`${column}:${path.join(".")}`, row, inner as HubExportValue)).toString("base64");
        }
        values[i] = JSON.stringify(doc);
      } else if ("$bytes" in v) {
        values[i] = decodeValue(v);
      } else {
        const boxed = opened(column, row, v);
        values[i] = base64Cols.has(column) ? Buffer.from(boxed).toString("base64") : boxed;
      }
    }
    if (t.name === VAULT_ITEMS) {
      const sealed = values[sealedIdx];
      const moved =
        key && target && sealed instanceof Uint8Array
          ? itemFromExport(key, target.root.key, target.root.id, { itemId: values[itemIdIdx] as string, version: values[versionIdx] as number }, sealed)
          : null;
      if (!moved) throw damaged("a vault item doesn't open with the export's key");
      values[sealedIdx] = moved;
      values[keyIdIdx] = target!.root.id;
    }
    return values;
  };
}

/** Writes an entry's bytes to `path`, checked against the manifest's size and SHA-256 as they go by. */
async function stageFile(path: string, f: HubExportFile, body: AsyncGenerator<Uint8Array>): Promise<void> {
  const hash = new Bun.CryptoHasher("sha256");
  const fd = openSync(path, "wx", 0o600);
  let bytes = 0;
  try {
    for await (const chunk of body) {
      hash.update(chunk);
      for (let at = 0; at < chunk.length; ) at += writeSync(fd, chunk, at);
      bytes += chunk.length;
    }
  } finally {
    closeSync(fd);
  }
  if (bytes !== f.bytes || hash.digest("hex") !== f.sha256) throw damaged(`${f.path} changed since it was checked`);
  // A memory and a skill say they were last written when their file was (memory/index.ts, skills/index.ts).
  const at = f.modifiedAt === undefined ? Number.NaN : Date.parse(f.modifiedAt);
  if (Number.isFinite(at)) utimesSync(path, at / 1000, at / 1000);
}

/**
 * Steps 2 and 3. Throws TransferError: `refused` for a hub that has data, `damaged` for a file that changed since
 * `checkExport` or whose rows the hub's tables refuse. Whatever it throws, the hub is as it was.
 */
export async function importHub(o: ImportOptions): Promise<ImportSummary> {
  const { manifest, manifestSha256 } = o.checked;
  const hub = HubDb.open(o.home);
  let hubClosed = false;
  const stage = join(o.home, `.import-${randomBytes(6).toString("hex")}`);
  try {
    if (hub.drift.some((d) => d.kind === "unknown")) {
      throw new TransferError("newer", "A newer fleetd wrote this workspace's database. Update fleetd (fleetd update), then import again.");
    }
    const held = holds(hub.conn, o.home);
    if (held.length > 0) {
      throw new TransferError(
        "refused",
        `This workspace already has data (${held.join(", ")}). An export loads into a fresh workspace only, before any bot is added or machine with bots joins. Nothing was changed.`,
      );
    }
    const skipped: string[] = [];
    const target = o.secrets ? await o.secrets.target() : undefined;
    const key = o.secrets?.key;
    const secret = (name: string) => SECRET_TABLES.includes(name);
    if (!key && manifest.tables.some((t) => secret(t.name) && t.rows > 0)) skipped.push("the secrets: vault items, the GitHub App's keys and connected accounts");
    if (manifest.secretsLeftOut) skipped.push("the secrets, which the export was written without");

    mkdirSync(join(stage, "files"), { recursive: true, mode: 0o700 });
    const stagePath = join(stage, "stage.sqlite");
    const theirs = new Set(manifest.schema.map((m) => m.name));
    const sameSchema = hub.drift.length === 0 && theirs.size === MIGRATIONS.length && MIGRATIONS.every((m) => theirs.has(m.name));
    // Same schema as the fresh target hub: clone its empty migrated schema instead of replaying every migration.
    if (sameSchema) writeFileSync(stagePath, hub.conn.serialize(), { mode: 0o600 });
    const staged = new Database(stagePath, { create: true, strict: true });
    const loaded = new Map<string, number>();
    // The machines the file says were its workspace's agents' Mac.
    const macs = new Set<string>();
    let copied: { name: string; rows: number }[] = [];
    let people: { personId: string; name: string; role: string }[] = [];
    try {
      staged.run("PRAGMA synchronous = OFF");
      staged.run("PRAGMA journal_mode = MEMORY");
      staged.run("PRAGMA temp_store = MEMORY");
      staged.run("PRAGMA cache_size = -16384");
      staged.run("PRAGMA locking_mode = EXCLUSIVE");
      if (!sameSchema) migrate(staged, MIGRATIONS.filter((m) => theirs.has(m.name)));
      const there = tablesOf(staged);
      for (const table of there) {
        if (table !== "migrations_applied" && table !== "prompt_renames" && !table.startsWith("decisions_fts_") && !/^(chat|doc)_find_(config|content|data|docsize|idx)$/.test(table)) {
          staged.run(`DELETE FROM ${quoted(table)}`);
        }
      }
      staged.run("DELETE FROM sqlite_sequence");

      const tables = new Map<
        string,
        {
          t: HubExportTable;
          insert: ReturnType<Database["query"]>;
          batchInsert?: { size: number; query: ReturnType<Database["query"]>; buf: (null | number | string | Uint8Array)[] };
          load: Loader;
        }
      >();
      const parts = new Map<string, { table: string; rows: number; bytes: number; sha256: string }>();
      const BATCH = 50;
      for (const t of manifest.tables) {
        // A table a later migration drops loads nowhere: its rows are named as left behind below.
        if ((!key && secret(t.name)) || DROPPED[t.name] !== undefined) continue;
        const columns = there.has(t.name) ? new Set(columnsOf(staged, t.name)) : undefined;
        if (!columns || t.columns.some((c) => !columns.has(c))) throw damaged(`its table ${t.name} isn't the workspace's at its migrations`);
        const colList = t.columns.map(quoted).join(", ");
        const rowPh = `(${t.columns.map(() => "?").join(", ")})`;
        const insert = staged.query(`INSERT INTO ${quoted(t.name)} (${colList}) VALUES ${rowPh}`);
        const batchSize = t.columns.length > 0 ? Math.min(BATCH, Math.floor(32_000 / t.columns.length)) : 1;
        const batchInsert =
          batchSize > 1
            ? {
                size: batchSize,
                query: staged.query(`INSERT INTO ${quoted(t.name)} (${colList}) VALUES ${Array(batchSize).fill(rowPh).join(", ")}`),
                buf: new Array<null | number | string | Uint8Array>(batchSize * t.columns.length),
              }
            : undefined;
        const load = loader(t, key, target);
        tables.set(t.name, { t, insert, ...(batchInsert ? { batchInsert } : {}), load: t.name === "machines" ? machineLoader(t, load, macs) : load });
        for (const p of t.parts) parts.set(p.path, { table: t.name, ...p });
      }
      const files = new Map(manifest.files.flatMap((a) => a.files.map((f) => [f.path, f] as const)));

      let sum: string | undefined;
      try {
        for await (const entry of tarEntries(fileChunks(o.file))) {
          const part = parts.get(entry.path);
          const file = files.get(entry.path);
          if (part) {
            const gz = await bodyBytes(entry, part.bytes);
            if (gz.length !== part.bytes || sha256Hex(gz) !== part.sha256) throw damaged(`${entry.path} changed since it was checked`);
            const rows = await readPartAsync(entry.path, gz);
            if (rows.length !== part.rows) throw damaged(`${entry.path} doesn't hold the rows its manifest counts`);
            const { t, insert, batchInsert, load } = tables.get(part.table)!;
            const colCount = t.columns.length;
            try {
              const CHUNK = 1500;
              for (let off = 0; off < rows.length; off += CHUNK) {
                const end = Math.min(off + CHUNK, rows.length);
                staged.transaction(() => {
                  let i = off;
                  if (batchInsert) {
                    const { size, query, buf } = batchInsert;
                    for (; i + size <= end; i += size) {
                      let w = 0;
                      for (let r = 0; r < size; r++) {
                        const vals = load(rows[i + r]!);
                        for (let c = 0; c < colCount; c++) buf[w++] = vals[c]!;
                      }
                      query.run(...buf);
                    }
                  }
                  for (; i < end; i++) insert.run(...load(rows[i]!));
                })();
                if (end < rows.length) await yieldTick();
              }
            } catch (e) {
              if (e instanceof TransferError) throw e;
              throw damaged(`${entry.path} holds a row the workspace's table refuses (${(e as Error).message})`);
            }
            loaded.set(part.table, (loaded.get(part.table) ?? 0) + rows.length);
          } else if (file) await stageFile(join(stage, entry.path), file, entry.body());
          else if (entry.path === MANIFEST_PATH) sum = sha256Hex(await bodyBytes(entry, entry.size));
        }
      } catch (e) {
        if (e instanceof TarError) throw damaged(e.message);
        throw e;
      }
      if (sum !== manifestSha256) throw damaged("it changed since it was checked");
      for (const [name, { t, insert, batchInsert }] of tables) {
        insert.finalize();
        batchInsert?.query.finalize();
        if ((loaded.get(name) ?? 0) !== t.rows) throw damaged(`the rows of ${name} changed since they were checked`);
        if (t.sequence === undefined) continue;
        const set = staged.query("UPDATE sqlite_sequence SET seq = ? WHERE name = ?").run(t.sequence, name);
        if (set.changes === 0) staged.query("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)").run(name, t.sequence);
      }

      // The migrations this fleetd has past the export's, on the rows as the old hub's update would have run them.
      if (!sameSchema) migrate(staged, MIGRATIONS);

      // Carry over the fresh target hub's own local-only rows (paired keys, node keys, vault keys, and skipped secret
      // tables when `--no-secrets`) so swapping `stage.sqlite` into place preserves everything the target hub kept.
      const ours = tablesOf(hub.conn);
      const finalStaged = tablesOf(staged);
      const preserve = [...Object.keys(LEFT_OUT), "prompt_renames", "usage_cursors", "usage_facts", ...(key ? [] : SECRET_TABLES)];
      staged.transaction(() => {
        for (const name of preserve) {
          if (!ours.has(name) || !finalStaged.has(name)) continue;
          staged.run(`DELETE FROM ${quoted(name)}`);
          const any = hub.conn.query(`SELECT 1 FROM ${quoted(name)} LIMIT 1`).get() !== null;
          if (any) {
            const targetCols = new Set(columnsOf(staged, name));
            const cols = columnsOf(hub.conn, name).filter((c) => targetCols.has(c));
            const colList = cols.map(quoted).join(", ");
            const ins = staged.query(`INSERT INTO ${quoted(name)} (${colList}) VALUES (${cols.map(() => "?").join(", ")})`);
            const rows = hub.conn.query<Record<string, null | number | string | Uint8Array>, []>(`SELECT ${colList} FROM ${quoted(name)}`).all();
            for (const r of rows) ins.run(...cols.map((c) => r[c] ?? null));
            const seq = hub.conn.query<{ seq: number }, [string]>("SELECT seq FROM sqlite_sequence WHERE name = ?").get(name)?.seq;
            if (seq !== undefined) {
              const set = staged.query("UPDATE sqlite_sequence SET seq = ? WHERE name = ?").run(seq, name);
              if (set.changes === 0) staged.query("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)").run(name, seq);
            }
          }
        }
        // The devices this hub paired before the import were its self-made owner's: its next start gives them to the
        // owner that came with the export (people/store.ts `ensureOwnerOn`).
        staged.run("UPDATE agent_keys SET person_id = NULL WHERE kind = 'human' AND person_id NOT IN (SELECT person_id FROM people)");
        if (finalStaged.has("decisions_fts")) rebuildDecisionsFts(staged, "main");
        if (finalStaged.has("chat_find")) refillChatFind(staged);
      })();

      copied = [];
      for (const name of CARRIED) {
        if (!ours.has(name) || !finalStaged.has(name) || (!key && secret(name))) continue;
        const rows = sameSchema
          ? (loaded.get(name) ?? 0)
          : (staged.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${quoted(name)}`).get()?.n ?? 0);
        copied.push({ name, rows });
      }
      people = staged
        .query<{ personId: string; name: string; role: string }, []>(
          "SELECT person_id AS personId, name, role FROM people WHERE removed_ms IS NULL ORDER BY created_ms, rowid",
        )
        .all();

      staged.run("PRAGMA locking_mode = NORMAL");
      staged.run("PRAGMA journal_mode = WAL");
      staged.run("PRAGMA synchronous = NORMAL");
    } finally {
      staged.close();
    }
    rmSync(`${stagePath}-wal`, { force: true });
    rmSync(`${stagePath}-shm`, { force: true });

    // Move files into place first (taking them back on failure); then atomically swap the staged DB into `hub.sqlite`.
    const moved: string[] = [];
    try {
      for (const area of manifest.files) {
        for (const f of area.files) {
          const to = join(o.home, AREAS[area.area], ...f.name.split("/"));
          mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
          const fresh = !existsSync(to);
          renameSync(join(stage, f.path), to);
          if (fresh) moved.push(to);
        }
      }
      const hubPath = hub.path ?? join(o.home, "hub.sqlite");
      hub.conn.run("PRAGMA wal_checkpoint(TRUNCATE)");
      hub.close();
      hubClosed = true;
      const backupPath = join(stage, "hub.sqlite.prev");
      try {
        if (existsSync(hubPath)) renameSync(hubPath, backupPath);
        rmSync(`${hubPath}-wal`, { force: true });
        rmSync(`${hubPath}-shm`, { force: true });
        renameSync(stagePath, hubPath);
      } catch (e) {
        if (existsSync(backupPath) && !existsSync(hubPath)) {
          try {
            renameSync(backupPath, hubPath);
          } catch {}
        }
        throw e;
      }
    } catch (e) {
      for (const path of moved) rmSync(path, { force: true });
      throw e;
    }

    for (const t of manifest.tables) {
      if (!copied.some((c) => c.name === t.name) && RETIRED[t.name] === undefined && t.rows > 0 && !(secret(t.name) && !key)) skipped.push(`${plural(t.rows, "row")} of ${t.name}, a table this fleetd no longer has`);
    }
    return {
      tables: copied.length,
      rows: copied.reduce((sum, c) => sum + c.rows, 0),
      files: manifest.files.map((a) => ({ area: a.area, files: a.files.length, bytes: a.files.reduce((sum, f) => sum + f.bytes, 0) })),
      machines: manifest.machines.map((m) => ({ machineId: m.machineId, name: m.name, ...(macs.has(m.machineId) ? { mac: true as const } : {}) })),
      people,
      secrets: key !== undefined,
      skipped,
    };
  } finally {
    rmSync(stage, { recursive: true, force: true });
    if (!hubClosed) hub.close();
  }
}
