// The owner's routes, on the team's host with a key of an owner's device. The hub's `fleetd export` and `fleetd import`
// are commands on its own machine; here they are:
//
//   POST /transfer/v1/export                      the team's export, streamed as a tar
//   GET    /transfer/v1/imports/check             whether this team takes a move now (`empty`, else `why`; `resumes`
//                                                 when a stopped move's part is in it), and what the begin would
//                                                 answer, opening no run; `historyTables`: the tables whose older
//                                                 rows may follow the move in its history
//   POST   /transfer/v1/imports                   a new import into this team, which must take a move: its run, the
//                                                 most a piece holds, the most the file may (`maxBytes`), and the
//                                                 hub migrations this service knows (`migrations`), for the hub to
//                                                 say "too large" or "newer" before it sends anything. With
//                                                 `{historyOf: <run>}`: the moved workspace's older history, after
//                                                 that import of it ended, into the team open by then (./import.ts)
//   PUT    /transfer/v1/imports/{run_id}/{n}      the file's n-th piece (1, 2, …), each up to PIECE_BYTES, through
//                                                 this service: what a hub from before `direct` sends
//   POST   /transfer/v1/imports/{run_id}/{n}/url  `{bytes}`: an address the n-th piece is PUT to straight in the
//                                                 store, exactly that many bytes, for SIGNED_PIECE_SECONDS
//   POST   /transfer/v1/imports/{run_id}/{n}/done `{bytes}`: the piece landed; checked in the store, then counted
//   POST   /transfer/v1/imports/{run_id}/start    checks the file's header and passphrase, and queues its work
//   DELETE /transfer/v1/imports/{run_id}          the hub gives an upload up: it ends, its pieces deleted; an
//                                                 optional `{reason, message}` says why, which the run keeps
//   POST   /transfer/v1/imports/{run_id}/rejoin   after an import's end, a one-time join code for each of its machines
//                                                 not back yet, which the old hub hands its node to rejoin the team
//   GET    /transfer/v1/imports/{run_id}/rejoin   the same machines, which are back, and no code: minting none
//   POST   /transfer/v1/imports/{run_id}/undo     the self-hosted workspace's Undo of that move, its newest: what it
//                                                 brought goes, and the workspace stays closed for a move again
//   GET    /transfer/v1/runs/{run_id}             a run: its state, where its work is (`progress`), and its
//                                                 summary or what stopped it
//
// The passphrase goes in the header `fleetd-export-passphrase`, never in an address; without it the secrets are
// left out of an export and skipped by an import. A file comes up in pieces because a request's body is held to
// 128 MiB, and a piece sent again after a cut connection replaces itself: an upload takes its pieces however long
// a cut lasts, until it is started, given up, or another import of the team begins once it has lapsed (./runs.ts).
// A hub that sees `direct` in the begin's answer sends each piece straight to the store instead, never through this
// service: its address asked for, the bytes PUT there, then `done`. Pieces may come in any order and several at once,
// up to `ahead` past the last one counted (`piecesAhead` in the answer): the start refuses an upload missing one.
// A refusal says why in the person's words, with a `reason` for the app to key on (./runs.ts `Reason`).
import { type Asked, type Service, together, type Tx } from "../area.ts";
import { addJob } from "../area.ts";
import { audit } from "../audit/record.ts";
import { DiskFull } from "../artifacts/disk_store.ts";
import { landedPut, NotAsGiven, NotSigned, objects, putThen, room, signPut, STORAGE_FULL } from "../artifacts/objects.ts";
import { MIGRATIONS } from "fleetd/gen/migrations";
import { HEADER_PATH, readHeader, TransferError } from "fleetd/hub/transfer/format";
import { KDF_N, PASSPHRASE_MIN } from "fleetd/hub/transfer/seal";
import { bodyBytes, TarError, tarEntries } from "fleetd/hub/transfer/tar";
import { ToolError } from "fleetd/shared/errors";
import { isoMs } from "fleetd/hub/store/time";
import { createEnrollToken, nodeKey } from "../link/area.ts";
import { diskBytes } from "../plugs/transfer.ts";
import { seal } from "../vault/team_keys.ts";
import { exportDownload, shortPassphrase } from "./export.ts";
import { KDF_P, KDF_R, openSecrets } from "./kdf.ts";
import { emptyUndone, hasData, HISTORY_TABLES, historyTakes, holds, noDiskSpace, piecePath, pieces, problemOf, ROWS_PACKED_MAX, takesMove, undoMove } from "./import.ts";
import { isMovedInto, told } from "./moving.ts";
import { beginRun, bytesAfter, endRun, getRun, kdfTurn, Problem, type Reason, REASONS, renew, requireOwner } from "./runs.ts";
import { IMPORT_JOB } from "./work.ts";
import { SUPPORT_EMAIL } from "../support.ts";

/** Ends an upload's run with `problem`, its pieces deleted, and throws it: it is uploaded again to be tried again. */
async function failRun(service: Service, team: string, runId: string, problem: Problem): Promise<never> {
  await service.db.transaction(team, async (tx) => {
    await endRun(tx, service.clock.now(), runId, { problem });
    await objects(service, team, tx).dropUnder(["transfer", runId]);
  });
  await bytesAfter(service, team);
  throw problem;
}

/** The most one piece of an upload holds. */
export const PIECE_BYTES = 16 * 1024 * 1024;
/**
 * How far past the highest piece counted one may be sent: a hub sends that many at once, each its own request, to
 * avoid serializing uploads behind per-request round-trip latency.
 */
export const PIECES_AHEAD = 16;
/** The shared limit allows 4 GiB past the rows for attachments, recordings and other files. */
const MAX_UPLOAD_BYTES = ROWS_PACKED_MAX + 4 * 1024 ** 3;
const PASSPHRASE_HEADER = "fleetd-export-passphrase";

const json = (status: number, body: unknown) => Response.json(body, { status });
const notFound = () => json(404, { code: "not_found", message: "No such run in this workspace.", fix: "Start an export or import again." });

async function refusing(work: () => Promise<Response>): Promise<Response> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof Problem) return json(error.status, error.body);
    if (error instanceof TransferError) {
      const problem = problemOf(error);
      return json(problem.status, problem.body);
    }
    throw error;
  }
}

const passphraseOf = (asked: Asked) => asked.request.headers.get(PASSPHRASE_HEADER) ?? undefined;
const owner = (service: Service, asked: Asked) => service.db.transaction(asked.team, (tx) => requireOwner(tx, asked.caller));

export function exportRoute(asked: Asked, service: Service): Promise<Response> {
  return refusing(async () => {
    await owner(service, asked);
    const passphrase = passphraseOf(asked);
    // An owner's export: what belongs to other people stays (./private.ts).
    const person = asked.caller?.person?.personId as string;
    // Once it has begun: a refused export (a short passphrase, another run) downloaded nothing.
    const line = () =>
      service.db.transaction(asked.team, (tx) =>
        audit(tx, service.clock, {
          kind: "workspace.export",
          actor: { kind: "person", personId: person },
          summary: passphrase === undefined ? "Downloaded the workspace's export, without its secrets" : "Downloaded the workspace's export, with its secrets sealed by a passphrase",
        }),
      );
    return await exportDownload(service, asked.team, { person, ...(passphrase === undefined ? {} : { passphrase }) }, asked.caller?.keyId, line);
  });
}

/**
 * The most a file may be: the team's room, as its files take it once loaded, and never past what an import reads. The
 * pieces waiting beside them don't count against the team's storage (src/artifacts/objects.ts), and are held to it.
 */
const maxBytesOf = (service: Service, free: number) => Math.max(0, Math.min(free, diskBytes(service, 0) ?? MAX_UPLOAD_BYTES));

/** The begin's body: `{historyOf}`, a moved workspace's older history after that import of it; else a whole one. */
async function historyOfAsked(asked: Asked): Promise<string | undefined> {
  // A hub from before history sends nothing, or nothing this reads: a whole workspace's import.
  const body = (await asked.request.json().catch(() => undefined)) as { historyOf?: unknown } | null | undefined;
  const of = body?.historyOf;
  if (of === undefined) return undefined;
  if (typeof of !== "string" || !/^[0-9a-f-]{36}$/.test(of)) throw new Problem(400, "invalid", "historyOf isn't an import's run.", "Name the run of the import the history goes after.");
  return of;
}

export function importBegin(asked: Asked, service: Service): Promise<Response> {
  return refusing(async () => {
    await owner(service, asked);
    const historyOf = await historyOfAsked(asked);
    const { runId, free } = await service.db.transaction(asked.team, async (tx) => {
      if (historyOf !== undefined) {
        const refused = await historyTakes(tx, asked.team, historyOf);
        if (refused) throw refused;
      } else {
        const held = await takesMove(tx, asked.team);
        if (held.length > 0) throw hasData(held);
      }
      const runId = await beginRun(tx, service, asked.team, "import", "uploading", asked.caller?.keyId);
      if (historyOf !== undefined) await tx`update transfer_runs set history_of = ${historyOf} where run_id = ${runId}`;
      return { runId, free: await room(tx, asked.team) };
    });
    await bytesAfter(service, asked.team);
    return json(201, { runId, pieceBytes: PIECE_BYTES, piecesAhead: PIECES_AHEAD, maxBytes: maxBytesOf(service, free), migrations: MIGRATIONS.map((m) => m.name), direct: true, history: true, historyTables: HISTORY_TABLES });
  });
}

/**
 * GET /transfer/v1/imports/check: whether this team takes a move now, opening no run, for the hub to ask before it
 * packs and the app before it offers the team. `empty` false says why: the caller isn't an owner (`forbidden`), or the
 * team has data (`not_empty`), or another export or import of it is under way (`busy`).
 */
export function importCheck(asked: Asked, service: Service): Promise<Response> {
  return refusing(async () => {
    const answer = await service.db.transaction(asked.team, async (tx) => {
      try {
        await requireOwner(tx, asked.caller);
      } catch (error) {
        if (error instanceof Problem) return { empty: false, why: "forbidden" };
        throw error;
      }
      const [movedInto, held, runningRows, free] = await together(
        isMovedInto(tx, asked.team),
        holds(tx),
        tx`select 1 from transfer_runs where (state = 'uploading' and alive_until >= now()) or state in ('queued', 'running') limit 1`,
        room(tx, asked.team),
      );
      const effectiveHeld = movedInto ? [] : held;
      const why = effectiveHeld.length > 0 ? "not_empty" : runningRows.length > 0 ? "busy" : undefined;
      // `resumes`: a move stopped part way into it, and one again goes on into it.
      const resumes = effectiveHeld.length === 0 && movedInto;
      return { empty: why === undefined, ...(why ? { why } : {}), ...(resumes ? { resumes } : {}), maxBytes: maxBytesOf(service, free) };
    });
    if (answer.why === "forbidden") return json(200, answer);
    return json(200, { ...answer, pieceBytes: PIECE_BYTES, piecesAhead: PIECES_AHEAD, migrations: MIGRATIONS.map((m) => m.name), direct: true, history: true, historyTables: HISTORY_TABLES });
  });
}

/** A piece the team hasn't room for: the run's pieces together are held to what the team's files may take. */
async function roomFor(service: Service, team: string, runId: string, n: number, size: number): Promise<void> {
  await service.db.transaction(team, async (tx) => {
    const [run] = await tx<{ bytes: string }[]>`select bytes from transfer_runs where run_id = ${runId}`;
    const [was] = await tx<{ bytes: string }[]>`select bytes from stored_objects where path = ${piecePath(runId, n).join("/")}`;
    const uploaded = Number(run?.bytes ?? 0);
    const after = uploaded - Number(was?.bytes ?? 0) + size;
    checkFileSize(service, uploaded, after);
    if (after > (await room(tx, team))) throw storageFull();
  });
}

/** The run, the caller's team's and still taking pieces; refused otherwise. */
async function uploading(service: Service, asked: Asked): Promise<{ runId: string; pieces: number }> {
  const runId = asked.params.run_id ?? "";
  if (!/^[0-9a-f-]{36}$/.test(runId)) throw new Problem(404, "not_found", "No such run in this workspace.", "Start the import again.");
  const run = await service.db.transaction(asked.team, (tx) => getRun(tx, runId));
  if (!run || run.kind !== "import") throw new Problem(404, "not_found", "No such run in this workspace.", "Start the import again.");
  if (run.state !== "uploading") throw new Problem(409, "conflict", "This import takes no more pieces: it was started or it ended.", "Read it with GET /transfer/v1/runs/<run>.");
  return { runId, pieces: run.pieces };
}

/** The piece the request names: one sent already, or one up to PIECES_AHEAD past the highest counted. */
function pieceNumber(asked: Asked, run: { pieces: number }): number {
  const n = Number(asked.params.n);
  const most = run.pieces + PIECES_AHEAD;
  if (!Number.isSafeInteger(n) || n < 1 || n > most) throw new Problem(400, "invalid", `A piece now is 1 to ${most}.`, `Send pieces 1 to ${most}, then the rest.`);
  return n;
}

/** The pieces 1 to `count` of a run that have no object: sent out of order, one never landed. */
async function missingPieces(tx: Tx, runId: string, count: number): Promise<number[]> {
  const paths = Array.from({ length: count }, (_, i) => piecePath(runId, i + 1).join("/"));
  const rows = await tx<{ path: string }[]>`select path from stored_objects where path = any(${tx.array(paths, "text")})`;
  const have = new Set(rows.map((r) => r.path));
  return paths.flatMap((path, i) => (have.has(path) ? [] : [i + 1]));
}

const tooLarge = () => new Problem(413, "invalid", `A piece is at most ${PIECE_BYTES} bytes.`, "Split the file in smaller pieces.");

/** The team's storage full: the hub is larger than the team takes. The upload stays, for the hub to give it up. */
const storageFull = () => new Problem(413, "invalid", "That workspace is larger than this one's storage takes.", `Write to ${SUPPORT_EMAIL} for room to move a workspace this large.`, "too_large");

function fullOr(error: unknown): unknown {
  if (error instanceof DiskFull) return noDiskSpace();
  if (error instanceof ToolError && error.message === STORAGE_FULL) return storageFull();
  return error;
}

function checkFileSize(service: Service, uploaded: number, total: number): void {
  const disk = diskBytes(service, uploaded);
  if (total > (disk ?? MAX_UPLOAD_BYTES)) throw disk === undefined ? storageFull() : noDiskSpace();
}

/** Counts a piece in its run, in the transaction its object's row commits in: one sent again replaces its bytes. */
async function countPiece(service: Service, tx: Tx, runId: string, n: number, size: number): Promise<void> {
  const [was] = await tx<{ bytes: string }[]>`select bytes from stored_objects where path = ${piecePath(runId, n).join("/")}`;
  const [run] = await tx<{ bytes: string }[]>`update transfer_runs set pieces = greatest(pieces, ${n}), bytes = bytes + ${size} - ${Number(was?.bytes ?? 0)} where run_id = ${runId} returning bytes`;
  const total = Number(run?.bytes ?? 0);
  checkFileSize(service, total, total);
}

export function importPiece(asked: Asked, service: Service): Promise<Response> {
  if (asked.request.method !== "PUT") return Promise.resolve(json(405, { code: "invalid", message: "A piece is sent with PUT.", fix: "Send it with PUT." }));
  return refusing(async () => {
    await owner(service, asked);
    const run = await uploading(service, asked);
    const n = pieceNumber(asked, run);
    const length = Number(asked.request.headers.get("content-length") ?? "");
    if (length > PIECE_BYTES) throw tooLarge();
    let bytes: Uint8Array;
    if (Number.isSafeInteger(length) && length > 0) bytes = new Uint8Array(await asked.request.arrayBuffer());
    else {
      // Sent in chunks with no length beforehand: read as it comes, and stopped past the cap.
      const chunks: Uint8Array[] = [];
      let read = 0;
      for await (const chunk of asked.request.body ?? []) {
        read += chunk.byteLength;
        if (read > PIECE_BYTES) throw tooLarge();
        chunks.push(chunk);
      }
      bytes = new Uint8Array(Buffer.concat(chunks));
    }
    const size = bytes.length;
    if (size > PIECE_BYTES) throw tooLarge();
    if (size === 0) throw new Problem(400, "invalid", "A piece is never empty.", "Send the file's bytes.");
    // The piece is written with no transaction open; its row and the run's count commit together after it.
    await roomFor(service, asked.team, run.runId, n, size);
    try {
      await putThen(service, asked.team, [{ path: piecePath(run.runId, n), data: bytes }], (tx) => countPiece(service, tx, run.runId, n, size));
    } catch (error) {
      throw fullOr(error);
    }
    await renew(service, asked.team, run.runId);
    return json(200, { runId: run.runId, pieces: Math.max(run.pieces, n) });
  });
}

/** A piece's size as the body gives it (`{"bytes": n}`): 1 to PIECE_BYTES. */
async function sizeOf(asked: Asked): Promise<number> {
  const body = (await asked.request.json().catch(() => undefined)) as { bytes?: unknown } | undefined;
  const n = body?.bytes;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) throw new Problem(400, "invalid", "A piece's size is a whole number of bytes, 1 or more.", 'Send {"bytes": <the piece\'s size>}.');
  if (n > PIECE_BYTES) throw tooLarge();
  return n;
}

/** POST /transfer/v1/imports/{run_id}/{n}/url: room for the piece, and the one address it is PUT to. */
export function importPieceUrl(asked: Asked, service: Service): Promise<Response> {
  return refusing(async () => {
    await owner(service, asked);
    const run = await uploading(service, asked);
    const n = pieceNumber(asked, run);
    const bytes = await sizeOf(asked);
    await roomFor(service, asked.team, run.runId, n, bytes);
    let signed: { url: string; expiresMs: number };
    try {
      signed = await signPut(service, asked.team, { path: piecePath(run.runId, n), length: bytes });
    } catch (error) {
      throw fullOr(error);
    }
    await renew(service, asked.team, run.runId);
    return json(200, { url: signed.url, expiresAt: isoMs(signed.expiresMs) });
  });
}

/** POST /transfer/v1/imports/{run_id}/{n}/done: the piece is in the store whole, and counts. */
export function importPieceDone(asked: Asked, service: Service): Promise<Response> {
  return refusing(async () => {
    await owner(service, asked);
    const run = await uploading(service, asked);
    const n = pieceNumber(asked, run);
    const bytes = await sizeOf(asked);
    try {
      await landedPut(service, asked.team, { path: piecePath(run.runId, n), length: bytes }, (tx) => countPiece(service, tx, run.runId, n, bytes));
    } catch (error) {
      if (error instanceof NotAsGiven) throw new Problem(409, "conflict", `Piece ${n} isn't in the store as ${bytes} bytes.`, `PUT piece ${n} to its address again, or ask for a new address.`, "damaged");
      if (error instanceof NotSigned) throw new Problem(409, "conflict", `Piece ${n} has no address open: it was never asked for, or too long ago.`, `Ask for piece ${n}'s address again and send it.`);
      throw error;
    }
    await renew(service, asked.team, run.runId);
    return json(200, { runId: run.runId, pieces: Math.max(run.pieces, n) });
  });
}

/** DELETE /transfer/v1/imports/{run_id}: the hub gave the upload up, and the team is left as it was. */
export function importCancel(asked: Asked, service: Service): Promise<Response> {
  if (asked.request.method !== "DELETE") return Promise.resolve(json(405, { code: "invalid", message: "An upload is given up with DELETE.", fix: "Send it with DELETE." }));
  return refusing(async () => {
    await owner(service, asked);
    const run = await uploading(service, asked);
    // Why, as the hub says it (too large for this team, stopped by the person): kept, so the run says it too.
    const said = (await asked.request.json().catch(() => undefined)) as { reason?: unknown; message?: unknown } | undefined;
    const reason: Reason = typeof said?.reason === "string" && (REASONS as readonly string[]).includes(said.reason) ? (said.reason as Reason) : "cancelled";
    const why = typeof said?.message === "string" && said.message.trim() !== "" ? ` ${said.message.trim().slice(0, 500)}` : "";
    const gaveUp = new Problem(409, "conflict", `The self-hosted workspace gave this upload up; nothing of it was kept.${why}`, "Move the workspace again from its app.", reason);
    // `failRun` throws the run's problem once it has ended it: here that is the answer's 204.
    await failRun(service, asked.team, run.runId, gaveUp).catch((error: unknown) => {
      if (error !== gaveUp) throw error;
    });
    return new Response(null, { status: 204 });
  });
}

/**
 * POST /transfer/v1/imports/{run_id}/rejoin: each machine the import brought, as its placeholder, with a code that
 * enrolls a node under its id (`machine_join` with rejoin's code, src/link/enrol.ts): once, for ENROLL_TTL_MS, a
 * call again replacing its open one. A machine whose node is back already has none. The codes are said here alone,
 * never in the run or a log. GET answers which are back, with no code, and leaves the codes out there as they are.
 */
export function importRejoin(asked: Asked, service: Service): Promise<Response> {
  const mint = asked.request.method === "POST";
  if (!mint && asked.request.method !== "GET") return Promise.resolve(json(405, { code: "invalid", message: "Codes are made with POST, and read with GET.", fix: "Send it with POST or GET." }));
  return refusing(async () => {
    await owner(service, asked);
    const runId = asked.params.run_id ?? "";
    if (!/^[0-9a-f-]{36}$/.test(runId)) return notFound();
    const hubUrl = await service.hubUrl(asked.team);
    const out = await service.db.transaction(asked.team, async (tx) => {
      const run = await getRun(tx, runId);
      if (!run || run.kind !== "import") return undefined;
      if (run.state !== "done") throw new Problem(409, "conflict", "That import hasn't ended well, so it brought no machine to rejoin.", "Read it with GET /transfer/v1/runs/<run>.");
      const brought = ((run.summary as { machines?: { machineId: string; name: string; mac?: boolean }[] } | undefined)?.machines ?? []).filter((m) => typeof m.machineId === "string");
      let expiresMs = 0;
      const machines: { machineId: string; name: string; code?: string; joined: boolean }[] = [];
      for (const m of brought) {
        // Removed from the team since: nothing to rejoin.
        const [row] = await tx`select 1 from machines where machine_id = ${m.machineId}`;
        if (!row) continue;
        if (await nodeKey(tx, m.machineId)) {
          machines.push({ machineId: m.machineId, name: m.name, joined: true });
          continue;
        }
        if (!mint) {
          machines.push({ machineId: m.machineId, name: m.name, joined: false });
          continue;
        }
        // The file's agents' Mac comes back as that, while the workspace has no other (src/link/rows.ts `welcome`).
        const minted = await createEnrollToken(tx, service.clock, m.machineId, false, m.mac === true);
        expiresMs = minted.expiresMs;
        machines.push({ machineId: m.machineId, name: m.name, code: minted.token, joined: false });
      }
      return { machines, expiresMs };
    });
    if (!out) return notFound();
    return json(200, { hubUrl, ...(out.expiresMs > 0 ? { expiresAt: isoMs(out.expiresMs) } : {}), machines: out.machines });
  });
}

/**
 * POST /transfer/v1/imports/{run_id}/undo: the owner undoes that move, the workspace's newest (./import.ts
 * `undoMove`), when the self-hosted workspace it came from is back in use: what it brought goes, its history's rows
 * after the answer (`emptyUndone`), and the workspace stays closed until that workspace moves into it again. Said in the
 * audit log.
 */
export function importUndo(asked: Asked, service: Service): Promise<Response> {
  if (asked.request.method !== "POST") return Promise.resolve(json(405, { code: "invalid", message: "A move is undone with POST.", fix: "Send it with POST." }));
  return refusing(async () => {
    await owner(service, asked);
    const runId = asked.params.run_id ?? "";
    if (!/^[0-9a-f-]{36}$/.test(runId)) return notFound();
    const person = asked.caller?.person?.personId as string;
    await service.db.transaction(asked.team, async (tx) => {
      const refused = await undoMove(tx, asked.team, runId, person);
      if (refused) throw refused;
      await audit(tx, service.clock, { kind: "workspace.move_undone", actor: { kind: "person", personId: person }, summary: "Undid the move from a self-hosted workspace: what it brought was taken out, and the workspace waits for it to move in again" });
    });
    await told(service, { team: asked.team, state: "stopped" });
    void emptyUndone(service, asked.team, runId).catch((error: unknown) =>
      console.error(`transfer: an undone move's history waits for the next move into it: ${error instanceof Error ? error.message : String(error)}`),
    );
    return new Response(null, { status: 204 });
  });
}

export function importStart(asked: Asked, service: Service): Promise<Response> {
  return refusing(async () => {
    await owner(service, asked);
    const run = await uploading(service, asked);
    if (run.pieces === 0) throw new Problem(400, "invalid", "Nothing was uploaded.", "Send the file's pieces first.");
    // Pieces came in any order: each one up to the highest must be in before the file is read.
    const missing = await service.db.transaction(asked.team, (tx) => missingPieces(tx, run.runId, run.pieces));
    if (missing.length > 0) {
      const named = missing.length > 5 ? `${missing.slice(0, 5).join(", ")} and ${missing.length - 5} more` : missing.join(", ");
      throw new Problem(409, "conflict", `The upload is missing ${missing.length === 1 ? "piece" : "pieces"} ${named}.`, "Send them, then start the import again.");
    }
    const passphrase = passphraseOf(asked);
    if (passphrase !== undefined && passphrase.length < PASSPHRASE_MIN) throw shortPassphrase();
    // The header alone, before the work is queued: a newer version or a wrong passphrase is said now.
    let header: ReturnType<typeof readHeader> | undefined;
    try {
      for await (const entry of tarEntries(pieces(objects(service, asked.team), run.runId, run.pieces))) {
        if (entry.path === HEADER_PATH) header = readHeader(await bodyBytes(entry, 1024 * 1024));
        break;
      }
    } catch (error) {
      if (!(error instanceof TarError)) throw error;
    }
    if (!header) throw new TransferError("not_an_export", "That file isn't a fleetd export.");
    let key: Uint8Array | null = null;
    if (header.secrets && passphrase !== undefined) {
      // Opening the key runs scrypt on this instance: never dearer than what `fleetd export` writes, and
      // once per team in a while (`kdfTurn`), a right passphrase or a wrong one. A wrong one leaves the upload, to try again.
      const { kdf } = header.secrets;
      if (!(kdf.N <= KDF_N && kdf.r <= KDF_R && kdf.p <= KDF_P)) {
        await failRun(service, asked.team, run.runId, new Problem(400, "invalid", `That export's key takes more work to open than fleetd export ever asks (scrypt N ${kdf.N}, r ${kdf.r}, p ${kdf.p}).`, "Export the workspace again with fleetd export, then import that file."));
      }
      await kdfTurn(service, asked.team);
      key = await openSecrets(service, header.secrets, passphrase);
      if (!key) throw new TransferError("passphrase", "That passphrase doesn't open the export's secrets.");
    }
    const sealed = key;
    const queued = await service.db.transaction(asked.team, async (tx) => {
      const sealedKey = sealed ? Buffer.from(await seal({ tx, service }, sealed)) : null;
      // Only from uploading: a start sent twice queues the import once.
      const [taken] = await tx`update transfer_runs set state = 'queued', sealed_key = ${sealedKey}, alive_until = now() + make_interval(secs => 60)
        where run_id = ${run.runId} and state = 'uploading' returning 1`;
      if (taken) await addJob(tx, IMPORT_JOB, { runId: run.runId });
      return taken !== undefined;
    });
    key?.fill(0);
    if (!queued) throw new Problem(409, "conflict", "This import was started already.", "Read it with GET /transfer/v1/runs/<run>.");
    return json(202, { runId: run.runId, state: "queued", secrets: sealed !== null });
  });
}

export function runRoute(asked: Asked, service: Service): Promise<Response> {
  return refusing(async () => {
    await owner(service, asked);
    const runId = asked.params.run_id ?? "";
    if (!/^[0-9a-f-]{36}$/.test(runId)) return notFound();
    const run = await service.db.transaction(asked.team, (tx) => getRun(tx, runId));
    if (!run) return notFound();
    return json(200, { ...run, ...(run.error ? { error: run.error.body } : {}) });
  });
}
