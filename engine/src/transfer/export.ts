// A team's export: the file `fleetd export` writes on a hub (fleetd/hub/transfer/format), which `fleetd import`
// loads into a fresh hub. The hub reads its rows in one read transaction beside the running hub; here each carried
// table is read a page at a time in the order of its primary key, each page in a transaction of its own that ends
// before the page is written out, and the rows go out a part at a time. No transaction is open while the download
// waits on the person's side or on the store. Holding one cursor in a single transaction across every table risks
// long-running backend termination and blocks the team's other work meanwhile. So the rows are not the team
// at one moment: a page is the table as it was when it was read, while the team writes on. A row is carried at most
// once (the next page starts after the last key read), one written after its table was read is not carried, and
// each table's counter is read after every row, so it is past every id carried. The files come after, an object at
// a time, read in slices: nothing is held whole, so memory doesn't grow with the team. The next slices are read while
// one is written, at most READS_AHEAD of them and AHEAD_BYTES between them (`readAhead`), still written in order.
//
// What the hub keeps elsewhere, and where it comes from here:
// - attachments/<sha256>: the team's objects `attachments/<sha256>`.
// - browser/<session>/<file>, a recorded session's files: its pieces (`browser/<session>/<file>/<offset>`) end to end.
// - memory/, skills/ and prompts/: rows of memory_files, skills (a folder's other files from its bundle object) and
//   prompt_overrides, written as the hub's files in its folders.
// - an artifact version's content, in the hub's row: the object `artifacts/<sha256>` its row names, put back in the row.
// - a value sealed to the hub's box key: here sealed under the team's key (src/vault/team_keys.ts `seal`), opened
//   with it and sealed under the export's key, as the hub does with its box key.
// - a vault item's data key, wrapped by the hub's root key: here by the team's vault key, wrapped again under the
//   export's key; the item's own ciphertext is untouched.
// Only the team's owner and the service's operator export a team. An owner's export leaves out what belongs to other
// people (their own vault items and sign-ins: ./private.ts) and says so; the operator's is the team's whole, without
// secrets.
import type { HubExportArea, HubExportFile, HubExportHeader, HubExportMachine, HubExportManifest, HubExportRow, HubExportTable, HubExportTablePart } from "fleetd/contracts";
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
} from "fleetd/hub/transfer/format";
import { EXPORT_KEY_ID, itemToExport, PASSPHRASE_MIN, sealValue } from "fleetd/hub/transfer/seal";
import { AREAS, CARRIED, machineRow, ROWS_LEFT_OUT, SEALED, type SealedColumns, SECRET_TABLES, VAULT_ITEMS } from "fleetd/hub/transfer/tables";
import { TarWriter } from "fleetd/hub/transfer/tar";
import { SKILL_FILE } from "fleetd/hub/skills/frontmatter";
import { INSTALL_FILE } from "fleetd/hub/skills/kept";
import { RECORDING_FILES, type RecordingFileName } from "fleetd/shared/screens_wire";
import type { Service, Tx } from "../area.ts";
import { objects, type Objects } from "../artifacts/objects.ts";
import { bundleFiles } from "../artifacts/skills.ts";
import { pieceOf } from "../browser/store.ts";
import { builtFrom, serviceName } from "../plugs/frame.ts";
import { lockUsage } from "../status/usage/fold.ts";
import { open as openSealed, type TeamKey, vaultKey } from "../vault/team_keys.ts";
import { newSecrets } from "./kdf.ts";
import { exportAs, leftOutLines, ownerPage, ownMemory, ownRows } from "./private.ts";
import { exportLines as githubLines, NOT_CARRIED as GITHUB_NOT_CARRIED } from "../github/transfer.ts";
import { beginRun, bytesAfter, endRun, kdfTurn, keepAlive, Problem } from "./runs.ts";
import { type CloudTable, cloudTables, hubTables, memoryFile, promptFile, promptText, quoted, schemaAtPin, skillDir } from "./shape.ts";

/** Rows of a table read in one transaction (a page), and an object's bytes read at a time. */
export const PAGE_ROWS = 500;
export const SLICE_BYTES = 2 * 1024 * 1024;

export type ExportOptions = {
  /** What the person typed: the file's secrets are sealed under it. Absent: they are left out (`--no-secrets`). */
  passphrase?: string;
  /** scrypt's cost, for tests. */
  kdfN?: number;
  /**
   * The person exporting, with an owner's key: what belongs to other people is left out (./private.ts). Absent (the
   * operator): the team's whole, without secrets.
   */
  person?: string;
  /** Told the run's id once it is begun. */
  onRun?: (runId: string) => void;
  /** False: the screen recordings' files stay behind (their sessions' rows still go), counted in `recordingsLeft`. */
  recordings?: boolean;
  /** Told as the export goes, as the hub's: tables written of all, then the attachments' bytes copied of all. */
  progress?: (p: { step: "rows" | "files"; done: number; total: number }) => void;
};

export type ExportSummary = {
  tables: number;
  rows: number;
  files: { area: HubExportArea; files: number; bytes: number }[];
  machines: HubExportMachine[];
  secrets: boolean;
  skipped: string[];
  /** What belongs to other people, left out of an owner's export, a line each. */
  leftOut: string[];
  /** With `recordings: false`: the recordings' files left behind, and their bytes. */
  recordingsLeft?: { files: number; bytes: number };
};

type Sealing = { key: Uint8Array; vault?: TeamKey };
type Raw = Record<string, unknown>;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export const shortPassphrase = () => new Problem(400, "invalid", `The passphrase is at least ${PASSPHRASE_MIN} characters.`, "Choose a longer one.");

/** A cloud value as the hub's column holds it: a bytea as bytes, jsonb as its text, a boolean as 0 or 1. */
function hubValue(value: unknown, type: string | undefined): unknown {
  if (value === null || value === undefined) return null;
  if (type === "bytea" && typeof value === "string") return new Uint8Array(Buffer.from(value.replace(/^\\x/, ""), "hex"));
  if (type === "jsonb") return JSON.stringify(value);
  return value;
}

/** A sealed value of the row, opened with the team's key and sealed under the export's; undefined when it doesn't open. */
async function sealedRow(at: { tx: Tx; service: Service }, table: string, spec: SealedColumns, raw: Raw, row: HubExportRow, key: Uint8Array): Promise<HubExportRow | undefined> {
  const binding = (column: string) => ({ table, column, row: spec.key.map((k) => raw[k] as string | number | null) });
  const reseal = async (column: string, sealed: Uint8Array) => {
    const plain = await openSealed(at, sealed);
    return plain ? sealValue(key, binding(column), plain) : undefined;
  };
  for (const column of [...(spec.blob ?? []), ...(spec.base64 ?? [])]) {
    const value = raw[column];
    if (value === null || value === undefined) continue;
    const bytes = typeof value === "string" ? new Uint8Array(Buffer.from(value, "base64")) : (value as Uint8Array);
    const sealed = await reseal(column, bytes);
    if (sealed === undefined) return undefined;
    row[column] = { $sealed: sealed };
  }
  for (const { column, paths } of spec.json ?? []) {
    if (typeof raw[column] !== "string") continue;
    const doc = JSON.parse(raw[column] as string) as Record<string, unknown>;
    for (const path of paths) {
      let holder: Record<string, unknown> | undefined = doc;
      for (const part of path.slice(0, -1)) holder = holder?.[part] as Record<string, unknown> | undefined;
      const last = path[path.length - 1] as string;
      const value = holder?.[last];
      if (typeof holder !== "object" || holder === null || typeof value !== "string") continue;
      const sealed = await reseal(`${column}:${path.join(".")}`, new Uint8Array(Buffer.from(value, "base64")));
      if (sealed === undefined) return undefined;
      holder[last] = { $sealed: sealed };
    }
    row[column] = JSON.stringify(doc);
  }
  return row;
}

type SmallFile = { name: string; bytes: Uint8Array; modifiedMs?: number };
type Small = { memory: SmallFile[]; skills: SkillRow[]; prompts: SmallFile[] };
type Recording = { name: string; session: string; file: RecordingFileName; pieces: { offset: number; bytes: number }[]; bytes: number };

const utf8 = (text: string) => new TextEncoder().encode(text);

type SkillRow = { machine_id: string; project_id: string; name: string; text: string; install: unknown; bundle_sha: string | null; updated_ms: string };

/**
 * What the hub keeps as small files under its home, from the rows they are here: memory (`memory/`), the skills'
 * folders (`skills/`, a folder's other files from its bundle object) and prompt overrides (`prompts/`). The rows are
 * read in `tx`; the skills' bundles come from the store once it has ended (`skillFiles`).
 */
async function smallRows(tx: Tx, own: boolean): Promise<Small> {
  const memory = (await tx.unsafe<{ machine_id: string; project_id: string; person_id: string; name: string; text: string; updated_ms: string }[]>(
    `select machine_id, project_id, person_id, name, text, updated_ms from memory_files x ${own ? `where ${ownMemory()}` : ""} order by machine_id, project_id, person_id, name`,
  )).map((m) => ({
    name: memoryFile(m.machine_id, m.project_id, m.person_id, m.name),
    bytes: utf8(m.text),
    modifiedMs: Number(m.updated_ms),
  }));
  const skills = await tx.unsafe<SkillRow[]>(`select machine_id, project_id, name, text, install, bundle_sha, updated_ms from skills x order by machine_id, project_id, name`);
  const prompts = (await tx.unsafe<{ machine_id: string; project_id: string; id: string; text: string; base: string | null }[]>(
    `select machine_id, project_id, id, text, base from prompt_overrides x order by machine_id, project_id, id`,
  )).map((p) => ({
    name: promptFile(p.machine_id, p.project_id, p.id),
    bytes: utf8(promptText(p.text, p.base)),
  }));
  return { memory, skills, prompts };
}

/** The skills' folders' files: each one's SKILL.md, its install file, and its bundle's other files from the store. */
async function* skillFiles(store: Objects, rows: SkillRow[], skipped: string[]): AsyncGenerator<SmallFile> {
  for (const k of rows) {
    const dir = skillDir(k.machine_id, k.project_id, k.name);
    yield { name: `${dir}/${SKILL_FILE}`, bytes: utf8(k.text), modifiedMs: Number(k.updated_ms) };
    if (k.install) yield { name: `${dir}/${INSTALL_FILE}`, bytes: utf8(JSON.stringify(k.install, null, 2)) };
    const missing = () => skipped.push(`files of the skill ${dir} that the workspace's store no longer has`);
    for await (const [path, bytes] of bundleFiles(store, k.bundle_sha, missing)) yield { name: `${dir}/${path}`, bytes };
  }
}

/** The recorded sessions' files, as `<session>/<file>`, each its pieces end to end; one with a gap (an upload never finished) is left behind. */
async function recordingsOf(tx: Tx): Promise<Recording[]> {
  const rows = await tx.unsafe<{ session_id: string; file: string; offset: string; bytes: number }[]>(
    `select p.session_id, p.file, p."offset", p.bytes from browser_pieces p join browser_sessions x using (team_id, session_id)
    where x.state = 'recorded' order by p.session_id, p.file, p."offset"`,
  );
  const out: Recording[] = [];
  for (const row of rows) {
    const file = row.file as RecordingFileName;
    if (!(file in RECORDING_FILES)) continue;
    let last = out[out.length - 1];
    if (!last || last.session !== row.session_id || last.file !== file) {
      last = { name: `${row.session_id}/${RECORDING_FILES[file].name}`, session: row.session_id, file, pieces: [], bytes: 0 };
      out.push(last);
    }
    last.pieces.push({ offset: Number(row.offset), bytes: row.bytes });
    last.bytes += row.bytes;
  }
  return out.filter((r) => r.pieces.every((p, i) => p.offset === (i === 0 ? 0 : (r.pieces[i - 1] as { offset: number; bytes: number }).offset + (r.pieces[i - 1] as { bytes: number }).bytes)));
}

/**
 * A read of the store, started ahead of its turn (`readAhead`), and how many bytes its answer holds at most; a step
 * that reads nothing (a file's start) holds none.
 */
type Ahead<T> = { bytes: number; read: () => Promise<T> };

/**
 * `source`'s reads, their answers in its order, the next ones started while one waits its turn: at most `reads` at
 * once, holding at most `bytes` between them (one at least, however large it is). The store answers each read a
 * round trip away, so sequential chunk reads bottleneck throughput far below what the client can consume. A read that fails is
 * said when its turn comes; one ahead of a failure is left to end on its own.
 */
export async function* readAhead<T>(source: AsyncIterable<Ahead<T>> | Iterable<Ahead<T>>, reads: number, bytes: number): AsyncGenerator<T> {
  const it: AsyncIterator<Ahead<T>> | Iterator<Ahead<T>> = Symbol.asyncIterator in source ? source[Symbol.asyncIterator]() : source[Symbol.iterator]();
  const started: { bytes: number; answer: Promise<T> }[] = [];
  let held = 0;
  let waiting: Ahead<T> | undefined;
  let ended = false;
  for (;;) {
    while (!ended && started.length < reads) {
      if (!waiting) {
        const next = await it.next();
        if (next.done) {
          ended = true;
          break;
        }
        waiting = next.value;
      }
      if (started.length > 0 && held + waiting.bytes > bytes) break;
      const answer = waiting.read();
      answer.catch(() => {});
      started.push({ bytes: waiting.bytes, answer });
      held += waiting.bytes;
      waiting = undefined;
    }
    const first = started.shift();
    if (!first) return;
    held -= first.bytes;
    yield await first.answer;
  }
}

/** Reads of the store at once ahead of the file being written, and the bytes they hold at most between them. */
export const READS_AHEAD = 16;
export const AHEAD_BYTES = 16 * 1024 * 1024;
/** The attachments' sizes asked of the store at once, ahead of the one being written. */
const SIZES_AHEAD = 16;

/** The big files' steps, in the file's order: a file's start (or an attachment the store no longer has), then its bytes a read at a time. */
type FileStep =
  | { kind: "file"; area: "attachments" | "recordings"; name: string; size: number; reads: number }
  | { kind: "missing" }
  | { kind: "bytes"; bytes: Uint8Array | undefined };

const ready = (step: FileStep): Ahead<FileStep> => ({ bytes: 0, read: async () => step });

/**
 * The attachments' and recordings' steps: an attachment's slices (SLICE_BYTES each, its size read ahead too, so no
 * slice waits on a stat) and a recording's pieces (each at most RECORDING_PART_BYTES), each a read of its own.
 */
async function* fileSteps(store: Objects, attachments: string[], recordings: Recording[]): AsyncGenerator<Ahead<FileStep>> {
  const sizes = readAhead(
    attachments.map((sha256) => ({ bytes: 0, read: async () => ({ sha256, size: /^[0-9a-f]{64}$/.test(sha256) ? await store.size(["attachments", sha256]) : undefined }) })),
    SIZES_AHEAD,
    0,
  );
  for await (const { sha256, size } of sizes) {
    if (size === undefined) {
      yield ready({ kind: "missing" });
      continue;
    }
    const path = ["attachments", sha256];
    yield ready({ kind: "file", area: "attachments", name: sha256, size, reads: Math.ceil(size / SLICE_BYTES) });
    for (let at = 0; at < size; at += SLICE_BYTES) {
      const length = Math.min(SLICE_BYTES, size - at);
      yield { bytes: length, read: async () => ({ kind: "bytes", bytes: await store.slice(path, at, length, size) }) };
    }
  }
  for (const r of recordings) {
    yield ready({ kind: "file", area: "recordings", name: r.name, size: r.bytes, reads: r.pieces.length });
    for (const p of r.pieces) yield { bytes: p.bytes, read: async () => ({ kind: "bytes", bytes: await store.get(pieceOf(r.session, r.file, p.offset)) }) };
  }
}

/**
 * A file's bytes from `steps`: its next `reads` steps, ending early at one the store no longer has (the tar then
 * says it ended short). Once the tar has the file, `rest` takes the steps it left, so the next file starts at its
 * own. Only then: a file the download stopped in has no next file, and reading the rest of it (a recording can be
 * thousands of pieces) would only hold the team's run for bytes nobody gets.
 */
function fileBytes(steps: AsyncIterator<FileStep>, reads: number): { body: AsyncGenerator<Uint8Array>; rest: () => Promise<void> } {
  let left = reads;
  async function* body(): AsyncGenerator<Uint8Array> {
    while (left > 0) {
      left--;
      const next = await steps.next();
      if (next.done || next.value.kind !== "bytes") throw new Error("a file's reads ended before the file");
      const bytes = next.value.bytes;
      if (!bytes || bytes.length === 0) return;
      yield bytes;
    }
  }
  const rest = async () => {
    while (left-- > 0) if ((await steps.next()).done) break;
  };
  return { body: body(), rest };
}

/**
 * Writes the export of `team` to `write`, a chunk at a time (a chunk is the writer's until its promise resolves).
 * Holds the team's run while it writes: `busy` while another export or import of the team runs.
 */
export async function exportTeam(service: Service, team: string, write: (chunk: Uint8Array) => Promise<void>, options: ExportOptions = {}, keyId?: string): Promise<ExportSummary> {
  if (options.passphrase !== undefined && options.passphrase.length < PASSPHRASE_MIN) throw shortPassphrase();
  // The file's key is made with scrypt on this instance: once per team in a while, as an import's is opened.
  if (options.passphrase !== undefined) await kdfTurn(service, team);
  const runId = await service.db.transaction(team, async (tx) => {
    await lockUsage(tx);
    return beginRun(tx, service, team, "export", "running", keyId);
  });
  await bytesAfter(service, team);
  options.onRun?.(runId);
  const stop = keepAlive(service, team, runId);
  try {
    const summary = await writeExport(service, team, runId, write, options);
    await service.db.transaction(team, (tx) => endRun(tx, service.clock.now(), runId, { summary }));
    return summary;
  } catch (error) {
    const problem = error instanceof Problem ? error : new Problem(500, "failed", "The export stopped before its end.", "Export again.");
    await service.db.transaction(team, (tx) => endRun(tx, service.clock.now(), runId, { problem })).catch(() => {});
    throw error;
  } finally {
    stop();
  }
}

async function writeExport(service: Service, team: string, runId: string, write: (chunk: Uint8Array) => Promise<void>, options: ExportOptions): Promise<ExportSummary> {
  const tar = new TarWriter(write);
  const skipped: string[] = [];
  const createdAt = new Date(service.clock.now()).toISOString();
  const fleetd = `${serviceName()} ${builtFrom().version}`;
  const made = options.passphrase === undefined ? undefined : await newSecrets(service, options.passphrase, options.kdfN);
  const header: HubExportHeader = { createdAt, fleetd, format: FORMAT, ...(made ? { secrets: made.secrets } : {}), version: FORMAT_VERSION };
  const hub = hubTables();
  const tables: HubExportTable[] = [];
  const attachments = new Set<string>();
  const store = objects(service, team);
  let machines: HubExportMachine[] = [];
  let small: Small = { memory: [], skills: [], prompts: [] };
  let recordings: Recording[] = [];
  let recordingsLeft: ExportSummary["recordingsLeft"];
  let toCopy = 0;
  let leftOut: string[] = [];
  const own = options.person !== undefined;
  const headerBytes = jsonBytes(header);
  const headerPart = { path: HEADER_PATH, ...(await tar.entry(HEADER_PATH, headerBytes.length, headerBytes)) };
  /** A transaction of the team's, as the exporter when it is an owner (their rules in ./private.ts read it). */
  const read = <T>(work: (tx: Tx) => Promise<T>) =>
    service.db.transaction(team, async (tx) => {
      if (options.person !== undefined) await exportAs(tx, options.person);
      return await work(tx);
    });
  try {
    const sealing: Sealing | undefined = made ? { key: made.key } : undefined;
    const names = CARRIED.filter((name) => hub.has(name) && !GITHUB_NOT_CARRIED.includes(name) && (sealing || !SECRET_TABLES.includes(name)));
    const { cloud, keys } = await read(async (tx) => ({ cloud: await cloudTables(tx, names), keys: await primaryKeys(tx, names) }));
    const put = async (name: string, parts: HubExportTablePart[], part: ReturnType<PartWriter["end"]>) => {
      if (!part) return;
      const path = tablePartPath(name, parts.length + 1);
      parts.push({ path, rows: part.rows, ...(await tar.entry(path, part.gz.length, part.gz)) });
    };
    // Stream the hub's queue from the very same pages as the spans. A run still
    // open on its page must stay out even if it closes during the download.
    const queued = new PartWriter();
    const queueParts: HubExportTablePart[] = [];
    const written = names.filter((n) => cloud.has(n));
    for (const name of written) {
      options.progress?.({ step: "rows", done: tables.length, total: written.length });
      const columns = (hub.get(name) as { columns: string[] }).columns;
      if (name === "usage_runs_new") {
        await put(name, queueParts, queued.end());
        tables.push({ name, columns, rows: queueParts.reduce((n, p) => n + p.rows, 0), parts: queueParts });
        continue;
      }
      const key = keys.get(name);
      if (!key || key.length === 0) throw new Error(`${name} has no primary key after team_id to read it in pages by`);
      const left = ROWS_LEFT_OUT[name];
      const where = [...(left ? [`not (${left.where})`] : []), ...(own ? ownRows(name, columns) : [])];
      const writer = new PartWriter();
      const parts: HubExportTablePart[] = [];
      let rows = 0;
      let unopened = 0;
      let after: string[] | undefined;
      for (;;) {
        // The page's rows, carried in its transaction (a sealed value is opened with the team's key in it); then,
        // with no transaction open, an artifact version's content from the store and the parts written out.
        const page = await read(async (tx) => {
          // In the key's order from its index, never by sorting the rest of the table (see pageQuery).
          await tx`select set_config('enable_sort', 'off', true)`;
          const got = await tx.unsafe<({ r: Raw; pending?: boolean } & Record<`k${number}`, string>)[]>(pageQuery(name, key, where, after !== undefined), [team, ...(after ?? [])]);
          const carried: Carried[] = [];
          const raw = got.map(({ r }) => r);
          for (const r of options.person === undefined ? raw : await ownerPage(tx, name, raw, options.person)) {
            carried.push(await carry({ tx, service }, name, columns, cloud.get(name) as CloudTable, r, sealing, attachments));
          }
          const last = got[got.length - 1];
          const pending = name === "time_spans" ? got.filter((r) => r.pending).map((r) => r.r.id as number) : [];
          return { carried, pending, count: got.length, last: last && key.map((_, i) => last[`k${i}`] as string) };
        });
        for (const id of page.pending) await put("usage_runs_new", queueParts, queued.add({ span_id: id }));
        for (const c of page.carried) {
          if (!c) {
            unopened++;
            continue;
          }
          if (c.content !== undefined) {
            const bytes = await store.get(["artifacts", c.content]);
            if (bytes) c.row.content = new TextDecoder().decode(bytes);
          }
          rows++;
          await put(name, parts, writer.add(c.row));
        }
        if (page.count < PAGE_ROWS || !page.last) break;
        after = page.last;
      }
      await put(name, parts, writer.end());
      if (unopened > 0) skipped.push(`${plural(unopened, "row")} of ${name}: the workspace's keys don't open ${unopened === 1 ? "its secret" : "their secrets"}`);
      tables.push({ name, columns, rows, parts });
    }
    // Read after every row: each table's counter is past every id carried.
    await read(async (tx) => {
      // After a lost lease another instance could have resumed folding between
      // the queue and the sums. Never finish a file with that ambiguous snapshot.
      if (!(await tx`select 1 from transfer_runs where run_id = ${runId} and state = 'running' and alive_until >= now()`).length) {
        throw new Error("the export lost its lease before the tables were written");
      }
      // The numbers the hub keeps in sqlite_sequence: here each table's counter.
      const counters = new Map((await tx<{ name: string; value: string }[]>`select name, value from counters`).map((c) => [c.name, Number(c.value)]));
      for (const t of tables) {
        if (!hub.get(t.name)?.autoincrement) continue;
        const counter = [...(cloud.get(t.name)?.columns.values() ?? [])].find((c) => c.counter)?.counter;
        const value = counter === undefined ? undefined : counters.get(counter);
        if (value !== undefined) t.sequence = value;
      }
      machines = (await tx<{ data: { machineId: string; name: string } }[]>`select data from machines order by machine_id`).map(({ data }) => ({ machineId: data.machineId, name: data.name }));
      small = await smallRows(tx, own);
      recordings = await recordingsOf(tx);
      if (options.recordings === false) {
        recordingsLeft = { files: recordings.length, bytes: recordings.reduce((sum, r) => sum + r.bytes, 0) };
        recordings = [];
      }
      if (options.progress) {
        const [sum] = await tx<{ bytes: string }[]>`select coalesce(sum(bytes), 0) as bytes from (select distinct on (sha256) bytes from attachments order by sha256) each`;
        toCopy = Number(sum?.bytes ?? 0);
      }
      if (own) leftOut = await leftOutLines(tx);
      skipped.push(...(await githubLines(tx)));
    });
  } finally {
    made?.key.fill(0);
  }

  let n = 0;
  const writeSmall = async (entries: AsyncIterable<SmallFile> | SmallFile[]) => {
    const out: HubExportFile[] = [];
    for await (const f of entries) {
      const at = filePartPath(++n);
      out.push({ name: f.name, path: at, ...(f.modifiedMs === undefined ? {} : { modifiedAt: new Date(f.modifiedMs).toISOString() }), ...(await tar.entry(at, f.bytes.length, f.bytes)) });
    }
    return out;
  };
  // An update can drop the old bundle. Read it beside its row, before a long attachment download.
  const skills = await writeSmall(skillFiles(store, small.skills, skipped));
  const attached: HubExportFile[] = [];
  const recorded: HubExportFile[] = [];
  let missing = 0;
  // In the file's order, the next reads already on their way while one is written (`readAhead`).
  let copied = 0;
  options.progress?.({ step: "files", done: 0, total: toCopy });
  const steps = readAhead(fileSteps(store, [...attachments].sort(), recordings), READS_AHEAD, AHEAD_BYTES)[Symbol.asyncIterator]();
  for (;;) {
    const next = await steps.next();
    if (next.done) break;
    const step = next.value;
    if (step.kind === "missing") {
      missing++;
      continue;
    }
    if (step.kind !== "file") throw new Error("a file's bytes came before its start");
    const at = filePartPath(++n);
    const file = fileBytes(steps, step.reads);
    (step.area === "attachments" ? attached : recorded).push({ name: step.name, path: at, ...(await tar.entry(at, step.size, file.body)) });
    await file.rest();
    if (step.area === "attachments") options.progress?.({ step: "files", done: Math.min((copied += step.size), toCopy), total: toCopy });
    // Its reads go at once: without a collection after each file, memory grows with how many there are.
    Bun.gc(false);
  }
  if (missing > 0) skipped.push(`${plural(missing, "file")} of the attachments that the workspace's store no longer has`);
  const files: HubExportManifest["files"] = [
    { area: "attachments", files: attached },
    { area: "recordings", files: recorded },
    { area: "memory", files: await writeSmall(small.memory) },
    { area: "skills", files: skills },
    { area: "prompts", files: await writeSmall(small.prompts) },
  ];

  const manifest: HubExportManifest = {
    createdAt,
    files,
    fleetd,
    format: FORMAT,
    header: headerPart,
    machines,
    schema: schemaAtPin(),
    ...(made ? {} : { secretsLeftOut: true }),
    tables,
    version: FORMAT_VERSION,
  };
  const manifestBytes = jsonBytes(manifest);
  await tar.entry(MANIFEST_PATH, manifestBytes.length, manifestBytes);
  const sum = Buffer.from(`${sha256Hex(manifestBytes)}\n`);
  await tar.entry(MANIFEST_SUM_PATH, sum.length, sum);
  await tar.end();
  return {
    tables: tables.length,
    rows: tables.reduce((s, t) => s + t.rows, 0),
    files: files.map((f) => ({ area: f.area, files: f.files.length, bytes: f.files.reduce((s, x) => s + x.bytes, 0) })),
    machines,
    secrets: made !== undefined,
    skipped,
    leftOut,
    ...(recordingsLeft ? { recordingsLeft } : {}),
  };
}

/**
 * A row as the file carries it, and the store's object whose text is its `content` (an artifact version published
 * here), read once the page's transaction has ended; undefined for a row whose secret the workspace's keys don't open.
 */
type Carried = { row: HubExportRow; content?: string } | undefined;

/** A cloud row as the file carries the hub's. */
async function carry(
  at: { tx: Tx; service: Service },
  table: string,
  columns: string[],
  cloud: CloudTable,
  r: Raw,
  sealing: Sealing | undefined,
  attachments: Set<string>,
): Promise<Carried> {
  const raw: Raw = {};
  for (const column of columns) raw[column] = hubValue(r[column], cloud.columns.get(column)?.type);
  if (table === "attachments" && typeof raw.sha256 === "string") attachments.add(raw.sha256);
  // A version published here keeps its content in the store, its row naming it.
  const content = table === "artifact_versions" && raw.content === "" && typeof r.sha256 === "string" && !columns.includes("sha256") ? r.sha256 : undefined;
  if (table === "machines") return { row: { ...encodeRow(raw), data: machineRow(raw.data as string) } };
  const row = encodeRow(raw);
  if (!sealing) return { row, ...(content === undefined ? {} : { content }) };
  const spec = SEALED[table];
  if (spec) {
    const sealed = await sealedRow(at, table, spec, raw, row, sealing.key);
    return sealed && { row: sealed };
  }
  if (table === VAULT_ITEMS) {
    sealing.vault ??= await vaultKey(at);
    if (raw.key_id !== sealing.vault.id) return undefined;
    const sealed = itemToExport(sealing.vault.key, sealing.key, { itemId: raw.item_id as string, version: Number(raw.version) }, raw.sealed as Uint8Array);
    if (!sealed) return undefined;
    row.sealed = encodeValue(sealed);
    row.key_id = EXPORT_KEY_ID;
  }
  return { row, ...(content === undefined ? {} : { content }) };
}

type KeyColumn = { name: string; type: string };

/** Each table's primary key after `team_id` (every team's table starts with it): its columns and their types, in order. */
async function primaryKeys(tx: Tx, names: readonly string[]): Promise<Map<string, KeyColumn[]>> {
  const rows = await tx<{ table_name: string; column_name: string; type: string }[]>`
    select c.relname as table_name, a.attname as column_name, format_type(a.atttypid, a.atttypmod) as type
    from pg_index i join pg_class c on c.oid = i.indrelid
    cross join lateral unnest(i.indkey) with ordinality k(attnum, ord)
    join pg_attribute a on a.attrelid = c.oid and a.attnum = k.attnum
    where i.indisprimary and c.relnamespace = current_schema()::regnamespace and c.relname = any(string_to_array(${names.join(",")}, ','))
    order by c.relname, k.ord`;
  const out = new Map<string, KeyColumn[]>();
  for (const r of rows) {
    if (r.column_name === "team_id") continue;
    const key = out.get(r.table_name) ?? [];
    key.push({ name: r.column_name, type: r.type });
    out.set(r.table_name, key);
  }
  return out;
}

/**
 * A page of `table`'s rows ($1 the team), in the order of its primary key, through the key's index: the first page,
 * or with `after` the page after the key in $2… Each row as `r`, and its key's columns as text, `k0`, `k1`…
 *
 * Postgres estimates a row comparison by its first column only: `(team_id, …) > ($1, …)` within one team reads to it
 * as no rows left, so it would sort the rest of the team's rows for every page, and a large table's export would take
 * minutes. The key's first column is bounded on its own too, and the page's transaction turns sorting off, so the rows
 * come from the key's index in its order.
 */
function pageQuery(table: string, key: KeyColumn[], where: string[], after: boolean): string {
  const columns = key.map((k) => `x.${quoted(k.name)}`);
  const values = key.map((k, i) => `$${i + 2}::${k.type}`);
  const from = !after ? [] : key.length === 1 ? [`${columns[0]} > ${values[0]}`] : [`${columns[0]} >= ${values[0]}`, `(${columns.join(", ")}) > (${values.join(", ")})`];
  // Same exclusions as readRuns: a closed receipt (including a replay), or
  // a span the previous hub already included in the transferred sums.
  const pending = table !== "time_spans" ? "" : `case when x.kind = 1 and x.end_ms is not null then
    (x.id > (select coalesce(max(n), 0) from usage_cursors where source = 'imported_runs')
      or exists (select 1 from usage_runs_new q where q.span_id = x.id offset 0))
    and not exists (select 1 from usage_run_spans r where r.src = x.src and r.src_key = x.src_key and not r.is_open offset 0)
    end as pending, `;
  return `select to_jsonb(x) - 'team_id' as r, ${pending}${columns.map((c, i) => `${c}::text as k${i}`).join(", ")} from ${quoted(table)} x
    where ${["x.team_id = $1::uuid", ...from, ...where].join(" and ")} order by x.team_id, ${columns.join(", ")} limit ${PAGE_ROWS}`;
}

function encodeRow(raw: Raw): HubExportRow {
  const row: HubExportRow = {};
  for (const [column, value] of Object.entries(raw)) row[column] = encodeValue(value);
  return row;
}

/** What stopped an export, for the log: its message, and the database's code when it is the database's ("57P01"). */
export function stoppedBy(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const errno = (error as { errno?: unknown }).errno;
  return typeof errno === "string" && errno !== "" ? `${error.message} (${errno})` : error.message;
}

/**
 * The export as a download, for the owner's route and the operator's tools: a tar streamed as it is written. Without a
 * passphrase it carries no secrets. 409 while another export or import of the team runs. `begun` runs once the file's
 * first bytes are written, before the download is answered (the audit log's line): a refused export never reaches it,
 * and when it throws nothing is sent.
 */
export async function exportDownload(service: Service, team: string, options: ExportOptions = {}, keyId?: string, begun?: () => Promise<void>): Promise<Response> {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>(undefined, undefined, { highWaterMark: 4 });
  const writer = writable.getWriter();
  let started: (error?: unknown) => void = () => {};
  const firstBytes = new Promise<void>((resolve, reject) => {
    started = (error) => (error === undefined ? resolve() : reject(error));
  });
  let first = true;
  const write = async (chunk: Uint8Array) => {
    if (first) {
      first = false;
      started();
    }
    await writer.ready;
    // The writer may hand the same buffer again once this resolves: the stream gets a copy.
    await writer.write(chunk.slice());
  };
  let runId = "";
  const done = exportTeam(service, team, write, { ...options, onRun: (id) => void (runId = id) }, keyId).then(
    () => writer.close(),
    (error: unknown) => {
      if (first) {
        first = false;
        started(error);
      } else console.error(`transfer: an export of team ${team} stopped: ${stoppedBy(error)}`);
      return writer.abort(error).catch(() => {});
    },
  );
  void done;
  try {
    await firstBytes;
  } catch (error) {
    if (error instanceof Problem) return Response.json(error.body, { status: error.status });
    throw error;
  }
  if (begun) {
    try {
      await begun();
    } catch (error) {
      await readable.cancel(error).catch(() => {});
      throw error;
    }
  }
  const name = `fleetd-export-${new Date(service.clock.now()).toISOString().slice(0, 10)}.tar`;
  // The run says, once the file is down, what it carried and what it left out (GET /transfer/v1/runs/<run>).
  return new Response(readable, {
    headers: { "content-type": "application/x-tar", "content-disposition": `attachment; filename="${name}"`, "cache-control": "no-store", "fleetd-transfer-run": runId },
  });
}
