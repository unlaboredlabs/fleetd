// A hub's export (`fleetd export`, fleetd/hub/transfer/format) into a team with no data, closed until all of it is in.
//
// The file comes up in pieces, each an object of the team (`transfer/<run>/<n>`, ./http.ts), read from the store once,
// several slices at a time, into a copy on the instance's throwaway disk:
// 1. `checkUpload` checks every checksum, the version rule and the manifest as the copy is written, changing nothing,
//    as the package's `verifyExport` does but within this service's bounds; the migrations its rows are at must all be
//    ones this service knows.
// 2. Staged from the copy: the team must still take a move (no data, or a stopped move's part of itself); the rows are
//    staged in a SQLite file of the run's own, migrated exactly as far as the export's hub was, and this service's
//    later migrations run on them there, as the hub's import does; the attachments and the recordings go into the
//    team's store as they are read (`objects(…).put`, a recording in its pieces through src/browser/store.ts), so its
//    stored bytes and its limit count them. Only a part of a table with secrets opens a transaction, to seal them.
// 3. Loaded: the team is closed to all but the move (./moving.ts), then one transaction sets its event followers
//    past the file's events, empties and fills every carried table from the stage, copies the people, places the
//    memory, skill and prompt files, ends the run and opens the team. All of it or none: a failure part way leaves
//    the team as it was, and the run fails or is taken up again from the file's start on any instance (./work.ts).
//    A failure before step 3 changes nothing and deletes the objects it put.
//
// Secrets: each value the hub sealed to its box key is opened with the export's key and sealed under the team's key
// (src/vault/team_keys.ts `seal`); a vault item's data key is wrapped again by the team's vault key, its ciphertext
// untouched. Without the passphrase they are skipped. Machines come as offline placeholders, and each joins again
// under its id with a join line that names it. People come as the file has them: the owner who imports is the
// file's first owner from then on (their sign-in and devices move to that person).
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { mkdtempSync, rmSync, statfsSync, statSync } from "node:fs";
import { open as openFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ATTACHMENT_MAX_BYTES, type HubExportArea, type HubExportHeader, type HubExportFile, type HubExportMachine, type HubExportRow, type HubExportTable, type HubExportValue } from "fleetd/contracts";
import { MIGRATIONS } from "fleetd/gen/migrations";
import {
  checkManifest,
  damaged,
  decodeValue,
  HEADER_PATH,
  MANIFEST_MAX as HUB_MANIFEST_MAX,
  MANIFEST_PATH,
  MANIFEST_SUM_PATH,
  readHeader,
  readManifest,
  readPart,
  PART_BYTES,
  sha256Hex,
  TransferError,
  type Verified,
} from "fleetd/hub/transfer/format";
import { itemFromExport, openValue } from "fleetd/hub/transfer/seal";
import { importLines as githubLines, NOT_CARRIED as GITHUB_NOT_CARRIED } from "../github/transfer.ts";
import { CARRIED, DROPPED, fateOf, MARKS_USE, RETIRED, SEALED, type SealedColumns, SECRET_TABLES, VAULT_ITEMS } from "fleetd/hub/transfer/tables";
import { bodyBytes, TarError, tarEntries } from "fleetd/hub/transfer/tar";
import { isSessionId } from "fleetd/hub/browser/check";
import { PEOPLE_DIR, projectDirName, SHARED_TOPICS_DIR, USER_FILE } from "fleetd/hub/memory/target";
import { isSkillName, SKILL_FILE } from "fleetd/hub/skills/frontmatter";
import { INSTALL_FILE } from "fleetd/hub/skills/kept";
import { RECORDING_FILES, RECORDING_PART_BYTES, type RecordingFileName } from "fleetd/shared/screens_wire";
import { limitRefusal, perInstance, type Service, type Tx } from "../area.ts";
import { DiskFull } from "../artifacts/disk_store.ts";
import { migrateInstructionsToMemory } from "../artifacts/memory.ts";
import { type ObjectPath, objects, type Objects, type Put, putThen, type Streamed } from "../artifacts/objects.ts";
import { loops } from "../browser/jobs.ts";
import { pieceOf } from "../browser/store.ts";
import { refill } from "../chat/find.ts";
import { startJobs } from "../mcp_servers/jobs.ts";
import { lockWriter as lockMetricsWriter } from "../status/metrics/store.ts";
import { changedHours, lockWriter as lockTimeWriter } from "../status/time/store.ts";
import { scheduleBotHours } from "../status/time/upkeep.ts";
import { accountMoved, strayAccounts } from "../plugs/frame.ts";
import { diskBytes } from "../plugs/transfer.ts";
import { serviceLabel } from "../plugs/words.ts";
import { dropMissingRuns, lockUsage, scheduleUsageBackfill } from "../status/usage/fold.ts";
import { restore as restoreBreakers } from "../tasks/breaker.ts";
import { seal, type TeamKey, vaultKey } from "../vault/team_keys.ts";
import { SLICE_BYTES } from "./export.ts";
import { close, isMovedInto, open, stop, told } from "./moving.ts";
import { endRun, Problem, type Progress, type Reason } from "./runs.ts";
import { type CloudTable, cloudTables, migrateStage, parsePrompt, projectKey, quoted, tablesOf } from "./shape.ts";
import { SUPPORT_EMAIL } from "../support.ts";

// This service's own bounds on a file, each far past what `fleetd export` writes for any hub.
/**
 * A part of rows, packed and unpacked, and its rows. `fleetd export` closes one once its rows' JSON passes PART_BYTES
 * (8 Mi) JS string units, not bytes: in UTF-8 a unit is up to 3 bytes (kana, kanji, hangul), so a part of a hub
 * written in Japanese unpacks to about 24 MiB, plus the row that passed the line (an artifact's content is at most
 * 2,000,000 units, 6 MiB more). Every row is a JSON object of at least `{}` and its line's end, so a part holds no
 * more rows than its units over 3. A part is parsed in one go, so this is also how long one parse holds the instance.
 */
const PART_MAX = 3 * PART_BYTES + 8 * 1024 * 1024;
const PART_ROWS_MAX = Math.ceil(PART_BYTES / 3) + 1;
/** All the rows of a file, packed and counted. */
export const ROWS_PACKED_MAX = 1024 * 1024 * 1024;
const ROWS_MAX = 20_000_000;
/**
 * All the rows of a file unpacked: what the stage on the instance's disk and the team's tables take. A fixed figure,
 * not the team's storage limit, which counts its objects and not its rows: 4 GiB, leaving generous headroom for large
 * hubs. The manifest gives no part's unpacked size, so the bound holds three
 * ways: before anything, the parts a file has (every part but a table's last unpacks to at least PART_BYTES); before
 * staging, the instance's free disk; and while staging, the bytes unpacked, counted as they are.
 */
export const ROWS_UNPACKED_MAX = 4 * 1024 * 1024 * 1024;
/** What the stage takes on disk past its rows' bytes (pages, indexes), and the room kept free beside it. */
const STAGE_OVERHEAD = 2;
const DISK_MARGIN = 256 * 1024 * 1024;

/** This instance's bounds on an import, and how it reads its free disk: a test sets lower ones. */
export const importBounds = perInstance(() => ({
  unpackedMax: ROWS_UNPACKED_MAX,
  freeDisk: (dir: string): number => {
    const fs = statfsSync(dir);
    return Number(fs.bavail) * Number(fs.bsize);
  },
  /** Told after each batch of a table's rows lands: a test stops an import there. */
  landed: (_table: string): void | Promise<void> => {},
  /** The most of a part's rows staged before the instance's other work runs again. */
  stageRows: STAGE_ROWS,
  /** Told after each slice of a part's rows is staged, with how many: a test counts them. */
  staged: (_table: string, _rows: number): void => {},
  /** The most rows of a table one of a history's transactions loads. */
  historyRows: HISTORY_BATCH_ROWS,
  /** Waits after each of a history's transactions and each part it stages, told how long it took: a test counts them. */
  rest: (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)),
  /** The most rows of a table one of an Undo's later transactions takes out (`emptyUndone`). */
  undoRows: UNDO_BATCH_ROWS,
  /** The most of a history's spans one transaction gives the team's own label (`relabel`). */
  relabelRows: RELABEL_ROWS,
}));
/** The most a file read whole is (an attachment, a memory, skill or prompt file): the hub's cap on an attachment. */
const FILE_MAX = ATTACHMENT_MAX_BYTES;
/** Memory, skill and prompt files held in memory together on the shared service. */
const SMALL_MAX = 64 * 1024 * 1024;
/** The header and the manifest, each read whole. */
const HEADER_MAX = 1024 * 1024;
const MANIFEST_MAX = 64 * 1024 * 1024;

/** The most of a part's rows staged before the instance's other work runs again. */
const STAGE_ROWS = 500;
/** Lets the instance's other work run between two pieces of a long one. */
const breathe = () => new Promise<void>((resolve) => setImmediate(resolve));

/** The most of a staged table's rows sent to Postgres in one statement, by their JSON's length. */
const BATCH_CHARS = 8 * 1024 * 1024;
const BATCH_ROWS = 10_000;
/**
 * A history's batches, smaller: it loads in the background beside every team's work, where large batches would hold
 * transactions for seconds and stall other teams. Each of its transactions takes a fifth of a move's, and it rests as
 * long as each took before the next, so it never keeps a connection busy more than half the time.
 */
const HISTORY_BATCH_ROWS = 2_000;
const HISTORY_BATCH_CHARS = 2 * 1024 * 1024;
/** The history's rows an Undo takes out after it answers, in transactions as short as a history's (`emptyUndone`). */
const UNDO_BATCH_ROWS = 5_000;
const ATTACHMENT = /^[0-9a-f]{64}$/;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export type ImportSummary = {
  tables: number;
  rows: number;
  files: { area: HubExportArea; files: number; bytes: number }[];
  /** The machines to join again, each with a join line that names it; `mac`: the file's agents' Mac, which its join line brings back as that. */
  machines: (HubExportMachine & { mac?: true })[];
  people: { personId: string; name: string; role: string }[];
  secrets: boolean;
  skipped: string[];
};

/** A TransferError as the hub's error JSON: the person's line, and what to do. */
export function problemOf(error: TransferError): Problem {
  const fix: Record<TransferError["reason"], [number, string, Reason | undefined]> = {
    not_an_export: [400, "Upload the .tar file that fleetd export wrote.", "not_an_export"],
    newer: [400, `Export the workspace again once ${serviceLabel()} runs that fleetd, or export it with an older fleetd.`, "newer"],
    damaged: [400, "Export the workspace again and upload the new file.", "damaged"],
    passphrase: [403, "Start the import again with the passphrase typed at fleetd export, or without one to skip the secrets.", "passphrase"],
    refused: [409, "Import into a new workspace: sign in and make one, then import there.", undefined],
  };
  const [status, line, reason] = fix[error.reason];
  return new Problem(status, error.reason === "refused" ? "conflict" : "invalid", error.message, line, reason);
}

/** How many slices of an upload are read from the store at once, ahead of the one the reader is at. */
const READS_AHEAD = 8;

/**
 * How many attachments go to the store at once, and how many of their bytes, so uploads pipeline instead of waiting on
 * each reservation, write, and commit sequentially.
 */
const WRITES_AT_ONCE = 16;
const WRITE_BYTES_AT_ONCE = 64 * 1024 * 1024;

/**
 * `write` called as the file is read, without waiting on each: at most WRITES_AT_ONCE and WRITE_BYTES_AT_ONCE going at
 * once. `add` throws the first write's failure once it is known, `settled` waits for every write and throws it too.
 */
export function writesAtOnce(write: (puts: Put[]) => Promise<void>, max = WRITES_AT_ONCE, maxBytes = WRITE_BYTES_AT_ONCE) {
  const going = new Map<Promise<void>, number>();
  let bytes = 0;
  let failure: { error: unknown } | undefined;
  const check = () => {
    if (failure) throw failure.error;
  };
  const settled = async () => {
    await Promise.all(going.keys());
    check();
  };
  return {
    async add(puts: Put[], size: number): Promise<void> {
      check();
      const w: Promise<void> = write(puts).then(
        () => undefined,
        (error: unknown) => void (failure ??= { error }),
      );
      going.set(w, size);
      bytes += size;
      void w.finally(() => {
        bytes -= going.get(w) ?? 0;
        going.delete(w);
      });
      while (going.size >= max || (bytes > maxBytes && going.size > 1)) await Promise.race(going.keys());
      check();
    },
    settled,
  };
}

/**
 * The pieces of a run's upload, front to back, a slice at a time; `step` is told of each read before it is made. The
 * store answers each read a round trip away, so the next READS_AHEAD slices are already on their way while one is
 * read instead of waiting sequentially on each slice.
 */
export async function* pieces(store: Objects, runId: string, count: number, step: (what: string) => void = () => {}): AsyncGenerator<Uint8Array> {
  step(`reading the sizes of ${count} pieces`);
  const sizes = await Promise.all(Array.from({ length: count }, (_, i) => store.size(piecePath(runId, i + 1))));
  const slices: { n: number; at: number }[] = [];
  sizes.forEach((size, i) => {
    if (size === undefined) throw damaged(`a piece of the upload is missing (${i + 1})`);
    for (let at = 0; at < size; at += SLICE_BYTES) slices.push({ n: i + 1, at });
  });
  const read = ({ n, at }: { n: number; at: number }) => {
    const part = store.slice(piecePath(runId, n), at, SLICE_BYTES).then((bytes) => {
      if (!bytes) throw damaged(`a piece of the upload is missing (${n})`);
      return bytes;
    });
    // Said when its turn comes: one that fails while another is read isn't left without an answer.
    part.catch(() => {});
    return part;
  };
  const ahead: Promise<Uint8Array>[] = [];
  let next = 0;
  for (const s of slices) {
    while (next < slices.length && ahead.length < READS_AHEAD) ahead.push(read(slices[next++] as { n: number; at: number }));
    step(`reading piece ${s.n} of ${count} at ${s.at}`);
    yield await (ahead.shift() as Promise<Uint8Array>);
  }
}

export const piecePath = (runId: string, n: number): ObjectPath => ["transfer", runId, String(n).padStart(6, "0")];

/** What the team already holds, as the refusal names it; empty for a team with no data. */
const MARKS_USE_ENTRIES = Object.entries(MARKS_USE);
const HOLDS_SQL = `select ${MARKS_USE_ENTRIES.map(([table], i) => `exists (select 1 from ${quoted(table)} limit 1) as c${i}`).join(", ")},
  (select count(*) > 1 from (select 1 from people limit 2) p) as has_people,
  exists (select 1 from memory_files limit 1) as has_memory,
  exists (select 1 from skills limit 1) as has_skills,
  exists (select 1 from prompt_overrides limit 1) as has_prompts`;

export async function holds(tx: Tx): Promise<string[]> {
  const [row] = await tx.unsafe<Record<string, boolean>[]>(HOLDS_SQL);
  if (!row) return [];
  const out: string[] = [];
  for (let i = 0; i < MARKS_USE_ENTRIES.length; i++) {
    if (row[`c${i}`]) out.push(MARKS_USE_ENTRIES[i]![1]);
  }
  if (row.has_people) out.push("people");
  if (row.has_memory) out.push("memory");
  if (row.has_skills && !out.includes("skills")) out.push("skills");
  if (row.has_prompts) out.push("prompts");
  return out;
}

export const hasData = (held: string[]) =>
  new Problem(
    409,
    "conflict",
    `This workspace already has data (${held.join(", ")}). A self-hosted workspace moves only into a new cloud workspace, before any bot is added. Nothing was changed.`,
    "Move it into a new workspace: sign in again and fleetd makes one for the move.",
    "not_empty",
  );

/** A part's rows unpacked, in bytes; `damaged` for one that doesn't unpack or unpacks past PART_MAX. */
export function unpackedSize(path: string, gz: Uint8Array): number {
  try {
    return gunzipSync(gz, { maxOutputLength: PART_MAX }).length;
  } catch {
    throw damaged(`${path} doesn't unpack, or unpacks larger than fleetd export writes a part`);
  }
}

const notAnExport = () => new TransferError("not_an_export", "That file isn't a fleetd export.");

/**
 * Step 1: every byte of the file checked, changing nothing, and what it holds within this service's bounds. The walk
 * is the package's `verifyExport`, from the package's own pieces (its tar reader, header, manifest and their checks),
 * with the same manifest limit as the hub when the workspace has its own disk.
 */
export async function checkUpload(source: AsyncIterable<Uint8Array>, unpackedMax = ROWS_UNPACKED_MAX, disk?: number): Promise<Verified> {
  const seen = new Map<string, { bytes: number; sha256: string }>();
  let header: HubExportHeader | undefined;
  let manifestBytes: Uint8Array | undefined;
  let sum: string | undefined;
  try {
    for await (const entry of tarEntries(source)) {
      if (!header) {
        if (entry.path !== HEADER_PATH) throw notAnExport();
        const bytes = await bodyBytes(entry, HEADER_MAX);
        header = readHeader(bytes);
        seen.set(entry.path, { bytes: bytes.length, sha256: sha256Hex(bytes) });
      } else if (sum !== undefined) throw damaged(`${entry.path} comes after its end`);
      else if (manifestBytes) {
        if (entry.path !== MANIFEST_SUM_PATH) throw damaged(`${entry.path} comes after its manifest`);
        sum = Buffer.from(await bodyBytes(entry, 128)).toString("utf8");
      } else if (entry.path === MANIFEST_PATH) manifestBytes = await bodyBytes(entry, disk === undefined ? MANIFEST_MAX : HUB_MANIFEST_MAX);
      else {
        if (seen.has(entry.path)) throw damaged(`${entry.path} is there twice`);
        const hash = createHash("sha256");
        for await (const chunk of entry.body()) hash.update(chunk);
        seen.set(entry.path, { bytes: entry.size, sha256: hash.digest("hex") });
      }
    }
  } catch (e) {
    if (!(e instanceof TarError)) throw e;
    throw header ? damaged(e.message) : notAnExport();
  }
  if (!header) throw notAnExport();
  if (!manifestBytes || sum === undefined) throw damaged("it ends before its manifest");
  const manifestSha256 = sha256Hex(manifestBytes);
  if (sum !== `${manifestSha256}\n`) throw damaged("its manifest doesn't match its checksum");
  const manifest = readManifest(manifestBytes);
  checkManifest(header, manifest, seen);

  const known = new Set(MIGRATIONS.map((m) => m.name));
  const unknown = manifest.schema.find((m) => !known.has(m.name));
  if (unknown) {
    throw new TransferError(
      "newer",
      `That export was written by fleetd ${header.fleetd}, which is newer than the fleetd this service runs (it lacks the migration ${unknown.name}).`,
    );
  }
  let packed = 0;
  let rows = 0;
  for (const t of manifest.tables) {
    const fate = fateOf(t.name);
    if (fate && fate.fate !== "carried") throw damaged(`it holds the table ${t.name}, which an export doesn't carry`);
    if (t.parts.some((p) => p.bytes > PART_MAX || p.rows > PART_ROWS_MAX)) throw damaged(`a part of ${t.name} is larger than fleetd export writes one`);
    packed += t.parts.reduce((n, p) => n + p.bytes, 0);
    rows += t.rows;
  }
  if (disk === undefined) {
    if (packed > ROWS_PACKED_MAX || rows > ROWS_MAX) throw tooMany(`${rows} rows in ${packed} bytes`);
  } else if (packed > disk) throw noDiskSpace();
  const parts = manifest.tables.reduce((n, t) => n + t.parts.length, 0);
  if (parts > Math.ceil(unpackedMax / PART_BYTES) + manifest.tables.length) throw disk === undefined ? tooMany(`${parts} parts of rows`) : noDiskSpace();
  let small = 0;
  for (const area of manifest.files) {
    if (area.area === "recordings") continue;
    const large = area.files.find((f) => f.bytes > FILE_MAX);
    if (large) throw damaged(`${large.name} in its ${area.area} is larger than a workspace keeps one (${FILE_MAX} bytes)`);
    if (area.area !== "attachments") small += area.files.reduce((n, f) => n + f.bytes, 0);
  }
  if (small > (disk ?? SMALL_MAX)) throw disk !== undefined ? noDiskSpace() : tooMany(`${small} bytes of memory, skills and prompts`);
  return { header, manifest, manifestSha256 };
}

export const noDiskSpace = () =>
  new Problem(413, "invalid", "There isn't enough free disk space to import this workspace. Nothing was changed.", "Free space on the computer running fleetd, then import the file again.", "too_large");

/** A write can run out of space between measurements, in the store, the temporary stage or Postgres. */
function diskFull(error: unknown): boolean {
  const e = error as { code?: string; errno?: string } | undefined;
  return error instanceof DiskFull || e?.code === "ENOSPC" || e?.code === "EDQUOT" || e?.code === "SQLITE_FULL" || e?.errno === "53100";
}

const tooMany = (what: string) =>
  new Problem(413, "invalid", `That export holds more than ${serviceLabel()} takes in at once (${what}). Nothing was changed.`, `Write to ${SUPPORT_EMAIL} to move a workspace this large.`, "too_large");

type Value = null | number | string | Uint8Array;
type At = { tx: Tx; service: Service };

/**
 * A machine as an import takes it, whatever the file says of it: its id and name as an offline machine, with no box
 * key and no flag of its own (the agents' Mac, a runner, a Claude login), as the hub's export writes one (its
 * transfer/tables `machineRow`) and no more than that. It joins again under its id, and its node's hello says the rest.
 */
export function placeholder(machineId: unknown, data: string): string {
  let m: Record<string, unknown> | null;
  try {
    m = JSON.parse(data) as Record<string, unknown> | null;
  } catch {
    throw damaged("a row of machines doesn't read as a machine");
  }
  const text = (v: unknown, or: string) => (typeof v === "string" ? v : or);
  const id = text(machineId, "");
  return JSON.stringify({ machineId: id, name: text(m?.name, id), tags: [], status: "offline", lastSeenAt: text(m?.lastSeenAt, new Date(0).toISOString()), nodeVersion: text(m?.nodeVersion, "") });
}

/** Whether the file's row of a machine says it was the workspace's agents' Mac: the owner's code for it to join again is one for that. */
function wasMac(data: unknown): boolean {
  try {
    return typeof data === "string" && (JSON.parse(data) as { agentsMac?: unknown } | null)?.agentsMac === true;
  } catch {
    return false;
  }
}

/** A row of the file as the staged table's values, its secrets sealed under the team's keys. */
async function load(at: At, t: HubExportTable, row: HubExportRow, key: Uint8Array | undefined, vault: () => Promise<TeamKey>): Promise<Value[]> {
  const spec: SealedColumns | undefined = SEALED[t.name];
  const known = new Set(t.columns);
  for (const column of Object.keys(row)) if (!known.has(column)) throw damaged(`a row of ${t.name} has a column its table doesn't: ${column}`);
  const opened = async (column: string, v: HubExportValue): Promise<Uint8Array> => {
    if (v === null || typeof v !== "object" || !("$sealed" in v) || !spec || !key) throw damaged(`a secret of ${t.name} is out of place`);
    const plain = openValue(key, { table: t.name, column, row: spec.key.map((k) => row[k] as string | number | null) }, v.$sealed);
    if (!plain) throw damaged(`a secret of ${t.name} doesn't open with the export's key`);
    return await seal(at, plain);
  };
  const values: Value[] = [];
  for (const column of t.columns) {
    const v = row[column] ?? null;
    if (v === null || typeof v !== "object") {
      const json = spec?.json?.find((j) => j.column === column);
      if (!json || typeof v !== "string") {
        values.push(v);
        continue;
      }
      const doc = JSON.parse(v) as Record<string, unknown>;
      for (const path of json.paths) {
        let holder: Record<string, unknown> | undefined = doc;
        for (const part of path.slice(0, -1)) holder = holder?.[part] as Record<string, unknown> | undefined;
        const last = path[path.length - 1] as string;
        const inner = holder?.[last];
        if (typeof holder !== "object" || holder === null || inner === undefined || inner === null) continue;
        holder[last] = Buffer.from(await opened(`${column}:${path.join(".")}`, inner as HubExportValue)).toString("base64");
      }
      values.push(JSON.stringify(doc));
    } else if ("$bytes" in v) values.push(decodeValue(v));
    else {
      const boxed = await opened(column, v);
      values.push(spec?.base64?.includes(column) ? Buffer.from(boxed).toString("base64") : boxed);
    }
  }
  if (t.name === "machines") {
    const at = t.columns.indexOf("data");
    if (typeof values[at] === "string") values[at] = placeholder(values[t.columns.indexOf("machine_id")], values[at]);
  }
  if (t.name === VAULT_ITEMS) {
    const index = (name: string) => t.columns.indexOf(name);
    const sealed = values[index("sealed")];
    const to = key ? await vault() : undefined;
    const moved =
      key && to && sealed instanceof Uint8Array
        ? itemFromExport(key, to.key, to.id, { itemId: values[index("item_id")] as string, version: Number(values[index("version")]) }, sealed)
        : null;
    if (!moved || !to) throw damaged("a vault item doesn't open with the export's key");
    values[index("sealed")] = moved;
    values[index("key_id")] = to.id;
  }
  return values;
}

/** How a staged value goes into a cloud column: every value travels as JSON text and is cast by the column's type. */
function castOf(column: string, type: string): string {
  const c = `x.${quoted(column)}`;
  if (type === "bytea") return `decode(${c}, 'base64')`;
  if (type === "jsonb") return `${c}::jsonb`;
  if (type === "text") return c;
  return `${c}::${type}`;
}

const jsonOf = (v: unknown) => (v instanceof Uint8Array ? Buffer.from(v).toString("base64") : typeof v === "bigint" ? v.toString() : v === null || v === undefined ? null : String(v));

/**
 * A JSON value with every NUL character taken out of its strings and keys, and half a character shown as it reads:
 * U+FFFD. A key that so becomes one its object has already gets U+FFFD after it until it is its own: no value is lost.
 */
export function withoutNul(v: unknown): unknown {
  if (typeof v === "string") return v.replaceAll("\0", "").toWellFormed();
  if (Array.isArray(v)) return v.map(withoutNul);
  if (v === null || typeof v !== "object") return v;
  const taken = new Set(Object.keys(v).filter((k) => withoutNul(k) === k));
  return Object.fromEntries(
    Object.entries(v).map(([k, x]) => {
      let key = withoutNul(k) as string;
      if (key !== k) while (taken.has(key)) key += "\ufffd";
      taken.add(key);
      return [key, withoutNul(x)];
    }),
  );
}

/**
 * A staged text as Postgres keeps it. SQLite keeps a NUL character in a text and Postgres refuses one, in text and
 * in jsonb (as the escape \u0000) alike, so it is taken out, as the time area's ingest does; `nul` says it was.
 * jsonb also refuses the escape of half a character, as a text cut inside an emoji leaves one: it becomes U+FFFD, the
 * mark every app shows for it already.
 */
export function textFor(v: string, type: string): { text: string; nul: boolean } {
  if (type === "jsonb" && /\\u(0000|d[89a-f])/i.test(v)) {
    try {
      // The same row is staged and loaded as it was when nothing in it has to change.
      const value = JSON.parse(v);
      const [was, text] = [JSON.stringify(value), JSON.stringify(withoutNul(value))];
      // After an even number of backslashes it is a NUL's escape; after an odd one, six characters somebody wrote.
      return text === was ? { text: v, nul: false } : { text, nul: /(?<!\\)(?:\\\\)*\\u0000/.test(was) };
    } catch {
      return { text: v, nul: false };
    }
  }
  return v.includes("\0") ? { text: v.replaceAll("\0", ""), nul: true } : { text: v, nul: false };
}

/**
 * A staged table's rows from its `from`th on, in the batches a statement each: the statement, its rows, how many held
 * a NUL. `keep`: a row the table holds already stays, and the file's is left out.
 */
export function* batchesOf(stage: Database, name: string, stageColumns: string[], cloud: CloudTable, from = 0, keep = false, most = { rows: BATCH_ROWS, chars: BATCH_CHARS }): Generator<{ sql: string; rows: Record<string, unknown>[]; nul: number }> {
  const columns = stageColumns.filter((c) => {
    const col = cloud.columns.get(c);
    return col !== undefined && !col.generated;
  });
  const types = columns.map((c) => (cloud.columns.get(c) as { type: string }).type);
  const sql = `insert into ${quoted(name)} (${columns.map(quoted).join(", ")})
    select ${columns.map((c, i) => castOf(c, types[i] as string)).join(", ")}
    from jsonb_to_recordset($1::jsonb) as x(${columns.map((c) => `${quoted(c)} text`).join(", ")})${keep ? " on conflict do nothing" : ""}`;
  let rows: Record<string, unknown>[] = [];
  let chars = 0;
  let nul = 0;
  // The stage is made again the same from the same file, so its rows come in the same order each time: the `from`th
  // is the one a stopped import got to.
  for (const raw of stage.query<Record<string, unknown>, [number]>(`SELECT ${columns.map(quoted).join(", ")} FROM ${quoted(name)} LIMIT -1 OFFSET ?`).iterate(from)) {
    const row: Record<string, unknown> = {};
    let held = false;
    columns.forEach((c, i) => {
      let v = jsonOf(raw[c]);
      if (typeof v === "string" && !(raw[c] instanceof Uint8Array)) {
        const t = textFor(v, types[i] as string);
        v = t.text;
        held ||= t.nul;
      }
      row[c] = v;
      if (typeof v === "string") chars += v.length;
    });
    if (held) nul++;
    rows.push(row);
    if (chars >= most.chars || rows.length >= most.rows) {
      yield { sql, rows, nul };
      rows = [];
      chars = 0;
      nul = 0;
    }
  }
  if (rows.length > 0) yield { sql, rows, nul };
}

/** Copies a staged table into the team's (emptied first), in one transaction; how many rows, and how many held a NUL. */
async function copyTable(tx: Tx, stage: Database, name: string, stageColumns: string[], cloud: CloudTable): Promise<{ rows: number; nul: number }> {
  await tx.unsafe(`delete from ${quoted(name)}`);
  let rows = 0;
  let nul = 0;
  for (const batch of batchesOf(stage, name, stageColumns, cloud)) {
    await tx.unsafe(batch.sql, [batch.rows]);
    rows += batch.rows.length;
    nul += batch.nul;
  }
  return { rows, nul };
}

/** The numbers the hub counts in sqlite_sequence: the table's counter here, never below what it gave out. */
export async function countersOf(tx: Tx, stage: Database, name: string, table: CloudTable): Promise<void> {
  const counter = [...table.columns.values()].find((c) => c.counter);
  if (!counter?.counter) return;
  const seq = stage.query<{ seq: number }, [string]>("SELECT seq FROM sqlite_sequence WHERE name = ?").get(name)?.seq ?? 0;
  const [top] = await tx.unsafe<{ n: string | null }[]>(`select max(${quoted(counter.name)}) as n from ${quoted(name)}`);
  const value = Math.max(seq, Number(top?.n ?? 0));
  if (value > 0) {
    await tx`insert into counters (name, value) values (${counter.counter}, ${value})
      on conflict (team_id, name) do update set value = greatest(counters.value, excluded.value)`;
  }
}

/**
 * The run an import's work holds: written only while `worker` still holds it. `historyOf`: the import it brings the
 * older history of (HISTORY_TABLES), into the team that import opened.
 */
export type Run = { runId: string; worker: string; historyOf?: string };

/**
 * What a moved workspace's history after its move holds, in the order it goes in: the rows of these tables the move's
 * own import left out so the workspace opens sooner (the hub's tables.ts MOVE_HISTORY says which: done orders' agents,
 * reviews and metrics of merged changes, each chat's older messages, time, events and the like), and the attachments'
 * files. A chat's newest messages are in the move, so the team numbers its next past them.
 * What people look at first goes first; the time labels after the spans that name them (`relabel`). Each of these
 * tables has a key, so a row loaded twice (a history taken up again) is kept once. The check names them
 * (`historyTables`), and a hub splits only those.
 */
export const HISTORY_TABLES: readonly string[] = [
  "chat_messages",
  "tasks",
  "threads",
  "thread_accounts",
  "steers",
  "artifact_versions",
  "agent_messages",
  "agent_message_to",
  "review_verdicts",
  "review_bindings",
  "review_tasks",
  "review_patch_ids",
  "review_rebases",
  "review_posts",
  "review_people",
  "landings",
  "task_steps",
  "session_prompts",
  "events",
  "metric_merges",
  "metric_pipeline",
  "metric_pr_texts",
  "metric_changes",
  "metric_review_changes",
  "metric_reviews",
  "metric_findings",
  "metric_touches",
  "vault_audit",
  "audit_log",
  "project_auto_approved",
  "train_fix_orders",
  "time_orders",
  "time_order_ci",
  "time_rollups",
  "time_digests",
  "time_hours",
  "time_days",
  "time_lead_runs",
  "time_wakes",
  "time_paths",
  "time_spans",
  "time_labels",
];

/** The hub's table of the newest commit on main each check passed on: here the `passed` of the repo's `train_main_ci` row. */
const MAIN_PASSED: string = "train_main_passed";

/**
 * The staged MAIN_PASSED rows into the team's `train_main_ci`, emptied first: what the train last read of main is read
 * again, but a check main's newest commit skips isn't, so its pass comes from the file.
 */
export async function placePassed(tx: Tx, stage: Database): Promise<void> {
  await tx`delete from train_main_ci`;
  if (!tablesOf(stage).has(MAIN_PASSED)) return;
  const rows = stage.query<{ repo: string; check_name: string; sha: string; at_ms: number }, []>(`SELECT repo, check_name, sha, at_ms FROM ${MAIN_PASSED}`).all();
  if (rows.length === 0) return;
  await tx`insert into train_main_ci (repo, passed)
    select lower(repo), jsonb_object_agg(check_name, jsonb_build_object('sha', lower(sha), 'atMs', at_ms) order by at_ms)
    from jsonb_to_recordset(${withoutNul(rows)}::jsonb) as x(repo text, check_name text, sha text, at_ms bigint) group by lower(repo)`;
}

/** Why the team takes no history after the import `of` now; undefined when it does. */
export async function historyTakes(tx: Tx, team: string, of: string): Promise<Problem | undefined> {
  const [run] = await tx<{ kind: string; state: string; history_of: string | null }[]>`
    select kind, state, history_of::text as history_of from transfer_runs where run_id = ${of}`;
  if (!run || run.kind !== "import" || run.history_of !== null) return new Problem(404, "not_found", "No such import in this workspace for its history to follow.", "Move the workspace again from its app.");
  if (run.state !== "done" || (await isMovedInto(tx, team))) return new Problem(409, "conflict", "The move's own import hasn't ended, so its history can't go in yet.", "Send the history once the move's import is done.");
  return undefined;
}
/** When the move a history follows opened its team: its import's end. */
async function openedAt(tx: Tx, run: Run): Promise<number> {
  const [row] = await tx<{ ended_ms: string | null }[]>`select ended_ms from transfer_runs where run_id = ${run.historyOf ?? null}`;
  return Number(row?.ended_ms ?? 0);
}

/** How far its rows are: the carried tables' `table`th, its first `rows`; and the rows a NUL was taken out of, by table. */
type Loaded = { table: number; rows: number; nul: Record<string, number> };

/** The run is no longer this worker's (taken over, or ended): what it was writing rolls back, and it stops. */
export class Lost extends Error {
  constructor(runId: string) {
    super(`the import ${runId} is no longer this instance's`);
  }
}

/**
 * Where the run's rows are; Lost when it isn't this worker's. `lock` holds its row to the transaction's end: never in
 * the load's, which the run's progress and renewals, each a write of that row, would wait on to its end.
 */
async function loadedOf(tx: Tx, run: Run, lock = true): Promise<Loaded | undefined> {
  const [row] = lock
    ? await tx<{ loaded: Loaded | null; worker: string | null; state: string }[]>`
      select loaded, worker::text as worker, state from transfer_runs where run_id = ${run.runId} for update`
    : await tx<{ loaded: Loaded | null; worker: string | null; state: string }[]>`
      select loaded, worker::text as worker, state from transfer_runs where run_id = ${run.runId}`;
  if (!row || row.state !== "running" || row.worker !== run.worker) throw new Lost(run.runId);
  return row.loaded ?? undefined;
}

/** Where the rows are, in the transaction that put them there; Lost when the run isn't this worker's. */
async function mark(tx: Tx, run: Run, loaded: Loaded): Promise<void> {
  const rows = await tx`update transfer_runs set loaded = ${loaded}::jsonb where run_id = ${run.runId} and worker = ${run.worker}::uuid and state = 'running' returning 1`;
  if (rows.length !== 1) throw new Lost(run.runId);
}

/**
 * What the team holds that a move can't go into, as the refusal names it: nothing for a team with no data, or for one
 * a move already loaded part of itself into (./moving.ts), closed since, which a move goes on into.
 */
export async function takesMove(tx: Tx, team: string): Promise<string[]> {
  return (await isMovedInto(tx, team)) ? [] : await holds(tx);
}

/**
 * In the team's transaction: an owner undoes the move `runId` made into this workspace, the one it holds (ended well,
 * not undone already; the run's summary says `undone` after), with no other run under way. What a move fills goes (every carried table but the team's own GitHub rows and the history's,
 * which `emptyUndone` takes after; the memory, skills, prompts and recordings' pieces it placed), the caller alone stays of its people, and the team stays closed
 * as a stopped move leaves it (./moving.ts): the self-hosted workspace, back in use after its Undo, moves into it
 * again. The store's files stay: the next move writes the same ones. The refusal, else undefined.
 */
export async function undoMove(tx: Tx, team: string, runId: string, person: string): Promise<Problem | undefined> {
  const notOurs = new Problem(404, "not_found", "That isn't the move this workspace holds.", "Undo the move from the self-hosted workspace's app.");
  // An undone move says so in its summary: the move that holds the workspace is its one done import not undone.
  const [run] = await tx<{ state: string; history_of: string | null; undone: boolean }[]>`
    select state, history_of::text as history_of, coalesce(summary ? 'undone', false) as undone from transfer_runs
    where run_id = ${runId}::uuid and kind = 'import'`;
  if (!run || run.history_of !== null || run.undone) return notOurs;
  if (run.state !== "done") return new Problem(409, "conflict", "That move hasn't ended well, so there is nothing of it to undo here.", "Read it with GET /transfer/v1/runs/<run>.");
  const [other] = await tx`select 1 from transfer_runs where kind = 'import' and history_of is null and state = 'done' and run_id <> ${runId}::uuid
    and not coalesce(summary ? 'undone', false) limit 1`;
  if (other) return notOurs;
  const [running] = await tx`select 1 from transfer_runs where (state = 'uploading' and alive_until >= now()) or state in ('queued', 'running') limit 1`;
  if (running) return new Problem(409, "conflict", "Another export or import of this workspace is under way.", "Undo the move once it ends.", "busy");
  await writersTurn(tx);
  const cloud = await cloudTables(tx, CARRIED);
  // The history's tables wait for `emptyUndone`, after the answer: a moved workspace's history is most of its rows, and
  // deleting all of it takes longer than a request may. What the workspace opens with goes now, and nothing reads the rest of a closed workspace.
  const names = CARRIED.filter((name) => name !== "people" && cloud.has(name) && !GITHUB_NOT_CARRIED.includes(name) && !HISTORY_TABLES.includes(name));
  await tx.unsafe([...names, "train_main_ci", "memory_files", "skills", "prompt_overrides", "browser_pieces", "personal_computer_runs", "personal_computer_links", "personal_computers"].map((name) => `delete from ${quoted(name)};`).join(" ")).simple();
  await tx`delete from people where person_id <> ${person}`;
  await strayAccounts(tx);
  await tx`update agent_keys set revoked_ms = coalesce(revoked_ms, (extract(epoch from now()) * 1000)::bigint)
    where kind = 'human' and person_id is not null and person_id <> ${person}`;
  await tx`update pair_codes set revoked_ms = coalesce(revoked_ms, (extract(epoch from now()) * 1000)::bigint)
    where machine_id is null and person_id is not null and person_id <> ${person} and used_ms is null`;
  await tx`update transfer_runs set summary = coalesce(summary, '{}'::jsonb) || '{"undone": true}'::jsonb where run_id = ${runId}::uuid`;
  await close(tx, team);
  await stop(tx, team);
  return undefined;
}

/**
 * After an owner's Undo (`undoMove`), on the instance that answered it: the history's rows that move brought go, a few
 * thousand to a transaction, resting as long as each took (as `loadHistory` does), so the Undo answers at once and
 * other teams' work goes on beside it. It stops as soon as another import of the team is under way or another move
 * done (the undone move's own history, done before the Undo, isn't one; `undoMove` refuses while one runs): a move's
 * own load empties every table it fills first, these too, so a stop part way (a restart, a move) leaves nothing a move
 * keeps, and a closed workspace's rows are read by nothing. The audit log keeps the Undo's own row. How many went.
 */
export async function emptyUndone(service: Service, team: string, runId: string): Promise<number> {
  const bounds = importBounds(service);
  const tables = await service.db.transaction(team, (tx) => cloudTables(tx, HISTORY_TABLES));
  let gone = 0;
  for (const name of HISTORY_TABLES.filter((name) => tables.has(name))) {
    const keep = name === "audit_log" ? " where kind <> 'workspace.move_undone'" : "";
    for (;;) {
      const began = performance.now();
      const took = await service.db.transaction(team, async (tx) => {
        const [other] = await tx`select 1 from transfer_runs where kind = 'import' and run_id <> ${runId}::uuid and (state in ('queued', 'running')
          or (state = 'uploading' and alive_until >= now()) or (state = 'done' and history_of is null and not coalesce(summary ? 'undone', false))) limit 1`;
        if (other) return undefined;
        return (await tx.unsafe(`delete from ${quoted(name)} where ctid = any(array(select ctid from ${quoted(name)}${keep} limit ${bounds.undoRows}))`)).count;
      });
      if (took === undefined) return gone;
      gone += took;
      if (took < bounds.undoRows) break;
      await bounds.rest(performance.now() - began);
    }
  }
  return gone;
}

/** Whether a table's rows hold secrets (./import.ts `load` seals them in a transaction of the team's). */
const holdsSecrets = (name: string) => SEALED[name] !== undefined || name === VAULT_ITEMS;

/** The rows of a table without secrets are read with no transaction: one asked for is this code's mistake. */
const withoutTx = (service: Service): At => ({
  service,
  get tx(): Tx {
    throw new Error("a table without secrets asked for a transaction while it was staged");
  },
});

/** How much of the file is copied between two looks at the disk's room. */
const ROOM_EVERY = 16 * 1024 * 1024;

/** `source` as it goes by, written to `path` too; `noRoom` once the disk's room runs short. */
async function* copied(source: AsyncIterable<Uint8Array>, path: string, room: () => boolean, noRoom: () => Error): AsyncGenerator<Uint8Array> {
  const out = await openFile(path, "w", 0o600);
  try {
    let since = 0;
    for await (const chunk of source) {
      for (let at = 0; at < chunk.length; ) at += (await out.write(chunk, at)).bytesWritten;
      since += chunk.length;
      if (since >= ROOM_EVERY) {
        since = 0;
        if (!room()) throw noRoom();
      }
      yield chunk;
    }
  } finally {
    await out.close();
  }
}

/** The copy on disk, front to back, told to `progress` as the staging's bytes. */
async function* fromDisk(path: string, progress: (p: Progress) => void): AsyncGenerator<Uint8Array> {
  const total = statSync(path).size;
  let done = 0;
  progress({ step: "staging", done, total });
  for await (const chunk of Bun.file(path).stream()) {
    done += chunk.length;
    progress({ step: "staging", done, total });
    yield chunk;
  }
}

/**
 * The steps over `source` (called twice: each call reads the file from its start), as `run`'s worker: it ends the run
 * once its rows are in. `key` is the export's key, or undefined to skip the secrets. Throws TransferError, Problem, or
 * Lost once the run isn't this worker's; before its rows begin to go in, the team is as it was.
 */
export async function importTeam(
  service: Service,
  team: string,
  run: Run,
  source: () => AsyncIterable<Uint8Array>,
  key: Uint8Array | undefined,
  signal?: AbortSignal,
  step: (what: string) => void = () => {},
  progress: (p: Progress) => void = () => {},
): Promise<ImportSummary> {
  const bounds = importBounds(service);
  const disk = diskBytes(service);
  const unpackedMax = disk ?? bounds.unpackedMax;
  // A local workspace needs room for its files and database as well as the stage, which can be on another disk.
  const checkSpace = (needed = 1) => {
    if (disk !== undefined && (diskBytes(service) ?? 0) < needed) throw noDiskSpace();
  };
  const noRoom = () => disk !== undefined
    ? noDiskSpace()
    : new Problem(503, "failed", "This server hasn't the room to stage that import now. Nothing was changed.", `Start the import again in a while; if it stays, write to ${SUPPORT_EMAIL}.`);
  // The file is read from the store once: checked as it is copied to the run's own disk, and staged from that copy.
  checkSpace();
  let dir: string | undefined;
  let copy: string;
  let checked: Verified;
  try {
    step("checking the file");
    const folder = mkdtempSync(join(tmpdir(), "fleetd-transfer-"));
    dir = folder;
    copy = join(folder, "upload.tar");
    const room = () => {
      checkSpace();
      return bounds.freeDisk(folder) >= DISK_MARGIN;
    };
    checked = await checkUpload(copied(source(), copy, room, noRoom), unpackedMax, disk);
  } catch (error) {
    if (dir) rmSync(dir, { recursive: true, force: true });
    throw disk !== undefined && diskFull(error) ? noDiskSpace() : error;
  }
  const { manifest, manifestSha256 } = checked;
  const history = run.historyOf !== undefined;
  if (history) {
    // A history holds only what goes in beside the open workspace's rows: anything else would overwrite or miss them.
    const table = manifest.tables.find((t) => t.rows > 0 && !HISTORY_TABLES.includes(t.name));
    const area = manifest.files.find((a) => a.files.length > 0 && a.area !== "attachments");
    if (table || area) {
      rmSync(dir, { recursive: true, force: true });
      throw new Problem(400, "invalid", `A moved workspace's history holds only its older rows that nothing changes once written, and its attachments; this file holds ${table ? `rows of ${table.name}` : `files of ${area?.area}`} too. Nothing was changed.`, "Move the workspace again from its app.");
    }
  }
  const skipped: string[] = [];
  const secret = (name: string) => SECRET_TABLES.includes(name);
  // A history holds no secrets nor GitHub's rows: its move's import said what of those stayed behind.
  if (!history && !key && manifest.tables.some((t) => secret(t.name) && t.rows > 0)) skipped.push("the secrets: vault items, the GitHub App's keys and connected accounts");
  if (!history && manifest.secretsLeftOut) skipped.push("the secrets, which the export was written without");
  // A damaged workspace's export: what couldn't be read of its database, as the file says it.
  if (!history) skipped.push(...(manifest.incomplete ?? []).map((s) => `from its damaged database: ${s}`));
  if (!history) skipped.push(...githubLines(manifest.tables));

  // The stage's room on this instance's disk, before anything is staged: what its rows unpack to as fleetd export
  // writes a part (PART_BYTES), twice over; and before each part, the margin still free, since a part of other
  // languages' text unpacks to more.
  const parts = manifest.tables.reduce((n, t) => n + t.parts.length, 0);
  if (bounds.freeDisk(dir) < Math.min(unpackedMax, parts * PART_BYTES) * STAGE_OVERHEAD + DISK_MARGIN) {
    rmSync(dir, { recursive: true, force: true });
    throw noRoom();
  }
  const store = objects(service, team);
  // What it wrote to the store, to take back if it fails. Nothing waits on the store with a transaction open: the
  // objects are written as the file is read, each in its own short write (`putThen`), and only the rows wait for the
  // one transaction at the end.
  const put: ObjectPath[] = [];
  const write = async (puts: Put[]) => {
    if (disk !== undefined) checkSpace(puts.reduce((n, p) => n + (typeof p.data === "string" ? Buffer.byteLength(p.data) : p.data.length), 0));
    for (const p of puts) put.push(p.path);
    await putThen(service, team, puts, async () => undefined);
  };
  const attachments = writesAtOnce(write);
  let stage: Database;
  try {
    stage = new Database(join(dir, "stage.sqlite"), { create: true, strict: true });
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw disk !== undefined && diskFull(error) ? noDiskSpace() : error;
  }
  // Whether the rows' transaction began: one cut off at its commit may have committed, and its files stay with them.
  let loading = false;
  try {
    step(history ? "checking the move's import ended" : "checking the workspace has no data");
    await service.db.transaction(team, async (tx) => {
      if (run.historyOf !== undefined) {
        const refused = await historyTakes(tx, team, run.historyOf);
        if (refused) throw refused;
        return;
      }
      const held = await takesMove(tx, team);
      if (held.length > 0) throw hasData(held);
    });
    step("staging: fleetd's migrations at the file's");
    stage.run("PRAGMA synchronous = OFF");
    stage.run("PRAGMA journal_mode = MEMORY");
    const theirs = new Set(manifest.schema.map((m) => m.name));
    migrateStage(stage, MIGRATIONS.filter((m) => theirs.has(m.name)));
    const there = tablesOf(stage);
    // The search indexes' own tables (decisions_fts's, and chat_find's and doc_find's FTS5 shadow tables) take no DELETE of their own.
    for (const table of there.keys()) {
      if (table !== "migrations_applied" && !table.startsWith("decisions_fts") && !/^(chat|doc)_find_(config|content|data|docsize|idx)$/.test(table)) stage.run(`DELETE FROM ${quoted(table)}`);
    }
    stage.run("DELETE FROM sqlite_sequence");

    const tables = new Map<string, { t: HubExportTable; insert: ReturnType<Database["query"]> }>();
    const partsOf = new Map<string, { table: string; rows: number; bytes: number; sha256: string }>();
    for (const t of manifest.tables) {
      // A table a later migration of the hub drops loads nowhere: its rows are named as left behind below.
      if ((!key && secret(t.name)) || DROPPED[t.name] !== undefined) continue;
      const columns = new Set(there.get(t.name)?.columns ?? []);
      if (!there.has(t.name) || t.columns.some((c) => !columns.has(c))) throw damaged(`its table ${t.name} isn't fleetd's at its migrations`);
      tables.set(t.name, { t, insert: stage.query(`INSERT INTO ${quoted(t.name)} (${t.columns.map(quoted).join(", ")}) VALUES (${t.columns.map(() => "?").join(", ")})`) });
      for (const p of t.parts) partsOf.set(p.path, { table: t.name, ...p });
    }
    const files = new Map(manifest.files.flatMap((a) => a.files.map((f) => [f.path, { area: a.area, file: f }] as const)));
    const loaded = new Map<string, number>();
    const small: Record<"memory" | "skills" | "prompts", Small[]> = { memory: [], skills: [], prompts: [] };
    const placed = new Map<HubExportArea, HubExportFile[]>();
    const recorded: Piece[] = [];
    // The machines the file says were its workspace's agents' Mac.
    const macs = new Set<string>();
    let unknown = 0;

    let sum: string | undefined;
    let unpacked = 0;
    try {
      step("reading the file to load it");
      for await (const entry of tarEntries(fromDisk(copy, progress))) {
        if (signal?.aborted) throw signal.reason;
        const part = partsOf.get(entry.path);
        const file = files.get(entry.path);
        if (part) {
          const gz = await bodyBytes(entry, part.bytes);
          if (gz.length !== part.bytes || sha256Hex(gz) !== part.sha256) throw damaged(`${entry.path} changed since it was checked`);
          if (bounds.freeDisk(dir) < DISK_MARGIN) throw noRoom();
          unpacked += unpackedSize(entry.path, gz);
          if (unpacked > unpackedMax) throw disk === undefined ? tooMany(`more than ${unpackedMax} bytes of rows`) : noDiskSpace();
          checkSpace();
          await breathe();
          const began = performance.now();
          const rows = readPart(entry.path, gz);
          if (rows.length !== part.rows) throw damaged(`${entry.path} doesn't hold the rows its manifest counts`);
          const { t, insert } = tables.get(part.table) as { t: HubExportTable; insert: ReturnType<Database["query"]> };
          step(`staging ${entry.path}`);
          const valuesOf = async (at: At, from: number, to: number) => {
            let teamVault: TeamKey | undefined;
            const vault = async () => (teamVault ??= await vaultKey(at));
            const out: Value[][] = [];
            for (let i = from; i < to; i++) {
              const row = rows[i] as HubExportRow;
              if (t.name === "machines" && wasMac(row.data)) macs.add(String(row.machine_id));
              out.push(await load(at, t, row, key, vault));
            }
            return out;
          };
          const stageAll = (values: Value[][]) => {
            try {
              stage.transaction(() => {
                for (const v of values) insert.run(...v);
              })();
            } catch (e) {
              if (disk !== undefined && diskFull(e)) throw noDiskSpace();
              throw damaged(`${entry.path} holds a row fleetd's table refuses (${(e as Error).message})`);
            }
            bounds.staged(t.name, values.length);
          };
          // A table with secrets has them sealed under the team's keys, in a short transaction of the part's own; the
          // others need none, which would cost a round trip to the database a part. Their rows go in STAGE_ROWS at a
          // time, the instance's other work let in between: a part staged whole would keep every other team's query on
          // this instance waiting.
          if (holdsSecrets(t.name)) stageAll(await service.db.transaction(team, (tx) => valuesOf({ tx, service }, 0, rows.length)));
          else {
            for (let from = 0; from < rows.length; from += bounds.stageRows) {
              if (from > 0) await breathe();
              stageAll(await valuesOf(withoutTx(service), from, Math.min(rows.length, from + bounds.stageRows)));
            }
          }
          // A history isn't waited on: it rests as long as the part took, so other teams get half this instance's CPU.
          if (history) await bounds.rest(performance.now() - began);
          loaded.set(part.table, (loaded.get(part.table) ?? 0) + rows.length);
        } else if (file) {
          if (file.area === "recordings") {
            const [session, name, ...rest] = file.file.name.split("/");
            const kind = Object.entries(RECORDING_FILES).find(([, f]) => f.name === name)?.[0] as RecordingFileName | undefined;
            if (!session || !isSessionId(session) || !kind || rest.length > 0) {
              unknown++;
              continue;
            }
            step(`writing ${entry.path} (a recording)`);
            recorded.push(...(await placeRecording(write, session, kind, entry.path, file.file, entry.body())));
            Bun.gc(false);
          } else {
            const bytes = await bodyBytes(entry, file.file.bytes);
            if (bytes.length !== file.file.bytes || sha256Hex(bytes) !== file.file.sha256) throw damaged(`${entry.path} changed since it was checked`);
            if (file.area === "attachments") {
              if (!ATTACHMENT.test(file.file.name)) throw damaged(`an attachment's name isn't one: ${JSON.stringify(file.file.name)}`);
              step(`writing ${entry.path} (an attachment)`);
              await attachments.add([{ path: ["attachments", file.file.name], data: bytes, same: true }], bytes.length);
            } else {
              // Local imports can hold more than SMALL_MAX. Keep a slice of the checked copy until this file is used.
              const data = disk === undefined ? bytes : Bun.file(copy).slice(entry.offset, entry.offset + entry.size);
              small[file.area].push({ name: file.file.name, data, sha256: file.file.sha256, ...(file.file.modifiedAt ? { modifiedMs: Date.parse(file.file.modifiedAt) } : {}) });
            }
          }
          const list = placed.get(file.area) ?? [];
          list.push(file.file);
          placed.set(file.area, list);
        } else if (entry.path === MANIFEST_PATH) {
          const hash = createHash("sha256");
          for await (const chunk of entry.body()) hash.update(chunk);
          sum = hash.digest("hex");
        }
      }
      step("writing the attachments still on their way");
      await attachments.settled();
    } catch (e) {
      if (e instanceof TarError) throw damaged(e.message);
      throw e;
    }
    if (sum !== manifestSha256) throw damaged("it changed since it was checked");
    for (const [name, { t }] of tables) {
      if ((loaded.get(name) ?? 0) !== t.rows) throw damaged(`the rows of ${name} changed since they were checked`);
      if (t.sequence === undefined) continue;
      const set = stage.query("UPDATE sqlite_sequence SET seq = ? WHERE name = ?").run(t.sequence, name);
      if (set.changes === 0) stage.query("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)").run(name, t.sequence);
    }
    if (unknown > 0) skipped.push(`${plural(unknown, "file")} of the recordings that a session doesn't record`);
    // The migrations this service has past the export's, on the rows as the old hub's update would have run them.
    step("staging: fleetd's later migrations");
    migrateStage(stage, MIGRATIONS);
    const projects = stage.query<{ machine_id: string; project_id: string }, []>("SELECT machine_id, project_id FROM projects").all();
    // The prompts a release renamed, old id first, as the hub's migrations list them for its start to move the files.
    const renamed = new Map(stage.query<{ old_id: string; new_id: string }, []>("SELECT old_id, new_id FROM prompt_renames").all().map((r) => [r.old_id, r.new_id]));
    step("writing the skills' bundles");
    const skills = await skillFolders(projects, small.skills, skipped, write, disk === undefined ? Infinity : BATCH_CHARS);

    const staged = tablesOf(stage);
    // A history's: its own tables only, whatever rows the stage's migrations put in the others.
    const names = CARRIED.filter((name) => staged.has(name) && !GITHUB_NOT_CARRIED.includes(name) && (key || !secret(name)) && (!history || HISTORY_TABLES.includes(name)));
    const count = (name: string) => stage.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${quoted(name)}`).get()?.n ?? 0;
    const counts = new Map<string, number>(names.map((name) => [name, count(name)]));
    const total = [...counts.values()].reduce((n, c) => n + c, 0);
    // The events the hub already acted on: the followers start past them before any of them lands.
    const head = staged.get("events")?.columns.includes("seq") ? (stage.query<{ n: number | null }, []>("SELECT max(seq) AS n FROM events").get()?.n ?? 0) : 0;

    checkSpace();
    if (history) {
      loading = true;
      return await loadHistory(service, team, run, stage, names, staged, counts, placed, skipped, signal, step, progress);
    }

    // The team closes to all but the move while its rows go in: nothing else writes to it meanwhile.
    step("closing the workspace while its rows go in");
    await service.db.transaction(team, async (tx) => {
      await loadedOf(tx, run);
      // Still a workspace that takes a move: nothing was written to it while the file was read.
      const again = await takesMove(tx, team);
      if (again.length > 0) throw hasData(again);
      await close(tx, team);
    });
    await told(service, { team, state: "moving" });

    // Every row, the people, the memory, the skills and the prompts go in, and the team opens, in one transaction: a
    // failure part way leaves nothing of the file in the team, which ./work.ts opens again as it was.
    step("loading the rows and opening the workspace");
    progress({ step: "loading", done: 0, total });
    loading = true;
    // The run's row stays free until its end (`mark`, which checks it is still this worker's): its progress lands.
    const summary = await service.db.transaction(team, async (tx) => {
      await loadedOf(tx, run, false);
      const cloud = await cloudTables(tx, names);
      await writersTurn(tx);
      await followFrom(tx, head);
      const batched = names.filter((name) => name !== "people" && cloud.has(name));
      // Each table begins empty: the team's own rows of it (its first person's settings, the writers' turns) give way
      // to the file's. One statement for them all, one round trip.
      if (batched.length > 0) await tx.unsafe(batched.map((name) => `delete from ${quoted(name)};`).join(" ")).simple();
      let done = 0;
      const nul: Record<string, number> = {};
      for (const name of batched) {
        const table = cloud.get(name) as CloudTable;
        for (const batch of batchesOf(stage, name, (staged.get(name) as { columns: string[] }).columns, table)) {
          if (signal?.aborted) throw signal.reason;
          if (batch.nul > 0) nul[name] = (nul[name] ?? 0) + batch.nul;
          await tx.unsafe(batch.sql, [batch.rows]);
          done += batch.rows.length;
          progress({ step: "loading", done, total });
          await bounds.landed(name);
          checkSpace();
        }
        await countersOf(tx, stage, name, table);
      }
      for (const [name, n] of Object.entries(nul)) skipped.push(`a NUL character in ${plural(n, "row")} of ${name}, which Postgres doesn't keep: it was taken out`);

      progress({ step: "finishing", done: total, total });
      step("finishing: the people, the memory, the skills and the prompts");
      await mark(tx, run, { table: names.length, rows: 0, nul });
      const before = await tx<{ person_id: string; name: string; role: string; created_ms: string; removed_ms: string | null; tz: string | null }[]>`
        select person_id, name, role, created_ms, removed_ms, tz from people`;
      const people = cloud.get("people");
      if (names.includes("people") && people) {
        const out = await copyTable(tx, stage, "people", (staged.get("people") as { columns: string[] }).columns, people);
        if (out.nul > 0) skipped.push(`a NUL character in ${plural(out.nul, "row")} of people, which Postgres doesn't keep: it was taken out`);
        await countersOf(tx, stage, "people", people);
      }
      await adoptOwner(tx, before);
      await followFromHead(tx);
      // The machine breakers its log left open, as a hub's start restores them.
      await restoreBreakers(tx, service.clock);
      for (const p of recorded) await tx`insert into browser_pieces (session_id, file, "offset", bytes) values (${p.session}, ${p.file}, ${p.offset}, ${p.bytes}) on conflict do nothing`;
      // The screens' chains, which a team's first screen starts otherwise: the sessions it brought are pruned as kept.
      if ((await tx`select 1 from browser_sessions limit 1`).length === 1) await loops(tx);
      // The connected tools' jobs, which a save and a sign-in start otherwise: without them a value kept in the vault
      // reaches no machine and no sign-in is renewed. As any job of the team, they run once it is open.
      await startJobs(tx);
      await placePassed(tx, stage);
      await placeMemory(tx, projects, small.memory, service.clock.now(), skipped);
      await placeSkills(tx, skills, service.clock.now());
      await placePrompts(tx, projects, small.prompts, renamed, service.clock.now(), skipped);
      // A table the hub has retired since (an older hub's `vault_shares`) went into others by its migration on the stage.
      const copied: string[] = names.filter((name) => cloud.has(name) || name === MAIN_PASSED);
      for (const t of manifest.tables) {
        if (!copied.includes(t.name) && RETIRED[t.name] === undefined && !GITHUB_NOT_CARRIED.includes(t.name) && t.rows > 0 && !(secret(t.name) && !key)) skipped.push(`${plural(t.rows, "row")} of ${t.name}, a table this service doesn't have`);
      }
      const summary = {
        tables: copied.length,
        rows: copied.reduce((n, name) => n + (counts.get(name) ?? 0), 0),
        files: [...placed].map(([area, f]) => ({ area, files: f.length, bytes: f.reduce((n, x) => n + x.bytes, 0) })),
        machines: manifest.machines.map((m) => ({ machineId: m.machineId, name: m.name, ...(macs.has(m.machineId) ? { mac: true as const } : {}) })),
        people: (await tx<{ person_id: string; name: string; role: string }[]>`
          select person_id, name, role from people where removed_ms is null order by created_ms, person_id`).map((p) => ({ personId: p.person_id, name: p.name, role: p.role })),
        secrets: key !== undefined,
        skipped,
      } satisfies ImportSummary;
      await lockUsage(tx);
      // Clear any derived Usage tables and cursors from a prior undone move before rebuilding them in the background,
      // and forget any personal computers linked before the move (they are local to the prior workspace).
      await tx
        .unsafe(
          ["usage_cursors", "usage_facts", "usage_facts_daily", "usage_review_runs", "usage_review_daily", "usage_run_spans", "personal_computer_runs", "personal_computer_links", "personal_computers"]
            .map((name) => `delete from ${quoted(name)};`)
            .join(" "),
        )
        .simple();
      // A new hub sends sums (including runs past Time retention) and its outstanding
      // closed spans. The counter covers the later history file too. Open spans will
      // count on close. A move without those tables needs all its runs folded instead.
      if (manifest.tables.some((t) => t.name === "usage_tokens")) {
        // An absent span only means "still coming" when this file promises history.
        // Mark that before adding the open spans, which do not delay the page.
        if (manifest.part === "core") {
          await tx`insert into usage_cursors (source, n) select 'run_history', 1 where exists (
            select 1 from usage_runs_new q where not exists (select 1 from time_spans s where s.id = q.span_id offset 0)
          )`;
        } else await dropMissingRuns(tx);
        await tx`insert into usage_cursors (source, n) select 'imported_runs', value from counters where name = 'time_spans'`;
        await tx`insert into usage_runs_new (span_id) select id from time_spans where kind = 1 and end_ms is null on conflict do nothing`;
      }
      // The hub brings the hour versions. Build the service's summaries as soon as the spans arrive.
      if (manifest.part !== "core" && counts.get("time_spans")) await scheduleBotHours(tx);
      await scheduleUsageBackfill(tx);
      await placesFound(tx);
      // Ended with the rows' last, and the team open with it: never one without the other.
      checkSpace();
      await open(tx, team);
      if (!(await endRun(tx, service.clock.now(), run.runId, { summary }, run.worker))) throw new Lost(run.runId);
      return summary;
    });
    await told(service, { team });
    // The notices of the load's events came while the team was closed, when every instance passes them over
    // (src/instance.ts `eventsFor`), and the one at its commit can arrive before the team opens there: its projectors
    // and its memory pass would wait for its next event. One notice now, the team open here and on every instance told.
    await service.db
      .one(team, (tx) => tx`select pg_notify('fleetd_events', ${`${team}:${head}`})`)
      .catch((error: unknown) => console.error(`transfer: a moved workspace's events wait for its next one: ${error instanceof Error ? error.message : String(error)}`));
    return summary;
  } catch (error) {
    // What it put in the store goes, once the rows surely aren't in: a refusal rolled their transaction back. Not
    // under another instance's feet either: one that took the run over writes the same paths again.
    // A history's rows commit batch by batch, and may name its attachments: they stay, and its retry writes them again.
    const full = disk !== undefined && diskFull(error);
    const rolledBack = !history && (!loading || error instanceof Problem || full) || error instanceof TransferError || limitRefusal(error) !== undefined;
    // The attachments still being written end first, so none lands after its drop.
    await attachments.settled().catch(() => {});
    if (rolledBack && !signal?.aborted && !(error instanceof Lost)) await store.dropAll(put).catch(() => {});
    throw full ? noDiskSpace() : error;
  } finally {
    stage.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * A moved workspace's older history (HISTORY_TABLES), into the team its move opened, which stays open and working
 * meanwhile: each batch in a short transaction of its own, beside the team's own writes, taking no writer's turn. Its
 * rows are older than any the team changes and have keys, so a batch loaded again (the history taken up again, or a row
 * the move carried too) keeps the team's row. The events notify their followers, whose cursors are past them already.
 */
async function loadHistory(
  service: Service,
  team: string,
  run: Run,
  stage: Database,
  names: string[],
  staged: Map<string, { columns: string[] }>,
  counts: Map<string, number>,
  placed: Map<HubExportArea, HubExportFile[]>,
  skipped: string[],
  signal: AbortSignal | undefined,
  step: (what: string) => void,
  progress: (p: Progress) => void,
): Promise<ImportSummary> {
  const bounds = importBounds(service);
  const total = [...counts.values()].reduce((n, c) => n + c, 0);
  step("loading the older history");
  progress({ step: "loading", done: 0, total });
  const cloud = await service.db.transaction(team, (tx) => cloudTables(tx, names));
  const order = (name: string) => HISTORY_TABLES.indexOf(name);
  const copied = names.filter((name) => cloud.has(name)).sort((a, b) => order(a) - order(b));
  let done = 0;
  const nul: Record<string, number> = {};
  for (const name of copied) {
    const table = cloud.get(name) as CloudTable;
    const batches = batchesOf(stage, name, (staged.get(name) as { columns: string[] }).columns, table, 0, true, { rows: bounds.historyRows, chars: HISTORY_BATCH_CHARS });
    const each = async (tx: Tx, batch: { sql: string; rows: Record<string, unknown>[]; nul: number }) => {
      if (signal?.aborted) throw signal.reason;
      if (batch.nul > 0) nul[name] = (nul[name] ?? 0) + batch.nul;
      if (name === "time_spans") {
        await lockTimeWriter(tx);
        await changedHours(tx, batch.rows.map((row) => Number(row.start_ms)));
      }
      await tx.unsafe(batch.sql, [batch.rows]);
      done += batch.rows.length;
      progress({ step: "loading", done, total });
      await bounds.landed(name);
    };
    if (name === "artifact_versions") {
      // Numbered past by the team's own versions and loaded in one transaction, its names locked meanwhile.
      await service.db.transaction(team, async (tx) => {
        await loadedOf(tx, run, false);
        await numberedPast(tx, team, stage, await openedAt(tx, run));
        for (const batch of batches) await each(tx, batch);
      });
    } else {
      for (const batch of batches) {
        const began = performance.now();
        await service.db.transaction(team, async (tx) => {
          await loadedOf(tx, run, false);
          await each(tx, batch);
        });
        await bounds.rest(performance.now() - began);
      }
    }
    await service.db.transaction(team, (tx) => countersOf(tx, stage, name, table));
    if (name === "time_labels") await relabel(service, team, stage, signal);
    if (name === "chat_messages") {
      // A chat opened since the move had its search words filled down from its newest message then: the older ones
      // here now are filled too.
      const tops = stage.query<{ machineId: string; projectId: string; top: number }, []>("SELECT machine_id AS machineId, project_id AS projectId, max(seq) AS top FROM chat_messages GROUP BY 1, 2").all();
      await service.db.transaction(team, (tx) => refill(tx, tops));
    }
  }
  // The Usage page folds agents, messages and runs from the last one it read on: the older ones, here now, are folded again.
  const folded = [
    ["tasks", ["tasks", "facts_daily"]],
    ["workstreams", ["orders", "facts_daily"]],
    ["chat_messages", ["chat", "facts_daily"]],
    ["requests", ["requests", "requests_open", "facts_daily"]],
    ["time_spans", ["review_spans", "review_spans_open", "run_spans"]],
  ]
    .filter(([name]) => copied.includes(name as string))
    .flatMap(([, sources]) => sources as string[]);
  await service.db.transaction(team, async (tx) => {
    if (counts.get("time_spans")) await scheduleBotHours(tx);
    await placesFound(tx);
    await lockUsage(tx);
    await tx`delete from usage_cursors where source = 'run_history'`;
    await dropMissingRuns(tx);
    if (!folded.length) return;
    const uniq = [...new Set(folded)];
    await tx`delete from usage_cursors where source = any(${tx.array(uniq, "text")})`;
    if (uniq.includes("facts_daily")) await tx`delete from usage_facts_daily`;
    await scheduleUsageBackfill(tx);
  });
  for (const [name, n] of Object.entries(nul)) skipped.push(`a NUL character in ${plural(n, "row")} of ${name}, which Postgres doesn't keep: it was taken out`);
  const summary = {
    tables: copied.length,
    rows: copied.reduce((n, name) => n + (counts.get(name) ?? 0), 0),
    files: [...placed].map(([area, f]) => ({ area, files: f.length, bytes: f.reduce((n, x) => n + x.bytes, 0) })),
    machines: [],
    people: [],
    secrets: false,
    skipped,
  } satisfies ImportSummary;
  progress({ step: "finishing", done: total, total });
  const ended = await service.db.transaction(team, (tx) => endRun(tx, service.clock.now(), run.runId, { summary }, run.worker));
  if (!ended) throw new Lost(run.runId);
  return summary;
}

/**
 * A history's artifact versions keep their numbers, and the team's own stay its newest. A name the move brought no
 * version of (all were older than its cut) that the team published to since got its versions numbered from 1
 * (src/artifacts/artifacts.ts `keepVersion`): those would take the history's numbers, the history's would be passed
 * over as already there, and an older version would show as the newest. So, with each of the history's names locked
 * as a publish locks it until the history's versions are in (one transaction), the versions the team published since
 * the move opened it (`openedMs`, on this service's clock as a publish's) of a name whose lowest is at or under the
 * history's newest are numbered on past it, in their order. A history taken up again finds them past it already.
 */
async function numberedPast(tx: Tx, team: string, stage: Database, openedMs: number): Promise<void> {
  const tops = stage.query<{ m: string; p: string; n: string; top: number }, []>("SELECT machine_id AS m, project_id AS p, name AS n, max(version) AS top FROM artifact_versions GROUP BY 1, 2, 3").all();
  if (tops.length === 0 || openedMs <= 0) return;
  const [m, p, n, top] = [tx.array(tops.map((t) => t.m), "text"), tx.array(tops.map((t) => t.p), "text"), tx.array(tops.map((t) => t.n), "text"), tx.array(tops.map((t) => String(t.top)), "text")];
  await tx`select pg_advisory_xact_lock(hashtextextended('artifact ' || ${team} || ' ' || h.m || '/' || h.p || '/' || h.n, 0)) from unnest(${m}::text[], ${p}::text[], ${n}::text[]) as h(m, p, n)`;
  // Through negatives first: each row moves once, and none takes a number another still holds.
  await tx`
    update artifact_versions a set version = -(a.version + s.by)
    from (select a.machine_id, a.project_id, a.name, h.top - min(a.version) + 1 as by
      from artifact_versions a join unnest(${m}::text[], ${p}::text[], ${n}::text[], ${top}::bigint[]) as h(m, p, n, top)
        on a.machine_id = h.m and a.project_id = h.p and a.name = h.n
      where a.at_ms >= ${openedMs} group by a.machine_id, a.project_id, a.name, h.top having min(a.version) <= h.top) s
    where a.machine_id = s.machine_id and a.project_id = s.project_id and a.name = s.name and a.at_ms >= ${openedMs}`;
  await tx`update artifact_versions set version = -version where version < 0`;
}

/** Labels relabel matches per statement. */
const RELABEL_BATCH = 5_000;
/**
 * The most of a history's spans one of relabel's transactions moves to the team's label. A label the team uses every
 * day (a tool's) has many spans in a history, and each one moved is a new row in every index of time_spans. All of a
 * batch's spans in one statement would hold a transaction connection far too long on a large history.
 */
const RELABEL_ROWS = 1_000;

/**
 * A history's time labels the team made again meanwhile, under its own id (the same text, so the same hash, which is
 * the team's key for a label): the history's spans that name the history's id take the team's. Its spans went in
 * first, so none waits for a label the hourly prune might take as unused (src/status/time/store.ts `prune`).
 *
 * The labels made again are found first, by their hashes; then their spans are moved a few at a time, each found by
 * the label's index (`time_spans_by_label`), with a rest after each transaction as the history's loads have. Matched
 * with the spans in one statement, the planner would read every team's spans for each batch of labels.
 */
async function relabel(service: Service, team: string, stage: Database, signal: AbortSignal | undefined): Promise<void> {
  const bounds = importBounds(service);
  const labels = stage.query<{ id: number; hash: string }, []>("SELECT id, hex(hash) AS hash FROM time_labels ORDER BY id").all();
  const again: { from: string; to: string }[] = [];
  for (let at = 0; at < labels.length; at += RELABEL_BATCH) {
    if (signal?.aborted) throw signal.reason;
    const some = labels.slice(at, at + RELABEL_BATCH);
    again.push(
      ...(await service.db.transaction(team, (tx) => tx<{ from: string; to: string }[]>`
        select m.id::text as "from", l.id::text as "to"
        from unnest(${tx.array(some.map((l) => String(l.id)), "text")}::bigint[], ${tx.array(some.map((l) => l.hash), "text")}::text[]) as m(id, hash)
        join time_labels l on l.hash = decode(m.hash, 'hex')
        where l.id <> m.id`)),
    );
  }
  for (let at = 0; at < again.length; at += RELABEL_BATCH) {
    const some = again.slice(at, at + RELABEL_BATCH);
    for (;;) {
      if (signal?.aborted) throw signal.reason;
      const began = performance.now();
      const moved = await service.db.transaction(team, async (tx) => {
        await lockTimeWriter(tx);
        const rows = await tx<{ start_ms: string }[]>`
          with pick as (
            select s.id, m.to_id from unnest(${tx.array(some.map((l) => l.from), "text")}::bigint[], ${tx.array(some.map((l) => l.to), "text")}::bigint[]) as m(from_id, to_id)
            cross join lateral (select id from time_spans where label_id = m.from_id limit ${bounds.relabelRows}) s
            limit ${bounds.relabelRows})
          update time_spans s set label_id = pick.to_id from pick where s.id = pick.id returning s.start_ms`;
        if (rows.length) await changedHours(tx, rows.map((row) => Number(row.start_ms)));
        return rows.length;
      });
      if (moved < bounds.relabelRows) break;
      await bounds.rest(performance.now() - began);
    }
  }
}

/**
 * The cloud's followers of the event log (the chat's, push's, the leads' and the tasks') start after the file's events, as a
 * hub's start begins its in-memory followers at the log's head: the hub has already acted on them (a chat message
 * held, a project's requests closed), and must not again. The usage gate's state is made again from the log, as the
 * hub's start makes it.
 */
export async function followFromHead(tx: Tx): Promise<void> {
  const [head] = await tx<{ seq: string }[]>`select coalesce(max(seq), 0) as seq from events`;
  await followFrom(tx, Number(head?.seq ?? 0));
}

/** Whose folders and repositories the moved work names, for what a limited bot did before the move (fleetd engine/migrations, `bot_places`). */
export const placesFound = (tx: Tx) => tx`select fleetd_bot_places_found((nullif(current_setting('fleetd.team', true), ''))::uuid)`;

/**
 * The time and metrics writers' turns, before a load's transaction empties or fills a table: the carried tables
 * include theirs and their cursors, and every writer of those takes its lock first (src/status/time/store.ts), time
 * before metrics as a bot's erase does (src/projects/erase.ts). A closed team runs no other job, but one let in just
 * before it closed may still be writing.
 */
export async function writersTurn(tx: Tx): Promise<void> {
  await lockTimeWriter(tx);
  await lockMetricsWriter(tx);
}

/** The followers start after `seq`: before the file's events land, at the file's last, so none acts on one as it lands. */
async function followFrom(tx: Tx, seq: number): Promise<void> {
  await tx`insert into chat_follow (cursor, due) values (${seq}, false) on conflict (team_id) do update set cursor = excluded.cursor, due = false`;
  await tx`insert into push_follow (id, seq, sent) values (1, ${seq}, '[]') on conflict (team_id, id) do update set seq = excluded.seq, sent = '[]'`;
  await tx`delete from usage_state`;
  await tx`insert into lead_follow (cursor, due) values (${seq}, false) on conflict (team_id) do update set cursor = excluded.cursor, due = false`;
  await tx`insert into task_follow (cursor) values (${seq}) on conflict (team_id) do update set cursor = excluded.cursor`;
}

/**
 * The team's own owner, who signed in and made it, is the file's first owner once its people are in: their sign-in
 * and their devices move to that person, as the hub gives its devices to the owner that came with an export. A file
 * with no owner keeps the team's.
 */
async function adoptOwner(tx: Tx, before: { person_id: string; name: string; role: string; created_ms: string; removed_ms: string | null; tz: string | null }[]): Promise<void> {
  const [owner] = await tx<{ person_id: string }[]>`select person_id from people where role = 'owner' and removed_ms is null order by created_ms, person_id limit 1`;
  if (!owner) {
    for (const p of before) {
      await tx`insert into people (person_id, name, role, created_ms, removed_ms, tz) values (${p.person_id}, ${p.name}, ${p.role}, ${p.created_ms}, ${p.removed_ms}, ${p.tz})
        on conflict do nothing`;
    }
    return;
  }
  // Only the importing owner's own sign-in and devices move to the imported hub's first owner (`takesMove` and
  // `undoMove` ensure no other active person remains before import, and `agent_keys` is not carried in exports).
  // Any stray orphaned rows belonging to other people are dropped/revoked rather than reassigned to the owner.
  const prevOwner = before.find((p) => p.role === "owner" && p.removed_ms === null);
  if (prevOwner && prevOwner.person_id !== owner.person_id) {
    await accountMoved(tx, prevOwner.person_id, owner.person_id);
    await tx`update agent_keys set person_id = ${owner.person_id} where kind = 'human' and person_id = ${prevOwner.person_id}`;
  }
  await strayAccounts(tx);
  await tx`update agent_keys set revoked_ms = coalesce(revoked_ms, (extract(epoch from now()) * 1000)::bigint)
    where kind = 'human' and person_id is not null and person_id not in (select person_id from people)`;
}

/**
 * The hub's override files as rows of prompt_overrides; a project's by the hub's hash of its ref. One under the id a
 * release renamed goes under the new id, its base with it, as the hub moves the file at its start (prompts/store.ts
 * `moveRenamed`); unless the export has one under the new id at the same level, which is the one in effect, and the
 * old one stays as it is.
 */
export async function placePrompts(tx: Tx, staged: Staged[], prompts: Small[], renamed: ReadonlyMap<string, string>, nowMs: number, skipped: string[]): Promise<void> {
  if (prompts.length === 0) return;
  const projectList = staged.map((p) => ({ machineId: p.machine_id, projectId: p.project_id }));
  const projects = new Map(staged.map((p) => [projectKey(p.machine_id, p.project_id), { machineId: p.machine_id, projectId: p.project_id }]));
  const names = new Set(prompts.map((p) => p.name));
  let lost = 0;
  for (const prompt of prompts) {
    const { name, modifiedMs } = prompt;
    const text = new TextDecoder().decode(await readSmall(prompt));
    const global = /^([A-Za-z0-9._-]+)\.md$/.exec(name);
    const scoped = /^projects\/([0-9a-f]{16})\/([A-Za-z0-9._-]+)\.md$/.exec(name);
    const project = scoped ? projects.get(scoped[1] as string) : undefined;
    const file = global?.[1] ?? (project ? scoped?.[2] : undefined);
    if (file === undefined) {
      lost++;
      continue;
    }
    const now = renamed.get(file);
    const moves = now !== undefined && !names.has(name.slice(0, name.length - file.length - 3) + `${now}.md`);
    const id = moves ? now : file;
    const parsed = parsePrompt(text);
    const body = parsed.text;
    // Older hub exports may still carry instructions.md files: migrate them into memory instead of prompt_overrides.
    if (id === "instructions") {
      await migrateInstructionsToMemory(tx, projectList, project, body, Number.isFinite(modifiedMs) ? (modifiedMs as number) : nowMs);
      continue;
    }
    const base = moves && parsed.base?.startsWith(`${file}@`) ? `${now}${parsed.base.slice(file.length)}` : parsed.base;
    await tx`insert into prompt_overrides (machine_id, project_id, id, text, base) values (${project?.machineId ?? ""}, ${project?.projectId ?? ""}, ${id}, ${body}, ${base})
      on conflict (team_id, machine_id, project_id, id) do update set text = excluded.text, base = excluded.base`;
  }
  if (lost > 0) skipped.push(`${plural(lost, "prompt file")} of a bot the export doesn't hold`);
}

export type Small = { name: string; data: Uint8Array | Blob; sha256: string; modifiedMs?: number };

async function readSmall(file: Small): Promise<Uint8Array> {
  if (file.data instanceof Uint8Array) return file.data;
  const bytes = await file.data.bytes();
  if (sha256Hex(bytes) !== file.sha256) throw damaged(`${file.name} changed since it was checked`);
  return bytes;
}

type Staged = { machine_id: string; project_id: string };

/** The project a hub's folder `<machine>/<project dir>` is, among the file's projects. */
function projectAt(staged: Staged[], machineId: string, dirName: string): { machineId: string; projectId: string } | undefined {
  const p = staged.find((s) => s.machine_id === machineId && projectDirName({ machineId: s.machine_id, projectId: s.project_id }) === dirName);
  return p && { machineId: p.machine_id, projectId: p.project_id };
}

/** A piece of a recording, written to the store, its row to come with the import's rows. */
export type Piece = { session: string; file: RecordingFileName; offset: number; bytes: number };
/** A recording's pieces written at a time, each RECORDING_PART_BYTES. */
const PIECES_AT_ONCE = 8;

/**
 * A recording's file as the session's pieces (src/browser/store.ts), RECORDING_PART_BYTES each as it is read, checked
 * against the manifest as it goes by: their objects written now, a few at a time, their rows returned for the import's
 * transaction.
 */
export async function placeRecording(write: (puts: Put[]) => Promise<void>, session: string, kind: RecordingFileName, path: string, f: HubExportFile, body: AsyncGenerator<Uint8Array>): Promise<Piece[]> {
  const hash = createHash("sha256");
  const pieces: Piece[] = [];
  let batch: Put[] = [];
  let held = new Uint8Array(RECORDING_PART_BYTES);
  let fill = 0;
  let offset = 0;
  const cut = async (last: boolean) => {
    if (fill > 0) {
      batch.push({ path: pieceOf(session, kind, offset), data: held.slice(0, fill), type: RECORDING_FILES[kind].mime });
      pieces.push({ session, file: kind, offset, bytes: fill });
      offset += fill;
      fill = 0;
    }
    if (batch.length > 0 && (last || batch.length === PIECES_AT_ONCE)) {
      await write(batch);
      batch = [];
    }
  };
  for await (const chunk of body) {
    hash.update(chunk);
    for (let at = 0; at < chunk.length; ) {
      const n = Math.min(chunk.length - at, held.length - fill);
      held.set(chunk.subarray(at, at + n), fill);
      fill += n;
      at += n;
      if (fill === held.length) await cut(false);
    }
  }
  await cut(true);
  held = new Uint8Array(0);
  if (offset !== f.bytes || hash.digest("hex") !== f.sha256) throw damaged(`${path} changed since it was checked`);
  return pieces;
}

/**
 * The hub's memory files as rows of memory_files: `user.md` and `user/<topic>.md`, `people/<person>.md` and
 * `people/<person>/<topic>.md` (a user topic's row named `topics/<topic>.md`), `<machine>/<project dir>/<name>`.
 */
export async function placeMemory(tx: Tx, staged: Staged[], files: Small[], now: number, skipped: string[]): Promise<void> {
  let lost = 0;
  for (const f of files) {
    const parts = f.name.split("/");
    let key: [string, string, string, string] | undefined;
    if (f.name === USER_FILE) key = ["", "", "", USER_FILE];
    else if (parts.length === 2 && parts[0] === PEOPLE_DIR && parts[1]?.endsWith(".md")) key = ["", "", parts[1].slice(0, -3), USER_FILE];
    else if (parts.length === 2 && parts[0] === SHARED_TOPICS_DIR && parts[1]?.endsWith(".md")) key = ["", "", "", `topics/${parts[1]}`];
    else if (parts.length === 3 && parts[0] === PEOPLE_DIR && parts[2]?.endsWith(".md")) key = ["", "", parts[1] as string, `topics/${parts[2]}`];
    else if (parts.length === 3 && parts[2]?.endsWith(".md")) {
      const project = projectAt(staged, parts[0] as string, parts[1] as string);
      if (project) key = [project.machineId, project.projectId, "", parts[2]];
    }
    if (!key) {
      lost++;
      continue;
    }
    const [m, p, person, name] = key;
    await tx`insert into memory_files (machine_id, project_id, person_id, name, text, updated_ms)
      values (${m}, ${p}, ${person}, ${name}, ${new TextDecoder().decode(await readSmall(f))}, ${Number.isFinite(f.modifiedMs) ? (f.modifiedMs as number) : now})
      on conflict (team_id, machine_id, project_id, person_id, name) do update set text = excluded.text, updated_ms = excluded.updated_ms`;
  }
  if (lost > 0) skipped.push(`${plural(lost, "memory file")} of a bot the export doesn't hold`);
}

/** The usual JSON array of [name, base64] pairs. A local folder larger than a batch is
 * counted and hashed a file at a time, then read the same way for the disk store. */
async function skillBundle(files: Small[], batchBytes: number): Promise<{ sha256: string; data: Uint8Array | Streamed }> {
  async function* chunks() {
    yield Buffer.from("[");
    for (const [i, file] of files.entries()) {
      if (i) yield Buffer.from(",");
      yield Buffer.from(JSON.stringify([file.name, Buffer.from(await readSmall(file)).toString("base64")]));
    }
    yield Buffer.from("]");
  }
  const hash = createHash("sha256");
  let length = 0;
  let held: Uint8Array[] | undefined = [];
  for await (const chunk of chunks()) {
    hash.update(chunk);
    length += chunk.length;
    if (length > batchBytes) held = undefined;
    held?.push(chunk);
  }
  const sha256 = hash.digest("hex");
  return { sha256, data: held ? Buffer.concat(held) : { sha256, length, chunks } };
}

/** A skill folder of the file, as a row of `skills` and its other files' bundle. */
export type SkillFolder = { m: string; p: string; name: string; md: Small; install: unknown; files: string[]; bundle?: string };

/**
 * The hub's skill folders (`global/<name>/…`, `projects/<machine>/<project dir>/<name>/…`) as the artifacts area keeps
 * skills: the SKILL.md in the row, where it was installed from, and the other files one object (`skills/<sha256 of
 * the bundle>`). Their versions come with the rows of skill_versions.
 */
export async function skillFolders(staged: Staged[], files: Small[], skipped: string[], write: (puts: Put[]) => Promise<void>, batchBytes: number): Promise<SkillFolder[]> {
  const folders = new Map<string, { m: string; p: string; name: string; files: Small[] }>();
  let lost = 0;
  for (const f of files) {
    const parts = f.name.split("/");
    let at: { m: string; p: string; name: string; rest: string[] } | undefined;
    if (parts[0] === "global" && parts.length >= 3) at = { m: "", p: "", name: parts[1] as string, rest: parts.slice(2) };
    else if (parts[0] === "projects" && parts.length >= 5) {
      const project = projectAt(staged, parts[1] as string, parts[2] as string);
      if (project) at = { m: project.machineId, p: project.projectId, name: parts[3] as string, rest: parts.slice(4) };
    }
    if (!at || !isSkillName(at.name)) {
      lost++;
      continue;
    }
    const key = `${at.m}\0${at.p}\0${at.name}`;
    const folder = folders.get(key) ?? { m: at.m, p: at.p, name: at.name, files: [] };
    folders.set(key, folder);
    folder.files.push({ ...f, name: at.rest.join("/") });
  }
  const out: SkillFolder[] = [];
  let bundles: Put[] = [];
  let bytes = 0;
  for (const k of folders.values()) {
    const md = k.files.find((f) => f.name === SKILL_FILE);
    if (!md) {
      lost += k.files.length;
      continue;
    }
    const installFile = k.files.find((f) => f.name === INSTALL_FILE);
    const others = k.files.filter((f) => f !== md && f !== installFile).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    let install: unknown = null;
    if (installFile) {
      try {
        install = JSON.parse(new TextDecoder().decode(await readSmall(installFile)));
      } catch {
        throw damaged(`the skill ${k.name}'s ${INSTALL_FILE} isn't JSON`);
      }
    }
    const folder: SkillFolder = { m: k.m, p: k.p, name: k.name, md, install, files: others.map((f) => f.name) };
    out.push(folder);
    if (others.length === 0) continue;
    const { sha256, data } = await skillBundle(others, batchBytes);
    folder.bundle = sha256;
    bundles.push({ path: ["skills", sha256], data, type: "application/json", same: true });
    bytes += data.length;
    if (bytes >= batchBytes) {
      await write(bundles);
      bundles = [];
      bytes = 0;
    }
  }
  if (bundles.length) await write(bundles);
  if (lost > 0) skipped.push(`${plural(lost, "skill file")} of a bot the export doesn't hold, or of no skill`);
  return out;
}

/** The skill folders' rows, their bundles already in the store. */
export async function placeSkills(tx: Tx, folders: SkillFolder[], now: number): Promise<void> {
  for (const k of folders) {
    const text = new TextDecoder().decode(await readSmall(k.md));
    await tx`insert into skills (machine_id, project_id, name, text, install, files, bundle_sha, updated_ms)
      values (${k.m}, ${k.p}, ${k.name}, ${text}, ${k.install}::jsonb, ${JSON.stringify(k.files)}::text::jsonb, ${k.bundle ?? null},
        ${Number.isFinite(k.md.modifiedMs) ? (k.md.modifiedMs as number) : now})`;
  }
}
