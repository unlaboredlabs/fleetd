// Agents' browser sessions (the hub's hub/browser/store.ts): the table `browser_sessions`, one row per session with
// it as JSON, and their recordings, which the hub writes under `<home>/browser/<sessionId>/` as the node uploads them.
//
// What the hub keeps on its disk or in memory, and what it is here:
// - A recording's file, appended to piece by piece. Here each piece is an object of its own in the team's store,
//   `browser/<session>/<file>/<offset>` (an object can't be appended to), and a row of `browser_pieces` its size: what
//   the hub reads with a stat of the file. A piece sent again at an offset replaces that piece and every one after.
// - A lost recording's folder, renamed aside and deleted after the commit. Here the session's objects go under its
//   row's lock, so a piece that arrives late either lands before (and goes with them) or finds the session lost.
// - The set of sessions told to their node, by link (`Told`): rows of `browser_told`.
// - The hourly prune and the minute's end of outlived screens: the jobs `browser.prune` and `browser.outlived`
//   (./area.ts).
import type { BrowserRetention, BrowserSession, BrowserSessionEventData, ProjectRef } from "fleetd/contracts";
import { CAP_BROWSER_POLICY, CAP_SESSION_END, DEFAULT_MAX_GB_PER_PROJECT, RECORDING_FILES, RECORDING_PART_BYTES, type RecordingFileName } from "fleetd/shared/screens_wire";
import type { Clock } from "fleetd/shared/clock";
import { isoMs } from "fleetd/hub/store/time";
import { isSessionId } from "fleetd/hub/browser/check";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { ToolError } from "fleetd/shared/errors";
import { afterCommit, append, byBot, type Service, type Tx, viewing } from "../area.ts";
import { retell } from "../chat/messages.ts";
import { keepOf } from "../plugs/machines.ts";
import { recordingsKept } from "../plugs/own.ts";
import { recordingCapRefusal } from "../plugs/words.ts";
import { type Objects, storedBytes } from "../artifacts/objects.ts";
import { links, machineLink } from "../link/area.ts";
import type { Seams } from "./seams.ts";
import { isSimple } from "../projects/store.ts";
import { tasksDone } from "../tasks/tasks.ts";

const DAY_MS = 86_400_000;
const GB = 2 ** 30;
/** The browser prune's job (./jobs.ts), named here so the object store can make it due (`pruneSoon`). */
export const PRUNE = "browser.prune";
const RETENTION_DAYS_KEY = "retention_days";
const MAX_GB_KEY = "max_gb_per_project";
/** The most GB a project the apps may set (./tools.ts). */
export const MAX_GB = 10_000;
/** The most days the tool takes, and the apps show, of a team that keeps its recordings longer. */
const MAX_DAYS = 365;
/** What a session the service ended with its task says. */
export const OUTLIVED_NOTE = "its task ended with it still open, so fleetd ended it";
export const LEAD_ENDED_NOTE = "its lead session ended with it still open, so the workspace ended it";
export const CONTROL_WAIT = 5_000;
/** What a session says that its machine no longer had open, its end never reported (`browser_gone`; the hub's GONE_NOTE). */
export const GONE_NOTE = "its machine no longer had it open, likely because fleetd there restarted";
/** How long the service keeps telling a node of a screen it ended. */
export const TELL_MS = DAY_MS;
/** A session still live or uploading this long after it started is a partial upload its node never finished. */
export const STALE_MS = DAY_MS;
/** How long a task's screen outlasts the end of its last turn (machine_roles' TURN_WAIT_MS). */
export const TURN_WAIT_MS = 30 * 60_000;
/**
 * How long one on fleetd's computers does while it waits on no person (no takeover asked, nobody holding it):
 * matches the computer's idle shutdown timeout, as the screen is all that keeps it running past it.
 */
export const OURS_TURN_WAIT_MS = 10 * 60_000;

/** How long `s` outlasts the end of its task's last turn; `runner`, the machine it runs on (./tools.ts `runsOn`). */
export const outlivesMs = (s: BrowserSession, runner: string) =>
  runner === RUNNER_ID && s.control === "agent" && s.takeoverReason === undefined ? OURS_TURN_WAIT_MS : TURN_WAIT_MS;
/**
 * The most pieces one prune deletes: a run, each piece an object of its own, must end well inside its job's lease
 * (src/jobs.ts). What is left goes in the next run, a second later.
 */
export const PRUNE_PIECES = 400;

/**
 * A live session's `endedAsking` as it ends at `now` (the hub's `endedAskingOf`): set while its agent still asked a
 * person to take it over and nobody had, for its card to say it ended before they did and offer to ask again.
 */
export const endedAskingOf = (s: BrowserSession, now: number): Pick<BrowserSession, "endedAsking"> =>
  s.state === "live" && s.control === "agent" && s.takeoverReason !== undefined ? { endedAsking: { at: isoMs(now) } } : {};

/**
 * Until when a live session of a done task stays open for the person who took it over, past the wait after its task
 * (the hub's `heldUntil`): TURN_WAIT_MS from their last input there (`personMs`, `browser_sessions.person_ms`), else
 * from its agent's ask. Undefined: nothing holds it. One its agent still drives needs no more: it asked before its
 * task ended, so the wait after the task outlasts this. A cancelled or failed task's screen is never held (`done`
 * false): its agent wouldn't hear of a hand back.
 */
export function heldUntil(s: BrowserSession, done: boolean, personMs: number | undefined): number | undefined {
  if (!done || s.taskId === undefined || s.control === "agent") return undefined;
  const from = personMs ?? (s.asked === undefined ? undefined : parseMs(s.asked.at));
  return from === undefined ? undefined : from + TURN_WAIT_MS;
}

/** `heldUntil` of one session, read from its row and its task's. */
export async function heldUntilOn(tx: Tx, s: BrowserSession): Promise<number | undefined> {
  if (s.taskId === undefined || s.control === "agent") return undefined;
  const [row] = await tx<{ person_ms: string | null }[]>`select person_ms from browser_sessions where session_id = ${s.sessionId}`;
  const done = (await tasksDone(tx, [s.taskId])).has(s.taskId);
  return heldUntil(s, done, row?.person_ms == null ? undefined : Number(row.person_ms));
}

/**
 * Marks a screen that ended before the person took it over as asked again (`endedAsking.askedAgain`), once: true when
 * this call marked it. In place, as its recording may have come since and a recorded row takes no other write
 * (`putOn`). The caller holds the row.
 */
export async function markAskedAgain(tx: Tx, id: string, at: string): Promise<boolean> {
  const rows = await tx`
    update browser_sessions set data = jsonb_set(data, '{endedAsking,askedAgain}', to_jsonb(${at}::text))
    where session_id = ${id} and data -> 'endedAsking' is not null and data -> 'endedAsking' -> 'askedAgain' is null
    returning session_id`;
  return rows.length > 0;
}

/** A session's objects, under its id alone: never a path of its own. */
export function dirOf(sessionId: string): string[] {
  if (!isSessionId(sessionId)) throw new Error(`not a browser session id: ${JSON.stringify(sessionId)}`);
  return ["browser", sessionId];
}
export const pieceOf = (sessionId: string, file: RecordingFileName, offset: number) => [...dirOf(sessionId), RECORDING_FILES[file].name, String(offset).padStart(12, "0")];

const parseMs = (text: string) => {
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? undefined : ms;
};

/** The retention as the apps read it: their `retentionDays` is always a number, MAX_DAYS at most, so `keptForGood` says where no recording goes for its age. */
export type Retention = BrowserRetention & { keptForGood?: true };

/**
 * The recordings a team keeps (`keepOf` plug): up to its allowed days, or the fewer its admin chose; and a project's
 * recordings up to the size its admin chose, where one did. With none chosen a project has no size of its own (the
 * tool's largest, MAX_GB), so no project loses recordings before the team reaches its cap. `capBytes` is
 * what the team stores in all, past which the prune drops its oldest recordings; `days`, how long it keeps them;
 * `planDays`, the most it may choose. Where a service has a time and a size of its own for none chosen
 * (`recordingsKept`), those count, and every choice is one.
 */
export async function keptOn(tx: Tx, nowMs: number): Promise<{ retention: Retention; days: number; planDays: number; capBytes: number; projectBytes: number }> {
  const keep = await keepOf(tx, nowMs);
  const rows = await tx<{ key: string; value: string }[]>`select key, value from browser_settings where key in (${RETENTION_DAYS_KEY}, ${MAX_GB_KEY})`;
  const of = (key: string) => {
    const row = rows.find((r) => r.key === key);
    return row ? Number(row.value) : undefined;
  };
  const usual = recordingsKept();
  const days = Math.min(of(RETENTION_DAYS_KEY) ?? usual?.retentionDays ?? keep.recordingsDays, keep.recordingsDays);
  // The hub's default (20) is never a choice: its apps echo it back with any change, and a move brings its rows as they
  // are (fleetd/hub/transfer/tables.ts), so it counts as none, or a bot would lose recordings well inside the cap.
  const gb = of(MAX_GB_KEY);
  const ownGb = usual ? (gb ?? usual.maxGbPerProject) : gb === DEFAULT_MAX_GB_PER_PROJECT ? undefined : gb;
  return {
    // With none chosen, a bot's recordings have no limit of their own: the tool's largest, never the team's cap.
    retention: { retentionDays: Math.min(days, MAX_DAYS), maxGbPerProject: ownGb ?? MAX_GB, ...(days === Number.POSITIVE_INFINITY ? { keptForGood: true as const } : {}) },
    days,
    planDays: keep.recordingsDays,
    capBytes: keep.capBytes,
    projectBytes: ownGb === undefined ? Number.POSITIVE_INFINITY : ownGb * GB,
  };
}

/** The retention in force, as the apps read it. */
export async function retentionOn(tx: Tx, nowMs: number): Promise<Retention> {
  return (await keptOn(tx, nowMs)).retention;
}

/**
 * An admin's choice: never more days than the team may keep. A value that is what the team has with none chosen (the
 * most days it may, the cap's size) is no choice, and leaves none: a limit changed later counts then.
 */
export async function setRetention(tx: Tx, nowMs: number, r: BrowserRetention): Promise<Retention> {
  const { planDays, capBytes } = await keptOn(tx, nowMs);
  if (r.retentionDays > planDays) {
    const refusal = recordingCapRefusal(planDays);
    throw new ToolError("invalid", refusal.message, refusal.fix);
  }
  const capGb = Math.min(MAX_GB, Math.max(1, Math.floor(capBytes / GB)));
  for (const [key, value, none] of [
    [RETENTION_DAYS_KEY, r.retentionDays, r.retentionDays === Math.min(planDays, MAX_DAYS)],
    [MAX_GB_KEY, r.maxGbPerProject, r.maxGbPerProject >= capGb || r.maxGbPerProject === DEFAULT_MAX_GB_PER_PROJECT],
  ] as const) {
    if (none && !recordingsKept()) await tx`delete from browser_settings where key = ${key}`;
    else await tx`insert into browser_settings (key, value) values (${key}, ${value}) on conflict (team_id, key) do update set value = excluded.value`;
  }
  return (await keptOn(tx, nowMs)).retention;
}

/** A write past the cap brings the prune forward immediately, or to one minute after the last completed sweep. */
export async function pruneSoon(tx: Tx): Promise<void> {
  const due = tx`greatest(now(), (data ->> 'pruneAfter')::timestamptz)`;
  await tx`update jobs set due_at = ${due} where kind = ${PRUNE} and due_at > ${due} and (leased_until is null or leased_until < now())`;
}

export async function getOn(tx: Tx, id: string, lock = false): Promise<BrowserSession | undefined> {
  const [row] = lock
    ? await tx<{ data: BrowserSession }[]>`select data from browser_sessions where session_id = ${id} for update`
    : await tx<{ data: BrowserSession }[]>`select data from browser_sessions where session_id = ${id}`;
  return row?.data;
}

/** A session as the hub writes it: absent fields left out, none written as null. */
export const stringify = (s: BrowserSession) => JSON.stringify(s, (_, v) => (v === null ? undefined : v));
const asRow = (s: BrowserSession) => JSON.parse(stringify(s)) as BrowserSession;

/**
 * Writes a session, unless its row is already final: nothing replaces an expired one, and only its expiry replaces a
 * recorded one. The check is the write's own, so a report that read the row before another made it final can't undo
 * it. Whether it wrote.
 */
export async function putOn(tx: Tx, s: BrowserSession, startedMs: number, node?: string): Promise<boolean> {
  const bytes = (s.files ?? []).reduce((n, f) => n + f.bytes, 0);
  // `node`, the machine whose node reported it: its first report's is kept, so no later report moves where it runs.
  const rows = await tx`
    insert into browser_sessions (session_id, machine_id, project_id, started_ms, state, bytes, data, node_id)
    values (${s.sessionId}, ${s.projectRef.machineId}, ${s.projectRef.projectId}, ${startedMs}, ${s.state}, ${bytes}, ${asRow(s)}::jsonb, ${node ?? null})
    on conflict (team_id, session_id) do update set state = excluded.state, bytes = excluded.bytes, data = excluded.data,
      node_id = coalesce(browser_sessions.node_id, excluded.node_id)
    where browser_sessions.state not in ('recorded', 'expired')
      or (browser_sessions.state = 'recorded' and excluded.state = 'expired')
    returning session_id`;
  return rows.length > 0;
}

/** The agent's CLI reads its policy on the origin machine even when the runner fills or ends the browser.
 * Check the link after commit so a concurrent reconnect sees the change here or in its own snapshot. */
async function notifyBrowserPolicy(tx: Tx, service: Service, s: BrowserSession): Promise<void> {
  if (s.kind !== "browser" || (s.state === "live" && !s.credentialsFilled)) return;
  const origin = s.projectRef.machineId;
  const [remote] = await tx`select 1 from session_places where session_id = ${s.sessionId} and hosted = 1
    and origin_machine = ${origin} and origin_thread = ${s.threadId} limit 1`;
  if (!remote) return;
  afterCommit(tx, (db, team) => {
    void viewing(byBot(s.projectRef), () => db.transaction(team, (tx) => machineLink(tx, origin))).then((link) => {
      if (!link?.linked || !link.capabilities.includes(CAP_BROWSER_POLICY)) return;
      return links(service).send(team, origin, {
        t: "browser_policy", threadId: s.threadId, sessionId: s.sessionId, state: s.state === "live" ? "sealed" : "closed",
      }, { linkId: link.linkId });
    }).catch((e: unknown) => console.warn(`Could not update the browser policy on ${origin}: ${(e as Error).message}`));
  });
}

/** `browser.session`, which tells the app to read the session again; `loud` when its agent asks for a person. */
export async function announce(tx: Tx, service: Service, s: BrowserSession, asking = false): Promise<void> {
  const data: BrowserSessionEventData = {
    projectRef: s.projectRef,
    sessionId: s.sessionId,
    state: s.state,
    control: s.control,
    ...(s.taskId === undefined ? {} : { taskId: s.taskId }),
  };
  await notifyBrowserPolicy(tx, service, s);
  await append(tx, service.clock, {
    at: isoMs(service.clock.now()),
    type: "browser.session",
    machineId: s.projectRef.machineId,
    projectId: s.projectRef.projectId,
    threadId: s.threadId,
    summary: asking ? `Needs you on its screen: ${s.takeoverReason ?? ""}` : `screen of ${s.taskId ?? "the lead"}: ${s.state}`,
    data,
    ...(asking ? { attention: "loud" as const } : {}),
  });
  // The ask survives on the session when control changes or the session ends.
  if (asking || s.asked) await retell(tx, service.clock, s.projectRef);
}

/** Writes a stored session back after a change, and tells the app; nothing when it became final meanwhile. */
export async function save(tx: Tx, service: Service, s: BrowserSession, asking = false): Promise<boolean> {
  const written = await putOn(tx, s, parseMs(s.startedAt) ?? 0);
  if (written) await announce(tx, service, s, asking);
  return written;
}

/** A project's sessions, newest first within each group. Simple mode reserves room for live takeovers. */
export const list = async (tx: Tx, r: ProjectRef, limit: number): Promise<BrowserSession[]> =>
  (await tx<{ data: BrowserSession }[]>`
    with asking as (
      select session_id, started_ms, data from browser_sessions
      where machine_id = ${r.machineId} and project_id = ${r.projectId} and state = 'live'
        and data ->> 'takeoverReason' is not null and coalesce(data ->> 'control', 'agent') not in ('human', 'handing_back')
        and ${isSimple(tx, r)}
      order by started_ms desc limit ${limit}
    )
    select data from (
      select true as waiting, started_ms, data from asking
      union all
      (select false, started_ms, data from browser_sessions
        where machine_id = ${r.machineId} and project_id = ${r.projectId} and session_id not in (select session_id from asking)
        order by started_ms desc limit ${limit})
    ) as candidates order by waiting desc, started_ms desc limit ${limit}`).map((row) => row.data);

/** Every live screen of the team. Only what the asker sees: the clock that ends screens runs for every bot. */
export const liveSessions = async (tx: Tx): Promise<BrowserSession[]> =>
  (await tx<{ data: BrowserSession }[]>`select data from browser_sessions where state = 'live'`).map((row) => row.data);

/**
 * The machine session `sessionId` runs on when that isn't its bot's: the one hosting it for an agent on another
 * (machine_roles' `runnerOf`), else the one whose node reported it, where its agent runs (a task on fleetd's computers
 * for a bot on a person's machine). The hub has no such agent: its node runs every session of its own bots.
 */
export const runnerSql = (tx: Tx, sessionId: string) => tx`coalesce(
  (select runner_id from session_places where session_id = ${sessionId} and hosted = 1 order by started_ms desc limit 1),
  (select node_id from browser_sessions where session_id = ${sessionId}))`;

export async function runnerOf(tx: Tx, sessionId: string): Promise<string | undefined> {
  const [row] = await tx<{ machine: string | null }[]>`select ${runnerSql(tx, sessionId)} as machine`;
  return row?.machine ?? undefined;
}

/**
 * The machine a session runs on: the one hosting it for an agent elsewhere, or its agent's own when that is another
 * than its bot's, else its bot's. Its fills, takeovers, hand backs and live view go there, and only it fills in it.
 */
export const runsOn = async (tx: Tx, s: BrowserSession) => (await runnerOf(tx, s.sessionId)) ?? s.projectRef.machineId;

/** Batched `runsOn` across many sessions in one statement instead of 1 query per session. */
export async function runsOnMany(tx: Tx, sessions: readonly BrowserSession[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (sessions.length === 0) return out;
  const ids = sessions.map((s) => s.sessionId);
  const rows = await tx<{ session_id: string; machine: string | null }[]>`
    select u.session_id,
      coalesce(
        (select sp.runner_id from session_places sp where sp.session_id = u.session_id and sp.hosted = 1 order by sp.started_ms desc limit 1),
        bs.node_id
      ) as machine
    from unnest(${tx.array(ids, "text")}) as u(session_id)
    left join browser_sessions bs on bs.session_id = u.session_id`;
  const byId = new Map(rows.map((r) => [r.session_id, r.machine]));
  for (const s of sessions) out.set(s.sessionId, byId.get(s.sessionId) ?? s.projectRef.machineId);
  return out;
}

// ── Recordings ───────────────────────────────────────────────────────────────────────────────────────────────

/** The bytes the store holds of a session's file now: its pieces end to end. */
export async function heldBytes(tx: Tx, sessionId: string, file: RecordingFileName): Promise<number> {
  const [row] = await tx<{ end: string | null }[]>`
    select max("offset" + bytes) as end from browser_pieces where session_id = ${sessionId} and file = ${file}`;
  return Number(row?.end ?? 0);
}

/** The bytes a session holds in the store now, every file of it. */
async function heldAll(tx: Tx, sessionId: string): Promise<number> {
  const [row] = await tx<{ n: string | null }[]>`select sum(bytes) as n from browser_pieces where session_id = ${sessionId}`;
  return Number(row?.n ?? 0);
}

/**
 * A piece of a session's file at `offset`, its object already written (`putThen`): its row in place of that piece's
 * and every one after (a piece sent again after a lost answer). The caller holds the session's row: the session can't
 * turn lost or expired meanwhile.
 */
export async function pieceRows(tx: Tx, objects: Objects, sessionId: string, file: RecordingFileName, offset: number, bytes: number): Promise<void> {
  const after = await tx<{ offset: string }[]>`
    delete from browser_pieces where session_id = ${sessionId} and file = ${file} and "offset" >= ${offset} returning "offset"`;
  // The pieces after it go, their bytes after the commit; the one at `offset` was just written over.
  await objects.dropAll(after.filter((row) => Number(row.offset) !== offset).map((row) => pieceOf(sessionId, file, Number(row.offset))));
  await tx`insert into browser_pieces (session_id, file, "offset", bytes) values (${sessionId}, ${file}, ${offset}, ${bytes})`;
}

/** Where `offset` of a session's file is: the piece that holds it (its start and size), and the file's whole size. */
export type PieceAt = { readonly bytes: number; readonly piece?: { readonly start: number; readonly bytes: number } };

/** Where `offset` of a session's file is (`PieceAt`), from its rows: no piece for an offset at or past its end. */
export async function pieceAt(tx: Tx, sessionId: string, file: RecordingFileName, offset: number): Promise<PieceAt> {
  const bytes = await heldBytes(tx, sessionId, file);
  if (offset >= bytes) return { bytes };
  const [piece] = await tx<{ offset: string; bytes: number }[]>`
    select "offset", bytes from browser_pieces where session_id = ${sessionId} and file = ${file} and "offset" <= ${offset}
    order by "offset" desc limit 1`;
  return piece ? { bytes, piece: { start: Number(piece.offset), bytes: piece.bytes } } : { bytes };
}

/**
 * Up to RECORDING_PART_BYTES of a session's file from `offset`, from the piece `at` names (pieceAt): one read of the
 * store, its size known from its row, with no transaction open. Its total size with it; undefined when a piece's
 * object is missing.
 */
export async function readPiece(objects: Objects, sessionId: string, file: RecordingFileName, offset: number, at: PieceAt): Promise<{ data: Uint8Array; bytes: number } | undefined> {
  if (offset >= at.bytes) return { data: new Uint8Array(0), bytes: at.bytes };
  if (!at.piece) return undefined;
  const from = offset - at.piece.start;
  const data = await objects.slice(pieceOf(sessionId, file, at.piece.start), from, Math.min(RECORDING_PART_BYTES, at.piece.bytes - from), at.piece.bytes);
  return data && { data, bytes: at.bytes };
}

/**
 * Deletes up to `limit` of a session's pieces, the last ones first (what is left still reads from the start): their
 * rows in one statement, their objects after the commit (`drop`: no transaction waits on the store). Only the pieces
 * its rows name: nothing is listed, and a session with none asks nothing of the store. How many it deleted, and
 * whether any are left.
 */
export async function dropPieces(tx: Tx, objects: Objects, sessionId: string, limit = Number.MAX_SAFE_INTEGER): Promise<{ deleted: number; left: boolean }> {
  const gone = await tx<{ file: RecordingFileName; offset: string }[]>`
    delete from browser_pieces where (session_id, file, "offset") in (
      select session_id, file, "offset" from browser_pieces where session_id = ${sessionId} order by "offset" desc limit ${limit})
    returning file, "offset"`;
  // Delete their objects in batches rather than one by one so pruning stays fast.
  await objects.dropAll(gone.map((p) => pieceOf(sessionId, p.file, Number(p.offset))));
  const [more] = gone.length < limit ? [] : await tx`select 1 from browser_pieces where session_id = ${sessionId} limit 1`;
  return { deleted: gone.length, left: more !== undefined };
}

/** Deletes everything a session keeps in the store, and its pieces' rows. */
export async function dropRecording(tx: Tx, objects: Objects, sessionId: string): Promise<void> {
  await dropPieces(tx, objects, sessionId);
}

/**
 * Deletes up to `limit` pieces of a session's recording; once none is left, marks it expired (its row stays, so the
 * app can say it was there). How many pieces it deleted, and whether it is expired.
 */
async function expire(tx: Tx, service: Service, objects: Objects, s: BrowserSession, startedMs: number, limit: number): Promise<{ deleted: number; done: boolean }> {
  const { deleted, left } = await dropPieces(tx, objects, s.sessionId, limit);
  if (left) return { deleted, done: false };
  const { note: _, ...rest } = s;
  const next: BrowserSession = { ...rest, state: "expired", files: [] };
  if (await putOn(tx, next, startedMs)) await announce(tx, service, next);
  return { deleted, done: true };
}

/**
 * The recordings past what the team keeps (`keptOn`), oldest first: those older than its days, then each project's
 * oldest while its recordings together are over the size its admin chose, then the team's oldest while all it stores
 * is over its cap. A partial upload counts toward a size by what the store holds of it; once it is stale it goes as a
 * recording does, before that never. At most PRUNE_PIECES pieces a run: a recording whose pieces don't all go stays
 * as it is, shorter, and the next run goes on with it. How many it expired, and whether more is due.
 */
export async function prune(tx: Tx, service: Service, objects: Objects): Promise<{ expired: number; more: boolean }> {
  const now = service.clock.now();
  const kept = await keptOn(tx, now);
  const found = await tx<{ machine_id: string; project_id: string; started_ms: string; bytes: string; data: BrowserSession }[]>`
    select machine_id, project_id, started_ms, bytes, data from browser_sessions
    where state in ('recorded', 'uploading', 'live') order by started_ms asc`;
  const cutoff = now - kept.days * DAY_MS;
  let teamTotal = await storedBytes(tx);
  const totals = new Map<string, number>();
  const sessions = [];
  for (const row of found) {
    const session = row.data;
    const partial = session.state !== "recorded";
    const bytes = partial ? await heldAll(tx, session.sessionId) : Number(row.bytes);
    const project = `${row.machine_id}\u0000${row.project_id}`;
    totals.set(project, (totals.get(project) ?? 0) + bytes);
    sessions.push({ project, startedMs: Number(row.started_ms), bytes, partial, session });
  }
  let expired = 0;
  let budget = PRUNE_PIECES;
  for (const s of sessions) {
    // An upload still going is never cut short.
    if (s.partial && s.startedMs >= now - STALE_MS) continue;
    const total = totals.get(s.project) ?? 0;
    if (s.startedMs >= cutoff && total <= kept.projectBytes && teamTotal <= kept.capBytes) continue;
    if (budget === 0) return { expired, more: true };
    totals.set(s.project, total - s.bytes);
    teamTotal -= await heldAll(tx, s.session.sessionId);
    const { deleted, done } = await expire(tx, service, objects, s.session, s.startedMs, budget);
    budget -= deleted;
    if (!done) return { expired, more: true };
    expired += 1;
  }
  return { expired, more: false };
}

export async function endLeadBrowsers(tx: Tx, service: Service, bot?: ProjectRef & { threadId: string }): Promise<BrowserSession[]> {
  const now = service.clock.now();
  const rows = await tx<{ data: BrowserSession }[]>`
    select b.data from browser_sessions b
    where b.state = 'live' and coalesce(b.data ->> 'kind', 'browser') = 'browser'
      and b.data ->> 'taskId' is null and b.data ->> 'openedBy' is null
      and coalesce(b.data ->> 'control', 'agent') in ('agent', 'handing_back')
      and (b.person_ms is null or b.person_ms <= ${now - CONTROL_WAIT})
      and not exists (select 1 from leads l where l.machine_id = b.machine_id and l.project_id = b.project_id
        and l.thread_id = b.data ->> 'threadId' and l.switch_due < 3)
      ${bot ? tx`and b.machine_id = ${bot.machineId} and b.project_id = ${bot.projectId} and b.data ->> 'threadId' <> ${bot.threadId}` : tx``}
    order by b.started_ms desc, b.session_id limit ${bot ? 1 : null} for update`;
  for (const { data } of rows) {
    const { takeoverReason: _, ...rest } = data;
    await save(tx, service, { ...rest, state: "lost", endedAt: isoMs(now), note: LEAD_ENDED_NOTE, ...endedAskingOf(data, now) });
  }
  return rows.map(({ data }) => data);
}

/**
 * Ends every live session whose task ended (cancelled, or done or failed past its idle limit, `outlivesMs`) and that no
 * person in it holds open (`heldUntil`): lost here, for `tellNodes` to have its node close it. Returns how many it
 * ended.
 */
export async function endOutlived(tx: Tx, service: Service, seams: Seams): Promise<number> {
  const now = service.clock.now();
  const rows = await tx<{ data: BrowserSession; person_ms: string | null }[]>`
    select data, person_ms from browser_sessions where state = 'live' and data ->> 'taskId' is not null`;
  const live = rows.map((r) => r.data);
  if (live.length === 0) return 0;
  const personMs = new Map(rows.map((r) => [r.data.sessionId, r.person_ms === null ? undefined : Number(r.person_ms)]));
  // On fleetd's computers, one that waits on no person goes sooner (`outlivesMs`).
  const short = new Set<string>();
  for (const s of live) if (outlivesMs(s, await runsOn(tx, s)) === OURS_TURN_WAIT_MS) short.add(s.sessionId);
  const ids = (sessions: BrowserSession[]) => [...new Set(sessions.map((s) => s.taskId as string))];
  const ended = await seams.tasksEnded(tx, ids(live), now - TURN_WAIT_MS);
  const soon = short.size === 0 ? new Set<string>() : await seams.tasksEnded(tx, ids(live.filter((s) => short.has(s.sessionId))), now - OURS_TURN_WAIT_MS);
  const out = live.filter((s) => (short.has(s.sessionId) ? soon : ended).has(s.taskId as string));
  // A person still in one holds it (`heldUntil`): only a done task's, read in one statement for them all.
  const held = out.filter((s) => s.control !== "agent");
  const done = held.length === 0 ? new Set<string>() : await tasksDone(tx, held.map((s) => s.taskId as string));
  let n = 0;
  for (const s of out) {
    const until = heldUntil(s, done.has(s.taskId as string), personMs.get(s.sessionId));
    if (until !== undefined && until > now) continue;
    const { takeoverReason: _, ...rest } = s;
    if (await save(tx, service, { ...rest, state: "lost", endedAt: isoMs(now), note: OUTLIVED_NOTE, ...endedAskingOf(s, now) })) n += 1;
  }
  return n;
}

/**
 * Tells the agent's node of each session `endOutlived` ended, to close it and kill its processes: once per link, so
 * a node that was offline then, or linked again since, hears of it when it links. Returns how many it told.
 */
export async function tellNodes(tx: Tx, clock: Clock, team: string, seams: Seams): Promise<number> {
  const now = clock.now();
  const sessions = await tx<{ data: BrowserSession; host_key: string | null }[]>`
    select b.data, case when b.data ->> 'note' = ${LEAD_ENDED_NOTE} then
      (select place_id from session_places where session_id = b.session_id and hosted = 1 order by started_ms desc limit 1) end as host_key
    from browser_sessions b where state = 'lost' and data ->> 'note' in (${OUTLIVED_NOTE}, ${LEAD_ENDED_NOTE}) and data ->> 'endedAt' >= ${isoMs(now - TELL_MS)}`;
  const ids = sessions.map(({ data }) => data.sessionId);
  await tx`delete from browser_told where not (session_id = any (string_to_array(${ids.join(",")}, ',')))`;
  const told = new Map((await tx<{ session_id: string; link_id: string }[]>`select session_id, link_id from browser_told`).map((r) => [r.session_id, Number(r.link_id)]));
  let sent = 0;
  for (const { data: s, host_key } of sessions) {
    const machine = await runsOn(tx, s);
    const link = await seams.machines.link(tx, machine);
    if (!link || told.get(s.sessionId) === link.linkId || !link.capabilities.includes(CAP_SESSION_END)) continue;
    if (await seams.machines.send(team, machine, { t: "session_end", threadId: host_key ?? s.threadId, sessionId: s.sessionId }, tx)) {
      await tx`insert into browser_told (session_id, link_id) values (${s.sessionId}, ${link.linkId})
        on conflict (team_id, session_id) do update set link_id = excluded.link_id`;
      sent += 1;
    }
  }
  return sent;
}
