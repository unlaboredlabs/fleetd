// Spans in (the hub's hub/time/ingest.ts and the writer in its index.ts): a machine's `spans` frames, acked with
// `spans_ack` only once stored, and the spans other areas write as the hub (`writeHub`). Node spans move onto the
// service's clock and are joined to their task, order or lead here.
//
// What the hub leans on that an instance doesn't have:
// - One writer with a queue, NODE_BATCHES deep, that refused a batch past it. Here a batch is one transaction as the
//   team, taken where the frame arrived: the machine's link hands its frames one after another, so a machine has one
//   batch in flight, and the node's cursor row, locked for the transaction, puts a resend that reached another
//   instance (the link dropped and redialled) behind it. The resend then finds its rows stored and its spans
//   unchanged: nothing counts twice.
// - Its disk as the only bound. Here a team keeps TEAM_SPANS_MAX spans: past it a batch is acked and stored as one
//   `gap` span that counts what it held, which the reads report as `hub_dropped`.
// - A clock offset per machine in memory, from its heartbeats. Here too, per instance (`offsets`): it is the
//   instance that holds the link that receives both the heartbeats and the spans; after a redial to another
//   instance the offset is 0 until the first heartbeat there, as at the hub's start.
import type { ProjectRef, SpanExtra, SpanStatus } from "fleetd/contracts";
import { parseMs } from "fleetd/hub/store/time";
import { parseKind } from "fleetd/hub/time/kinds";
import { profileOf, type SpanWire, threadLane } from "fleetd/hub/time/wire";
import type { SpansAck, SpansFrame } from "fleetd/shared/node_link";
import { perInstance, type Service, type Tx } from "../../area.ts";
// From the module itself, not the link area's entry: the link's socket reaches this file through the tasks executor.
import { links } from "../../link/links.ts";
import { type Session, sessions, taskById, WAKE_SLACK_MS } from "./others.ts";
import { RUN_BACKFILL_KIND, scheduleUsageBackfill } from "../usage/fold.ts";
import { ensureUpkeep } from "./upkeep.ts";
import { type Closed, cursor, DAY, type Ids, linkParents, lockCursor, lockWriter, type NewSpan, setCursor, spanCount, TEAM_SPANS_MAX, write, writeClosed } from "./store.ts";

/** Clock offsets are the minimum over this window of heartbeats. */
const OFFSET_WINDOW_MS = 10 * 60 * 1000;

/**
 * Down the machine's link: the link area's `links(service).send`, local on the instance that holds the socket, which
 * is the one the `spans` frame came in on. A test may put another in its place.
 */
export type Downlink = (team: string, machineId: string, frame: { t: "spans_ack" } & SpansAck) => Promise<void>;
export const downlink = perInstance<{ send?: Downlink }>(() => ({}));

/** Per team and machine: (receive time, receive time minus the heartbeat's stamp), newest last. */
const offsets = perInstance(() => new Map<string, [number, number][]>());

/** A heartbeat from `machine` stamped `nodeAt` (its clock) arrived now. */
export function heartbeat(service: Service, team: string, machine: string, nodeAt: string): void {
  const nodeMs = parseMs(nodeAt);
  if (nodeMs === undefined) return;
  const now = service.clock.now();
  const all = offsets(service);
  const key = `${team}/${machine}`;
  const q = all.get(key) ?? [];
  q.push([now, now - nodeMs]);
  while (q.length > 0 && (q[0] as [number, number])[0] < now - OFFSET_WINDOW_MS) q.shift();
  all.set(key, q);
}

/** Add this to a node stamp to get the service's time: the minimum of `receive - heartbeat.at` over the window; 0 before one. */
export function offset(service: Service, team: string, machine: string): number {
  const q = offsets(service).get(`${team}/${machine}`);
  return q && q.length > 0 ? Math.min(...q.map(([, d]) => d)) : 0;
}

/** The outbox row stored up to for `machine`: what a (re)subscribe tells the node as `spansAfter`. */
export async function spansAfter(tx: Tx, machineId: string): Promise<number> {
  return Math.max((await cursor(tx, `node:${machineId}`)) ?? 0, 0);
}

/** A `gap` span over `[from, to]`: `count` spans that were not stored, and why. */
export function gap(key: string, [from, to]: [number, number], count: number, reason: string, ids: Ids = {}): NewSpan {
  return { src: "h", srcKey: `gap/${key}`, kind: "gap", startMs: from, endMs: Math.max(to, from), ids, lane: "fleet", status: "incomplete", extra: { count, reason } };
}

/**
 * A span the service writes as the hub (the hub's `time(hub).sink`), in the caller's transaction: joined to its
 * task's order and project when it names only the task.
 */
export async function writeHub(tx: Tx, s: NewSpan): Promise<void> {
  await lockWriter(tx);
  const span: NewSpan = { ...s, src: "h", ids: { ...s.ids } };
  const t = span.ids.taskId;
  if (t !== undefined && (span.ids.workstreamId === undefined || span.ids.projectId === undefined)) {
    const task = await taskById(tx, t);
    if (task) {
      span.ids.machineId ??= task.machineId;
      span.ids.projectId ??= task.projectId;
      span.ids.workstreamId ??= task.workstreamId;
    }
  }
  await write(tx, span);
}

/** Who a node session is: a task's thread, a lead, or unknown yet, plus its full model name when known. */
export type Who = { ids: Ids; projectHome?: string; model?: string };

export async function who(tx: Tx, machine: string, thread: string): Promise<Who> {
  return whoIs(machine, thread, (await sessions(tx, machine, [thread])).get(thread) ?? {});
}

/** A launch's order identifies its bot even when the checkout serves several
 * bots. Otherwise use a unique checkout owner. A secondary repo is hidden
 * from the bots list and must not count as a bot of its own. */
export async function workerHomes(tx: Tx, machine: string, workers: { thread: string; project: string; order?: string }[]) {
  const homes = new Map<string, ProjectRef | null>();
  if (!workers.length) return homes;
  const rows = await tx<{ thread: string; m: string; p: string; unique_home: boolean }[]>`
    with workers as materialized (
      select distinct thread, project, case when w."order" ~ '^W[0-9]{1,15}$' then substring(w."order" from 2)::bigint end as n
      from jsonb_to_recordset(${JSON.stringify(workers)}::text::jsonb) as w(thread text, project text, "order" text)
    ), candidates as (
      select b.project_id as checkout, b.machine_id as m, b.project_id as p from projects b
        where b.project_id in (select project from workers)
          and not exists (select 1 from repos r where r.checkout_machine_id = b.machine_id and r.checkout_project_id = b.project_id
            and (r.machine_id, r.project_id) <> (b.machine_id, b.project_id))
      union
      select r.checkout_project_id, b.machine_id, b.project_id from repos r
        join projects b on b.machine_id = r.machine_id and b.project_id = r.project_id
        where r.checkout_project_id in (select project from workers)
      union
      select c.node_project_id, b.machine_id, b.project_id from project_checkouts c
        join projects b on b.machine_id = c.bot_machine_id and b.project_id = c.bot_project_id
        where c.run_machine_id = ${machine} and c.node_project_id in (select project from workers)
    )
    select w.thread, coalesce(o.machine_id, min(c.m)) as m, coalesce(o.project_id, min(c.p)) as p,
      o.n is not null or count(c.m) = 1 as unique_home
    from workers w left join workstreams o on o.n = w.n left join candidates c on c.checkout = w.project
    group by w.thread, o.n, o.machine_id, o.project_id having o.n is not null or count(c.m) > 0`;
  for (const r of rows) homes.set(r.thread, r.unique_home ? { machineId: r.m, projectId: r.p } : null);
  return homes;
}

/** Resolve the bot before looking up wakes or assigning project hours. */
export async function whoAll(tx: Tx, machine: string, threads: string[], defaults?: Map<string, Ids>): Promise<Map<string, Who>> {
  const found = await sessions(tx, machine, threads);
  // Starting another lead replaces leads.thread_id. The old hosted session still
  // names its bot. Use the same unique project home as the Usage token fold.
  const prior = [...(defaults ?? [])].filter(([thread, ids]) =>
    ids.role === "lead" && !found.get(thread)?.lead && !found.get(thread)?.task);
  if (prior.length) {
    const homes = await tx<{ project_id: string; home: string }[]>`
      select project_id, min(machine_id) as home from projects
      where project_id = any(${tx.array(prior.map(([, ids]) => ids.projectId), "text")})
      group by project_id having count(*) = 1`;
    const byProject = new Map(homes.map((r) => [r.project_id, r.home]));
    for (const [thread, { projectId }] of prior) {
      const session = found.get(thread);
      if (session && projectId) session.lead = { projectId, machineId: byProject.get(projectId) ?? machine };
    }
  }
  const result = new Map(threads.map((t) => [t, whoIs(machine, t, found.get(t) ?? {})]));
  const workers = [...(defaults ?? [])].flatMap(([thread, ids]) =>
    ids.projectId && ids.role && ids.role !== "lead" && !result.get(thread)?.ids.role ? [{ thread, project: ids.projectId, order: ids.workstreamId }] : []);
  const homes = await workerHomes(tx, machine, workers);
  for (const { thread } of workers) {
    const home = homes.get(thread);
    const worker = result.get(thread);
    if (home && worker) {
      worker.ids.projectId = home.projectId;
      worker.projectHome = home.machineId;
    }
  }
  return result;
}

/** A session as a task's thread when a task ran in it, else as a lead, else as its thread's project. */
function whoIs(machine: string, thread: string, { task, lead, project: threadProject, model }: Session): Who {
  if (task) {
    const data = task.data as { kind?: unknown; qa?: unknown; profile?: unknown };
    const role = data.kind === "read" ? "reader" : data.kind === "review" ? (data.qa === true ? "qa" : "reviewer") : "implementer";
    return {
      projectHome: task.machineId,
      ids: { machineId: machine, projectId: task.projectId, workstreamId: task.workstreamId, taskId: `T${task.n}`, threadId: thread, role, profile: profileOf(data) },
      ...(model ? { model } : {}),
    };
  }
  const project = lead?.projectId ?? threadProject;
  return {
    ids: {
      machineId: machine,
      ...(project === undefined ? {} : { projectId: project }),
      threadId: thread,
      ...(lead ? { role: "lead" } : {}),
      ...(lead?.profile ? { profile: lead.profile } : {}),
    },
    ...(lead ? { projectHome: lead.machineId } : {}),
    ...(model ? { model } : {}),
  };
}

/** A lead's run, and when its first span in a batch started (on the service's clock). */
type LeadRun = { home: string; thread: string; run: string; startMs: number };
const runKey = (thread: string, run: string) => `${thread}\u0000${run}`;

/**
 * The orders each lead run served: the newest wake of that lead at or before the run's start, kept once found. Every
 * run of a batch in one statement, and the ones seen for the first time kept in one more.
 */
async function leadRunOrders(tx: Tx, machine: string, runs: LeadRun[]): Promise<Map<string, string[]>> {
  const served = new Map<string, string[]>();
  if (runs.length === 0) return served;
  const found = await tx<{ t: string; r: string; s: string; known: string[] | null; wake: string | null }[]>`
    select u.t, u.r, u.s,
      (select array_agg(k.workstream_id) from time_lead_runs k where k.machine_id = ${machine} and k.thread_id = u.t and k.run_id = u.r) as known,
      (select w.workstreams from time_wakes w where w.machine_id = u.home and w.thread_id = u.t
        and w.at_ms <= u.s + 2000 and w.at_ms >= u.s - ${WAKE_SLACK_MS} order by w.at_ms desc limit 1) as wake
    from jsonb_to_recordset(${JSON.stringify(runs.map((r) => ({ home: r.home, t: r.thread, r: r.run, s: r.startMs })))}::text::jsonb) as u(home text, t text, r text, s bigint)`;
  const keep: { t: string; r: string; w: string; n: number; at: number }[] = [];
  for (const f of found) {
    if (f.known && f.known.length > 0) {
      served.set(runKey(f.t, f.r), f.known.filter((w) => w !== ""));
      continue;
    }
    let ws: string[] = [];
    try {
      ws = f.wake ? (JSON.parse(f.wake) as string[]) : [];
    } catch {
      ws = [];
    }
    const at = Number(f.s);
    for (const [w, n] of ws.length === 0 ? ([["", 0]] as const) : ws.map((w) => [w, ws.length] as const)) keep.push({ t: f.t, r: f.r, w, n, at });
    served.set(runKey(f.t, f.r), ws);
  }
  if (keep.length > 0) {
    await tx`insert into time_lead_runs (machine_id, thread_id, run_id, workstream_id, n, at_ms)
      select ${machine}, v.t, v.r, v.w, v.n, v.at from jsonb_to_recordset(${JSON.stringify(keep)}::text::jsonb) as v(t text, r text, w text, n bigint, at bigint)
      on conflict do nothing`;
  }
  return served;
}

/**
 * `v` with every NUL taken out of its strings, at any depth. SQLite stored them; Postgres refuses one in text and
 * jsonb, which would fail the whole batch on every resend and leave the machine's outbox stuck.
 */
export function noNul(v: unknown): unknown {
  if (typeof v === "string") return v.includes("\u0000") ? v.replaceAll("\u0000", "") : v;
  if (Array.isArray(v)) return v.map(noNul);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [noNul(k) as string, noNul(x)]));
  return v;
}

const STATUSES: readonly SpanStatus[] = ["ok", "failed", "cancelled", "incomplete"];

/**
 * A span as the node sent it, checked as the contracts would decode it; undefined for one that doesn't. An optional
 * field of the wrong type is left out rather than failing the batch.
 */
export function decodeWire(raw: unknown): SpanWire | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const w = noNul(raw) as Record<string, unknown>;
  const kind = typeof w.kind === "string" ? parseKind(w.kind) : undefined;
  const int = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
  if (typeof w.key !== "string" || !w.key || kind === undefined || typeof w.sessionId !== "string" || !int(w.startMs) || !int(w.endMs)) return undefined;
  const text = (k: string) => (typeof w[k] === "string" ? { [k]: w[k] as string } : {});
  const whole = (k: string) => (int(w[k]) ? { [k]: w[k] as number } : {});
  return {
    key: w.key,
    kind,
    sessionId: w.sessionId,
    ...text("runId"),
    ...text("parent"),
    startMs: w.startMs,
    endMs: w.endMs,
    ...whole("exclMs"),
    ...text("label"),
    ...(typeof w.exitCode === "number" && Number.isSafeInteger(w.exitCode) ? { exitCode: w.exitCode } : {}),
    ...whole("outBytes"),
    status: STATUSES.includes(w.status as SpanStatus) ? (w.status as SpanStatus) : "ok",
    ...(w.extra && typeof w.extra === "object" && !Array.isArray(w.extra) ? { extra: w.extra as SpanExtra } : {}),
  };
}

/**
 * Says in the log, once a team a UTC day (time_settings `capped_day`), that a batch of its spans was kept as one gap at
 * TEAM_SPANS_MAX: the line names the team's id for per-team log filtering, and a team at the bound all day logs one
 * line, not one a batch.
 */
async function logCapped(tx: Tx, count: number, now: number): Promise<void> {
  const day = Math.floor(now / DAY);
  const [row] = await tx<{ team_id: string }[]>`
    insert into time_settings (key, value) values ('capped_day', ${day})
    on conflict (team_id, key) do update set value = excluded.value where time_settings.value < excluded.value
    returning team_id`;
  if (row) console.warn(`time: team ${row.team_id} reached its ${TEAM_SPANS_MAX} spans, so a batch of ${count} spans was kept as one gap and their detail is lost; said once a day`);
}

/**
 * Stores a frame only when it continues the node's stored cursor, so the cursor (and the node's delete on ack) never
 * passes rows that are not stored. A frame after a gap is refused with a rewind to the cursor.
 */
export async function ingestFrame(tx: Tx, machine: string, offsetMs: number, frame: SpansFrame, now: number): Promise<SpansAck> {
  const source = `node:${machine}`;
  await lockWriter(tx);
  let at = Math.max(await lockCursor(tx, source), 0);
  // A frame from row 1 below the cursor is an outbox that started over: follow it.
  if (frame.fromRid === 1 && frame.toRid < at) {
    await tx`update time_cursors set value = 0 where source = ${source}`;
    at = 0;
  }
  if (frame.fromRid > at + 1) return { upto: at, rewind: true };
  const spans = (Array.isArray(frame.spans) ? frame.spans : []).flatMap((s) => decodeWire(s) ?? []);
  // A frame that ends at or below the cursor is a resend, or an outbox started over that ends just there: stored
  // again, which counts nothing twice; at the bound, what it held is already its gap.
  if (frame.toRid <= at) {
    if ((await spanCount(tx)) + spans.length <= TEAM_SPANS_MAX) await ingestNode(tx, machine, offsetMs, spans);
  } else await ingestBatch(tx, machine, offsetMs, spans, now, `${source}/${frame.fromRid}-${frame.toRid}`);
  const upto = Math.max(at, frame.toRid);
  await setCursor(tx, source, upto);
  return { upto, rewind: false };
}

/** A new frame or a hosted turn, under the team's writer lock. Either way the same limit and upkeep apply. */
export async function ingestBatch(tx: Tx, machine: string, offsetMs: number, spans: SpanWire[], now: number, key: string, defaults?: Map<string, Ids>): Promise<void> {
  if ((await spanCount(tx)) + spans.length > TEAM_SPANS_MAX) {
    const span: [number, number] = spans.length === 0 ? [now, now] : [Math.min(...spans.map((s) => s.startMs)) + offsetMs, Math.max(...spans.map((s) => s.endMs)) + offsetMs];
    await write(tx, gap(key, span, spans.length, `the workspace keeps at most ${TEAM_SPANS_MAX} spans`, { machineId: machine }));
    await logCapped(tx, spans.length, now);
  } else await ingestNode(tx, machine, offsetMs, spans, defaults);
  await ensureUpkeep(tx);
}

/**
 * A batch of a machine's spans, in the same few statements whatever its size: who its sessions are in one, its lead
 * runs' orders in one or two, its spans (`writeClosed`), then their parents in one.
 */
export async function ingestNode(tx: Tx, machine: string, offsetMs: number, spans: SpanWire[], defaults?: Map<string, Ids>): Promise<void> {
  const parents: [string, string][] = [];
  const src = `n:${machine}`;
  // Envelopes first, so children find their parent in the same pass.
  const order = [...spans].sort((a, b) => Number(a.parent !== undefined) - Number(b.parent !== undefined) || a.startMs - b.startMs);
  const whos = await whoAll(tx, machine, [...new Set(order.map((w) => w.sessionId))], defaults);
  // Each lead run at its first span's start, as the first of its spans would have kept it.
  const runs = new Map<string, LeadRun>();
  for (const w of order) {
    // A wake belongs to the bot's home, even when the thread runs on this other machine.
    const who = whos.get(w.sessionId);
    if (who?.ids.role !== "lead" || !who.projectHome || w.runId === undefined) continue;
    const home = who.projectHome;
    const k = runKey(w.sessionId, w.runId);
    if (!runs.has(k)) runs.set(k, { home, thread: w.sessionId, run: w.runId, startMs: w.startMs + offsetMs });
  }
  const served = await leadRunOrders(tx, machine, [...runs.values()]);
  const batch: Closed[] = [];
  for (const w of order) {
    const session = w.sessionId;
    const found = whos.get(session) as Who;
    const ids: Ids = { ...defaults?.get(session), ...found.ids, ...(w.runId === undefined ? {} : { runId: w.runId }) };
    if (w.runId === undefined) delete ids.runId;
    const start = w.startMs + offsetMs;
    const end = w.endMs + offsetMs;
    let extra = w.extra;
    // SpanBuilder cuts extra.model to 120 UTF-16 units; restore the full name the session already holds.
    if (found.model && typeof extra?.model === "string" && extra.model.length >= 119 && found.model.length > extra.model.length && found.model.startsWith(extra.model)) {
      extra = { ...extra, model: found.model };
    }
    if (Math.abs(offsetMs) > 100) extra = { ...(extra ?? {}), nodeStartMs: w.startMs };
    const orders = ids.runId !== undefined ? (served.get(runKey(session, ids.runId)) ?? []) : [];
    batch.push({
      projectHome: found.projectHome,
      span: {
        src,
        srcKey: w.key,
        kind: w.kind,
        startMs: start,
        endMs: Math.max(end, start),
        ...(w.exclMs === undefined ? {} : { exclMs: w.exclMs }),
        ids,
        lane: threadLane(machine, session),
        ...(w.label === undefined ? {} : { label: w.label }),
        ...(w.exitCode === undefined ? {} : { exitCode: w.exitCode }),
        ...(w.outBytes === undefined ? {} : { outBytes: w.outBytes }),
        status: w.status,
        ...(extra === undefined ? {} : { extra }),
      },
      shares: orders.map((id) => ({ scope: "order", id, of: orders.length })),
    });
    if (w.parent !== undefined) parents.push([w.key, w.parent]);
  }
  await writeClosed(tx, batch);
  await linkParents(tx, src, parents);
  if (order.some((s) => s.kind === "run")) await scheduleUsageBackfill(tx, RUN_BACKFILL_KIND);
}

/**
 * A machine's `spans` frame, on the instance that holds its link: stored in one transaction as the team, then acked
 * down the same link. A batch that fails to store is answered with a rewind to what is stored.
 */
export async function nodeSpans(service: Service, team: string, machine: string, frame: SpansFrame): Promise<SpansAck> {
  const off = offset(service, team, machine);
  let ack: SpansAck;
  try {
    ack = await service.db.transaction(team, (tx) => ingestFrame(tx, machine, off, frame, service.clock.now()));
  } catch (error) {
    console.error(`time: node spans of a machine not stored: ${error instanceof Error ? error.message : String(error)}`);
    const upto = await service.db.transaction(team, (tx) => spansAfter(tx, machine)).catch(() => 0);
    ack = { upto, rewind: true };
  }
  const send: Downlink = downlink(service).send ?? ((t, m, frame) => links(service).send(t, m, frame));
  await send(team, machine, { t: "spans_ack", upto: ack.upto, ...(ack.rewind ? { rewind: true } : {}) }).catch((error: unknown) => {
    // The link went: the node sends the batch again when it is back, and the rows already stored count nothing twice.
    console.warn(`time: spans_ack not sent: ${error instanceof Error ? error.message : String(error)}`);
  });
  return ack;
}
