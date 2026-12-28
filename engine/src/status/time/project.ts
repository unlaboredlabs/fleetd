// Spans folded out of the event log (the hub's hub/time/project.ts): queue waits, usage parks, waits on a person's
// answer to a request, wake debounces, offline writes, each order's bounds and critical path, and the train's state
// spans of each change. It walks the team's log in seq order from `time_cursors('events')`; a replay is a no-op
// because every span key is deterministic.
//
// The hub's train writes a change's state spans itself as it moves the change (`Train.stateSpan`). Here they are
// folded from the `change.queued`, `change.state` and `change.fixing` events it writes in the same transaction, at the
// event's time: the train's transactions never wait on the spans' writer lock. An event from before a review's time
// was split doesn't say whether the change was with its writer: that review stays whole, `change.review`.
//
// What the hub leans on that an instance doesn't have: one projector task, woken by the log's appends. Here every
// instance is told of a team's new events (`Area.events`) and projects them, a page per transaction, holding the
// writer and the cursor's row: a second instance finds them held and, with no connection kept, tries again a second
// later (`walkLog`), starting where the first stopped, so the log is projected once, in order, without instances
// holding pool connections while blocked on the same row locks. An instance that is already projecting a team marks it to go again rather than start a second walk.
// A notice lost while every instance was down, or a walk that failed twice, is caught up at the team's next event
// or by its hourly upkeep (upkeep.ts), whichever comes first.
import type { ChangeState, HubEvent, SpanExtra, SpanKind } from "fleetd/contracts";
import { parseMs } from "fleetd/hub/store/time";
import { kindCode, kindOf } from "fleetd/hub/time/kinds";
import { profileOf, queueKind, requestsLane, threadLane, workstreamFromSummary } from "fleetd/hub/time/wire";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { type Tx } from "../../area.ts";
import { everyInstance } from "../../train/planned.ts";
import { who, writeHub } from "./ingest.ts";
import { changeTask, leadStartedOrigin, leadThreads, nextParkEndEventMs, request, taskById, taskState, threadEvents } from "./others.ts";
import { orderPath } from "./reads.ts";
import { ensureUpkeep } from "./upkeep.ts";
import { cursor, eventPage, headUtf16, type Ids, lockCursor, lockWriter, type NewSpan, projector, resetHours, setCursor, type Share, tryLockPage, write } from "./store.ts";

/** In `time_cursors`: the last event projected. */
export const CURSOR = "events";
/** Events projected per transaction: a page holds the team's time writer lock, which span writers wait on. */
export const PAGE = 100;
export const SPAN_EVENTS = new Set(["task.queued", "task.started", "task.completed", "task.failed", "task.cancelled", "thread.usage_limited", "thread.started", "lead.started", "request.opened", "request.updated", "lead.woken", "write.delivered", "write.expired", "change.queued", "change.state", "change.fixing", "change.held", "workstream.created", "workstream.done"]);
const BUSY_LOOKBACK_MS = 6 * 3600 * 1000;
const QUEUE: SpanKind[] = ["queue.slot", "queue.lease", "queue.offline", "queue.usage"];
const TASK_WAIT: SpanKind[] = [...QUEUE, "park.usage"];
/** The span a change's state opens (the hub's `Train.stateSpan`): its kind, and why for a change sent back. */
const STATE_SPANS: Partial<Record<ChangeState, [SpanKind, string?]>> = {
  queued: ["change.review"],
  reviewing: ["change.review"],
  ready: ["change.queue"],
  rebasing: ["change.rebase"],
  ci: ["change.ci"],
  merging: ["change.merge"],
  needs_rebase: ["change.blocked", "needs_rebase"],
  ci_failed: ["change.blocked", "ci_failed"],
};
/**
 * The ability an instance lists when it reads a review's time split in two (../../train/planned.ts `everyInstance`).
 * One of the release before never closes a span of the new kinds, and folds no such time into a merge's figures, so
 * reviews stay whole until every live instance lists it.
 */
export const REVIEW_TIME = "review_time";
/**
 * The ability an instance lists when it reads `change.held` apart from `change.queue` (`everyInstance`).
 * One of the release before never closes a `change.held` span and ignores `change.held` events, so held changes
 * stay `change.queue` until every live instance lists it.
 */
export const HELD_TIME = "held_time";
const SPLIT_KINDS = [kindCode("change.reviewing"), kindCode("change.fixing")];
/** Whether the event says which side of its review the change is on: one from before the split doesn't. */
const saysSide = (e: HubEvent) => typeof (e.data as { fixing?: unknown } | undefined)?.fixing === "boolean";
/** The span of a change in review whose event says which side it is on. */
const reviewKind = (fixing: boolean): SpanKind => (fixing ? "change.fixing" : "change.reviewing");
/** Whether the event says the ready change is held by the `hold` label (never person/approval). */
const isHoldEvent = (e: HubEvent) => (e.data as { heldFor?: unknown } | undefined)?.heldFor === "hold";
/**
 * The train's spans of a change, by its order, as `time_spans_pipeline_held` (its migration) has them: its state spans and
 * its check runs (../../train/spans.ts). Written out, so the index's predicate is the query's.
 */
export const PIPELINE_KINDS = `kind in (${(["change.review", "change.reviewing", "change.fixing", "change.queue", "change.held", "change.rebase", "change.ci", "ci.check", "change.merge", "change.blocked"] as SpanKind[]).map(kindCode).join(", ")})`;

/** Projects the team's log up to its end. */
export const project = projector("time", tryPage);

/** One page past the cursor, with the cursor's move, as the team; true while more wait. */
export async function projectPage(tx: Tx): Promise<boolean> {
  await lockWriter(tx);
  if (await pageFrom(tx, await lockCursor(tx, CURSOR))) return true;
  await closeLeft(tx);
  // An order the release before finished has its path saved with its split review as a kind that release made up, also
  // when no span of it was left open.
  const paths = await tx<{ workstream_id: string; computed_ms: string }[]>`select workstream_id, computed_ms from time_paths
    where data @? '$.segments[*] ? (@.kind == "runner.other" && @.lane starts with "change:")'::jsonpath`;
  for (const p of paths) await savePath(tx, p.workstream_id, Number(p.computed_ms));
  return false;
}

/**
 * Brings the split reviews and held-change spans a rollback left open, of one order or of all, up to the cursor; the
 * writer is held only when there are some. The one place spans are put right after the fact, so a repaired order's
 * saved path (and any already-folded pipeline row for a repaired change) is worked out again here too. Whoever saves a
 * figure from these spans calls this first, in the same transaction.
 */
export async function closeLeft(tx: Tx, order?: string): Promise<void> {
  const leftMoved = await movedOn(tx, order);
  const repairedParkOrders = await closeLeftParks(tx, order);
  if (leftMoved.length === 0 && repairedParkOrders.size === 0) return;
  const orders = new Set<string>(repairedParkOrders);
  const changes = new Set<string>();
  if (leftMoved.length > 0) {
    await lockWriter(tx);
    // A change of side or hold opens the next span, which may have been left behind too.
    for (let left = leftMoved; left.length > 0; left = await movedOn(tx, order)) {
      for (const { src_key, start_ms, workstream_id, e } of left) {
        orders.add(workstream_id);
        const changeId = src_key.split("/")[1];
        if (changeId) changes.add(changeId);
        await close(tx, src_key, Number(start_ms), atMs(e));
        if (e.type === "change.fixing") await openState(tx, e, atMs(e), "reviewing", true, false);
        else if (e.type === "change.held") await openState(tx, e, atMs(e), "ready", false, isHoldEvent(e) && (await everyInstance(tx, HELD_TIME)));
      }
    }
  }
  if (orders.size > 0) {
    const saved = await tx<{ workstream_id: string; computed_ms: string }[]>`
      select workstream_id, computed_ms from time_paths where workstream_id = any(${tx.array([...orders], "text")})`;
    for (const p of saved) await savePath(tx, p.workstream_id, Number(p.computed_ms));
  }
  if (changes.size > 0) {
    const [earliest] = await tx<{ ms: string | null }[]>`
      select min(merged_ms) as ms from metric_merges where route = 'train' and change_id = any(${tx.array([...changes], "text")})`;
    if (earliest?.ms !== null && earliest?.ms !== undefined) {
      await tx`update time_cursors set value = least(value, ${Number(earliest.ms)}) where source = 'metrics:folded'`;
    }
  }
}

/**
 * Closes open `park.usage` spans left behind when a task ended or restarted on a new thread, an order closed, a lead
 * started a new thread, or the thread already moved on in the projected event log. Reads only the partial
 * `time_spans_open` index and returns immediately when no usage park is open. Live `tasks`/`leads`/`time_orders` rows
 * are consulted only after the event projector is caught up past all `SPAN_EVENTS`, so mid-page or `foldSome` calls
 * never close a park ahead of its real closing event.
 */
async function closeLeftParks(tx: Tx, order?: string): Promise<Set<string>> {
  const openParks = await tx<{
    src_key: string;
    start_ms: string;
    task_id: string | null;
    workstream_id: string | null;
    machine_id: string | null;
    thread_id: string | null;
    project_id: string | null;
    role: string | null;
  }[]>`
    select src_key, start_ms, task_id, workstream_id, machine_id, thread_id, project_id, role
    from time_spans
    where src = 'h' and end_ms is null and kind = ${kindCode("park.usage")}
      and (${order ?? null}::text is null or workstream_id = ${order ?? null})`;
  if (openParks.length === 0) return new Set();
  const cursorSeq = await cursor(tx, CURSOR);
  const caughtUp = cursorSeq !== undefined && (await eventPage(tx, cursorSeq, SPAN_EVENTS, 1)).length === 0;
  const toClose: { srcKey: string; startMs: number; endMs: number; workstreamId: string | null }[] = [];
  for (const p of openParks) {
    const startMs = Number(p.start_ms);
    let orphaned = false;
    const ends: number[] = [];
    const noteEnd = (ts?: number) => {
      orphaned = true;
      if (ts !== undefined && ts >= startMs) ends.push(ts);
    };
    const seqMatch = /\/([0-9]+)$/.exec(p.src_key);
    const beganSeq = seqMatch ? Number(seqMatch[1]) : undefined;
    const leadOrigin =
      p.task_id === null && p.thread_id !== null && (p.role === "lead" || p.role === null)
        ? await leadStartedOrigin(tx, p.project_id, p.thread_id)
        : undefined;

    if (cursorSeq !== undefined && beganSeq !== undefined && beganSeq <= cursorSeq) {
      const eventEnd = await nextParkEndEventMs(
        tx,
        {
          machineId: p.machine_id,
          threadId: p.thread_id,
          taskId: p.task_id,
          workstreamId: p.workstream_id,
          ...(leadOrigin ? { leadOrigin } : {}),
        },
        beganSeq,
        cursorSeq,
      );
      if (eventEnd !== undefined) noteEnd(eventEnd);
    }

    if (!orphaned && caughtUp) {
      if (p.task_id !== null) {
        const t = await taskState(tx, p.task_id);
        if (!t) {
          noteEnd();
        } else if (t.state === "done" || t.state === "failed" || t.state === "cancelled") {
          noteEnd(t.endedAt !== undefined ? parseMs(t.endedAt) : undefined);
        } else if (p.thread_id !== null && t.threadId !== undefined && t.threadId !== p.thread_id) {
          noteEnd(t.startedAt !== undefined ? parseMs(t.startedAt) : undefined);
        }
      }
      if (p.workstream_id !== null) {
        const [ord] = await tx<{ end_ms: string | null }[]>`select end_ms from time_orders where workstream_id = ${p.workstream_id}`;
        if (ord?.end_ms !== null && ord?.end_ms !== undefined) noteEnd(Number(ord.end_ms));
      }
      if (p.task_id === null && (p.role === "lead" || p.role === null)) {
        if (leadOrigin) {
          const leads = await leadThreads(tx, leadOrigin.projectId);
          const mine = leads.find((r) => r.machineId === leadOrigin.machineId);
          if (!mine) noteEnd();
          else if (mine.threadId !== p.thread_id) noteEnd(parseMs(mine.startedAt));
        } else if (p.machine_id !== null && p.project_id !== null) {
          const leads = await leadThreads(tx, p.project_id);
          if (!leads.some((r) => r.threadId === p.thread_id)) {
            if (p.machine_id !== RUNNER_ID) {
              const mine = leads.find((r) => r.machineId === p.machine_id) ?? (leads.length === 1 ? leads[0] : undefined);
              if (mine) noteEnd(parseMs(mine.startedAt));
              else if (p.role === "lead") noteEnd();
            } else if (leads.length === 1) {
              noteEnd(parseMs(leads[0]!.startedAt));
            } else if (p.role === "lead") {
              noteEnd();
            }
          }
        }
      }
    }

    if (orphaned) {
      toClose.push({ srcKey: p.src_key, startMs, endMs: ends.length > 0 ? Math.min(...ends) : startMs, workstreamId: p.workstream_id });
    }
  }
  if (toClose.length === 0) return new Set();
  await lockWriter(tx);
  const orders = new Set<string>();
  for (const c of toClose) {
    await close(tx, c.srcKey, c.startMs, c.endMs);
    if (c.workstreamId !== null) orders.add(c.workstreamId);
  }
  return orders;
}

/**
 * The open spans of a review split in two or a held change that the log has moved on from, and the event that ended
 * each: its Change left the state, went to the other side, or changed hold. The release before moves the cursor past
 * such an event and leaves them open, as it doesn't know their kinds. An event past the cursor is still to be
 * projected. A key made here ends in its event's number (`openState`), read first on its own (`began`): inside the
 * comparison it kept Postgres from using it on the events' index, as row security takes a function that may fail for
 * one that could tell of other teams' rows, and each open span read every event of its types the team ever had.
 */
export async function movedOn(tx: Tx, order?: string): Promise<{ src_key: string; start_ms: string; workstream_id: string; e: HubEvent }[]> {
  const rows = await tx<{ src_key: string; start_ms: string; workstream_id: string; seq: string; data: Omit<HubEvent, "seq"> }[]>`
    select s.src_key, s.start_ms, s.workstream_id, e.seq, e.data from time_spans s cross join lateral (
      select substring(s.src_key from '/([0-9]+)$')::bigint as seq offset 0) began cross join lateral (
      select n.seq, n.data from (values ('change.state'), ('change.fixing'), ('change.held')) as t(type) cross join lateral (
        select seq, data from events where type = t.type and seq > began.seq
          and seq <= (select value from time_cursors where source = ${CURSOR})
          and data #>> '{data,changeId}' = split_part(s.src_key, '/', 2)
          and (
            t.type = 'change.state'
            or (t.type = 'change.fixing' and s.kind in (${kindCode("change.reviewing")}, ${kindCode("change.fixing")}))
            or (t.type = 'change.held' and s.kind = ${kindCode("change.held")} and coalesce(data #>> '{data,heldFor}', '') <> 'hold')
            or (t.type = 'change.held' and s.kind = ${kindCode("change.queue")} and data #>> '{data,heldFor}' = 'hold')
          )
        order by seq limit 1) n order by n.seq limit 1) e
    where s.src = 'h' and s.end_ms is null
      and (
        s.kind in (${kindCode("change.reviewing")}, ${kindCode("change.fixing")}, ${kindCode("change.held")})
        or (s.kind = ${kindCode("change.queue")} and split_part(s.src_key, '/', 5) <> '')
      )
      and (${order ?? null}::text is null or s.workstream_id = ${order ?? null})`;
  return rows.map(({ seq, data, ...span }) => ({ ...span, e: { ...data, seq: Number(seq) } as HubEvent }));
}

/** `projectPage` that waits on no one: "busy" while another transaction holds the writer or the cursor. */
async function tryPage(tx: Tx): Promise<boolean | "busy"> {
  const at = await tryLockPage(tx, "writer", CURSOR);
  return at !== undefined ? await pageFrom(tx, at) : "busy";
}

/** The page past `at`, its cursor and the writer held. */
async function pageFrom(tx: Tx, at: number): Promise<boolean> {
  const rows = await eventPage(tx, at, SPAN_EVENTS, PAGE);
  if (rows.length === 0) return false;
  const starts = rows.flatMap(({ data }) => data.type === "thread.started" && data.threadId !== undefined ? [data.threadId] : []);
  const parked = starts.length < 2 ? undefined : new Set(
    (await tx<{ thread_id: string }[]>`select thread_id from time_spans where end_ms is null and src = 'h'
      and kind = ${kindCode("park.usage")} and thread_id = any(${tx.array(starts, "text")})`).map((row) => row.thread_id),
  );
  for (const { data, seq } of rows) {
    if (parked && data.threadId !== undefined) {
      if (data.type === "thread.usage_limited") parked.add(data.threadId);
      if (data.type === "thread.started" && !parked.has(data.threadId)) continue;
    }
    await apply(tx, { ...data, seq: Number(seq) } as HubEvent);
  }
  await setCursor(tx, CURSOR, Number((rows[rows.length - 1] as { seq: string }).seq));
  await ensureUpkeep(tx);
  return rows.length === PAGE;
}

const atMs = (e: HubEvent) => parseMs(e.at) ?? 0;

function dataStr(e: HubEvent, key: string): string | undefined {
  const v = (e.data as Record<string, unknown> | undefined)?.[key];
  return typeof v === "string" ? v : undefined;
}

/** Closes every open hub span of `kinds` of a task, an order, or a thread at `end`, through the open spans' index. */
async function closeOpen(tx: Tx, kinds: SpanKind[], of: { taskId: string } | { workstreamId: string } | { machineId: string; threadId: string }, end: number): Promise<void> {
  const codes = kinds.map(kindCode).join(",");
  const open =
    "taskId" in of
      ? await tx<{ src_key: string; start_ms: string }[]>`
          select src_key, start_ms from time_spans where task_id = ${of.taskId} and end_ms is null and src = 'h' and kind = any(string_to_array(${codes}, ',')::bigint[])`
      : "workstreamId" in of
        ? await tx<{ src_key: string; start_ms: string }[]>`
            select src_key, start_ms from time_spans where workstream_id = ${of.workstreamId} and end_ms is null and src = 'h' and kind = any(string_to_array(${codes}, ',')::bigint[])`
        : await tx<{ src_key: string; start_ms: string }[]>`
            select src_key, start_ms from time_spans where machine_id = ${of.machineId} and thread_id = ${of.threadId} and end_ms is null and src = 'h'
              and kind = any(string_to_array(${codes}, ',')::bigint[])`;
  for (const o of open) await close(tx, o.src_key, Number(o.start_ms), end);
}

async function close(tx: Tx, key: string, start: number, end: number, extra?: SpanExtra): Promise<void> {
  const [row] = await tx<{ kind: string; extra: string | null }[]>`select kind, extra from time_spans where src = 'h' and src_key = ${key}`;
  if (!row) return;
  let old: SpanExtra | undefined;
  try {
    old = row.extra === null ? undefined : (JSON.parse(row.extra) as SpanExtra);
  } catch {
    old = undefined;
  }
  let merged = extra ?? old;
  if (old && extra) {
    merged = { ...old };
    if (extra.decidedBy !== undefined) merged.decidedBy = extra.decidedBy;
    if (extra.answeredBy !== undefined) merged.answeredBy = extra.answeredBy;
    if (extra.key !== undefined) merged.key = extra.key;
  }
  await write(tx, {
    src: "h",
    srcKey: key,
    kind: kindOf(Number(row.kind)) ?? "runner.other",
    startMs: start,
    endMs: Math.max(end, start),
    ids: {},
    lane: "",
    status: "ok",
    ...(merged === undefined ? {} : { extra: merged }),
  });
}

async function open(tx: Tx, key: string, kind: SpanKind, start: number, ids: Ids, lane: string, extra: SpanExtra = {}): Promise<void> {
  await writeHub(tx, { src: "h", srcKey: key, kind, startMs: start, ids, lane, status: "ok", ...(Object.keys(extra).length > 0 ? { extra } : {}) });
}

async function taskIds(tx: Tx, task: string): Promise<Ids> {
  const row = await taskById(tx, task);
  if (!row) return { taskId: task };
  return {
    machineId: row.machineId,
    projectId: row.projectId,
    workstreamId: row.workstreamId,
    taskId: task,
    ...(row.threadId === undefined ? {} : { threadId: row.threadId }),
    profile: profileOf(row.data),
  };
}

export async function apply(tx: Tx, e: HubEvent): Promise<void> {
  const at = atMs(e);
  const seq = e.seq;
  const m = e.machineId;
  const t = e.threadId;
  switch (e.type) {
    case "task.queued": {
      const task = dataStr(e, "taskId");
      if (task === undefined) return;
      await closeOpen(tx, QUEUE, { taskId: task }, at);
      const reason = dataStr(e, "queuedReason");
      await open(tx, `task/${task}/q/${seq}`, queueKind(dataStr(e, "queuedKind"), reason), at, await taskIds(tx, task), `task:${task}`, reason === undefined ? {} : { reason: headUtf16(reason, 200) });
      return;
    }
    case "task.started":
    case "task.completed":
    case "task.failed":
    case "task.cancelled": {
      const task = dataStr(e, "taskId");
      if (task === undefined) return;
      await closeOpen(tx, TASK_WAIT, { taskId: task }, at);
      if (e.type === "task.started" && m !== undefined && t !== undefined) {
        // Node spans that arrived before the task knew its thread.
        const ids = await taskIds(tx, task);
        // A hosted launch may already identify a worker before the task has its thread.
        const hours = await tx<{ h: string }[]>`
          with linked as (
            update time_spans set task_id = ${task}, workstream_id = coalesce(${ids.workstreamId ?? null}, workstream_id),
              project_id = coalesce(project_id, ${ids.projectId ?? null}), profile = coalesce(profile, ${ids.profile ?? null})
            where machine_id = ${m} and thread_id = ${t} and task_id is null
              and (role is null or (src = 'n:hosted' and role in ('implementer', 'reader', 'reviewer', 'qa')))
            returning start_ms
          ) select distinct start_ms / 3600000 as h from linked`;
        await resetHours(tx, hours.map((r) => Number(r.h)));
      }
      return;
    }
    case "thread.usage_limited": {
      if (m === undefined || t === undefined) return;
      await closeOpen(tx, ["park.usage"], { machineId: m, threadId: t }, at);
      const ids = { ...(await who(tx, m, t)).ids };
      const run = dataStr(e, "runId");
      if (run !== undefined) ids.runId = run;
      await open(tx, `park/${m}/${t}/${seq}`, "park.usage", at, ids, threadLane(m, t));
      return;
    }
    case "thread.started":
      if (m === undefined || t === undefined) return;
      await closeOpen(tx, ["park.usage"], { machineId: m, threadId: t }, at);
      return;
    case "lead.started": {
      if (m === undefined || e.projectId === undefined || t === undefined) return;
      const openParks = await tx<{ src_key: string; start_ms: string }[]>`
        select s.src_key, s.start_ms from time_spans s
        where s.end_ms is null and s.src = 'h' and s.kind = ${kindCode("park.usage")}
          and s.task_id is null and (s.role = 'lead' or s.role is null)
          and s.thread_id is not null and s.thread_id <> ${t}
          and (
            exists (
              select 1 from events ev
              where ev.type = 'lead.started' and ev.machine_id = ${m} and ev.project_id = ${e.projectId}
                and ev.thread_id = s.thread_id and ev.seq < ${seq}
            )
            or (s.project_id = ${e.projectId} and (
              s.machine_id = ${m}
              or (s.machine_id = ${RUNNER_ID}
                and not exists (select 1 from leads other where other.project_id = ${e.projectId} and other.machine_id <> ${m})
                and not exists (select 1 from events ev where ev.type = 'lead.started' and ev.project_id = ${e.projectId} and ev.machine_id <> ${m} and ev.thread_id = s.thread_id))
            ))
          )`;
      for (const o of openParks) await close(tx, o.src_key, Number(o.start_ms), at);
      return;
    }
    case "request.opened":
    case "request.updated": {
      const id = dataStr(e, "requestId");
      if (id === undefined) return;
      const key = `request/${id}`;
      if (dataStr(e, "state") === "open") {
        const r = await request(tx, id);
        // A permission prompt's wait is the node's `wait.permission` span; its request adds no second one.
        if (!r || r.permission) return;
        const ids: Ids = { machineId: r.projectRef.machineId, projectId: r.projectRef.projectId, ...(r.workstreamId === undefined ? {} : { workstreamId: r.workstreamId }) };
        await open(tx, key, "wait.request", at, ids, requestsLane(ids), r.secret ? { key: r.secret.key } : {});
        return;
      }
      const [row] = await tx<{ start_ms: string }[]>`select start_ms from time_spans where src = 'h' and src_key = ${key} and end_ms is null`;
      if (!row) return;
      const by = dataStr(e, "by");
      await close(tx, key, Number(row.start_ms), at, { decidedBy: "human", ...(by === undefined ? {} : { answeredBy: headUtf16(by, 80) }) });
      return;
    }
    case "lead.woken": {
      if (m === undefined || t === undefined) return;
      const first = Math.min(parseMs(dataStr(e, "firstTriggerAt") ?? "") ?? at, at);
      const raw = (e.data as { workstreamIds?: unknown } | undefined)?.workstreamIds;
      const ws = Array.isArray(raw) ? raw.filter((w): w is string => typeof w === "string") : [];
      await tx`insert into time_wakes (machine_id, thread_id, at_ms, workstreams) values (${m}, ${t}, ${at}, ${JSON.stringify(ws)}) on conflict do nothing`;
      const ids = { ...(await who(tx, m, t)).ids };
      if (ws.length === 1) ids.workstreamId = ws[0] as string;
      const shares: Share[] = ws.map((id) => ({ scope: "order", id, of: ws.length }));
      const span: NewSpan = {
        src: "h",
        srcKey: `wake/${m}/${t}/${seq}`,
        kind: "wake.debounce",
        startMs: first,
        endMs: at,
        // A wake that waited while the lead was mid-turn: that part is the run's, so it is not counted twice.
        exclMs: at - first - (await busyMs(tx, m, t, first, at)),
        ids,
        lane: threadLane(m, t),
        status: "ok",
      };
      await write(tx, span, ws.length === 1 ? [] : shares);
      return;
    }
    case "write.delivered":
    case "write.expired": {
      if (m === undefined || t === undefined) return;
      const queued = parseMs(dataStr(e, "queuedAt") ?? "");
      if (queued === undefined) return;
      const ids = { ...(await who(tx, m, t)).ids };
      const run = dataStr(e, "runId");
      if (run !== undefined) ids.runId = run;
      await writeHub(tx, {
        src: "h",
        srcKey: `write/${m}/${t}/${seq}`,
        kind: "wait.offline",
        startMs: queued,
        endMs: at,
        ids,
        lane: threadLane(m, t),
        status: e.type === "write.expired" ? "cancelled" : "ok",
      });
      return;
    }
    case "change.queued":
    case "change.fixing":
    case "change.held":
    case "change.state": {
      const to = e.type === "change.queued" ? "queued" : e.type === "change.fixing" ? "reviewing" : e.type === "change.held" ? "ready" : dataStr(e, "to");
      if (to !== undefined) await changeState(tx, e, at, to as ChangeState);
      return;
    }
    case "workstream.created": {
      const w = dataStr(e, "workstreamId") ?? workstreamFromSummary(e);
      if (w === undefined || m === undefined || e.projectId === undefined) return;
      await tx`insert into time_orders (workstream_id, machine_id, project_id, start_ms) values (${w}, ${m}, ${e.projectId}, ${at}) on conflict do nothing`;
      return;
    }
    case "workstream.done": {
      const w = dataStr(e, "workstreamId");
      if (w === undefined) return;
      await tx`update time_orders set end_ms = ${at} where workstream_id = ${w} and end_ms is null`;
      await closeOpen(tx, TASK_WAIT, { workstreamId: w }, at);
      await closeLeft(tx, w);
      await savePath(tx, w, at);
      return;
    }
  }
}

/** Works out the critical path of an order finished at `at`, and saves it. */
async function savePath(tx: Tx, w: string, at: number): Promise<void> {
  const path = await orderPath(tx, w, at);
  if (path === undefined) return;
  await tx`insert into time_paths (workstream_id, computed_ms, data) values (${w}, ${at}, ${path}::jsonb)
    on conflict (team_id, workstream_id) do update set computed_ms = excluded.computed_ms, data = excluded.data`;
}

/** A change entered `state`, a side of its review, or a hold at `at`: the span it left closes, and its new one opens. */
async function changeState(tx: Tx, e: HubEvent, at: number, state: ChangeState): Promise<void> {
  const change = dataStr(e, "changeId");
  const w = dataStr(e, "workstreamId");
  if (change === undefined || w === undefined || dataStr(e, "repo") === undefined || typeof (e.data as { prNumber?: unknown }).prNumber !== "number") return;
  await closeLeft(tx, w);
  const open = (await tx.unsafe(`select src_key, start_ms, kind from time_spans where workstream_id = $1 and src = 'h' and ${PIPELINE_KINDS} and end_ms is null and starts_with(src_key, $2)`, [
    w,
    `change/${change}/`,
  ])) as { src_key: string; start_ms: string; kind: string }[];
  const split = saysSide(e) && ((await everyInstance(tx, REVIEW_TIME)) || (e.type === "change.fixing" && open.length > 0 && open.every((o) => SPLIT_KINDS.includes(Number(o.kind)))));
  // The one span of a review that isn't split goes on through a change of side; one already split goes on being so.
  if (e.type === "change.fixing" && !split) return;
  const held = state === "ready" && isHoldEvent(e) && (await everyInstance(tx, HELD_TIME));
  if (e.type === "change.held") {
    // Only entering or leaving `change.held` splits a ready span: non-hold reasons (person/approval) and mixed deploys
    // without `HELD_TIME` leave an existing `change.queue` unbroken, while an already-open `change.held` still closes.
    const hasHeld = open.some((o) => Number(o.kind) === kindCode("change.held"));
    if (open.length === 0 || held === hasHeld) return;
  }
  for (const o of open) await close(tx, o.src_key, Number(o.start_ms), at);
  await openState(tx, e, at, state, split, held);
}

/** Opens the span of the change's `state` from `at` on: with `split` for review halves, or `held` for a `hold`-labelled ready PR. */
async function openState(tx: Tx, e: HubEvent, at: number, state: ChangeState, split: boolean, held: boolean): Promise<void> {
  const change = dataStr(e, "changeId");
  const w = dataStr(e, "workstreamId");
  const repo = dataStr(e, "repo");
  const pr = (e.data as { prNumber?: unknown } | undefined)?.prNumber;
  const whole = STATE_SPANS[state];
  if (change === undefined || w === undefined || repo === undefined || typeof pr !== "number" || !whole) return;
  const fixing = (e.data as { fixing?: unknown }).fixing === true;
  const halved = split && whole[0] === "change.review";
  const isHeld = held && whole[0] === "change.queue";
  const k: [SpanKind, string?] = halved ? [reviewKind(fixing)] : isHeld ? ["change.held"] : whole;
  const prefix = `change/${change}/`;
  const task = await changeTask(tx, change);
  const ids: Ids = {
    ...(e.machineId === undefined ? {} : { machineId: e.machineId }),
    ...(e.projectId === undefined ? {} : { projectId: e.projectId }),
    workstreamId: w,
    ...(task === undefined ? {} : { taskId: task }),
  };
  const srcKey = halved
    ? `${prefix}${fixing ? "fixing" : state}/${at}/${e.seq}`
    : isHeld
      ? `${prefix}held/${at}/${e.seq}`
      : e.type === "change.held"
        ? `${prefix}${state}/${at}/${e.seq}`
        : `${prefix}${state}/${at}`;
  await writeHub(tx, {
    src: "h",
    // A side or hold transition can come round again within a millisecond: the event's number keeps the two apart.
    srcKey,
    kind: k[0],
    startMs: at,
    ids,
    lane: `change:${repo}#${pr}`,
    label: `${repo}#${pr}`,
    status: "ok",
    ...(k[1] === undefined ? {} : { extra: { reason: k[1] } }),
  });
}

/** How long thread `t` was running within `[from, to]`, from its `thread.*` events. */
export async function busyMs(tx: Tx, m: string, t: string, from: number, to: number): Promise<number> {
  let since: number | undefined;
  let busy = 0;
  for (const r of await threadEvents(tx, m, t, from - BUSY_LOOKBACK_MS, to)) {
    if (r.type === "thread.started") {
      if (since === undefined) since = r.at;
    } else if (since !== undefined) {
      busy += Math.max(Math.min(r.at, to) - Math.max(since, from), 0);
      since = undefined;
    }
  }
  if (since !== undefined) busy += Math.max(to - Math.max(since, from), 0);
  return Math.max(Math.min(busy, to - from), 0);
}

