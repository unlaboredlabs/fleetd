// Files a person attaches to an order or a note (the hub's hub/intake/attachments.ts, whose tools
// the contracts file under orders): attachment_part, attachment_put, attachment_get, and what chat and orders use of
// them. The rules and words are the hub's; that file comes with its SQLite and its disk, so it is written again here.
//
// What the hub leans on that an instance doesn't have:
// - Its home's attachments/<sha256> files and the pieces appended under attachments/uploads/<id>. Here both are
//   objects of the team (objects.ts): `attachments/<sha256>`, and each piece its own object
//   `uploads/<id>/<offset>`, so an upload's pieces may reach different instances and none is appended in place.
// - One lock in memory around every piece and put. Here the tools hold no transaction while they wait on the store
//   (objects.ts, `putThen`): a piece or a put reads its upload in a short transaction, reads and writes the store with
//   none open, then holds the upload's row (FOR UPDATE) in the short one that commits it and checks again. The same
//   piece sent again to another instance meanwhile finds it taken there, and its own write is taken back.
// - A sweep of unfinished uploads every 10 minutes (the hub's loop `intake`). Here it is the job
//   `artifacts.sweep_uploads`, added with a team's first upload and repeated while it has any.
//
// A file past HELD_UPLOAD_BYTES is never held whole on its way into the store, as the hub writes it to disk chunk by
// chunk: its pieces are read from the store one at a time, once for its type, once for its sha256 and length (its name
// in the store) and again as the store takes it in parts (objects.ts, `Streamed`). One at most that big (a phone's
// photo) is read from the store once, its pieces HELD_READS at a time, and held for all three: each read of the store
// is a round trip, and three in turn of every piece would be most of a small put's time. A file sent whole in one
// attachment_put is held already, as the request's: at most WHOLE_PUTS of those, every team's, are stored at once on
// an instance, the rest waiting their turn.
import {
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_PART_BYTES,
  type AttachmentGetInput,
  type AttachmentGetOutput,
  type AttachmentId,
  type AttachmentLinkInput,
  type AttachmentLinkOutput,
  type AttachmentMime,
  type AttachmentPartInput,
  type AttachmentPartOutput,
  type AttachmentPutInput,
  type AttachmentPutOutput,
  type AttachmentRef,
  type AttachmentRemoveInput,
  type AttachmentRemoveOutput,
  type ChatFile,
  type ChatFileVersion,
  type ChatPart,
  type KnownAttachmentMime,
  type ProjectRef,
} from "fleetd/contracts";
import { type Chunks, DOCX, fits, isImage, kind, mimeOf, named, PPTX, reencode, TEXT_HEAD, textPlan, XLSX } from "fleetd/hub/intake/mime";
import { officeText } from "fleetd/hub/intake/office";
import { SIZE_HEAD, sizeOf } from "fleetd/hub/intake/preview";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { requireWriter, whoOf } from "fleetd/hub/api/grants";
import { isoMs } from "fleetd/hub/store/time";
import type { Clock } from "fleetd/shared/clock";
import { internalError, ToolError } from "fleetd/shared/errors";
import { CAP_HAS_FILE } from "fleetd/shared/node_link";
import { addJob, allows, allowsEverywhere, append, type Call, type Caller, isHuman, perInstance, requireHuman, requireRole, type Run, type Service, type Tx } from "../area.ts";
import { machineLink } from "../link/rows.ts";
import { ExecutorError, executors } from "../tasks/executor/index.ts";
import { forEveryBot, sees } from "../hidden.ts";
import { logRead, mayRead } from "./across.ts";
import { fileShown, forgetFile } from "./doc_find.ts";
import { objects, type Objects, putThen } from "./objects.ts";
import { dropFile, prepare, preview } from "./previews.ts";
import { Turns } from "./turns.ts";

/** A tool that holds no transaction while it waits on the store. */
type OutsideCall = Omit<Call, "tx">;

/** Unreferenced uploads older than this are deleted, by the sweep (`sweepUnused`). */
export const UNUSED_TTL_MS = 24 * 3600 * 1000;
/** How many unused uploads one sweep deletes; the next sweep comes at once while more are due. */
export const UNUSED_AT_ONCE = 200;
/** An upload in pieces untouched this long is deleted. */
export const PIECES_TTL_MS = 3600 * 1000;
/** How often unfinished uploads are swept (the hub's intake SWEEP_EVERY_MS). */
export const SWEEP_EVERY_SECONDS = 600;
export const SWEEP_JOB = "artifacts.sweep_uploads";
/** How many files the chat's Artifacts tab lists. */
const CHAT_FILES_LISTED = 200;
/** How many of a file's versions it lists. */
const FILE_VERSIONS_LISTED = 50;

/** `width`, `height`: bigint columns (as the hub's INTEGER mirrors), so read as text. */
type Row = { sha256: string; name: string; mime: string; bytes: number; by: string; width: string | null; height: string | null };

/** An image's width and height as its row keeps them, when it does. */
const sizeIn = (r: { width: string | null; height: string | null }) => (r.width !== null && r.height !== null ? { width: Number(r.width), height: Number(r.height) } : {});

const projectKey = (r: ProjectRef) => `${r.machineId}/${r.projectId}`;
/** The lead's `by` for a project (the hub's lead_calls `leadBy`). */
export const leadBy = (r: ProjectRef) => `lead:${r.machineId}/${r.projectId}`;
/** An attachment id's number (`F12` is 12), 0 for one that isn't. */
const numberOf = (id: string) => {
  const n = Number.parseInt(id.slice(1), 10);
  return /^\d+$/.test(id.slice(1)) && Number.isSafeInteger(n) ? n : 0;
};
/** A size as the lead reads it in a file's line (the hub's `size`). */
function size(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.floor(bytes / 1024)} KB`;
  return `${bytes} B`;
}
/** A stored name as a `Line<1, 120>`, "file" when it isn't one. */
export const line = (name: string) => (name.length >= 1 && [...name].length <= 120 && !/[\r\n]/.test(name) ? name : "file");

export const attachmentPath = (sha256: string) => ["attachments", sha256];
const uploadPath = (id: string) => ["uploads", id];
const piecePath = (id: string, offset: number) => ["uploads", id, String(offset).padStart(9, "0")];

/** A file name safe to keep: no separators, no leading dot. */
export function safeName(name: string): string {
  const cleaned = [...name].map((c) => (/^[\p{Alphabetic}\p{N}]$/u.test(c) || c === "." || c === "-" || c === "_" || c === " " ? c : "_")).join("");
  const trimmed = cleaned.trim().replace(/^\.+/, "");
  return trimmed === "" ? "file" : [...trimmed].slice(0, 100).join("");
}

function mayAttach(caller: Caller): void {
  if (!isHuman(caller) && !allowsEverywhere(caller, "operate")) {
    throw new ToolError("forbidden", "Only a person's device or an operate key may attach files.", "Use the desktop app, or a key with operate on every machine.");
  }
}

const B64 = /^[A-Za-z0-9+/]*$/;
const sextet = (c: string) => "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".indexOf(c);

/** Standard base64 with its padding, refused as the hub refuses it. */
export function decode(dataB64: string): Uint8Array {
  const body = dataB64.replace(/=+$/, "");
  const pad = dataB64.length - body.length;
  const refuse = (why: string) => new ToolError("invalid", `dataB64 is not base64: ${why}.`);
  if (!B64.test(body)) {
    const at = [...body].findIndex((c) => !/[A-Za-z0-9+/]/.test(c));
    throw refuse(`Invalid symbol ${body.charCodeAt(at)}, offset ${at}`);
  }
  if (body.length % 4 === 1) throw refuse("Invalid input length");
  if (pad > 2 || (body.length + pad) % 4 !== 0) throw refuse("Invalid padding");
  const bytes = Buffer.from(body, "base64");
  const last = body.length - 1;
  const mask = body.length % 4 === 2 ? 0x0f : body.length % 4 === 3 ? 0x03 : 0;
  if (mask && last >= 0 && (sextet(body[last] ?? "") & mask) !== 0) throw refuse(`Invalid last symbol ${body.charCodeAt(last)}, offset ${last}`);
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** A held file read as chunks of at most a MiB, so its text is re-encoded a chunk at a time. */
const SLICE_BYTES = 1024 * 1024;
export const chunksOf =
  (bytes: Uint8Array): Chunks =>
  async function* () {
    for (let at = 0; at < bytes.length; at += SLICE_BYTES) yield bytes.subarray(at, at + SLICE_BYTES);
  };

/** A file's first TEXT_HEAD bytes, which `fits` reads. */
async function headOf(source: Chunks): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let have = 0;
  for await (const chunk of source()) {
    parts.push(chunk.subarray(0, TEXT_HEAD - have));
    have += Math.min(chunk.length, TEXT_HEAD - have);
    if (have >= TEXT_HEAD) break;
  }
  return Buffer.concat(parts);
}

const b64 = (bytes: Uint8Array) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");

function tooBig(len: number): void {
  if (len > ATTACHMENT_MAX_BYTES) {
    throw new ToolError("invalid", `The file is ${len} bytes; attachments are at most ${ATTACHMENT_MAX_BYTES / (1024 * 1024)} MiB.`, "Attach a smaller file, or a link to it in the text.");
  }
}

/** A file read by its id that the bot has no more, or never had. */
const goneFromBot = () => new ToolError("not_found", "This file is no longer in this bot: someone removed it, or it was never sent.", "Ask the bot for it again, or attach it again.");
const noUpload = (id: string) => new ToolError("not_found", `No upload ${id}.`, "Uploads untouched for an hour are deleted; send the file again from its first piece.");
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const equal = (a: Uint8Array | undefined, b: Uint8Array) => a !== undefined && a.length === b.length && Buffer.compare(a, b) === 0;

/**
 * Adds the team's sweep unless one is waiting due within `within` seconds already: a new upload in pieces wants one
 * within SWEEP_EVERY_SECONDS, a stored file any one, since each sweep queues the next for what is left (`sweepJob`).
 */
async function sweepLater(tx: Tx, within = SWEEP_EVERY_SECONDS): Promise<void> {
  const [waiting] = Number.isFinite(within)
    ? await tx`select 1 from jobs where kind = ${SWEEP_JOB} and due_at <= now() + make_interval(secs => ${within}) limit 1`
    : await tx`select 1 from jobs where kind = ${SWEEP_JOB} limit 1`;
  if (!waiting) await addJob(tx, SWEEP_JOB, {}, SWEEP_EVERY_SECONDS);
}

/**
 * Deletes every upload untouched for PIECES_TTL_MS with its pieces, and pieces whose upload has no row once they too
 * are that old, by their rows: the bytes go after the transaction (objects.ts). Returns how many uploads went.
 */
export async function sweepUploads(tx: Tx, store: Objects, now: number): Promise<number> {
  const stale = await tx<{ id: string }[]>`delete from attachment_uploads where touched_ms < ${now - PIECES_TTL_MS} returning id`;
  for (const { id } of stale) await store.dropUnder(uploadPath(id));
  const orphans = await tx<{ id: string }[]>`
    select distinct split_part(path, '/', 2) as id from stored_objects s
    where starts_with(path, 'uploads/') and at_ms < ${now - PIECES_TTL_MS}
      and not exists (select 1 from attachment_uploads u where u.id = split_part(s.path, '/', 2))`;
  for (const { id } of orphans) if (id) await store.dropUnder(uploadPath(id));
  return stale.length;
}

/**
 * Deletes up to UNUSED_AT_ONCE attachments placed nowhere past UNUSED_TTL_MS, and the file and previews of each whose
 * sha256 no other row names, by their rows: the bytes go after the transaction (objects.ts). A file stored again
 * meanwhile keeps its bytes there (its write or its row keeps the object). Returns how many went, and whether more are due.
 */
export async function sweepUnused(tx: Tx, store: Objects, now: number): Promise<{ n: number; more: boolean }> {
  const stale = await tx<{ sha256: string }[]>`
    delete from attachments where n in (
      select n from attachments where workstream_id is null and project is null and created_ms < ${now - UNUSED_TTL_MS}
        and not exists (select 1 from chat_inbox_answers a where a.state = 'held' and a.data -> 'attachments' @> jsonb_build_array(jsonb_build_object('attachmentId', 'F' || attachments.n)))
      order by created_ms limit ${UNUSED_AT_ONCE} for update skip locked)
    returning sha256`;
  for (const sha256 of new Set(stale.map((s) => s.sha256))) {
    const [used] = await tx`select 1 from attachments where sha256 = ${sha256} limit 1`;
    if (!used) await dropFile(store, attachmentPath(sha256), sha256);
  }
  return { n: stale.length, more: stale.length === UNUSED_AT_ONCE };
}

/**
 * The job `artifacts.sweep_uploads`: unfinished uploads and unused ones, and the next sweep while any are left: in
 * SWEEP_EVERY_SECONDS for an unfinished upload, at once while unused ones are still due, else when the oldest unused one
 * turns due. A team with none left gets none, so an idle workspace is never looked at again. The one sweep it queues
 * stands for any other still waiting.
 */
export async function sweepJob(run: Run): Promise<void> {
  const { tx, clock } = run;
  const now = clock.now();
  const store = objects(run.service, run.team, tx);
  const n = await sweepUploads(tx, store, now);
  if (n > 0) console.info(`unfinished uploads deleted: ${n}`);
  const unused = await sweepUnused(tx, store, now);
  if (unused.n > 0) console.info(`unused uploads deleted: ${unused.n}`);
  const [left] = await tx`select 1 from attachment_uploads limit 1`;
  const [oldest] = await tx<{ at: string | null }[]>`select min(created_ms) as at from attachments where workstream_id is null and project is null`;
  const at = oldest?.at;
  // An old upload still held for Undo is skipped above. Don't spin until its answer goes out.
  const unusedDue = at === null || at === undefined ? undefined : Math.max(1, Math.ceil((Number(at) + UNUSED_TTL_MS - now) / 1000) + 1);
  const due = unused.more ? 0 : Math.min(left ? SWEEP_EVERY_SECONDS : Number.POSITIVE_INFINITY, unusedDue ?? Number.POSITIVE_INFINITY);
  // This run's own row is leased: only the others waiting go.
  await tx`delete from jobs where kind = ${SWEEP_JOB} and (leased_until is null or leased_until < now())`;
  if (Number.isFinite(due)) await addJob(tx, SWEEP_JOB, {}, due);
}

/**
 * Upload `id` of `caller`: the bytes it holds so far, and the attachment it became. With `lock`, its row is held to the
 * end of the transaction.
 */
async function uploadOf(tx: Tx, caller: Caller, id: string, lock = false): Promise<{ had: number; stored: number | null }> {
  const [row] = lock
    ? await tx<{ by: string; bytes: string; stored_n: string | null }[]>`select by, bytes, stored_n from attachment_uploads where id = ${id} for update`
    : await tx<{ by: string; bytes: string; stored_n: string | null }[]>`select by, bytes, stored_n from attachment_uploads where id = ${id}`;
  if (!row || row.by !== caller.keyId) throw noUpload(id);
  return { had: Number(row.bytes), stored: row.stored_n === null ? null : Number(row.stored_n) };
}

const storedAlready = (id: string, n: number) =>
  new ToolError("invalid", `Upload ${id} is already stored, as F${n}.`, "Send attachment_put with this uploadId for its attachmentId, or start a new upload.");
const notAt = (id: string, had: number, offset: number) =>
  new ToolError("invalid", `Upload ${id} holds ${had} bytes, not ${offset}.`, "Send the piece that starts at the bytes the upload holds, or the file again.");

/** What another instance answered first: the call answers alike, and what it wrote itself is taken back. */
class Taken<T> extends Error {
  constructor(readonly answer: T) {
    super("taken");
  }
}

/** `attachment_part`: one piece of a file, kept beside its upload's others (a new upload without an id). */
export async function part({ team, caller, clock, service }: OutsideCall, input: AttachmentPartInput): Promise<AttachmentPartOutput> {
  mayAttach(caller);
  requireWriter(caller, input.by);
  const piece = decode(input.dataB64);
  const offset = input.offset ?? 0;
  const fresh = input.uploadId === undefined;
  const id = input.uploadId ?? `U${hex(crypto.getRandomValues(new Uint8Array(16)))}`;
  const answer = (bytes: number): AttachmentPartOutput => ({ uploadId: id, bytes, next: "Send the next piece, or the last one with attachment_put and this uploadId." });
  let had = 0;
  if (!fresh) {
    const upload = await service.db.transaction(team, (tx) => uploadOf(tx, caller, id));
    if (upload.stored !== null) throw storedAlready(id, upload.stored);
    had = upload.had;
    // The piece the upload ends with, sent again because its answer never came: taken already.
    if (offset + piece.length === had && offset < had && equal(await objects(service, team).get(piecePath(id, offset)), piece)) return answer(had);
  }
  if (offset !== had) throw notAt(id, had, offset);
  const len = had + piece.length;
  tooBig(len);
  try {
    return await putThen(service, team, [{ path: piecePath(id, offset), data: piece }], async (tx) => {
      if (!fresh) {
        const now = await uploadOf(tx, caller, id, true);
        if (now.stored !== null) throw storedAlready(id, now.stored);
        // The same piece, taken on another instance while this one was written.
        if (now.had === len) throw new Taken(answer(len));
        if (now.had !== had) throw notAt(id, now.had, offset);
      }
      await tx`insert into attachment_uploads (id, by, bytes, touched_ms) values (${id}, ${caller.keyId}, ${len}, ${clock.now()})
        on conflict (team_id, id) do update set bytes = excluded.bytes, touched_ms = excluded.touched_ms`;
      if (fresh) await sweepLater(tx);
      return answer(len);
    });
  } catch (error) {
    if (error instanceof Taken) return error.answer as AttachmentPartOutput;
    throw error;
  }
}

function putAnswer(attachmentId: AttachmentId, len: number, sha: string): AttachmentPutOutput {
  return { attachmentId, bytes: len, sha256: sha, next: "Pass attachmentId in chat_send or steer_send attachments." };
}

type Piece = { path: string[]; offset: number; bytes: number };

/** The upload's pieces kept, by their rows. */
async function piecesIn(tx: Tx, id: string): Promise<Piece[]> {
  const rows = await tx<{ path: string; bytes: string }[]>`select path, bytes from stored_objects where starts_with(path, ${`uploads/${id}/`})`;
  return rows.map((r) => ({ path: r.path.split("/"), offset: Number(r.path.split("/")[2]), bytes: Number(r.bytes) }));
}

/** The upload's pieces in order, by their rows: exactly `had` bytes, or undefined when some are gone. */
function inOrder(pieces: Piece[], had: number): Piece[] | undefined {
  const sorted = [...pieces].sort((a, b) => a.offset - b.offset);
  const out: Piece[] = [];
  let at = 0;
  for (const piece of sorted) {
    if (piece.offset !== at || at >= had) break;
    if (at + piece.bytes > had) return undefined;
    out.push(piece);
    at += piece.bytes;
  }
  return at === had ? out : undefined;
}

/** The upload's pieces read from the store one at a time, then `last`: what `inOrder` found, or `lost`. */
function piecesThen(store: Objects, pieces: Piece[], last: Uint8Array, lost: () => ToolError): Chunks {
  return async function* () {
    for (const piece of pieces) {
      const bytes = await store.get(piece.path);
      if (!bytes || bytes.length !== piece.bytes) throw lost();
      yield bytes;
    }
    yield* chunksOf(last)();
  };
}

/** An upload at most this big is read from the store once and held, not streamed three times (the comment on top). */
export const HELD_UPLOAD_BYTES = 4 * ATTACHMENT_PART_BYTES;
/** A held upload's pieces read from the store at once. */
const HELD_READS = 8;

/** The upload's pieces read from the store at once, HELD_READS at a time, and held with `last`: what `inOrder` found, or `lost`. */
async function piecesHeld(store: Objects, pieces: Piece[], last: Uint8Array, lost: () => ToolError): Promise<Chunks> {
  const read: Uint8Array[] = new Array(pieces.length);
  let next = 0;
  let failed = false;
  const reader = async () => {
    while (next < pieces.length && !failed) {
      const at = next++;
      const piece = pieces[at] as Piece;
      const bytes = await store.get(piece.path);
      if (!bytes || bytes.length !== piece.bytes) {
        failed = true;
        throw lost();
      }
      read[at] = bytes;
    }
  };
  await Promise.all(Array.from({ length: Math.min(HELD_READS, pieces.length) }, reader));
  return chunksOf(Buffer.concat([...read, last]));
}

/** Stored already, as attachment `n`: the same put again, after its answer was lost. */
async function storedAnswer(tx: Tx, id: string, n: number): Promise<AttachmentPutOutput> {
  const [row] = await tx<{ sha256: string; bytes: string }[]>`select sha256, bytes from attachments where n = ${n}`;
  if (!row) throw noUpload(id);
  return putAnswer(`F${n}`, Number(row.bytes), row.sha256);
}

/** attachment_puts that hold more than a piece (a file sent whole), every team's, stored at once on an instance. */
export const WHOLE_PUTS = 4;
const wholePuts = perInstance(() => new Turns(WHOLE_PUTS));
/** A piece's base64. */
const PIECE_B64 = Math.ceil(ATTACHMENT_PART_BYTES / 3) * 4;

/** `attachment_put`: a whole file, or the last piece of an upload, stored. */
export async function put(call: OutsideCall, input: AttachmentPutInput): Promise<AttachmentPutOutput> {
  if (input.dataB64.length <= PIECE_B64) return putHeld(call, input);
  return wholePuts(call.service).run(() => putHeld(call, input));
}

async function putHeld(call: OutsideCall, input: AttachmentPutInput): Promise<AttachmentPutOutput> {
  const { team, caller, clock, service } = call;
  mayAttach(caller);
  requireWriter(caller, input.by);
  const last = decode(input.dataB64);
  const id = input.uploadId;
  if (id === undefined) return keep(call, chunksOf(last), input);
  const read = await service.db.transaction(team, async (tx) => {
    const { had, stored } = await uploadOf(tx, caller, id);
    if (stored !== null) return { answer: await storedAnswer(tx, id, stored) };
    return { had, pieces: await piecesIn(tx, id) };
  });
  if (read.answer) return read.answer;
  const had = read.had as number;
  tooBig(had + last.length);
  // The pieces kept must be the ones counted: a file short of them would be stored corrupt.
  const lost = () => new ToolError("failed", `Upload ${id} lost pieces: fewer than its ${had} bytes are here.`, "Send the file again from its first piece.");
  const pieces = inOrder(read.pieces ?? [], had);
  if (!pieces) throw lost();
  const store = objects(service, team);
  try {
    const source = had + last.length <= HELD_UPLOAD_BYTES ? await piecesHeld(store, pieces, last, lost) : piecesThen(store, pieces, last, lost);
    return await keep(call, source, input, {
      before: async (tx) => {
        const now = await uploadOf(tx, caller, id, true);
        // Put on another instance meanwhile: answered as it was there.
        if (now.stored !== null) throw new Taken(await storedAnswer(tx, id, now.stored));
        if (now.had !== had) throw new ToolError("failed", `Upload ${id} took more pieces while it was stored.`, "Send attachment_put again.");
      },
      // The row stays, naming the file, until the sweep: the same put again gets the same answer. Its pieces go now.
      after: async (tx, out) => {
        await tx`update attachment_uploads set stored_n = ${numberOf(out.attachmentId)}, touched_ms = ${clock.now()} where id = ${id}`;
        await objects(service, team, tx).dropUnder(uploadPath(id));
      },
    });
  } catch (error) {
    if (error instanceof Taken) return error.answer as AttachmentPutOutput;
    throw error;
  }
}

/** Steps of a caller's own in the transaction that keeps a file: `before` the row is written, `after` with it. */
export type Around = { before?: (tx: Tx) => Promise<void>; after?: (tx: Tx, stored: { attachmentId: AttachmentId; bytes: number; sha256: string }) => Promise<void> };

/** The file put together, checked against its type and stored. */
async function keep({ team, caller, clock, service }: OutsideCall, source: Chunks, input: AttachmentPutInput, around: Around = {}): Promise<AttachmentPutOutput> {
  if (!fits(input.mime, await headOf(source))) {
    const text = input.mime === "text/plain" || input.mime === "text/csv";
    throw new ToolError(
      "invalid",
      `${input.name} isn't ${kind(input.mime)} (${input.mime}): its bytes say otherwise.`,
      text
        ? "It holds binary data, not text: save or export it as CSV or plain text (any encoding), or send the original file (an .xlsx, a PDF) as itself."
        : "Send images, PDF, text or CSV, Word, Excel or PowerPoint (.docx, .xlsx, .pptx) or zip, with the type its bytes are.",
    );
  }
  const stored = await storeAttachment(service, team, source, safeName(input.name), input.mime, caller.keyId, clock.now(), around);
  return putAnswer(stored.attachmentId, stored.bytes, stored.sha256);
}

/**
 * Stores a file's bytes under their sha256 and gives it a row `by` its uploader (a key, or `lead:<project>` for an
 * agent's image or file, `leadBy`), its name with an extension of its type and text as UTF-8, and queues the sweep
 * that deletes the unused uploads past their 24 h (`sweepJob`). Its id, size and sha256. What chat_file stores through.
 *
 * It holds no transaction while it writes the store: the bytes go first, then the rows in a short transaction of its
 * own, with `around`'s steps; a refusal there takes the bytes back (objects.ts, `putThen`). It never holds the file
 * whole itself: `source` is read through once for the sha256 and length (and once before for the text's encoding, as the
 * hub's), then again as the store takes it; a source that reads otherwise the second time is `NotAsGiven`, and
 * nothing is stored.
 */
export async function storeAttachment(
  service: Service,
  team: string,
  source: Chunks,
  name: string,
  mime: AttachmentMime,
  by: string,
  now: number,
  around: Around = {},
): Promise<{ attachmentId: AttachmentId; bytes: number; sha256: string }> {
  // Text is kept as UTF-8, whatever it was written in, so the lead's Read and every app read it as written.
  const plan = await textPlan(mime, source);
  const hasher = new Bun.CryptoHasher("sha256");
  let len = 0;
  // A picture's first bytes, for its size (`sizeOf`): its header, and a JPEG's EXIF with its orientation.
  const head: Uint8Array[] = [];
  let headLen = 0;
  for await (const chunk of reencode(plan, source)) {
    len += chunk.length;
    // Too big already: stop reading, the check below refuses it.
    if (len > ATTACHMENT_MAX_BYTES) break;
    hasher.update(chunk);
    if (isImage(mime) && headLen < SIZE_HEAD) {
      const part = chunk.slice(0, SIZE_HEAD - headLen);
      head.push(part);
      headLen += part.length;
    }
  }
  tooBig(len);
  const sha = hasher.digest("hex");
  const size = isImage(mime) ? await sizeOf(Buffer.concat(head), mime) : undefined;
  const data = { length: len, sha256: sha, chunks: () => reencode(plan, source) };
  const stored = await putThen(service, team, [{ path: attachmentPath(sha), data, type: mime, same: true }], async (tx) => {
    await around.before?.(tx);
    // Unused uploads go by the sweep, beside the answer, which waits on none of them: this one queues it.
    await sweepLater(tx, Number.POSITIVE_INFINITY);
    const [row] = await tx<{ n: string }[]>`
      insert into attachments (sha256, name, mime, bytes, by, created_ms, width, height)
      values (${sha}, ${named(mime, name)}, ${mime}, ${len}, ${by}, ${now}, ${size?.width ?? null}, ${size?.height ?? null}) returning n`;
    const stored = { attachmentId: `F${row?.n}` as AttachmentId, bytes: len, sha256: sha };
    await around.after?.(tx, stored);
    return stored;
  });
  // A picture's chat previews are made now, off the answer, so its first view reads one kept (./previews.ts).
  if (isImage(mime)) {
    void prepare(service, team, { sha256: sha, mime }, async () => {
      const file = await objects(service, team).get(attachmentPath(sha));
      if (!file) throw new Error("its file is gone");
      return file;
    });
  }
  return stored;
}

async function row(tx: Tx, id: AttachmentId): Promise<Row | undefined> {
  const [found] = await tx<(Omit<Row, "bytes"> & { bytes: string })[]>`select sha256, name, mime, bytes, by, width, height from attachments where n = ${numberOf(id)}`;
  return found ? { ...found, bytes: Number(found.bytes) } : undefined;
}

/** Whether attachment `n` was placed in an order of `project`. */
async function inProject(tx: Tx, n: number, project: ProjectRef): Promise<boolean> {
  const rows = await tx`
    select 1 from attachments a left join workstreams w on w.n = (case when a.workstream_id ~ '^W[0-9]{1,18}$' then substr(a.workstream_id, 2)::bigint end)
    where a.n = ${n} and (a.project = ${projectKey(project)} or (w.machine_id = ${project.machineId} and w.project_id = ${project.projectId}))`;
  return rows.length > 0;
}

/**
 * The attachment's row, when `by` put it or it was placed in `project` (`inProject`): one statement, so a chat's picture
 * costs its check one round trip.
 */
async function rowFor(service: Service, team: string, n: number, by: string, project: ProjectRef): Promise<Row | undefined> {
  const [found] = await service.db.one(
    team,
    (tx) => tx<(Omit<Row, "bytes"> & { bytes: string })[]>`
      select a.sha256, a.name, a.mime, a.bytes, a.by, a.width, a.height from attachments a
      left join workstreams w on w.n = (case when a.workstream_id ~ '^W[0-9]{1,18}$' then substr(a.workstream_id, 2)::bigint end)
      where a.n = ${n} and (a.by = ${by} or a.project = ${projectKey(project)} or (w.machine_id = ${project.machineId} and w.project_id = ${project.projectId}))`,
  );
  return found ? { ...found, bytes: Number(found.bytes) } : undefined;
}

/**
 * `attachment_get`: a file of the project, for a caller who reads its machine. Its row in one statement, its bytes
 * read with no transaction open; a picture's preview made once and kept (./previews.ts).
 */
export async function get({ team, caller, service }: OutsideCall, input: AttachmentGetInput): Promise<AttachmentGetOutput> {
  const project = input.projectRef;
  if (!allows(caller, "read", project.machineId)) {
    throw new ToolError("forbidden", `This key has no read grant on machine ${project.machineId}.`, "Ask a workspace admin for a key with that grant (fleetd workspace key create --role … --machines …).");
  }
  const id = input.attachmentId;
  const r = await rowFor(service, team, numberOf(id), caller.keyId, project);
  if (!r) throw goneFromBot();
  const mime = mimeOf(r.mime);
  if (!mime) throw internalError();
  const store = objects(service, team);
  let bytes: Uint8Array;
  let offset: number | undefined;
  let as: KnownAttachmentMime = mime;
  let shown: true | undefined;
  const whole = async () => {
    const all = await store.get(attachmentPath(r.sha256));
    if (!all || all.length > ATTACHMENT_MAX_BYTES) throw goneFromBot();
    return all;
  };
  // A piece: from offset, at most length bytes, read alone.
  if (input.maxSide === undefined && input.offset !== undefined) {
    const at = input.offset;
    if (at > r.bytes) throw new ToolError("invalid", `${id} has ${r.bytes} bytes; offset ${at} is past its end.`, "Ask for an offset within the file's bytes.");
    const want = Math.min(r.bytes - at, input.length ?? ATTACHMENT_PART_BYTES);
    const piece = await store.slice(attachmentPath(r.sha256), at, want, r.bytes);
    if (!piece) throw goneFromBot();
    if (piece.length !== want) {
      throw new ToolError("failed", `Attachment ${id} read ${piece.length} of ${want} expected bytes at offset ${at}.`, "Try again, or ask the person to attach the file again.");
    }
    bytes = piece;
    offset = at;
  } else if (input.maxSide !== undefined && isImage(mime)) {
    const small = await preview(service, team, { sha256: r.sha256, mime }, input.maxSide, whole);
    if (small) {
      bytes = small.bytes;
      as = small.mime;
      shown = true;
    } else bytes = await whole();
  } else bytes = await whole();
  return {
    attachmentId: id,
    name: line(r.name),
    mime: as,
    bytes: r.bytes,
    dataB64: b64(bytes),
    ...(offset !== undefined ? { offset } : {}),
    ...(shown ? { preview: shown } : {}),
  };
}

/**
 * How long an `attachment_link` address lives: long enough for a slow connection to start a 25 MiB file, and to go on
 * from a cut with Range (the store checks the expiry as a GET starts, not while it streams); short enough that one
 * copied out works only briefly. An address works for five minutes once given.
 */
export const LINK_SECONDS = 300;

/** A Content-Disposition that saves the file under `name`: ASCII in `filename`, the name itself in `filename*`. */
function disposition(name: string): string {
  const ascii = [...name].map((c) => (/^[\x20-\x7e]$/.test(c) && c !== '"' && c !== "\\" ? c : "_")).join("");
  const utf8 = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}

/**
 * `attachment_link`: where the app fetches a file of the project itself, for a caller who may `attachment_get` it (the
 * same row check, the same answers when it may not). The address is the store's own, signed for LINK_SECONDS: its
 * bytes come straight from the object store with their Content-Length (so the app shows progress) and Range (so a cut download goes
 * on), never through an instance or the app's socket as base64. One short statement; nothing read from the store.
 */
export async function link({ team, caller, service }: OutsideCall, input: AttachmentLinkInput): Promise<AttachmentLinkOutput> {
  const project = input.projectRef;
  if (!allows(caller, "read", project.machineId)) {
    throw new ToolError("forbidden", `This key has no read grant on machine ${project.machineId}.`, "Ask a workspace admin for a key with that grant (fleetd workspace key create --role … --machines …).");
  }
  const id = input.attachmentId;
  const r = await rowFor(service, team, numberOf(id), caller.keyId, project);
  if (!r) throw goneFromBot();
  const mime = mimeOf(r.mime);
  if (!mime) throw internalError();
  const name = line(r.name);
  const expiresAtMs = service.clock.now() + LINK_SECONDS * 1000;
  const url = objects(service, team).link(attachmentPath(r.sha256), LINK_SECONDS, disposition(name));
  return { attachmentId: id, name, mime, bytes: r.bytes, url, expiresAtMs };
}

/** The most one `attachment_read` returns (the hub's ATTACHMENT_READ_PIECE): a piece well inside a node frame, base64 and all. */
export const ATTACHMENT_READ_PIECE = 4 * 1024 * 1024;

/**
 * `attachment_read` (the hub's `readPiece`): a piece of a file, by id, for a bot's lead or a task, whose agent-mcp
 * saves it in that agent's own session. A file a person attached reaches any agent the lead names it to this way,
 * wherever that agent runs (its worktree, a VM, a hosted computer), where a path in the lead's checkout does not. The
 * caller's own bot's files, and another bot's of the workspace whose people may see it from here (./across.ts): the
 * file's bot is found from its row (the chat it was shown in, the order it was placed in, or the lead that made it
 * with chat_file), and each such read is logged once, at its first piece. The team's own rows and store only: another
 * team's file of the same id is never read. Its row in a short transaction, its bytes read with none open.
 */
export async function readPiece(
  service: Service,
  team: string,
  caller: LeadCaller,
  input: { attachmentId: string; offset?: number; length?: number },
): Promise<{ attachmentId: AttachmentId; name: string; mime: KnownAttachmentMime; bytes: number; sha256: string; offset: number; dataB64: string; bot?: string }> {
  const project = caller.projectRef;
  const id = input.attachmentId as AttachmentId;
  const gone = () => new ToolError("not_found", `No attachment ${id} in this workspace.`, "Use the id (F12) your brief, chat or another bot's text names for the file.");
  const n = numberOf(id);
  const at = input.offset ?? 0;
  if (!Number.isSafeInteger(at) || at < 0) throw new ToolError("invalid", `Offset ${at} is not a valid byte offset.`, "Ask for a non-negative byte offset.");
  const read = await service.db.transaction(team, async (tx) => {
    const found = await row(tx, id);
    if (!found) return undefined;
    // One its lead or tasks made with chat_file and nobody has shown yet is the project's too.
    const own = (await tx`select 1 from attachments where n = ${n} and project is null and by = ${leadBy(project)}`).length > 0;
    if (own || (await inProject(tx, n, project))) return { found };
    const owner = await ownerOf(tx, n);
    if (!owner || !(await sees(tx, owner))) return undefined;
    const source = await mayRead(tx, project, owner);
    if (at === 0) await logRead(tx, service.clock, caller, source, id, { attachmentId: id });
    return { found, bot: source.title };
  });
  if (!read) throw gone();
  const r = read.found;
  const mime = mimeOf(r.mime);
  if (!mime) throw internalError();
  if (at > r.bytes) throw new ToolError("invalid", `${id} has ${r.bytes} bytes; offset ${at} is past its end.`, "Ask for an offset within the file's bytes.");
  const requested = input.length ?? ATTACHMENT_READ_PIECE;
  if (!Number.isSafeInteger(requested) || requested < 0) throw new ToolError("invalid", `Length ${requested} is not a valid byte length.`, "Ask for a non-negative byte length.");
  const want = Math.min(r.bytes - at, Math.min(requested, ATTACHMENT_READ_PIECE));
  const piece = await objects(service, team).slice(attachmentPath(r.sha256), at, want, r.bytes);
  if (!piece) throw gone();
  if (piece.length !== want) {
    throw new ToolError("failed", `Attachment ${id} read ${piece.length} of ${want} expected bytes at offset ${at}.`, "Try again, or ask the person to attach the file again.");
  }
  return { attachmentId: id, name: line(r.name), mime, bytes: r.bytes, sha256: r.sha256, offset: at, dataB64: b64(piece), ...(read.bot !== undefined ? { bot: read.bot } : {}) };
}

/** The bot file `n` belongs to: the chat it was shown in, the order it was placed in, or the lead that made it unshown. */
async function ownerOf(tx: Tx, n: number): Promise<ProjectRef | undefined> {
  const [a] = await tx<{ project: string | null; by: string; machine_id: string | null; project_id: string | null }[]>`
    select a.project, a.by, w.machine_id, w.project_id from attachments a
    left join workstreams w on w.n = (case when a.workstream_id ~ '^W[0-9]{1,18}$' then substr(a.workstream_id, 2)::bigint end)
    where a.n = ${n}`;
  if (!a) return undefined;
  const key = a.project ?? (a.by.startsWith("lead:") ? a.by.slice("lead:".length) : undefined);
  if (key !== undefined) {
    const at = key.lastIndexOf("/");
    if (at > 0) return { machineId: key.slice(0, at), projectId: key.slice(at + 1) };
  }
  return a.machine_id !== null && a.project_id !== null ? { machineId: a.machine_id, projectId: a.project_id } : undefined;
}

type ShownRow = { n: string; sha256: string; name: string; mime: string; bytes: string; created_ms: string; version_of: string | null };

/** The number of the file's first version. */
const familyIn = (r: ShownRow) => Number(r.version_of ?? r.n);

/**
 * Every version of the files `families` that the bot shows, newest first: the ones a person attached in its chat or to
 * one of its orders, and the ones its lead or agents showed.
 */
async function shownOf(tx: Tx, r: ProjectRef, families: readonly number[]): Promise<ShownRow[]> {
  const ns = tx.array([...families], "int8");
  return await tx<ShownRow[]>`
    select a.n, a.sha256, a.name, a.mime, a.bytes, a.created_ms, a.version_of from attachments a
    where (a.n = any(${ns}) or a.version_of = any(${ns}))
      and (a.project = ${projectKey(r)} or exists (
        select 1 from workstreams w where a.workstream_id = 'W' || w.n and w.machine_id = ${r.machineId} and w.project_id = ${r.projectId}))
    order by a.n desc`;
}

/** A file's versions as they are listed, `rows` all of them, newest first. */
const versionsOf = (rows: readonly ShownRow[]): ChatFileVersion[] =>
  rows
    .flatMap((r, i) => {
      const mime = mimeOf(r.mime);
      return mime ? [{ attachmentId: `F${r.n}` as AttachmentId, version: rows.length - i, name: line(r.name), mime, bytes: Number(r.bytes), at: isoMs(Number(r.created_ms)) }] : [];
    })
    .slice(0, FILE_VERSIONS_LISTED);

/**
 * The files sent in `project`'s chat, newest first: the ones a person attached there or to one of its orders, and the
 * ones its lead or agents showed in it. Each by its newest version, with the earlier ones when it has any. The chat's
 * Artifacts tab lists them.
 */
export async function ofChat(tx: Tx, project: ProjectRef): Promise<ChatFile[]> {
  const key = projectKey(project);
  const newest = tx`not exists (select 1 from attachments b where b.version_of = coalesce(a.version_of, a.n) and b.n > a.n and b.project = ${key})`;
  // Union of two index-backed branches (by `project`, and by the project's workstreams) instead of a
  // LEFT JOIN + OR predicate that would read every attachment.
  const rows = await tx<ShownRow[]>`
    select n, sha256, name, mime, bytes, created_ms, version_of from (
      (select a.n, a.sha256, a.name, a.mime, a.bytes, a.created_ms, a.version_of from attachments a
       where a.project = ${key} and ${newest}
       order by a.created_ms desc, a.n desc limit ${CHAT_FILES_LISTED})
      union
      (select a.n, a.sha256, a.name, a.mime, a.bytes, a.created_ms, a.version_of from workstreams w
       join attachments a on a.workstream_id = 'W' || w.n
       where w.machine_id = ${project.machineId} and w.project_id = ${project.projectId} and ${newest}
       order by a.created_ms desc, a.n desc limit ${CHAT_FILES_LISTED})
    ) u
    order by created_ms desc, n desc limit ${CHAT_FILES_LISTED}`;
  const corrected = rows.filter((r) => r.version_of !== null).map(familyIn);
  const families = Map.groupBy(corrected.length > 0 ? await shownOf(tx, project, corrected) : [], familyIn);
  return rows.flatMap((r) => {
    const mime = mimeOf(r.mime);
    if (!mime) return [];
    const all = families.get(familyIn(r)) ?? [];
    return [{ attachmentId: `F${r.n}` as AttachmentId, name: line(r.name), mime, bytes: Number(r.bytes), at: isoMs(Number(r.created_ms)), ...(all.length > 1 ? { versions: versionsOf(all) } : {}) }];
  });
}

/** Refuses `replaces` unless a new version may replace it: a file the bot shows, or one its lead put and hasn't shown. */
export async function replaceable(tx: Tx, r: ProjectRef, replaces: string): Promise<void> {
  const n = numberOf(replaces);
  if (await inProject(tx, n, r)) return;
  if ((await tx`select 1 from attachments where n = ${n} and project is null and by = ${leadBy(r)}`).length > 0) return;
  throw new ToolError("not_found", `No file ${replaces} in this bot to replace.`, "Give the id (F12) of a file in this bot's chat, or leave replaces out.");
}

/** What a stored file became: a new version (its number, and the name of the one it replaces), or the one the bot shows already. */
export type AsVersion = { version: number; name: string } | { same: AttachmentId };

/**
 * Makes the file `id`, just stored for bot `r`, a new version of the one it corrects: `replaces`, else the bot's file of
 * the same name (an image aside: screenshots share names and are not one another). Undefined when it is a file of its
 * own. The same bytes under the same name again are no new version: the row goes, and `same` is the one shown already,
 * whose bytes they are.
 */
export async function asVersion(tx: Tx, r: ProjectRef, id: AttachmentId, replaces?: string): Promise<AsVersion | undefined> {
  const n = numberOf(id);
  const mine = await row(tx, id);
  if (!mine) return undefined;
  let family: number | undefined;
  if (replaces !== undefined) {
    // Checked again: it may have been removed while the file was read.
    await replaceable(tx, r, replaces);
    const [old] = await tx<{ family: string }[]>`select coalesce(version_of, n) as family from attachments where n = ${numberOf(replaces)}`;
    family = old === undefined ? undefined : Number(old.family);
  } else if (!isImage(mine.mime as AttachmentMime)) {
    const [last] = await tx<{ family: string }[]>`
      select family from (
        (select a.n, coalesce(a.version_of, a.n) as family from attachments a
         where a.project = ${projectKey(r)} and lower(a.name) = lower(${mine.name}) order by a.n desc limit 1)
        union all
        (select a.n, coalesce(a.version_of, a.n) from workstreams w join attachments a on a.workstream_id = 'W' || w.n
         where w.machine_id = ${r.machineId} and w.project_id = ${r.projectId} and lower(a.name) = lower(${mine.name}) order by a.n desc limit 1)
      ) u order by n desc limit 1`;
    family = last === undefined ? undefined : Number(last.family);
  }
  if (family === undefined) return undefined;
  const [newest, ...older] = await shownOf(tx, r, [family]);
  // One never shown is no version anyone has: this file is the first.
  if (!newest) return undefined;
  if (newest.sha256 === mine.sha256 && newest.name === mine.name) {
    await tx`delete from attachments where n = ${n}`;
    return { same: `F${newest.n}` as AttachmentId };
  }
  await tx`update attachments set version_of = ${family} where n = ${n}`;
  return { version: older.length + 2, name: newest.name };
}

/** Whether a file of any bot has these bytes, of one hidden from whoever asks too. */
const bytesUsed = async (tx: Tx, sha256: string): Promise<boolean> =>
  (await forEveryBot(tx, "stored bytes stay while any bot's file has them", () => tx`select 1 from attachments where sha256 = ${sha256} limit 1`)).length > 0;

/**
 * `attachment_remove`: a person takes a file, with its earlier versions, out of a bot they may change. The bytes no
 * other file uses go with it, its previews too, after the transaction (objects.ts).
 */
export async function remove({ tx, team, caller, clock, service }: Call, input: AttachmentRemoveInput): Promise<AttachmentRemoveOutput> {
  requireHuman(caller, "attachment_remove");
  const r = input.projectRef;
  requireRole(caller, "operate", r.machineId);
  const n = numberOf(input.attachmentId);
  const [named] = await tx<{ family: string }[]>`select coalesce(version_of, n) as family from attachments where n = ${n}`;
  const rows = named === undefined ? [] : await shownOf(tx, r, [Number(named.family)]);
  const newest = rows[0];
  if (!newest || !rows.some((row) => Number(row.n) === n)) throw new ToolError("not_found", "This file is no longer in this bot: someone may have removed it already.");
  await tx`delete from attachments where n = any(${tx.array(rows.map((row) => Number(row.n)), "int8")})`;
  const store = objects(service, team, tx);
  for (const sha256 of new Set(rows.map((row) => row.sha256))) {
    if (!(await bytesUsed(tx, sha256))) await dropFile(store, attachmentPath(sha256), sha256);
  }
  await forgetFile(tx, r, Number(named?.family));
  const name = line(newest.name);
  await append(tx, clock, {
    at: isoMs(clock.now()),
    type: "artifacts.changed",
    machineId: r.machineId,
    projectId: r.projectId,
    summary: `file ${name} of ${r.machineId}/${r.projectId} removed`,
    data: { projectRef: r, file: input.attachmentId, by: whoOf(caller) },
  });
  return { ok: true, name, removed: rows.length };
}

/** What a chat message shows of each attachment, from its row. */
export async function refs(tx: Tx, ids: readonly AttachmentId[]): Promise<AttachmentRef[]> {
  const out: AttachmentRef[] = [];
  for (const id of ids) {
    const r = await row(tx, id);
    const mime = r && mimeOf(r.mime);
    if (r && mime) out.push({ attachmentId: id, name: line(r.name), mime, bytes: r.bytes, ...sizeIn(r) });
  }
  return out;
}

/**
 * Checks every attachment exists and was uploaded with the caller's key, before anything is placed. For a chat message
 * (`now`, its time) also with a key the same person had before they signed in again: one that has ended, its file not
 * yet with any message and no older than an unused upload is kept. Inbox drafts also move between the person's active devices.
 */
export async function check(tx: Tx, caller: Caller, ids: readonly AttachmentId[], now?: number, inbox = false): Promise<void> {
  const ownUpload = async (id: AttachmentId) =>
    now !== undefined && isHuman(caller) && caller.person !== undefined &&
    (await tx`select 1 from attachments f join agent_keys k on k.key_id = f.by
      where f.n = ${numberOf(id)} and f.project is null and f.workstream_id is null and k.person_id = ${caller.person.personId} and k.kind = 'human'
        and (${inbox} or (f.created_ms >= ${now - UNUSED_TTL_MS} and k.revoked_ms is not null))`).length > 0;
  for (const id of ids) {
    const r = await row(tx, id);
    if (!r || (r.by !== caller.keyId && !(await ownUpload(id)))) throw new ToolError("not_found", `No attachment ${id}.`, "Upload it with attachment_put first; uploads expire after 24 h unused.");
  }
}

/**
 * An upload of the caller's, its bytes and type, for a tool that keeps its own copy of the file (a project's picture),
 * then forgets the upload: once nothing placed it, its row goes, and its object with the last row naming it.
 */
export async function take(tx: Tx, service: Service, team: string, caller: Caller, id: AttachmentId): Promise<{ bytes: Uint8Array; mime: string }> {
  await check(tx, caller, [id]);
  const r = await row(tx, id);
  if (!r) throw new ToolError("not_found", `No attachment ${id}.`);
  const store = objects(service, team, tx);
  const bytes = await store.get(attachmentPath(r.sha256));
  if (!bytes) throw new ToolError("not_found", `Attachment ${id}'s file is gone.`, "Upload it again with attachment_put.");
  const gone = await tx`delete from attachments where n = ${numberOf(id)} and workstream_id is null and project is null returning n`;
  if (gone.length > 0 && !(await bytesUsed(tx, r.sha256))) await dropFile(store, attachmentPath(r.sha256), r.sha256);
  return { bytes, mime: r.mime };
}

/** Marks the attachments as the project's, before they are placed: kept past the unused-upload cleanup, and readable by anyone who reads the project. */
export async function claim(tx: Tx, ids: readonly AttachmentId[], project: ProjectRef): Promise<void> {
  for (const id of ids) await tx`update attachments set project = ${projectKey(project)} where n = ${numberOf(id)}`;
  if (ids.length > 0) await fileShown(tx);
}

/**
 * Clones each attachment row for another bot (`project`), sharing the same content-addressed `sha256` blob so placing
 * it there never moves ownership away from the original bot (the hub's `copyFor`). Returns the new `AttachmentRef`s.
 */
export async function copyFor(tx: Tx, clock: Clock, ids: readonly AttachmentId[], project: ProjectRef): Promise<AttachmentRef[]> {
  if (ids.length === 0) return [];
  const target = projectKey(project);
  const now = clock.now();
  const out: AttachmentRef[] = [];
  for (const id of ids) {
    const r = await row(tx, id);
    const mime = r && mimeOf(r.mime);
    if (!r || !mime) continue;
    const [inserted] = await tx<{ n: string }[]>`
      insert into attachments (sha256, name, mime, bytes, by, created_ms, project, width, height)
      values (${r.sha256}, ${r.name}, ${r.mime}, ${r.bytes}, ${r.by}, ${now}, ${target}, ${r.width ?? null}, ${r.height ?? null}) returning n`;
    if (!inserted) continue;
    out.push({ attachmentId: `F${inserted.n}` as AttachmentId, name: line(r.name), mime, bytes: r.bytes, ...sizeIn(r) });
  }
  if (out.length > 0) await fileShown(tx);
  return out;
}

/** Removes cloned attachment rows when their message raced with an existing copy (leaves shared blobs intact). */
export async function dropRows(tx: Tx, ids: readonly AttachmentId[]): Promise<void> {
  for (const id of ids) await tx`delete from attachments where n = ${numberOf(id)}`;
}

/** Marks attachments placed in an order (the end of the hub's `place`, once the machine has them). */
export async function placed(tx: Tx, ids: readonly AttachmentId[], project: ProjectRef, workstreamId?: string): Promise<void> {
  for (const id of ids) {
    await tx`update attachments set workstream_id = coalesce(${workstreamId ?? null}, workstream_id), project = ${projectKey(project)} where n = ${numberOf(id)}`;
  }
  if (ids.length > 0) await fileShown(tx);
}

/**
 * Whether attachment `id` is project `r`'s own (a file a person gave it, or an image its lead or tasks made with
 * `chat_file`); if so it is marked the project's, kept past the unused-upload cleanup and read by the app.
 */
export async function claimOwn(tx: Tx, r: ProjectRef, id: AttachmentId): Promise<boolean> {
  const key = projectKey(r);
  const n = numberOf(id);
  const ours = await tx`select 1 from attachments where n = ${n} and (project = ${key} or (project is null and by = ${leadBy(r)}))`;
  if (ours.length > 0) {
    const shown = await tx`update attachments set project = ${key} where n = ${n} and project is null returning n`;
    if (shown.length > 0) await fileShown(tx);
  }
  return ours.length > 0;
}

/**
 * A final lead message's parts, each `image`, `clip` or `file` block checked against project `r`: one whose attachment
 * is the project's stays, with the file's name, type and size filled in, and marks the file the project's; any other
 * shows as its text. An `image` block of a file that isn't an image shows as a `file` block.
 */
export async function show(tx: Tx, r: ProjectRef, parts: ChatPart[] | undefined): Promise<ChatPart[] | undefined> {
  if (!parts) return undefined;
  const key = projectKey(r);
  const out: ChatPart[] = [];
  for (const part of parts) {
    const block = part.block;
    if (block && (block.kind === "image" || block.kind === "clip" || block.kind === "file")) {
      const n = numberOf(block.attachmentId);
      const [found] = await tx<{ name: string; mime: string; bytes: string; width: string | null; height: string | null }[]>`
        select a.name, a.mime, a.bytes, a.width, a.height from attachments a
        left join workstreams w on w.n = (case when a.workstream_id ~ '^W[0-9]{1,18}$' then substr(a.workstream_id, 2)::bigint end)
        where a.n = ${n} and (a.project = ${key} or (a.project is null and a.by = ${leadBy(r)}) or (w.machine_id = ${r.machineId} and w.project_id = ${r.projectId}))`;
      if (!found) {
        const { block: _, ...rest } = part;
        out.push(rest);
        continue;
      }
      const shown = await tx`update attachments set project = ${key} where n = ${n} and project is null returning n`;
      if (shown.length > 0) await fileShown(tx);
      const mime = mimeOf(found.mime);
      // The size is the file's, never what the block said.
      const { mime: _was, width: _w, height: _h, ...media } = block;
      const kindNow = block.kind === "image" && !(mime && isImage(mime)) ? "file" : block.kind;
      const size = kindNow === "image" ? sizeIn(found) : {};
      out.push({ ...part, block: { ...media, kind: kindNow, name: line(found.name), ...(mime ? { mime } : {}), bytes: Number(found.bytes), ...size } } as ChatPart);
      continue;
    }
    out.push(part);
  }
  // Back to one plain bubble when no block is left of one.
  if (out.length === 1 && out[0]?.block === undefined) return undefined;
  return out.length >= 1 ? out : undefined;
}

/**
 * Writes the attachments into the project under `.fleetd/attachments/<folder>/` (the order's id, or `chat`), marks
 * them as the project's, and returns the lines for the lead, one per file (the hub's `deliver`). A file the machine
 * could not take says so in its line instead of failing the caller.
 */
export async function deliver(
  { team, caller, service }: OutsideCall,
  ids: readonly AttachmentId[],
  project: ProjectRef,
  folder: string,
  workstreamId?: string,
): Promise<string[]> {
  await service.db.transaction(team, (tx) => check(tx, caller, ids));
  return await place(service, team, ids, project, folder, workstreamId);
}

/**
 * `deliver` for attachments already checked (a held chat message's, sent later): the hub's `place`. Holds no
 * transaction while it waits on the store or the machine: a file's row is read in a short one, its bytes and the
 * node's answers come with none open, and it is marked placed in another.
 */
export async function place(service: Service, team: string, ids: readonly AttachmentId[], project: ProjectRef, folder: string, workstreamId?: string, on = project.machineId): Promise<string[]> {
  const lines: string[] = [];
  const used = new Set<string>();
  const store = objects(service, team);
  const target: ProjectRef = { machineId: on, projectId: project.projectId };
  for (const id of ids) {
    const { r, hasFile } = await service.db.transaction(team, async (tx) => ({
      r: await row(tx, id),
      hasFile: (await machineLink(tx, on))?.capabilities.includes(CAP_HAS_FILE) === true,
    }));
    if (!r) continue;
    let name = r.name;
    for (let k = 1; used.has(name); ) {
      k++;
      name = `${k}-${r.name}`;
    }
    used.add(name);
    const rel = `.fleetd/attachments/${folder}/${name}`;
    const data = await store.get(attachmentPath(r.sha256));
    if (!data) {
      console.error(`attachment file missing: ${id}`);
      throw internalError();
    }
    const mime = mimeOf(r.mime);
    // Its id is how the lead hands it on to an agent (attachment_read), which can't read the lead's checkout.
    const what = `${rel} (${id}, ${mime ? kind(mime) : "a file"}, ${size(r.bytes)})`;
    const office = mime === DOCX || mime === XLSX || mime === PPTX;
    // An Office file's text goes beside it, which Read opens where the file itself it can't.
    const text = office ? await officeText(mime, data).catch(() => undefined) : undefined;
    let put: Error | undefined;
    try {
      await putOnce(service, team, target, hasFile, rel, data, r.sha256);
    } catch (error) {
      if (!(error instanceof ExecutorError)) throw error;
      put = error;
    }
    let entry: string;
    if (put) entry = `  - ${what}: not delivered (${put.message}); ask the human to resend it.`;
    else if (text !== undefined) {
      const beside = `${rel}.txt`;
      const bytes = new TextEncoder().encode(text);
      try {
        await putOnce(service, team, target, hasFile, beside, bytes, new Bun.CryptoHasher("sha256").update(bytes).digest("hex"));
        entry = `  - ${what}; its text is in ${beside}: open that with Read.`;
      } catch {
        entry = `  - ${what}; read it with a tool that opens it.`;
      }
    } else if (office) entry = `  - ${what}; fleetd found no text in it: read it with a tool that opens it.`;
    else if (mime === "application/zip") entry = `  - ${what}; unzip it to read what it holds.`;
    else entry = `  - ${what}; open it with Read.`;
    lines.push(entry);
    await service.db.transaction(team, (tx) => placed(tx, [id], project, workstreamId));
  }
  return lines;
}

const nonEmpty = (machineId: string, op: "project" | "read", what: string, value: string) => {
  if (value === "") throw ExecutorError.failed(machineId, op, `${what} is empty`);
  return value;
};

/**
 * Puts `data`, whose sha256 is `sha256`, at `rel` in the project, unless its node already holds those bytes there
 * (`has_file`): a held chat message's files go once, not again on every retry while its lead can't start. A node from
 * before `has_file`, or a check that fails, gets the file.
 */
async function putOnce(service: Service, team: string, project: ProjectRef, hasFile: boolean, rel: string, data: Uint8Array, sha256: string): Promise<void> {
  const ex = executors(service);
  if (hasFile) {
    try {
      const out = await ex.call(
        team,
        project.machineId,
        "read",
        { op: "has_file", projectId: project.projectId, relPath: nonEmpty(project.machineId, "read", "path", rel), sha256 },
        15_000,
      );
      if (out.kind === "has_file" && out.has) return;
    } catch {}
  }
  const dataB64 = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64");
  // A minute, and a second more per half MiB: a 25 MiB file has two minutes on a slow link.
  const wait = (60 + Math.floor(dataB64.length / (512 * 1024))) * 1000;
  await ex.call(
    team,
    project.machineId,
    "project",
    {
      op: "put_file",
      projectId: project.projectId,
      relPath: nonEmpty(project.machineId, "project", "path", rel),
      dataB64: nonEmpty(project.machineId, "project", "file", dataB64),
    },
    wait,
  );
}
