// The object store: the bytes the hub kept under its home (attachments/<sha256>, upload pieces, later recordings and
// pictures), in one private bucket through its S3 API or in a folder on the computer's own disk (./store.ts says what
// both do). Rows hold what the bytes are; the bytes are never in Postgres.
//
// A team's objects are its own by construction: `objects(service, team)` is the only way in, and every key it
// builds is `t/<team>/<path>`, the team being the one the call runs as and the path segments the service's own
// ids (a sha256, an upload id, a session id), each checked to be one plain name. No caller's path ever becomes a
// key, and no function here takes a key, so nothing reads another team's. The one object of no team is this release's
// fleetd binary (`release/fleetd/<sha256>`), fleetd's own open build, which hosted computers fetch.
//
// Each object has a row in `stored_objects` (its path and size), written as it is put or deleted: a team's stored
// bytes are their sum, cheap to read for the per-team limits. What the host service keeps of its own beside them (the
// `uncountedFolders` plug) is not what the team stores: it has rows like any object, but counts toward neither the
// team's limit nor its stored bytes, so its own files keep their room. Nor do a picture's previews (`PREVIEWS`), a
// cache of its files.
//
// Nothing waits on the store while a pooled connection is held, so connections stay free for other calls: an object is
// written first, with no transaction open, and its row after, in a
// short transaction with the caller's own rows (`putThen`). Between the two the write is a row of `object_moves`,
// taken in a short transaction before it under the team's row of `object_room`, which also holds the storage check:
// a put that would take the team past its cap (`keepOf` plug) is refused before anything is written unless its
// recordings make way for it (`checkRoom`), and parallel puts can't all
// pass it at once. A refused commit deletes what was written; a write whose instance died is deleted by the job
// `artifacts.objects`. A delete inside a transaction is its row and a `delete` move; the bytes go after the commit.
// The one lock here is `object_room`, taken by nothing but reservations and flushes, each in a transaction of its own.
//
// A put's bytes are either held (a piece, a bundle, a report) or `Streamed`: read piece by piece from a source that
// can be read again, as an attachment's are. Such an object goes to the store as it is read, so an instance holds a few MiB
// of it (about two of a bucket's PART_BYTES parts), never the whole. Its length (and
// sha256, when it is named by it) is known before it is written, from an earlier read: the reservation counts it, and
// a source that reads otherwise this time is cut off and its write aborted (`NotAsGiven`), leaving no object.
//
// One setting says where the bytes go. OBJECTS_DIR, a folder's absolute path, keeps them there (./disk_store.ts): for a
// workspace that runs on one computer, whose one instance is the only one to use the folder. Without it they go to the
// bucket the other OBJECTS_* describe (./s3_store.ts). An instance with neither serves every tool that needs no
// bytes, and refuses those that do with an internal error whose log line names the variable. The tests use a folder of
// their own, or the stand-in in test/artifacts/s3.ts.
import type { S3Client } from "bun";
import { internalError, ToolError } from "fleetd/shared/errors";
import { addJob, type Asked, isUuid, perInstance, type Run, type Service, type Tx } from "../area.ts";
import { pruneSoon } from "../browser/store.ts";
import { everPaid, keepOf, settleCopies } from "../plugs/machines.ts";
import { copyFolders, uncountedFolders } from "../plugs/objects.ts";
import { diskBytes } from "../plugs/transfer.ts";
import { storageFullFix } from "../plugs/words.ts";
import { DiskFull, diskStore } from "./disk_store.ts";
import { clientFromEnv, s3Store } from "./s3_store.ts";
import { type Checked, failed, PLAIN_NAME, type Store } from "./store.ts";

export { clientFromEnv, PART_BYTES, statSize } from "./s3_store.ts";
export { failed, Overtaken } from "./store.ts";

/** One object's bytes at most; a use caps its own below it (an attachment at 25 MiB). */
export const OBJECT_MAX_BYTES = 256 * 1024 * 1024;

/** Bytes read piece by piece, never whole: exactly `length` of them, whose sha256 is `sha256` when given. */
export type Streamed = { readonly length: number; readonly sha256?: string; readonly chunks: () => AsyncIterable<Uint8Array> };

/** A `Streamed` source read otherwise than its length or sha256 said (it changed between reads): nothing was written. */
export class NotAsGiven extends Error {
  constructor() {
    super("a streamed object's source read otherwise than counted");
  }
}

/** Where an object is within its team: plain names, each 1 to 128 of `A-Za-z0-9._-`, never starting with a dot. */
export type ObjectPath = readonly string[];

export type Objects = {
  put(path: ObjectPath, data: Uint8Array | string, type?: string): Promise<void>;
  /** The whole object; undefined when there is none. */
  get(path: ObjectPath): Promise<Uint8Array | undefined>;
  /**
   * `length` bytes from `offset` (fewer at its end); undefined when there is no object. `size`, when the caller has
   * just read it, spares the store's stat before the read: one round trip a slice, not two.
   */
  slice(path: ObjectPath, offset: number, length: number, size?: number): Promise<Uint8Array | undefined>;
  /** Its size; undefined when there is none. */
  size(path: ObjectPath): Promise<number | undefined>;
  /**
   * A signed GET address of the object that lives `seconds`, for whoever holds it to fetch the bytes from the store
   * itself, with their Content-Length and Range. `disposition` is the Content-Disposition the store answers it with,
   * always as plain bytes (application/octet-stream). A bucket's is absolute and never goes through an instance; a
   * folder's is relative to the workspace's own address (`files/<token>`, as a hub's), which serves it. Nothing is
   * read: an object gone meanwhile answers 404 there.
   */
  link(path: ObjectPath, seconds: number, disposition: string): string;
  /** Gone, whether it was there or not. Inside a transaction it waits on the store there: `drop` doesn't. */
  delete(path: ObjectPath): Promise<void>;
  /** Gone: its row at once, its bytes after the transaction (`flush`, or the job), with none open. */
  drop(path: ObjectPath): Promise<void>;
  /** Each of them, as `drop`, in a few statements however many there are. */
  dropAll(paths: readonly ObjectPath[]): Promise<void>;
  /** Every object under `path` by their rows, as `drop`; how many went. */
  dropUnder(path: ObjectPath): Promise<number>;
  /** The objects under `path`, with their sizes and when they were written, each path relative to the team. */
  list(path: ObjectPath): AsyncIterable<Listed>;
  /** Deletes every object under `path` the bucket lists, rows or not; how many went. It waits on the store: for no transaction (a team's erase). */
  deleteUnder(path: ObjectPath): Promise<number>;
};

export type Listed = { path: string[]; bytes: number; modifiedMs?: number };

type Made<T> = { made?: T; problem?: string };
const making = <T>(make: () => T): Made<T> => {
  try {
    return { made: make() };
  } catch (error) {
    return { problem: (error as Error).message };
  }
};
const madeOf = <T>({ made, problem }: Made<T>): T => {
  if (made) return made;
  console.error(`object store: ${problem}`);
  throw internalError();
};

const bucket = perInstance(() => making(() => clientFromEnv(process.env)));

/** The bucket's client itself, for the one object of no team and what else an operator keeps there. */
export const clientOf = (service: Service): S3Client => madeOf(bucket(service));

/** Where this instance keeps objects, made once: opening a folder clears what writes cut off left in it. */
const chosen = perInstance((service): Made<Store> => {
  const dir = process.env.OBJECTS_DIR;
  if (!dir) {
    const { made, problem } = bucket(service);
    return made ? { made: s3Store(made, process.env) } : { problem: problem as string };
  }
  return making(() => {
    if (process.env.OBJECTS_ENDPOINT) throw new Error("OBJECTS_DIR and OBJECTS_ENDPOINT are both set: files are kept in one place");
    return diskStore(dir, service.config.peerKey);
  });
});
const storeOf = (service: Service): Store => madeOf(chosen(service));

/** As the instance starts: with a folder, opens it, so one that can't be used is a refused start, not a file lost later. */
export function openStore(service: Service): void {
  if (!process.env.OBJECTS_DIR) return;
  const { problem } = chosen(service);
  if (problem !== undefined) throw new Error(`the folder for stored files: ${problem}`);
}

/** `files/{token}` on the team's own address: an object by an address its store gave out. A bucket's never come here. */
export async function serveStored(asked: Asked, service: Service): Promise<Response> {
  const store = chosen(service).made;
  if (!store?.answer) return new Response("not found", { status: 404 });
  return await store.answer(asked.request, asked.team, asked.params.token as string);
}

function keyOf(team: string, path: ObjectPath, under = false): string {
  if (!isUuid(team)) throw new Error("not a team's id");
  if (!under && path.length === 0) throw new Error("an object needs a path");
  for (const segment of path) if (!PLAIN_NAME.test(segment)) throw new Error("not a plain name in an object's path");
  const key = ["t", team, ...path].join("/");
  return under ? `${key}/` : key;
}

/** How long a write may take before the job takes it for one whose instance died, and deletes what it wrote. */
export const WRITE_STALE_MS = 15 * 60_000;
/** How long an instance has to delete an object it took to delete, before another may take it. */
const FLUSH_LEASE_MS = 60_000;
/** How many objects a flush deletes at once: each delete is a round trip to the store. */
export const DELETES_AT_ONCE = 8;
/** The job that deletes what deletes and dead writes left: due this long after one, and again while any are left. */
export const OBJECTS_JOB = "artifacts.objects";
export const OBJECTS_EVERY_SECONDS = 60;
/** Puts inside a transaction at once, per team and instance; more are refused (see `objects`). */
export const PUTS_IN_A_TRANSACTION = 2;
/** How long a put waits for its path's delete under way to end, at most. */
const BUSY_WAIT_MS = 5_000;

const lengthOf = (data: Uint8Array | string | Streamed) => (typeof data === "string" ? Buffer.byteLength(data) : data.length);

/**
 * `data`'s chunks as a stream the store pulls from as it sends parts, checked as they go: one past `length`, or an end
 * short of it or of another sha256, errors the stream, and the store aborts the write. `failure` is what errored it.
 */
function streamOf(data: Streamed): Checked {
  const hasher = data.sha256 === undefined ? undefined : new Bun.CryptoHasher("sha256");
  let read = 0;
  let source: AsyncIterator<Uint8Array> | undefined;
  let failure: unknown;
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          source ??= data.chunks()[Symbol.asyncIterator]();
          for (;;) {
            const next = await source.next();
            if (next.done) {
              if (read !== data.length || (hasher && hasher.digest("hex") !== data.sha256)) throw new NotAsGiven();
              controller.close();
              return;
            }
            if (next.value.length === 0) continue;
            read += next.value.length;
            if (read > data.length) throw new NotAsGiven();
            hasher?.update(next.value);
            controller.enqueue(next.value);
            return;
          }
        } catch (error) {
          failure = error;
          controller.error(error);
          await source?.return?.()?.catch(() => undefined);
        }
      },
      async cancel() {
        await source?.return?.()?.catch(() => undefined);
      },
    },
    { highWaterMark: 0 },
  );
  return { body, failure: () => failure };
}

function checkLength(length: number): void {
  if (length > OBJECT_MAX_BYTES) throw new Error(`an object is at most ${OBJECT_MAX_BYTES} bytes`);
}

/** The refusal's words when the team's storage is full: an import's upload knows its refusal by them (src/transfer/http.ts). */
export const STORAGE_FULL = "This workspace's storage is full.";
/** A write the team's chats, reports and files alone would take past its cap (`keepOf` plug). */
const overLimit = (paid: boolean) => new ToolError("failed", STORAGE_FULL, storageFullFix(paid));
const busy = () => new ToolError("failed", "That file is being deleted from this workspace's storage right now.", "Try again shortly.");

/**
 * What no team's storage counts, beside the `uncountedFolders` plug's: an import's upload (src/transfer/http.ts). Its pieces are gone once the import ends, and the run holds them to
 * the room the team has for what they become, so a file the team has room for fits while its pieces wait beside it.
 */
const TRANSFER = "transfer/";
/**
 * Nor a picture's previews (./previews.ts): a cache of the team's files, each a small part of its file and gone with
 * it, so a person's upload is never refused over them, and one is never refused for room.
 */
const PREVIEWS = "previews/";
/** The folders no team's storage counts, each ending in `/`. */
const uncounted = (): string[] => [TRANSFER, PREVIEWS, ...uncountedFolders()];
const counted = (name: string) => !uncounted().some((folder) => name.startsWith(folder));

/**
 * What `usage` reads of the team's storage (what it stores and is writing now, and the part of it that is screen
 * recordings) as the columns of one row of the transaction's team, for callers that read them alongside other counts.
 */
export const usageColumns = (): string => `coalesce((select used_bytes from stored_object_totals), 0) as used,
    (select sum(growth) from object_moves where kind = 'write' and ${uncounted().map((folder) => `not starts_with(path, '${folder}')`).join(" and ")}) as writing,
    coalesce((select recording_bytes from stored_object_totals), 0) as recordings`;

/** `usageColumns` as Bun hands them. */
export type UsageRow = { used: string | null; writing: string | null; recordings: string | null };

/** What the team's chats, reports and files store (its recordings aside, as they make way), from its `usageColumns`. */
export const filesOf = (row: UsageRow | undefined): number => Math.max(0, Number(row?.used ?? 0) + Number(row?.writing ?? 0) - Number(row?.recordings ?? 0));

/**
 * What the team stores and is writing now, the part of it that is screen recordings (`browser_pieces`), whether it ever
 * paid (`everPaid` plug), and its cap (`keepOf` plug).
 */
async function usage(tx: Tx, team: string, nowMs: number): Promise<{ used: number; recordings: number; paid: boolean; most: number }> {
  // Matches `usageColumns`, with the `everPaid` and `keepOf` plugs' answers.
  const [row] = await tx<(UsageRow & { paid: boolean })[]>`
    select coalesce((select used_bytes from stored_object_totals), 0) as used,
      (select sum(growth) from object_moves where kind = 'write' and not (path ^@ any (${tx.array(uncounted(), "text")}::text[]))) as writing,
      coalesce((select recording_bytes from stored_object_totals), 0) as recordings,
      ${everPaid(tx, team)} as paid`;
  const { capBytes } = await keepOf(tx, nowMs);
  return { used: Number(row?.used ?? 0) + Number(row?.writing ?? 0), recordings: Number(row?.recordings ?? 0), paid: row?.paid === true, most: capBytes };
}

/** A screen recording's objects (src/browser/store.ts `dirOf`): the part of a write the prune may drop later. */
const RECORDING = "browser/";
const isRecording = (name: string) => name.startsWith(RECORDING);

/**
 * Refuses `growth` more bytes (`recordingGrowth` of them recordings') when the team's chats, reports and files would
 * pass its cap with them: recordings never hold those back, however far past the cap they are (a cap may go down), as
 * the prune drops the oldest of them, which a write that takes the whole past the cap brings forward
 * (src/browser/store.ts). A recording's own pieces stop at twice the cap, though: the prune never cuts an upload still
 * going, so a live recording would otherwise grow past it without end.
 */
export async function checkRoom(tx: Tx, team: string, growth: number, nowMs: number, recordingGrowth = 0): Promise<void> {
  if (growth <= 0) return;
  const { used, recordings, paid, most } = await usage(tx, team, nowMs);
  if (used - recordings + (growth - recordingGrowth) > most || (recordingGrowth > 0 && used + growth > 2 * most)) throw overLimit(paid);
  if (used + growth > most) await pruneSoon(tx);
}

/** What the team's chats, reports and files store (its recordings aside, as they make way), its cap, and whether it ever paid. */
export async function filesUse(tx: Tx, team: string, nowMs: number): Promise<{ files: number; most: number; paid: boolean }> {
  const { used, recordings, paid, most } = await usage(tx, team, nowMs);
  return { files: Math.max(0, used - recordings), most, paid };
}

/** The bytes the team may still store under its cap, its recordings aside (they make way): what an import's upload may take (src/transfer/http.ts). */
export async function room(tx: Tx, team: string, nowMs = Date.now()): Promise<number> {
  const { used, recordings, most } = await usage(tx, team, nowMs);
  return Math.max(0, most - (used - recordings));
}

/** The team's storage row, held to the end of the transaction: reservations and flushes take it, nothing else. */
async function lockRoom(tx: Tx): Promise<void> {
  await tx`insert into object_room default values on conflict (team_id) do update set team_id = excluded.team_id`;
}

/** Adds the job that settles the moves unless one is waiting already. */
async function moveLater(tx: Tx): Promise<void> {
  const [waiting] = await tx`select 1 from jobs where kind = ${OBJECTS_JOB} limit 1`;
  if (!waiting) await addJob(tx, OBJECTS_JOB, {}, OBJECTS_EVERY_SECONDS);
}

/** Maximum array size per bulk SQL statement in `reserve` and `putThen`. */
const BULK_CHUNK = 500;

function* chunks<T>(items: readonly T[], size = BULK_CHUNK): Generator<readonly T[]> {
  for (let at = 0; at < items.length; at += size) yield items.slice(at, at + size);
}

/**
 * Takes back the deletes of `names` no instance is carrying out yet, and answers whether any is under way: then its
 * object may vanish any moment, and nothing may be written there until it is done.
 */
async function deletingMany(tx: Tx, names: readonly string[], now: number): Promise<boolean> {
  for (const part of chunks(names)) {
    await tx`delete from object_moves where kind = 'delete' and path = any (${tx.array([...part], "text")}::text[]) and (flushing_until_ms is null or flushing_until_ms < ${now})`;
    const [under] = await tx`select 1 from object_moves where kind = 'delete' and path = any (${tx.array([...part], "text")}::text[]) and flushing_until_ms >= ${now} limit 1`;
    if (under !== undefined) return true;
  }
  return false;
}

async function deleting(tx: Tx, name: string, now: number): Promise<boolean> {
  return deletingMany(tx, [name], now);
}

/** The transactions that deleted an object's row: their objects go once they commit (`putThen`), else by the job. */
const dropped = perInstance(() => new WeakSet<Tx>());

/** An object's row goes in `tx`, and its bytes after (`flush`): no wait on the store inside a transaction. */
async function drop(service: Service, tx: Tx, given: readonly string[]): Promise<void> {
  const names = [...given];
  if (names.length === 0) return;
  const now = service.clock.now();
  await tx`delete from stored_objects where path = any (${tx.array(names, "text")}::text[])`;
  await tx`insert into object_moves (kind, path, at_ms) select 'delete', p, ${now} from unnest(${tx.array(names, "text")}::text[]) p`;
  await moveLater(tx);
  dropped(service).add(tx);
}

/**
 * Deletes the objects whose rows went, a hundred at a time: the ones taken for it in a short transaction under the
 * team's storage row, then deleted with none open, DELETES_AT_ONCE at once (the S3 API's one batch delete isn't
 * Bun's), then their moves. A delete of an object that is stored again, or
 * being written, is dropped instead: its object stays. One that fails stays for the next flush, once its lease is out.
 */
export async function flush(service: Service, team: string): Promise<void> {
  const store = storeOf(service);
  for (;;) {
    const now = service.clock.now();
    const taken = await service.db.transaction(team, async (tx) => {
      await lockRoom(tx);
      const due = await tx<{ id: string; path: string; kept: boolean }[]>`
        select m.id, m.path, (exists (select 1 from stored_objects s where s.path = m.path)
          or exists (select 1 from object_moves w where w.kind = 'write' and w.path = m.path)) as kept
        from object_moves m where m.kind = 'delete' and (m.flushing_until_ms is null or m.flushing_until_ms < ${now})
        order by m.at_ms limit 100 for update of m skip locked`;
      const kept = due.filter((d) => d.kept).map((d) => d.id);
      const go = due.filter((d) => !d.kept);
      if (kept.length > 0) await tx`delete from object_moves where id = any (${tx.array(kept, "text")}::uuid[])`;
      if (go.length > 0) await tx`update object_moves set flushing_until_ms = ${now + FLUSH_LEASE_MS} where id = any (${tx.array(go.map((d) => d.id), "text")}::uuid[])`;
      return { go, more: due.length === 100 };
    });
    const names = [...new Set(taken.go.map((d) => d.path))];
    const gone = new Set<string>();
    let next = 0;
    const deleteSome = async () => {
      for (let i = next++; i < names.length; i = next++) {
        const name = names[i] as string;
        try {
          await store.delete(keyOf(team, name.split("/")));
        } catch (error) {
          const e = error as { code?: string; name?: string };
          console.error(`object store: delete failed (${e?.code ?? e?.name ?? "error"})`);
          continue;
        }
        gone.add(name);
      }
    };
    await Promise.all(Array.from({ length: Math.min(DELETES_AT_ONCE, names.length) }, deleteSome));
    const done = taken.go.filter((d) => gone.has(d.path)).map((d) => d.id);
    if (done.length > 0) await service.db.transaction(team, (tx) => tx`delete from object_moves where id = any (${tx.array(done, "text")}::uuid[])`);
    if (!taken.more || done.length === 0) return;
  }
}

/** The teams this instance flushes beside their calls (`flushSoon`), each true when one more round was asked meanwhile. */
const flushing = perInstance(() => new Map<string, boolean>());

/**
 * `flush` beside the call, which doesn't wait on it: a put answers once its rows are in, never after the store's
 * deletes (each a round trip). One per team at a time on an instance, once more when asked again meanwhile. Never
 * rejects; what a flush leaves (it fails, its instance stops) is the objects' job's, which `drop` made due.
 */
export function flushSoon(service: Service, team: string): void {
  const running = flushing(service);
  if (running.has(team)) {
    running.set(team, true);
    return;
  }
  running.set(team, false);
  void (async () => {
    try {
      do {
        running.set(team, false);
        await flush(service, team);
      } while (running.get(team) === true);
    } catch (error) {
      console.error(`object store: a flush failed: ${(error as Error).message}`);
    } finally {
      running.delete(team);
    }
  })();
}

/** One object to write with `putThen`. */
export type Put = {
  readonly path: ObjectPath;
  readonly data: Uint8Array | string | Streamed;
  readonly type?: string;
  /** Named by its content (a sha256): an object stored there already holds these bytes, so it isn't written again. */
  readonly same?: boolean;
  /** The version it replaces, by the tag it was read with (`tagged`), or null for none: over any other it isn't
   * written, and `Overtaken` is thrown. */
  readonly over?: string | null;
  /** Called with the tag of the version written, one written with `over` alone. */
  readonly tagged?: (tag: string) => void;
  /** Called once its room is taken, right before its bytes are sent. */
  readonly before?: () => void;
};

/** A small object as it is stored, and the tag of that version; undefined when there is none. */
export const tagged = async (service: Service, team: string, path: ObjectPath): Promise<{ data: Uint8Array; tag: string } | undefined> => storeOf(service).tagged(keyOf(team, path));

/** The tag of the version of an object stored now (`tagged`), its bytes not handed over; undefined when there is none. */
export const tagOf = async (service: Service, team: string, path: ObjectPath): Promise<string | undefined> => storeOf(service).tag(keyOf(team, path));

/**
 * Writes a small object only over the version `over` names (`Put.over`), which the store checks as it takes it, and
 * gives its tag. Any failure but `Overtaken` leaves open whether it was written.
 */
export const writeOver = async (service: Service, team: string, path: ObjectPath, data: string | Uint8Array, type: string, over: string | null): Promise<string> =>
  storeOf(service).putOver(keyOf(team, path), data, type, over);

type Write = Put & { readonly id: string; readonly key: string; readonly name: string; readonly length: number; skip: boolean; growth: number };

/**
 * Writes `puts` with no transaction open, then runs `commit` in a short transaction of the team, in which their rows
 * are written too; what `commit` answers is the answer. Before anything is written, a short transaction under the
 * team's storage row takes room for them, so parallel puts never pass the team's limit together (their bytes count
 * until their rows are in), and marks each write, so one whose instance dies before its row is found by the job and
 * deleted. When `commit` or the write refuses, the objects written are deleted and the refusal is thrown. A `Streamed`
 * put is pulled from its source as the store takes it; what its source throws is thrown.
 */
export async function putThen<T>(service: Service, team: string, puts: readonly Put[], commit: (tx: Tx) => Promise<T>): Promise<T> {
  const writes: Write[] = puts.map((p) => {
    const length = lengthOf(p.data);
    // A local import can stream a whole skill folder to disk, checked against its name as it lands.
    if (length > OBJECT_MAX_BYTES) {
      const skill = p.path.length === 2 && p.path[0] === "skills" && typeof p.data === "object" && "chunks" in p.data && p.data.sha256 === p.path[1];
      const disk = skill && storeOf(service).answer ? diskBytes(service) : undefined;
      if (disk === undefined) checkLength(length);
      else if (length > disk) throw new DiskFull();
    }
    return { ...p, id: crypto.randomUUID(), key: keyOf(team, p.path), name: p.path.join("/"), length, skip: false, growth: 0 };
  });
  const store = writes.length > 0 ? storeOf(service) : undefined;
  if (writes.length > 0) await reserve(service, team, writes);
  try {
    await Promise.all(
      writes.map(async (w) => {
        if (w.skip) return;
        const type = w.type ?? "application/octet-stream";
        w.before?.();
        if (w.over !== undefined) {
          const tag = await writeOver(service, team, w.path, w.data as string | Uint8Array, type, w.over);
          w.tagged?.(tag);
          return;
        }
        if (typeof w.data === "string" || w.data instanceof Uint8Array) await (store as Store).put(w.key, w.data, type);
        else await (store as Store).putStream(w.key, streamOf(w.data), type);
      }),
    );
    const out = await service.db.transaction(team, async (tx) => {
      const value = await commit(tx);
      if (writes.length > 0) {
        const now = service.clock.now();
        // Keep the last write per path so ON CONFLICT DO UPDATE matches row-by-row upserts.
        const latest = [...new Map(writes.map((w) => [w.name, w])).values()];
        for (const part of chunks(latest)) {
          await tx`insert into stored_objects (path, bytes, at_ms)
            select p, b, ${now} from unnest(${tx.array(part.map((w) => w.name), "text")}::text[], ${tx.array(part.map((w) => w.length), "int8")}::int8[]) as t(p, b)
            on conflict (team_id, path) do update set bytes = excluded.bytes, at_ms = excluded.at_ms`;
        }
        for (const part of chunks(writes)) {
          await tx`delete from object_moves where id = any (${tx.array(part.map((w) => w.id), "text")}::uuid[])`;
        }
      }
      return { value, dropped: dropped(service).has(tx) };
    });
    // What `commit` deleted goes beside the answer, not before it: a put dropping an upload's pieces answers at once.
    if (out.dropped) flushSoon(service, team);
    return out.value;
  } catch (error) {
    await undo(service, team, writes);
    throw error;
  }
}

/** How long a signed PUT's address lives: one piece of a recording (at most 512 KiB), sent by its computer at once. */
export const SIGNED_PUT_SECONDS = 60;

/**
 * One object written straight to the store by someone else (a computer's piece of a recording), never through this
 * instance: room for its `length` bytes and its mark are taken first, as `putThen` takes them; `send` gets an address
 * that lets one PUT of exactly its length to that one key alone, for SIGNED_PUT_SECONDS; then the store must hold exactly `length` bytes
 * there, and `commit` runs with the object's row. A send that throws, a size that differs or a refused `commit` takes
 * the object back, and the refusal is thrown (a short or missing object as the store's own failure).
 */
export async function signedPutThen<T>(service: Service, team: string, put: { path: ObjectPath; length: number }, send: (url: string) => Promise<void>, commit: (tx: Tx) => Promise<T>): Promise<T> {
  checkLength(put.length);
  const w: Write = { path: put.path, data: "", id: crypto.randomUUID(), key: keyOf(team, put.path), name: put.path.join("/"), length: put.length, skip: false, growth: 0 };
  const store = storeOf(service);
  await reserve(service, team, [w]);
  try {
    await send(await store.putAddress(w.key, put.length, new Date(), SIGNED_PUT_SECONDS, () => service.hubUrl(team)));
    const size = await store.size(w.key);
    if (size !== put.length) {
      console.error(`object store: a signed put holds ${size ?? "no"} bytes, not ${put.length}`);
      throw internalError();
    }
    return await service.db.transaction(team, async (tx) => {
      const value = await commit(tx);
      await tx`insert into stored_objects (path, bytes, at_ms) values (${w.name}, ${w.length}, ${service.clock.now()})
        on conflict (team_id, path) do update set bytes = excluded.bytes, at_ms = excluded.at_ms`;
      await tx`delete from object_moves where id = ${w.id}`;
      return value;
    });
  } catch (error) {
    await undo(service, team, [w]);
    throw error;
  }
}

/** How long the address `signPut` makes lives: well within WRITE_STALE_MS, so its mark outlives it. */
export const SIGNED_PIECE_SECONDS = 600;

/** A `landedPut` with no `signPut` before it still marked: never signed, or signed too long ago. */
export class NotSigned extends Error {}

/**
 * The first half of `signedPutThen` for a sender that answers in a request of its own (an import's piece, sent by the
 * self-hosted workspace): room for `length` bytes and the write's mark are taken, and an address that lets one PUT of
 * exactly that length to that one key, for SIGNED_PIECE_SECONDS, is answered. Signed again, the earlier mark goes,
 * so its room isn't taken twice. `landedPut` takes it from there; a mark nobody lands is the objects' job's, which
 * deletes what was written once it is WRITE_STALE_MS old.
 */
export async function signPut(service: Service, team: string, put: { path: ObjectPath; length: number }): Promise<{ url: string; expiresMs: number }> {
  const [signed] = await signPuts(service, team, [put]);
  return signed as { url: string; expiresMs: number };
}

/** `signPut` for many at once (a recording's pieces): their room and marks in one transaction, an address each. */
export async function signPuts(service: Service, team: string, puts: readonly { path: ObjectPath; length: number }[]): Promise<{ url: string; expiresMs: number }[]> {
  if (puts.length === 0) return [];
  for (const put of puts) checkLength(put.length);
  const store = storeOf(service);
  const writes: Write[] = puts.map((put) => ({ path: put.path, data: "", id: crypto.randomUUID(), key: keyOf(team, put.path), name: put.path.join("/"), length: put.length, skip: false, growth: 0 }));
  const names = writes.map((w) => w.name);
  await service.db.transaction(team, (tx) => tx`delete from object_moves where kind = 'write' and path = any (${tx.array(names, "text")}::text[])`);
  await reserve(service, team, writes);
  // The store's own time, not the service's clock: the address is checked against it.
  const at = new Date();
  const urls = await Promise.all(writes.map((w) => store.putAddress(w.key, w.length, at, SIGNED_PIECE_SECONDS, () => service.hubUrl(team))));
  return urls.map((url) => ({ url, expiresMs: at.getTime() + SIGNED_PIECE_SECONDS * 1000 }));
}

/**
 * The second half: the store must hold exactly `length` bytes at `path` (NotAsGiven when it doesn't, the mark kept
 * for a PUT again), its write still marked (NotSigned otherwise); then `commit` runs with the object's row, and the
 * mark goes. A refused `commit` leaves the mark, and the object, to the objects' job.
 */
export async function landedPut<T>(service: Service, team: string, put: { path: ObjectPath; length: number }, commit: (tx: Tx) => Promise<T>): Promise<T> {
  const name = put.path.join("/");
  const marked = await service.db.transaction(team, (tx) => tx`select 1 from object_moves where kind = 'write' and path = ${name} limit 1`);
  if (marked.length === 0) throw new NotSigned();
  const size = await storeOf(service).size(keyOf(team, put.path));
  if (size !== put.length) throw new NotAsGiven();
  return await service.db.transaction(team, async (tx) => {
    const [still] = await tx`delete from object_moves where kind = 'write' and path = ${name} returning 1`;
    if (!still) throw new NotSigned();
    const value = await commit(tx);
    await tx`insert into stored_objects (path, bytes, at_ms) values (${name}, ${put.length}, ${service.clock.now()})
      on conflict (team_id, path) do update set bytes = excluded.bytes, at_ms = excluded.at_ms`;
    return value;
  });
}

/** How many of `landedPuts`' objects are looked at in the store at once. */
const STAT_AT_ONCE = 8;

/**
 * `landedPut` for many at once (a recording's pieces): which of `puts` are in the store as given, their writes still
 * marked, a stat each, a few at a time. `commit` is told those, in one transaction holding their marks, and answers
 * which it takes: their marks go and their rows go in with it. The others keep their marks, for a PUT again, or for
 * the objects' job to delete what was written once it is WRITE_STALE_MS old.
 */
export async function landedPuts<T>(
  service: Service,
  team: string,
  puts: readonly { path: ObjectPath; length: number }[],
  commit: (tx: Tx, landed: readonly boolean[]) => Promise<{ taken: readonly boolean[]; value: T }>,
): Promise<T> {
  const names = puts.map((put) => put.path.join("/"));
  const marked = new Set(
    (await service.db.transaction(team, (tx) => tx<{ path: string }[]>`select path from object_moves where kind = 'write' and path = any (${tx.array(names, "text")}::text[])`)).map((r) => r.path),
  );
  const store = storeOf(service);
  const asGiven = new Array<boolean>(puts.length).fill(false);
  let next = 0;
  const look = async () => {
    for (let i = next++; i < puts.length; i = next++) {
      const put = puts[i] as { path: ObjectPath; length: number };
      if (!marked.has(names[i] as string)) continue;
      asGiven[i] = (await store.size(keyOf(team, put.path))) === put.length;
    }
  };
  await Promise.all(Array.from({ length: Math.min(STAT_AT_ONCE, puts.length) }, look));
  return await service.db.transaction(team, async (tx) => {
    const found = names.filter((_, i) => asGiven[i]);
    const still = new Set(
      found.length === 0 ? [] : (await tx<{ path: string }[]>`select path from object_moves where kind = 'write' and path = any (${tx.array(found, "text")}::text[]) for update`).map((r) => r.path),
    );
    const { taken, value } = await commit(tx, names.map((name, i) => asGiven[i] === true && still.has(name)));
    const kept = names.flatMap((name, i) => (taken[i] === true && asGiven[i] === true && still.has(name) ? [{ name, bytes: (puts[i] as { length: number }).length }] : []));
    if (kept.length > 0) {
      await tx`delete from object_moves where kind = 'write' and path = any (${tx.array(kept.map((k) => k.name), "text")}::text[])`;
      await tx`insert into stored_objects (path, bytes, at_ms)
        select p, b, ${service.clock.now()} from unnest(${tx.array(kept.map((k) => k.name), "text")}::text[], ${tx.array(kept.map((k) => k.bytes), "int8")}::int8[]) as t(p, b)
        on conflict (team_id, path) do update set bytes = excluded.bytes, at_ms = excluded.at_ms`;
    }
    return value;
  });
}

/** Room for `writes` and their marks, one short transaction; waits while one's path is being deleted. */
async function reserve(service: Service, team: string, writes: Write[]): Promise<void> {
  const until = Date.now() + BUSY_WAIT_MS;
  for (;;) {
    const now = service.clock.now();
    const ready = await service.db.transaction(team, async (tx: Tx) => {
      await lockRoom(tx);
      const uniqueNames = [...new Set(writes.map((w) => w.name))];
      if (await deletingMany(tx, uniqueNames, now)) return false;
      const existing = new Map<string, number>();
      for (const part of chunks(uniqueNames)) {
        const rows = await tx<{ path: string; bytes: string }[]>`select path, bytes from stored_objects where path = any (${tx.array([...part], "text")}::text[])`;
        for (const r of rows) existing.set(r.path, Number(r.bytes));
      }
      let growth = 0;
      let recordingGrowth = 0;
      for (const w of writes) {
        const was = existing.get(w.name);
        w.skip = w.same === true && was !== undefined && was === w.length;
        w.growth = w.skip ? 0 : Math.max(0, w.length - (was ?? 0));
        if (counted(w.name)) growth += w.growth;
        if (counted(w.name) && isRecording(w.name)) recordingGrowth += w.growth;
      }
      await checkRoom(tx, team, growth, now, recordingGrowth);
      for (const part of chunks(writes)) {
        await tx`insert into object_moves (id, kind, path, growth, at_ms)
          select i, 'write', p, g, ${now} from unnest(
            ${tx.array(part.map((w) => w.id), "text")}::uuid[],
            ${tx.array(part.map((w) => w.name), "text")}::text[],
            ${tx.array(part.map((w) => w.growth), "int8")}::int8[]
          ) as t(i, p, g)`;
      }
      await moveLater(tx);
      return true;
    }).catch(async (error: unknown) => {
      // Refused, its transaction undone: the prune is brought forward in one of its own, so older recordings make way soon.
      if (error instanceof ToolError && error.message === STORAGE_FULL) await service.db.transaction(team, (tx: Tx) => pruneSoon(tx));
      throw error;
    });
    if (ready) return;
    if (Date.now() >= until) throw busy();
    await Bun.sleep(100);
  }
}

/** After a refused put: its marks go, and what it wrote is deleted unless stored meanwhile. Never throws. */
async function undo(service: Service, team: string, writes: readonly Write[]): Promise<void> {
  if (writes.length === 0) return;
  try {
    await service.db.transaction(team, async (tx) => {
      for (const part of chunks(writes)) {
        await tx`delete from object_moves where id = any (${tx.array(part.map((w) => w.id), "text")}::uuid[])`;
      }
      const written = writes.filter((w) => !w.skip).map((w) => w.name);
      if (written.length > 0) {
        const now = service.clock.now();
        for (const part of chunks(written)) {
          await tx`insert into object_moves (kind, path, at_ms) select 'delete', p, ${now} from unnest(${tx.array([...part], "text")}::text[]) p`;
        }
        await moveLater(tx);
      }
    });
    await flush(service, team);
  } catch (error) {
    // The marks left are the job's: a write past WRITE_STALE_MS is deleted like any other.
    console.error(`object store: a refused put wasn't taken back: ${(error as Error).message}`);
  }
}

/** A put inside a transaction, by team: how many this instance has under way. */
const inTransaction = perInstance(() => new Map<string, number>());

/**
 * The team's objects. `team` is the team the call runs as (`Call.team`), never one a request names.
 *
 * Without `tx` every write waits on the store with no transaction open (`putThen`), and a delete is done at once.
 * With `tx` (the call's transaction) `drop` is the object's row, and its bytes go after the commit (`flush`, or the
 * job). `put` and `delete` there wait on the store while `tx` holds its pooled connection, for the callers that
 * write inside their transaction (a browser recording's pieces): at most
 * PUTS_IN_A_TRANSACTION of a team's puts at once on an instance, the rest refused, and a put's storage check reads
 * without the team's storage row, which it must not hold while it waits on the store.
 */
export function objects(service: Service, team: string, tx?: Tx): Objects {
  const store = () => storeOf(service);
  const at = (path: ObjectPath) => keyOf(team, path);
  const under = (sql: Tx, path: ObjectPath) => {
    const prefix = keyOf(team, path, true).slice(keyOf(team, [], true).length);
    if (!prefix) return sql`true`;
    const afterSlash = `${prefix.slice(0, -1)}0`;
    return sql`path collate "C" >= ${prefix} and path collate "C" < ${afterSlash}`;
  };
  const dropAll = async (paths: readonly ObjectPath[]) => {
    const names = paths.map((path) => {
      at(path);
      return path.join("/");
    });
    if (tx) return drop(service, tx, names);
    if (names.length === 0) return;
    await service.db.transaction(team, (t) => drop(service, t, names));
    await flush(service, team);
  };

  async function* list(path: ObjectPath): AsyncIterable<Listed> {
    const prefix = keyOf(team, path, true);
    const strip = keyOf(team, [], true).length;
    for await (const { key, ...is } of store().list(prefix)) yield { path: key.slice(strip).split("/"), ...is };
  }

  async function putIn(t: Tx, path: ObjectPath, data: Uint8Array | string, type: string): Promise<void> {
    const key = at(path);
    const length = lengthOf(data);
    checkLength(length);
    const name = path.join("/");
    const under = inTransaction(service);
    const now = under.get(team) ?? 0;
    if (now >= PUTS_IN_A_TRANSACTION) throw new ToolError("failed", "This workspace is storing too many files at once.", "Try again shortly.");
    under.set(team, now + 1);
    try {
      if (await deleting(t, name, service.clock.now())) throw busy();
      const [was] = await t<{ bytes: string }[]>`select bytes from stored_objects where path = ${name}`;
      const growth = counted(name) ? length - Number(was?.bytes ?? 0) : 0;
      await checkRoom(t, team, growth, service.clock.now(), isRecording(name) ? growth : 0);
      await store().put(key, data, type);
      await t`insert into stored_objects (path, bytes, at_ms) values (${name}, ${length}, ${service.clock.now()})
        on conflict (team_id, path) do update set bytes = excluded.bytes, at_ms = excluded.at_ms`;
    } finally {
      const left = (under.get(team) ?? 1) - 1;
      if (left > 0) under.set(team, left);
      else under.delete(team);
    }
  }

  return {
    async put(path, data, type = "application/octet-stream") {
      if (tx) return putIn(tx, path, data, type);
      await putThen(service, team, [{ path, data, type }], async () => undefined);
    },
    async get(path) {
      return await store().get(at(path));
    },
    async slice(path, offset, length, known) {
      const key = at(path);
      const size = known ?? (await this.size(path));
      if (size === undefined) return undefined;
      if (offset >= size || length <= 0) return new Uint8Array(0);
      return await store().range(key, offset, Math.min(size, offset + length));
    },
    async size(path) {
      return await store().size(at(path));
    },
    link(path, seconds, disposition) {
      return store().getAddress(at(path), seconds, disposition);
    },
    async delete(path) {
      const key = at(path);
      const name = path.join("/");
      if (!tx) return this.drop(path);
      try {
        await store().delete(key);
      } catch (error) {
        failed("delete", error);
      }
      await tx`delete from stored_objects where path = ${name}`;
    },
    drop: (path) => dropAll([path]),
    dropAll,
    async dropUnder(path) {
      const rows = (t: Tx) => t<{ path: string }[]>`select path from stored_objects where ${under(t, path)}`;
      const work = async (t: Tx) => {
        const names = (await rows(t)).map((r) => r.path);
        await drop(service, t, names);
        return names.length;
      };
      if (tx) return work(tx);
      const n = await service.db.transaction(team, work);
      await flush(service, team);
      return n;
    },
    list,
    async deleteUnder(path) {
      const found: ObjectPath[] = [];
      for await (const item of list(path)) found.push(item.path);
      for (const one of found) {
        try {
          await store().delete(at(one));
        } catch (error) {
          failed("delete", error);
        }
      }
      const rows = (t: Tx) => t`delete from stored_objects where ${under(t, path)}`;
      await (tx ? rows(tx) : service.db.transaction(team, rows));
      return found.length;
    },
  };
}

/**
 * Marks the folders of copies of sessions' work (the `copyFolders` plug says which are) as writes, each from before
 * its first piece is stored. A save renews its own as it goes; one WRITE_STALE_MS old is taken
 * (`takeCopies`), renewed no more, and settled through the `settleCopies` plug.
 */
export async function markCopies(tx: Tx, folders: readonly ObjectPath[], now: number): Promise<void> {
  for (const f of folders) await tx`insert into object_moves (kind, path, at_ms) values ('write', ${f.join("/")}, ${now})`;
  await moveLater(tx);
}

/** A save's mark renewed; throws once it was taken. */
export async function renewCopy(tx: Tx, folder: ObjectPath, now: number): Promise<void> {
  const [ours] = await tx`update object_moves set at_ms = ${now} where kind = 'write' and path = ${folder.join("/")} and flushing_until_ms is null returning 1`;
  if (!ours) throw new Error("it was taken for a save cut off");
}

/** The copies whose marks are WRITE_STALE_MS old, taken: their folders. */
export async function takeCopies(tx: Tx, now: number): Promise<string[]> {
  const taken = await tx<{ path: string }[]>`update object_moves set flushing_until_ms = ${now} where kind = 'write' and at_ms < ${now - WRITE_STALE_MS} and path ~ ${copyFolders()} returning path`;
  return [...new Set(taken.map((t) => t.path))];
}

/** A copy's marks gone: all of them, or those taken. */
export async function unmarkCopy(tx: Tx, folder: ObjectPath, taken = false): Promise<void> {
  await tx`delete from object_moves where kind = 'write' and path = ${folder.join("/")} and (not ${taken} or flushing_until_ms is not null)`;
}

/**
 * The job `artifacts.objects`, quick inside its transaction: a write older than WRITE_STALE_MS (its instance died
 * between the write and its row) becomes a delete (a copy's folder is settled by its manifest), the deletes are
 * flushed after the job's transaction, holding none, and the job comes again while any move is left.
 */
export async function movesJob(run: Run): Promise<void> {
  const { tx, service, team, clock } = run;
  const now = clock.now();
  const stale = await tx<{ path: string }[]>`delete from object_moves where kind = 'write' and at_ms < ${now - WRITE_STALE_MS} and path !~ ${copyFolders()} returning path`;
  if (stale.length > 0) {
    await tx`insert into object_moves (kind, path, at_ms) select 'delete', p, ${now} from unnest(${tx.array(stale.map((s) => s.path), "text")}::text[]) p`;
    console.info(`object store: writes that never got their row: ${stale.length}`);
  }
  const [copy] = await tx`select 1 from object_moves where kind = 'write' and at_ms < ${now - WRITE_STALE_MS} limit 1`;
  if (copy) void settleCopies(service, team).catch((e: unknown) => console.warn(`object store: copies of work cut off weren't settled; the next round tries again: ${(e as Error).message}`));
  const [waiting] = await tx`select 1 from object_moves where kind = 'delete' limit 1`;
  // Never rejects (an unhandled rejection would end the instance). Deletes made in this transaction wait for the next round.
  if (waiting) flushSoon(service, team);
  const [left] = await tx`select 1 from object_moves limit 1`;
  if (left) await addJob(tx, OBJECTS_JOB, {}, OBJECTS_EVERY_SECONDS);
}
const storedUsed = async (tx: Tx): Promise<number> =>
  Number((await tx<{ n: string }[]>`select coalesce((select used_bytes from stored_object_totals), 0) as n`)[0]?.n ?? 0);

/** The bytes a team keeps in the store, from its trigger-maintained total: for the per-team limits and whoever else counts it. */
export async function storageUsed(service: Service, team: string, tx?: Tx): Promise<number> {
  return tx ? storedUsed(tx) : service.db.transaction(team, storedUsed);
}

/** The bytes the transaction's team keeps in the store, by its objects' rows. */
export async function storedBytes(tx: Tx): Promise<number> {
  return Number((await tx<{ n: string | null }[]>`select sum(bytes) as n from stored_objects where not (path ^@ any (${tx.array(uncounted(), "text")}::text[]))`)[0]?.n ?? 0);
}

/**
 * Deletes every object of the team (its rows go with its `teams` row); how many went. A function declaration, like
 * `storageUsed`: other areas' seams name both while this module and theirs import each other.
 */
export function deleteTeamObjects(service: Service, team: string): Promise<number> {
  return objects(service, team).deleteUnder([]);
}
