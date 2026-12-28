// A moved workspace's recordings, after its import: the move carries its rows and attachments, and each screen
// session's row with them (state `recorded`, its files' sizes), but not the recordings' bytes, which can be many
// times the rest. The self-hosted workspace sends those afterwards, in the background, newest first, straight to the
// store with signed addresses, never through this service; a stop goes on from what the store already holds.
//
//   GET  /transfer/v1/imports/{run_id}/recordings       the sessions the import brought that still take bytes, newest
//                                                       first, each file's end as held now, and the days they're kept
//   POST /transfer/v1/imports/{run_id}/recordings/sign  `{pieces: [{sessionId, file, offset, bytes}]}`: an address
//                                                       each, in the same order, for SIGNED_PIECE_SECONDS
//   POST /transfer/v1/imports/{run_id}/recordings/done  the same body: the pieces that landed are the session's, in
//                                                       order; the answer is GET's, for the sessions named
//
// A file is RECORDING_PART_BYTES pieces end to end (its last shorter), each its own object, as a live recording's
// (src/browser/store.ts): each piece named starts where the file's held bytes end, or where the one before it in
// the request does. A session is one the import brought (started before its run, `recorded`) and the retention keeps
// (src/browser/store.ts `prune`, which goes on with them like any other).
import type { Asked, Service, Tx } from "../area.ts";
import { landedPuts, objects, signPuts, STORAGE_FULL } from "../artifacts/objects.ts";
import { loops } from "../browser/jobs.ts";
import { keptOn, pieceOf, pieceRows } from "../browser/store.ts";
import { ToolError } from "fleetd/shared/errors";
import { RECORDING_FILES, RECORDING_PART_BYTES, type RecordingFileName } from "fleetd/shared/screens_wire";
import { isoMs } from "fleetd/hub/store/time";
import { getRun, Problem, requireOwner } from "./runs.ts";
import { SUPPORT_EMAIL } from "../support.ts";

/** The most pieces one sign or done names: 32 MiB of a recording. */
export const RECORDING_PIECES_AT_ONCE = 64;
const DAY_MS = 86_400_000;

type Wanted = { sessionId: string; startedMs: number; sizes: Map<RecordingFileName, number>; held: Map<RecordingFileName, number> };
type Piece = { sessionId: string; file: RecordingFileName; offset: number; bytes: number };

const json = (status: number, body: unknown) => Response.json(body, { status });

async function refusing(work: () => Promise<Response>): Promise<Response> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof Problem) return json(error.status, error.body);
    if (error instanceof ToolError && error.message === STORAGE_FULL) {
      return json(413, new Problem(413, "invalid", "This workspace's storage has no room for these recordings.", `Write to ${SUPPORT_EMAIL} for room.`, "too_large").body);
    }
    throw error;
  }
}

/** The run: the caller's team's import, ended well, and when it began. */
async function doneRun(tx: Tx, asked: Asked): Promise<{ createdMs: number }> {
  await requireOwner(tx, asked.caller);
  const runId = asked.params.run_id ?? "";
  const run = /^[0-9a-f-]{36}$/.test(runId) ? await getRun(tx, runId) : undefined;
  if (!run || run.kind !== "import") throw new Problem(404, "not_found", "No such run in this workspace.", "Start the import again.");
  if (run.state !== "done") throw new Problem(409, "conflict", "That import hasn't ended well, so it brought no recordings to send.", "Read it with GET /transfer/v1/runs/<run>.");
  return { createdMs: run.createdMs };
}

/** The sessions the import brought that the retention keeps (`only`: of those, these), each file's size and held end. `keptDays`: null where they are kept for good. */
async function wanted(tx: Tx, createdMs: number, now: number, only?: readonly string[]): Promise<{ sessions: Map<string, Wanted>; keptDays: number | null }> {
  const { days, retention } = await keptOn(tx, now);
  // Kept for good (`days` without end): from the first one on.
  const cutoff = Math.max(0, now - days * DAY_MS);
  const rows = await tx<{ session_id: string; started_ms: string; data: { files?: { file: string; bytes: number }[] } }[]>`
    select session_id, started_ms, data from browser_sessions
    where state = 'recorded' and started_ms <= ${createdMs} and started_ms >= ${cutoff}
      ${only === undefined ? tx`` : tx`and session_id = any (${tx.array([...only], "text")}::text[])`}
    order by started_ms desc`;
  const sessions = new Map<string, Wanted>();
  for (const row of rows) {
    const sizes = new Map<RecordingFileName, number>();
    for (const f of row.data.files ?? []) if (f.file in RECORDING_FILES && Number.isSafeInteger(f.bytes) && f.bytes > 0) sizes.set(f.file as RecordingFileName, f.bytes);
    if (sizes.size > 0) sessions.set(row.session_id, { sessionId: row.session_id, startedMs: Number(row.started_ms), sizes, held: new Map() });
  }
  if (sessions.size > 0) {
    const held = await tx<{ session_id: string; file: RecordingFileName; end: string }[]>`
      select session_id, file, max("offset" + bytes) as end from browser_pieces
      where session_id = any (${tx.array([...sessions.keys()], "text")}::text[]) group by session_id, file`;
    for (const h of held) sessions.get(h.session_id)?.held.set(h.file, Number(h.end));
  }
  return { sessions, keptDays: retention.keptForGood ? null : retention.retentionDays };
}

/** Each session that still takes bytes (`all`: every one), newest first, with each file's held end. */
function answer(sessions: Map<string, Wanted>, keptDays: number | null, all = false): Response {
  const out = [];
  for (const s of sessions.values()) {
    const files: Record<string, number> = {};
    let more = false;
    for (const [file, size] of s.sizes) {
      const held = s.held.get(file) ?? 0;
      files[file] = held;
      if (held < size) more = true;
    }
    if (more || all) out.push({ sessionId: s.sessionId, startedAt: isoMs(s.startedMs), files });
  }
  return json(200, { keptDays, sessions: out });
}

/** The body's pieces, checked against what the sessions take: each where its file's held bytes, or the one before, end. */
async function piecesOf(asked: Asked, sessions: Map<string, Wanted>): Promise<Piece[]> {
  const body = (await asked.request.json().catch(() => undefined)) as { pieces?: unknown } | undefined;
  const list = body?.pieces;
  if (!Array.isArray(list) || list.length === 0 || list.length > RECORDING_PIECES_AT_ONCE) {
    throw new Problem(400, "invalid", `Name 1 to ${RECORDING_PIECES_AT_ONCE} pieces.`, 'Send {"pieces": [{"sessionId", "file", "offset", "bytes"}, …]}.');
  }
  const ends = new Map<string, number>();
  const out: Piece[] = [];
  for (const p of list as { sessionId?: unknown; file?: unknown; offset?: unknown; bytes?: unknown }[]) {
    const { sessionId, file, offset, bytes } = p ?? {};
    if (typeof sessionId !== "string" || typeof file !== "string" || !(file in RECORDING_FILES) || !Number.isSafeInteger(offset) || !Number.isSafeInteger(bytes)) {
      throw new Problem(400, "invalid", "A piece is {sessionId, file, offset, bytes}.", "Name each piece's session, file, offset and size.");
    }
    const s = sessions.get(sessionId);
    const size = s?.sizes.get(file as RecordingFileName);
    if (!s || size === undefined) {
      throw new Problem(409, "conflict", `Session ${sessionId} takes no ${file}: the move didn't bring it, it isn't a finished recording, or it is past the days recordings are kept.`, "Read which sessions take bytes with GET …/recordings, and send only those.");
    }
    const key = `${sessionId}/${file}`;
    const from = ends.get(key) ?? s.held.get(file as RecordingFileName) ?? 0;
    const o = offset as number;
    const n = bytes as number;
    if (o !== from) throw new Problem(409, "conflict", `${key} goes on at ${from}, not ${o}.`, `Send its piece at ${from}.`);
    if (n < 1 || o + n > size || (n !== RECORDING_PART_BYTES && o + n !== size)) {
      throw new Problem(400, "invalid", `A piece of a recording is ${RECORDING_PART_BYTES} bytes, its file's last one what is left (${key} is ${size} bytes).`, `Send ${Math.min(RECORDING_PART_BYTES, size - o)} bytes at ${o}.`);
    }
    ends.set(key, o + n);
    out.push({ sessionId, file: file as RecordingFileName, offset: o, bytes: n });
  }
  return out;
}

const pathOf = (p: Piece) => pieceOf(p.sessionId, p.file, p.offset);

export function recordingsList(asked: Asked, service: Service): Promise<Response> {
  return refusing(async () => {
    const out = await service.db.transaction(asked.team, async (tx) => {
      const { createdMs } = await doneRun(tx, asked);
      return await wanted(tx, createdMs, service.clock.now());
    });
    return answer(out.sessions, out.keptDays);
  });
}

export function recordingsSign(asked: Asked, service: Service): Promise<Response> {
  return refusing(async () => {
    const { sessions } = await service.db.transaction(asked.team, async (tx) => wanted(tx, (await doneRun(tx, asked)).createdMs, service.clock.now()));
    const pieces = await piecesOf(asked, sessions);
    const signed = await signPuts(service, asked.team, pieces.map((p) => ({ path: pathOf(p), length: p.bytes })));
    return json(200, { urls: signed.map((s) => s.url), expiresAt: isoMs(Math.min(...signed.map((s) => s.expiresMs))) });
  });
}

export function recordingsDone(asked: Asked, service: Service): Promise<Response> {
  return refusing(async () => {
    const { createdMs, sessions } = await service.db.transaction(asked.team, async (tx) => {
      const { createdMs } = await doneRun(tx, asked);
      return { createdMs, ...(await wanted(tx, createdMs, service.clock.now())) };
    });
    const pieces = await piecesOf(asked, sessions);
    const named = [...new Set(pieces.map((p) => p.sessionId))];
    const out = await landedPuts(
      service,
      asked.team,
      pieces.map((p) => ({ path: pathOf(p), length: p.bytes })),
      async (tx, landed) => {
        // The sessions' rows held: one can't be expired by the prune meanwhile. A file goes on only while its pieces
        // landed one after another; one after a piece that didn't is left for a sign again.
        await tx`select 1 from browser_sessions where session_id = any (${tx.array(named, "text")}::text[]) and state = 'recorded' for update`;
        const now = await wanted(tx, createdMs, service.clock.now(), named);
        const store = objects(service, asked.team, tx);
        const broken = new Set<string>();
        const taken = pieces.map((p, i) => {
          const key = `${p.sessionId}/${p.file}`;
          const s = now.sessions.get(p.sessionId);
          const ok = landed[i] === true && !broken.has(key) && s !== undefined && (s.held.get(p.file) ?? 0) === p.offset;
          if (ok) s.held.set(p.file, p.offset + p.bytes);
          else broken.add(key);
          return ok;
        });
        for (const [i, p] of pieces.entries()) if (taken[i]) await pieceRows(tx, store, p.sessionId, p.file, p.offset, p.bytes);
        // The prune's chain, which a team's first screen starts otherwise: what the retention doesn't keep goes.
        if (taken.some(Boolean)) await loops(tx);
        return { taken, value: now };
      },
    );
    return answer(out.sessions, out.keptDays, true);
  });
}
