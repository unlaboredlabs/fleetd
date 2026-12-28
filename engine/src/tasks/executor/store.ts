// A machine's sessions as rows (the hub's hub/executor/index.ts keeps a Slot per machine in its one process: the
// shell state its machine stream builds, which link's subscription the node accepted and when, what it caught up
// to; its store keeps each thread's summary and the stream's cursor). Here all of it is rows, so a task started,
// watched or ended on any instance reads what the instance holding the machine's socket wrote: `threads` (the
// summary, and what the stream last said of its runs in `tracked`), `shell_cursors`, and the live columns of
// `machine_links`.
//
// The hub applies a machine's events on its one thread and tells links apart in memory. Here the writer is the
// instance holding the socket, and it takes the machine's row with `holds` (SELECT ... FOR UPDATE) before it
// writes what an event said: a link that was replaced, on whichever instance, writes nothing after that.
//
// What a session said (its tail, its tool calls) is not a row: the instance holding the socket follows it in
// memory, as the hub's Views do, and another instance asks it.
import type { ProjectRef, ProjectSummary, ThreadRef, ThreadSummary } from "fleetd/contracts";
import type { Clock } from "fleetd/shared/clock";
import type { PendingPermission, WorktreeSource } from "fleetd/shared/sessions";
import type { Tx } from "../../area.ts";
import { DEAD_SECONDS } from "../../link/rows.ts";
import { computerStarts } from "../../plugs.ts";

/** A thread row: its summary plus the stream's bookkeeping (the hub store's StoredThread). */
export type StoredThread = {
  thread: ThreadSummary;
  lastSequence?: number;
  /** The session's latest run id when this row was written. */
  lastRunId?: string;
  /** That run's phase: a ThreadStatus, or "usage_limited". */
  lastRunStatus?: string;
};

/** What the machine stream last said of a thread's runs: the hub's TrackedThread (hub/executor/shell_mapper.ts) without its summary. */
export type Tracked = {
  /** Confirmed by the lead runner at Init. The thread summary's model alone is only the launch request. */
  leadModel?: string;
  /** The session's latest run: undefined is unknown, null is the node saying it has none. */
  runId: string | null | undefined;
  activeRunId?: string;
  /** Runs the node reports in the current turn, excluding anything still queued. */
  turnRunIds?: string[];
  turnInputsComplete?: true;
  progressEpoch?: string;
  legacyLatestRunId?: string;
  legacyFirstRun?: true;
  /** The active run is still queued or starting, so a message sent now is queued behind it. */
  activeRunStarting: boolean;
  /** The permission prompt the run waits on. */
  pending?: PendingPermission;
  /** What the node rebuilt the worktree from the last time it was gone, and when. */
  recreatedFrom?: [WorktreeSource, string | undefined];
  /** The steer's run that cut the latest run, if one did. */
  supersededBy?: string;
  /** The provider retained a flagged input: recovery must not replay it. */
  keptTurn?: boolean;
  /** Number of tool calls made during the latest run. */
  toolCalls?: number;
};

/** The node of a live link said it had sent everything it replayed on it: when, and the team's newest event then. */
export type CaughtUp = { atMs: number; head: number };

type Row = { data: ThreadSummary; last_sequence: string | null; last_run_id: string | null; last_run_status: string | null; tracked: Tracked | null };

function trackedOf(row: Row): Tracked | undefined {
  if (!row.tracked) return undefined;
  // JSON keeps no undefined: a rebuild with no time reads back as null.
  const from = row.tracked.recreatedFrom as [WorktreeSource, string | null] | undefined;
  return { ...row.tracked, ...(from ? { recreatedFrom: [from[0], from[1] ?? undefined] } : {}) };
}

/** A machine is live: the link its node accepted the subscription on is still its link, on an instance that is alive. */
const live = (tx: Tx) => tx`
  l.live_link = l.link_id and exists (
    select 1 from connections c join instances i using (instance_id)
    where c.connection_id = l.connection_id and i.seen_at > now() - make_interval(secs => ${DEAD_SECONDS}))`;

function storedOf(row: Row): StoredThread & { tracked?: Tracked } {
  const tracked = trackedOf(row);
  return {
    thread: row.data,
    ...(row.last_sequence !== null ? { lastSequence: Number(row.last_sequence) } : {}),
    ...(row.last_run_id !== null ? { lastRunId: row.last_run_id } : {}),
    ...(row.last_run_status !== null ? { lastRunStatus: row.last_run_status } : {}),
    ...(tracked ? { tracked } : {}),
  };
}

export async function thread(tx: Tx, r: ThreadRef): Promise<(StoredThread & { tracked?: Tracked }) | undefined> {
  const [row] = await tx<Row[]>`
    select data, last_sequence, last_run_id, last_run_status, tracked from threads where machine_id = ${r.machineId} and thread_id = ${r.threadId}`;
  return row && storedOf(row);
}

/**
 * The machine's rows among `threadIds`, by thread, with what the stream last said of each one's runs: what a stream's
 * first word of a session is held against. One statement for all of them; the executor reads a snapshot's thousands
 * a page at a time, before it takes the machine's lock.
 */
export async function threads(tx: Tx, machineId: string, threadIds: readonly string[]): Promise<Map<string, StoredThread & { tracked?: Tracked }>> {
  if (threadIds.length === 0) return new Map();
  const rows = await tx<Row[]>`
    select data, last_sequence, last_run_id, last_run_status, tracked from threads
    where machine_id = ${machineId} and thread_id in (select jsonb_array_elements_text(${threadIds}::jsonb))`;
  return new Map(rows.map((row) => [row.data.threadId, storedOf(row)]));
}

/**
 * What the machine's rows among `threadIds` are at: how many there are and each one's last write (`xmin`, the
 * transaction that wrote it), so a write, an insert or a delete of any of them since gives another. Read on the
 * database, one short value however many rows.
 */
export async function threadsVersion(tx: Tx, machineId: string, threadIds: readonly string[]): Promise<string> {
  const [row] = await tx<{ version: string }[]>`
    select count(*) || ' ' || coalesce(md5(string_agg(thread_id || ' ' || xmin::text, ',' order by thread_id)), '') as version from threads
    where machine_id = ${machineId} and thread_id in (select jsonb_array_elements_text(${threadIds}::jsonb))`;
  return row?.version ?? "";
}

/** What a lane shows of its stored thread: `line` why it waits in line for a computer, while it does; `tracked` is there while a machine's stream told of it, with whether its active run still starts. */
export type LaneThread = { thread: { status?: string; model?: string; effort?: string; line?: string }; tracked?: { activeRunStarting: boolean } };

/**
 * What lanes show of `refs`' threads, of any machines, by `machineId\u0000threadId`: one statement however many lanes a
 * board shows, and only those few fields, never a thread whole: a board may show very many threads.
 */
export async function threadsAt(tx: Tx, refs: readonly ThreadRef[]): Promise<Map<string, LaneThread>> {
  if (refs.length === 0) return new Map();
  const keys = refs.map((r) => ({ m: r.machineId, t: r.threadId }));
  const rows = await tx<{ machine_id: string; thread_id: string; status: string | null; model: string | null; effort: string | null; line: string | null; starting: boolean | null }[]>`
    select th.machine_id, th.thread_id, th.data ->> 'status' as status, th.data ->> 'model' as model, th.data ->> 'effort' as effort,
      (select h.line from ${computerStarts(tx)} h where h.session_id = th.thread_id and h.capacity_ms is not null) as line,
      case when th.tracked is not null then coalesce(th.tracked -> 'activeRunStarting' = 'true', false) end as starting
    from jsonb_to_recordset(${keys}::jsonb) as k(m text, t text) join threads th on th.machine_id = k.m and th.thread_id = k.t`;
  return new Map(
    rows.map((r) => [
      `${r.machine_id}\u0000${r.thread_id}`,
      {
        thread: { ...(r.status !== null ? { status: r.status } : {}), ...(r.model !== null ? { model: r.model } : {}), ...(r.effort !== null ? { effort: r.effort } : {}), ...(r.line !== null ? { line: r.line } : {}) },
        ...(r.starting !== null ? { tracked: { activeRunStarting: r.starting } } : {}),
      },
    ]),
  );
}

/** The thread as the machine stream last said (the hub's `executors.tracked`); undefined for one no stream told of. */
export async function tracked(tx: Tx, r: ThreadRef): Promise<(Tracked & { summary: ThreadSummary }) | undefined> {
  const row = await thread(tx, r);
  return row?.tracked && { ...row.tracked, summary: row.thread };
}

/** The project's threads, newest progress first. */
export async function threadsOf(tx: Tx, r: ProjectRef, limit: number): Promise<ThreadSummary[]> {
  const rows = await tx<{ data: ThreadSummary }[]>`
    select data from threads where machine_id = ${r.machineId} and project_id = ${r.projectId} order by last_progress_at desc limit ${limit}`;
  return rows.map((row) => row.data);
}

/** The machine's cached projects (the projects area's rows): each one's id and title. */
export async function projectsOf(tx: Tx, machineId: string): Promise<{ projectId: string; title: string }[]> {
  const rows = await tx<{ project_id: string; title: string | null }[]>`select project_id, data ->> 'title' as title from projects where machine_id = ${machineId} order by project_id`;
  return rows.map((row) => ({ projectId: row.project_id, title: row.title ?? row.project_id }));
}

/** Since when the machine is live, and what it caught up to; undefined while it has no live link. */
export async function liveSince(tx: Tx, machineId: string): Promise<{ sinceMs: number; caughtUp?: CaughtUp } | undefined> {
  const [row] = await tx<{ live_since_ms: string; caught_up: CaughtUp | null }[]>`
    select l.live_since_ms, l.caught_up from machine_links l where l.machine_id = ${machineId} and ${live(tx)}`;
  return row && { sinceMs: Number(row.live_since_ms), ...(row.caught_up ? { caughtUp: row.caught_up } : {}) };
}

/** Which of `machineIds` currently have a live link. */
export async function liveMachines(tx: Tx, machineIds: readonly string[]): Promise<Set<string>> {
  if (machineIds.length === 0) return new Set();
  const rows = await tx<{ machine_id: string }[]>`
    select l.machine_id from machine_links l where l.machine_id = any(${tx.array([...machineIds], "text")}) and ${live(tx)}`;
  return new Set(rows.map((row) => row.machine_id));
}

/** Which of `machineIds` have a live link whose node has said everything it runs: what it hasn't, it no longer has. */
export async function caughtUpMachines(tx: Tx, machineIds: readonly string[]): Promise<Set<string>> {
  if (machineIds.length === 0) return new Set();
  const rows = await tx<{ machine_id: string }[]>`
    select l.machine_id from machine_links l where l.machine_id = any(${tx.array([...machineIds], "text")}) and l.caught_up is not null and ${live(tx)}`;
  return new Set(rows.map((row) => row.machine_id));
}

// What follows is the holder's to call: the instance with the machine's socket, for the link it holds.

/**
 * Takes the machine's row for the rest of the transaction and says whether `linkId` is still its link and its node
 * key still exists. What one machine event said is written under it, so a link that was replaced writes nothing
 * after the newer one's welcome, and a removed machine's link nothing after machine_remove committed.
 */
export async function holds(tx: Tx, machineId: string, linkId: number): Promise<boolean> {
  const [row] = await tx<{ link_id: string; connection_id: string | null }[]>`select link_id, connection_id from machine_links where machine_id = ${machineId} for update`;
  if (row === undefined || Number(row.link_id) !== linkId || row.connection_id === null) return false;
  // A statement of its own, after the lock: a removal that held the row meanwhile has committed, and is seen.
  const [key] = await tx`select 1 from node_keys where machine_id = ${machineId}`;
  return key !== undefined;
}

/** The node of `linkId` accepted the subscription: the machine is live from now. False when the link is no longer the machine's. */
export async function wentLive(tx: Tx, clock: Clock, machineId: string, linkId: number): Promise<boolean> {
  const rows = await tx`
    update machine_links set live_link = ${linkId}, live_since_ms = ${clock.now()}, caught_up = null
    where machine_id = ${machineId} and link_id = ${linkId} and connection_id is not null returning 1`;
  return rows.length > 0;
}

/** The link is up but its subscription is not (it subscribes again): not live until `wentLive`. */
export async function wentDark(tx: Tx, machineId: string, linkId: number): Promise<void> {
  await tx`update machine_links set live_link = null, caught_up = null where machine_id = ${machineId} and live_link = ${linkId}`;
}

/** The node's replay is applied, so every run its restart cut off is in the events by now. */
export async function caughtUp(tx: Tx, clock: Clock, machineId: string, linkId: number): Promise<void> {
  await tx`
    update machine_links set caught_up = jsonb_build_object('atMs', ${clock.now()}::bigint, 'head', (select coalesce(max(seq), 0) from events))
    where machine_id = ${machineId} and live_link = ${linkId} and link_id = ${linkId}`;
}

/** Writes the thread. An absent `lastSequence`, `lastRunId`, `lastRunStatus` or `tracked` keeps the stored one. */
export async function threadUpsert(tx: Tx, stored: StoredThread, tracked?: Tracked): Promise<void> {
  const t = stored.thread;
  await tx`
    insert into threads (machine_id, thread_id, project_id, last_progress_at, last_sequence, last_run_id, last_run_status, data, tracked)
    values (${t.machineId}, ${t.threadId}, ${t.projectId}, ${t.lastProgressAt}, ${stored.lastSequence ?? null}, ${stored.lastRunId ?? null},
      ${stored.lastRunStatus ?? null}, ${t}::jsonb, ${tracked ?? null}::jsonb)
    on conflict (team_id, machine_id, thread_id) do update set
      project_id = excluded.project_id, last_progress_at = excluded.last_progress_at,
      last_sequence = coalesce(excluded.last_sequence, threads.last_sequence),
      last_run_id = coalesce(excluded.last_run_id, threads.last_run_id),
      last_run_status = coalesce(excluded.last_run_status, threads.last_run_status),
      data = excluded.data, tracked = coalesce(excluded.tracked, threads.tracked)`;
}

/** `threadUpsert` of many threads in one statement, as a snapshot names them. */
export async function threadsUpsert(tx: Tx, rows: readonly { stored: StoredThread; tracked?: Tracked }[]): Promise<void> {
  if (rows.length === 0) return;
  const values = rows.map(({ stored, tracked }) => ({
    machine_id: stored.thread.machineId,
    thread_id: stored.thread.threadId,
    project_id: stored.thread.projectId,
    last_progress_at: stored.thread.lastProgressAt,
    last_sequence: stored.lastSequence ?? null,
    last_run_id: stored.lastRunId ?? null,
    last_run_status: stored.lastRunStatus ?? null,
    data: stored.thread,
    tracked: tracked ?? null,
  }));
  await tx`
    insert into threads (machine_id, thread_id, project_id, last_progress_at, last_sequence, last_run_id, last_run_status, data, tracked)
    select x.machine_id, x.thread_id, x.project_id, x.last_progress_at, x.last_sequence, x.last_run_id, x.last_run_status, x.data, x.tracked
    from jsonb_to_recordset(${values}::jsonb) as x(machine_id text, thread_id text, project_id text, last_progress_at text, last_sequence bigint,
      last_run_id text, last_run_status text, data jsonb, tracked jsonb)
    on conflict (team_id, machine_id, thread_id) do update set
      project_id = excluded.project_id, last_progress_at = excluded.last_progress_at,
      last_sequence = coalesce(excluded.last_sequence, threads.last_sequence),
      last_run_id = coalesce(excluded.last_run_id, threads.last_run_id),
      last_run_status = coalesce(excluded.last_run_status, threads.last_run_status),
      data = excluded.data, tracked = coalesce(excluded.tracked, threads.tracked)`;
}

/** What the stream said of each thread's runs, where its row doesn't say so already: a summary that didn't change is not written again. */
export async function trackedSet(tx: Tx, machineId: string, said: readonly { threadId: string; tracked: Tracked }[]): Promise<void> {
  if (said.length === 0) return;
  await tx`
    update threads t set tracked = x.value -> 'tracked' from jsonb_array_elements(${said}::jsonb) x(value)
    where t.machine_id = ${machineId} and t.thread_id = x.value ->> 'threadId' and t.tracked is distinct from x.value -> 'tracked'`;
}

/**
 * Marks the machine's rows outside `present` stale, as of `asOf`; returns how many it marked. A thread its node has
 * no session for never resumes.
 */
export async function threadsMarkStale(tx: Tx, machineId: string, present: ReadonlySet<string>, asOf: string): Promise<number> {
  const rows = await tx`
    update threads set data = data || jsonb_build_object('stale', true, 'asOf', ${asOf}::text)
    where machine_id = ${machineId} and coalesce((data ->> 'stale')::boolean, false) = false
      and thread_id not in (select jsonb_array_elements_text(${[...present]}::jsonb))
    returning 1`;
  return rows.length;
}

/** The machine stream's cursor: the last event of it that was applied. */
export async function cursorGet(tx: Tx, machineId: string): Promise<number | undefined> {
  const [row] = await tx<{ seq: string }[]>`select seq from shell_cursors where machine_id = ${machineId}`;
  return row && Number(row.seq);
}

/** The node's time of the event at a cursor; after a snapshot, which doesn't tell it, the snapshot's own, no earlier. */
export type Said = { at: string; snapshot: boolean };

/**
 * Moves the cursor to what `said` it. `whole` says whether the rows hold all the node said up to it, so its next link may go on from there
 * (`resumeFrom`): true for a snapshot written whole, false once a row was passed over; undefined keeps what it was.
 */
export async function cursorSet(tx: Tx, machineId: string, seq: number, said?: Said, whole?: boolean): Promise<void> {
  await tx`
    insert into shell_cursors (machine_id, seq, said_at, said_by_snapshot, resumable) values (${machineId}, ${seq}, ${said?.at ?? null}, ${said?.snapshot === true}, ${whole === true})
    on conflict (team_id, machine_id) do update set seq = excluded.seq, said_at = excluded.said_at, said_by_snapshot = excluded.said_by_snapshot, resumable = coalesce(${whole ?? null}::boolean, shell_cursors.resumable)`;
}

/** What a link that goes on from the stored cursor starts from, in place of the node's snapshot. */
export type ResumeFrom = {
  cursor: number;
  said: Said;
  /** The machine's projects as its events left them, their thread counts among them. */
  projects: ProjectSummary[];
  /** The sessions at work: the few of its rows a call or a follow may ask for before their next event. */
  active: (StoredThread & { tracked: Tracked })[];
};

/** Where the machine's stream goes on; undefined when only a snapshot will do. Three statements, however many sessions it has. */
export async function resumeFrom(tx: Tx, machineId: string): Promise<ResumeFrom | undefined> {
  const [at] = await tx<{ seq: string; said_at: string; said_by_snapshot: boolean }[]>`
    select seq, said_at, said_by_snapshot from shell_cursors where machine_id = ${machineId} and resumable and seq > 0 and said_at is not null`;
  if (!at) return undefined;
  const projects = await tx<{ data: ProjectSummary }[]>`select data from projects where machine_id = ${machineId}`;
  const rows = await tx<Row[]>`
    select data, last_sequence, last_run_id, last_run_status, tracked from threads
    where machine_id = ${machineId} and data ->> 'status' in ('running', 'waiting') and coalesce((data ->> 'stale')::boolean, false) = false`;
  const active = rows.map(storedOf).flatMap((row) => (row.tracked ? [{ ...row, tracked: row.tracked }] : []));
  return { cursor: Number(at.seq), said: { at: at.said_at, snapshot: at.said_by_snapshot }, projects: projects.map((p) => p.data), active };
}

/**
 * When the newest move into the team began: its import's start (src/transfer/runs.ts), which is after its file was cut
 * from the self-hosted workspace. Undefined for a team no move went into.
 */
export async function movedInMs(tx: Tx): Promise<number | undefined> {
  const [row] = await tx<{ ms: string | null }[]>`
    select max(created_ms) as ms from transfer_runs where kind = 'import' and state = 'done' and history_of is null`;
  return row?.ms == null ? undefined : Number(row.ms);
}
