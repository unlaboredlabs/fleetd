// What `time_spans`, `time_breakdown` and `time_insights` answer, read from any
// connection to hub.sqlite: tools.ts runs them on the read worker (store/read-worker.ts), off the event loop, as Rust
// ran them on its read-only connection. A fleet breakdown reads 200k spans and takes seconds; on the main connection
// every other call waited behind it. Reads are bounded: at most MAX_ROWS spans per period are loaded, and a read that
// hits the bound says so in coverage. A breakdown or insights of the fleet, a machine, a project or its lead reads the
// hourly digests instead (hours.ts), which give the same answer from a few thousand digests and the spans around them,
// unbounded. Nothing here may need the hub itself, only the database and the job's fields.
import type { Database } from "bun:sqlite";
import type {
  AgentRole,
  CategoryTotal,
  Coverage,
  CriticalPath,
  Gap,
  Insight,
  RepeatStat,
  Role,
  TimeScope,
  ToolMap,
} from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { allows } from "../auth/index.ts";
import { requireRole } from "../api/grants.ts";
import type { Caller } from "../api/registry.ts";
import { isoMs } from "../store/time.ts";
import type { Digest } from "./digest.ts";
import { ANY_ROLE, built, digestRead, type Merged, type Selection } from "./hours.ts";
import { categoryOf, kindCode, kindOf } from "./kinds.ts";
import { isDetail, type Row, type RuleInput } from "./model.ts";
import { criticalPath, decodeStored, forOutput } from "./path.ts";
import { compare as compareRules, FULL_SUITE_MIN_RUNS, insights as findInsights, MAX_INSIGHTS, REPEAT_MIN_RUNS, ruleSpans, SLOW_TOP } from "./rules.ts";
import {
  type Add,
  byProfile,
  ciChecks,
  ciOf,
  type CiSegments,
  filterOf,
  humanWait,
  itemId,
  LIVE_CI_MS,
  type Loaded,
  MAX_ROWS,
  narrow,
  PATH_ROWS,
  period,
  profilesOut,
  repeated,
  rollupScope,
  RUNNING_PATHS,
  topCommands,
  toSpan,
  totalsFold,
  unionMs,
  wholeDays,
} from "./stats.ts";
import { DAY, labelIdsOf, type Meta, read, readCommandLabels, readMeta, retentionDays, rollupTotals, storedBytes } from "./store.ts";

export { type CiSegments, ciOf, LIVE_CI_MS, MAX_ROWS } from "./stats.ts";

/** Every span of a read by label or kind: those come to a few thousand. */
const ALL = 10_000_000;

const numberOf = (id: string) => (/^[A-Z][0-9]+$/.test(id) ? Number(id.slice(1)) : -1);

const allowsEverywhere = (caller: Caller, role: Role) => caller.grants.some((g) => g.machines === "*" && allows({ ...caller, grants: [g] }, role));

/** The machine a scope needs a read grant on; undefined for the fleet. */
function scopeMachine(c: Database, scope: TimeScope): string | undefined {
  switch (scope.kind) {
    case "fleet":
      return undefined;
    case "machine":
    case "thread":
      return scope.machineId;
    case "project":
    case "lead":
      return scope.projectRef.machineId;
    case "order":
      return c.query<{ machine_id: string }, [number]>("SELECT machine_id FROM workstreams WHERE n = ?1").get(numberOf(scope.workstreamId))?.machine_id;
    case "task":
      return c.query<{ machine_id: string }, [number]>("SELECT machine_id FROM tasks WHERE n = ?1").get(numberOf(scope.taskId))?.machine_id;
  }
  return undefined;
}

function check(c: Database, caller: Caller, scope: TimeScope): void {
  const m = scopeMachine(c, scope);
  if (m !== undefined) return requireRole(caller, "read", m);
  if (scope.kind !== "fleet") throw new ToolError("not_found", "No such work or task.");
  if (!allowsEverywhere(caller, "read")) {
    throw new ToolError("forbidden", "The fleet scope needs read on every machine.", "Ask for a machine, project or order scope instead.");
  }
}

/** An order's start (intake submit, else `workstream.created`) and end (`workstream.done`, else none). */
export function orderBounds(c: Database, w: string): [number, number | undefined] | undefined {
  const row = c.query<{ start_ms: number; end_ms: number | null }, [string]>("SELECT start_ms, end_ms FROM time_orders WHERE workstream_id = ?1").get(w);
  const intake = c
    // The kind as a literal, so the intake index answers it; else the read walks every span of the order.
    .query<{ s: number | null }, [string]>(`SELECT MIN(start_ms) AS s FROM time_spans WHERE workstream_id = ?1 AND kind = ${kindCode("intake.route")}`)
    .get(w)?.s;
  if (!row) return undefined;
  return [intake == null ? row.start_ms : Math.min(intake, row.start_ms), row.end_ms ?? undefined];
}

/** Which lane each lane waits on: a task on the lead that spawned it, a change on its writer, a review on its change. */
function waitsOn(c: Database, rows: Row[]): Map<string, string[]> {
  const leadLanes = [...new Set(rows.filter((r) => r.lane.startsWith("thread:") && r.taskId === undefined && r.workstreamId === undefined).map((r) => r.lane))].sort();
  const taskLanes = new Map<string, string>();
  for (const r of rows) if (r.taskId !== undefined && r.lane.startsWith("thread:")) taskLanes.set(r.taskId, r.lane);
  const out = new Map<string, string[]>();
  for (const r of rows) {
    if (out.has(r.lane)) continue;
    const on: string[] = [];
    if (r.taskId !== undefined) {
      const review = c
        .query<{ repo: string; pr_number: number }, [string]>(
          `SELECT ch.repo, ch.pr_number FROM review_tasks rt
           JOIN changes ch ON 'X' || ch.n = rt.change_id WHERE rt.task_id = ?1`,
        )
        .get(r.taskId);
      if (review) on.push(`change:${review.repo}#${review.pr_number}`);
      else on.push(...leadLanes);
    }
    if (r.lane.startsWith("change:") && r.taskId !== undefined) {
      const l = taskLanes.get(r.taskId);
      if (l !== undefined) on.push(l);
    }
    out.set(r.lane, on);
  }
  return out;
}

/** The order's critical path from its start to `end` (its done time, or now). */
export function orderPath(c: Database, w: string, end: number): CriticalPath | undefined {
  const bounds = orderBounds(c, w);
  if (!bounds) return undefined;
  const [start, done] = bounds;
  const stop = Math.max(done ?? end, start);
  const rows = read(c, { sinceMs: start, untilMs: stop, workstreamId: w }, PATH_ROWS);
  return criticalPath({ startMs: start, endMs: stop, rows, waitsOn: waitsOn(c, rows) });
}

/** Lead rows of an order count once over the orders their wake served. */
function weightsOf(c: Database, rows: Row[], metas: Meta[], order: string | undefined): number[] {
  if (order === undefined) return rows.map(() => 1);
  const cache = new Map<string, number>();
  return rows.map((r, i) => {
    const m = metas[i] as Meta;
    if (r.workstreamId === order || m.role !== "lead") return 1;
    const key = `${r.machineId ?? ""}\u0000${r.threadId ?? ""}\u0000${m.runId ?? ""}`;
    let w = cache.get(key);
    if (w === undefined) {
      const n = c
        .query<{ n: number }, [string, string, string]>("SELECT n FROM time_lead_runs WHERE machine_id = ?1 AND thread_id = ?2 AND run_id = ?3 LIMIT 1")
        .get(r.machineId ?? "", r.threadId ?? "", m.runId ?? "")?.n;
      w = 1 / Math.max(n ?? 1, 1);
      cache.set(key, w);
    }
    return w;
  });
}

function load(c: Database, scope: TimeScope, since: number, until: number, role?: string): Loaded {
  const f = filterOf(scope, since, until);
  if (role !== undefined) f.role = role;
  // Spans that start a day before the period at most: keeps the read on the start index.
  f.startFrom = since - DAY;
  f.newest = true;
  const got = readMeta(c, f, MAX_ROWS + 1);
  const truncated = got.length > MAX_ROWS;
  const kept = got.slice(0, MAX_ROWS);
  const rows = kept.map(([r]) => r);
  const metas = kept.map(([, m]) => m);
  return { rows, metas, weights: weightsOf(c, rows, metas, scope.kind === "order" ? scope.workstreamId : undefined), truncated };
}

/**
 * Agent time per category and kind. Whole UTC days inside the period come from the daily roll-ups; `rest` adds the
 * partial days at its edges, and scopes without a roll-up (a thread, a role filter). Every span counts in the day it
 * started.
 */
function totals(c: Database, scope: TimeScope, whole: [number, number] | undefined, rest: (add: Add) => void): { agent: number; cats: CategoryTotal[] } {
  const { add, out } = totalsFold();
  const sc = rollupScope(scope);
  if (sc && whole) {
    for (const [cat, kind, ms, n] of rollupTotals(c, sc[0], sc[1], whole[0] / DAY, whole[1] / DAY)) if (!isDetail(kind)) add(cat, kind, ms, n);
  }
  rest(add);
  return out();
}

/** Orders whose span overlaps the period, with their bounds clipped to it: (order, start, end, done). */
function ordersIn(c: Database, scope: TimeScope, since: number, until: number): [string, number, number, boolean][] {
  let clause = "1";
  const args: string[] = [];
  if (scope.kind === "machine") {
    clause = "machine_id = ?3";
    args.push(scope.machineId);
  } else if (scope.kind === "project" || scope.kind === "lead") {
    clause = "machine_id = ?3 AND project_id = ?4";
    args.push(scope.projectRef.machineId, scope.projectRef.projectId);
  } else if (scope.kind === "order") {
    clause = "workstream_id = ?3";
    args.push(scope.workstreamId);
  } else if (scope.kind !== "fleet") return [];
  const rows = c
    .query<{ workstream_id: string; start_ms: number; end_ms: number | null }, (string | number)[]>(
      `SELECT workstream_id, start_ms, end_ms FROM time_orders
       WHERE start_ms < ?2 AND COALESCE(end_ms, ?2) > ?1 AND ${clause} ORDER BY start_ms DESC LIMIT 5000`,
    )
    .all(since, until, ...args);
  if (rows.length === 0) return [];
  // Batch the intake.route MIN(start_ms) lookup across all orders instead of 2 queries per order.
  const intakeByOrder = new Map<string, number>();
  const intakeKind = kindCode("intake.route");
  for (let i = 0; i < rows.length; i += 500) {
    const chunk = rows.slice(i, i + 500).map((r) => r.workstream_id);
    const placeholders = chunk.map(() => "?").join(", ");
    const intakes = c
      .query<{ workstream_id: string; s: number | null }, string[]>(
        `SELECT workstream_id, MIN(start_ms) AS s FROM time_spans
         WHERE workstream_id IN (${placeholders}) AND kind = ${intakeKind}
         GROUP BY workstream_id`,
      )
      .all(...chunk);
    for (const r of intakes) if (r.s !== null) intakeByOrder.set(r.workstream_id, r.s);
  }
  return rows.map((row) => {
    const intake = intakeByOrder.get(row.workstream_id);
    const s = intake === undefined ? row.start_ms : Math.min(intake, row.start_ms);
    const e = row.end_ms ?? undefined;
    return [row.workstream_id, s, e ?? until, e !== undefined];
  });
}

function wall(c: Database, scope: TimeScope, l: Loaded, since: number, until: number, preloadedOrders?: [string, number, number, boolean][]): number {
  if (scope.kind === "task" || scope.kind === "thread") {
    const s = Math.max(l.rows.length ? Math.min(...l.rows.map((r) => r.startMs)) : since, since);
    const e = Math.min(l.rows.length ? Math.max(...l.rows.map((r) => r.endMs)) : since, until);
    return Math.max(e - s, 0);
  }
  return unionMs(
    (preloadedOrders ?? ordersIn(c, scope, since, until))
      .map(([, s, e]): [number, number] => [Math.max(s, since), Math.min(e, until)])
      .filter(([s, e]) => e > s),
  );
}

/** Paths of running orders, kept until a span is written or a minute passes. */
export class PathCache {
  private readonly map = new Map<string, [head: number, minute: number, path: CriticalPath]>();

  getOr(c: Database, w: string, now: number): CriticalPath | undefined {
    const head = c.query<{ h: number }, []>("SELECT COALESCE(MAX(id), 0) AS h FROM time_spans").get()?.h ?? 0;
    const minute = Math.floor(now / 60_000);
    const hit = this.map.get(w);
    if (hit && hit[0] === head && hit[1] === minute) return hit[2];
    const path = orderPath(c, w, now);
    if (path) {
      if (this.map.size > 200) this.map.clear();
      this.map.set(w, [head, minute, path]);
    }
    return path;
  }
}

const caches = new WeakMap<Database, PathCache>();
const pathCache = (c: Database) => {
  let cache = caches.get(c);
  if (!cache) {
    cache = new PathCache();
    caches.set(c, cache);
  }
  return cache;
};

/** How long a breakdown's `storedBytes` may be reused. */
const STORED_FOR_MS = 60_000;
const stored = new WeakMap<Database, [at: number, bytes: number]>();

/**
 * The bytes the time tables take on disk: as the hub last measured them (upkeep.ts; measuring takes a few hundred ms),
 * else measured at most STORED_FOR_MS ago on this connection.
 */
function storedBytesOf(c: Database, now: number): number {
  const kept = c.query<{ value: number }, []>("SELECT value FROM time_settings WHERE key = 'stored_bytes'").get()?.value;
  if (kept !== undefined) return kept;
  const hit = stored.get(c);
  if (hit && now - hit[0] >= 0 && now - hit[0] < STORED_FOR_MS) return hit[1];
  const bytes = storedBytes(c);
  stored.set(c, [now, bytes]);
  return bytes;
}

/** Critical paths of the orders in the period: stored for finished orders, computed for running ones. */
function paths(
  c: Database,
  scope: TimeScope,
  since: number,
  until: number,
  now: number,
  cache: PathCache,
  preloadedOrders?: [string, number, number, boolean][],
): [string, CriticalPath][] {
  const out: [string, CriticalPath][] = [];
  const list = (preloadedOrders ?? ordersIn(c, scope, since, until)).slice(0, 500);
  const doneIds = list.filter(([, , , done]) => done).map(([w]) => w);
  const storedByOrder = new Map<string, string>();
  if (doneIds.length > 0) {
    const placeholders = doneIds.map(() => "?").join(", ");
    for (const r of c
      .query<{ workstream_id: string; data: string }, string[]>(`SELECT workstream_id, data FROM time_paths WHERE workstream_id IN (${placeholders})`)
      .all(...doneIds)) {
      storedByOrder.set(r.workstream_id, r.data);
    }
  }
  let running = 0;
  for (const [w, , , done] of list) {
    const stored = done ? storedByOrder.get(w) : undefined;
    let path = stored === undefined ? undefined : decodeStored(stored);
    if (!path) {
      if (running >= RUNNING_PATHS) continue;
      running += 1;
      path = cache.getOr(c, w, now);
    }
    if (path) out.push([w, path]);
  }
  return out;
}

/**
 * `paths`, as only their `change.ci` segments: a done order's from its stored path, a running one's as the hub last
 * worked them out (within LIVE_CI_MS, as PathCache keeps a path a minute), else as `paths` finds them.
 */
function ciPaths(
  c: Database,
  scope: TimeScope,
  since: number,
  until: number,
  now: number,
  cache: PathCache,
  preloadedOrders?: [string, number, number, boolean][],
): [string, CiSegments][] {
  const out: [string, CiSegments][] = [];
  const list = (preloadedOrders ?? ordersIn(c, scope, since, until)).slice(0, 500);
  if (list.length === 0) return out;
  const allIds = list.map(([w]) => w);
  const placeholders = allIds.map(() => "?").join(", ");
  const keptByOrder = new Map<string, { done: number; computed_ms: number; ci: string }>();
  for (const r of c
    .query<{ workstream_id: string; done: number; computed_ms: number; ci: string }, string[]>(
      `SELECT workstream_id, done, computed_ms, ci FROM time_order_ci WHERE workstream_id IN (${placeholders})`,
    )
    .all(...allIds)) {
    keptByOrder.set(r.workstream_id, r);
  }
  const doneIds = list.filter(([, , , done]) => done).map(([w]) => w);
  const pathMetaByOrder = new Map<string, number>();
  if (doneIds.length > 0) {
    const donePlaceholders = doneIds.map(() => "?").join(", ");
    for (const r of c
      .query<{ workstream_id: string; computed_ms: number }, string[]>(
        `SELECT workstream_id, computed_ms FROM time_paths WHERE workstream_id IN (${donePlaceholders})`,
      )
      .all(...doneIds)) {
      pathMetaByOrder.set(r.workstream_id, r.computed_ms);
    }
  }
  const needPathData: string[] = [];
  for (const [w, , , done] of list) {
    if (!done) continue;
    const at = pathMetaByOrder.get(w);
    const kept = keptByOrder.get(w);
    if (at !== undefined && !(kept?.done === 1 && kept.computed_ms === at)) needPathData.push(w);
  }
  const pathDataByOrder = new Map<string, string>();
  if (needPathData.length > 0) {
    const ph = needPathData.map(() => "?").join(", ");
    for (const r of c
      .query<{ workstream_id: string; data: string }, string[]>(`SELECT workstream_id, data FROM time_paths WHERE workstream_id IN (${ph})`)
      .all(...needPathData)) {
      pathDataByOrder.set(r.workstream_id, r.data);
    }
  }
  let running = 0;
  for (const [w, , , done] of list) {
    const kept = keptByOrder.get(w);
    if (done) {
      const at = pathMetaByOrder.get(w);
      if (at !== undefined && kept?.done === 1 && kept.computed_ms === at) {
        out.push([w, JSON.parse(kept.ci) as CiSegments]);
        continue;
      }
      const stored = pathDataByOrder.get(w);
      const path = stored === undefined ? undefined : decodeStored(stored);
      if (path) {
        out.push([w, ciOf(path)]);
        continue;
      }
    }
    if (running >= RUNNING_PATHS) continue;
    running += 1;
    if (!done && kept?.done === 0 && now - kept.computed_ms >= 0 && now - kept.computed_ms < LIVE_CI_MS) {
      out.push([w, JSON.parse(kept.ci) as CiSegments]);
      continue;
    }
    const path = cache.getOr(c, w, now);
    if (path) out.push([w, ciOf(path)]);
  }
  return out;
}

function coverage(c: Database, scope: TimeScope, l: Loaded, path: CriticalPath | undefined, since: number, now: number): Coverage {
  const gaps: Gap[] = [];
  l.rows.forEach((r, i) => {
    if (r.kind !== "gap" || gaps.length >= 50) return;
    const m = l.metas[i] as Meta;
    gaps.push({
      why: m.srcKey.startsWith("node/") || r.lane.startsWith("thread:") ? "node_dropped" : "hub_dropped",
      ...(r.lane ? { lane: r.lane } : {}),
      ...(r.machineId === undefined ? {} : { machineId: r.machineId }),
      fromMs: r.startMs,
      toMs: r.endMs,
      ...(r.extra.count === undefined ? {} : { count: r.extra.count }),
    });
  });
  // Sessions of the scope's tasks that started but sent no node spans: an older node, or a node restart mid-run.
  let tasks: { machine_id: string; thread_id: string }[] = [];
  if (scope.kind === "order") {
    tasks = c
      .query<{ machine_id: string; thread_id: string }, [string]>(
        "SELECT machine_id, thread_id FROM tasks WHERE workstream_id = ?1 AND thread_id IS NOT NULL LIMIT 200",
      )
      .all(scope.workstreamId);
  } else if (scope.kind === "task") {
    tasks = c
      .query<{ machine_id: string; thread_id: string }, [number]>("SELECT machine_id, thread_id FROM tasks WHERE n = ?1 AND thread_id IS NOT NULL")
      .all(numberOf(scope.taskId));
  }
  for (const t of tasks) {
    const has = c
      .query<{ one: number }, [string, string]>("SELECT 1 AS one FROM time_spans WHERE machine_id = ?1 AND thread_id = ?2 AND src LIKE 'n:%' LIMIT 1")
      .get(t.machine_id, t.thread_id);
    if (!has && gaps.length < 50) {
      gaps.push({ why: "no_node_spans", lane: `thread:${t.machine_id}/${t.thread_id}`, machineId: t.machine_id, fromMs: 0, toMs: 0 });
    }
  }
  if (path && path.nothingRunningMs > 0) {
    for (const s of path.segments.filter((s) => s.spanId === undefined)) {
      if (gaps.length >= 50) break;
      gaps.push({ why: "nothing_running", fromMs: s.startMs, toMs: s.endMs });
    }
  }
  const keptFrom = now - retentionDays(c) * DAY;
  const detailSince = since < keptFrom ? isoMs(keptFrom) : undefined;
  return {
    complete: gaps.length === 0 && !l.truncated && detailSince === undefined,
    gaps,
    ...(detailSince === undefined ? {} : { detailSince }),
    ...(l.truncated ? { capped: true } : {}),
  };
}

/** Whether the key may read `r`: on a machine it has a grant on. */
function mayRead(caller: Caller, r: Row): boolean {
  return r.machineId === undefined || allows(caller, "read", r.machineId);
}

function readable(j: Reading, l: Loaded): Loaded {
  if (allowsEverywhere(j.caller, "read")) return l;
  const keep = l.rows.map((r) => mayRead(j.caller, r));
  return {
    rows: l.rows.filter((_, i) => keep[i]),
    metas: l.metas.filter((_, i) => keep[i]),
    weights: l.weights.filter((_, i) => keep[i]),
    truncated: l.truncated,
  };
}

/** Lazy task-title lookup backed by SQLite PK `tasks.n`, avoiding bulk-loading thousands of titles when only top insights need them. */
class LazyTaskTitles extends Map<string, string> {
  private readonly loaded = new Map<string, string | undefined>();
  private readonly stmt;

  constructor(c: Database) {
    super();
    this.stmt = c.query<{ t: string | null }, [number]>("SELECT json_extract(data, '$.title') AS t FROM tasks WHERE n = ?1");
  }

  override get(id: string): string | undefined {
    if (this.loaded.has(id)) return this.loaded.get(id);
    const n = numberOf(id);
    const t = n > 0 ? (this.stmt.get(n)?.t ?? undefined) : undefined;
    const val = t || undefined;
    this.loaded.set(id, val);
    return val;
  }
}

/** The rules' input over the period's spans of `l`, with those spans' metas in the same order. */
function ruleInput(c: Database, l: Loaded, since: number, until: number): { input: RuleInput; metas: Meta[] } {
  const rows: Row[] = [];
  const metas: Meta[] = [];
  for (let i = 0; i < l.rows.length; i++) {
    const r = l.rows[i] as Row;
    if (r.startMs >= since && r.startMs < until) {
      rows.push(r);
      metas.push(l.metas[i] as Meta);
    }
  }
  return { input: { rows, taskTitles: new LazyTaskTitles(c) }, metas };
}

function periodBreakdown(j: Reading, scope: TimeScope, since: number, until: number, role?: string) {
  const c = j.c;
  const l = readable(j, load(c, scope, since, until, role));
  const whole = wholeDays(scope, role, since, until);
  const { agent, cats } = totals(c, scope, whole, (add) =>
    l.rows.forEach((r, i) => {
      if (r.startMs < since || r.startMs >= until || isDetail(r.kind)) return;
      if (whole && !l.metas[i]?.open && r.startMs >= whole[0] && r.startMs < whole[1]) return;
      add(categoryOf(r.kind), r.kind, r.exclMs * (l.weights[i] as number), 1);
    }),
  );
  const orders = scope.kind === "task" || scope.kind === "thread" ? undefined : ordersIn(c, scope, since, until);
  return { l, orders, wall: wall(c, scope, l, since, until, orders), agent, cats };
}

/** The digests and spans a breakdown of `scope` reads (hours.ts); none for an order, a task or a thread. */
function selectionOf(j: Reading, scope: TimeScope, role: string | undefined): Selection | undefined {
  const mayRead = (machineId: string | undefined) => machineId === undefined || allows(j.caller, "read", machineId);
  let s: Selection;
  let scopeKey: string;
  switch (scope.kind) {
    case "fleet":
      s = { role: ANY_ROLE, filter: {}, mayRead };
      scopeKey = "fleet";
      break;
    case "machine":
      s = { machineId: scope.machineId, role: ANY_ROLE, filter: { machineId: scope.machineId }, mayRead };
      scopeKey = `machine:${scope.machineId}`;
      break;
    case "project":
    case "lead": {
      const { machineId, projectId } = scope.projectRef;
      const ref: [string, string] = [machineId, projectId];
      s = scope.kind === "lead" ? { machineId, projectId, role: "lead", filter: { lead: ref }, mayRead } : { machineId, projectId, role: ANY_ROLE, filter: { project: ref }, mayRead };
      scopeKey = `${scope.kind}:${machineId}/${projectId}`;
      break;
    }
    default:
      return undefined;
  }
  if (role !== undefined) {
    s.filter.role = role;
    // A lead scope filtered to another role has no spans; no digest has that role.
    s.role = s.role === ANY_ROLE || s.role === role ? role : "\u0000";
  }
  s.cacheKey = `${callerKey(j.caller)}|${scopeKey}|${s.role}`;
  return s;
}

/** Label ids whose ms reach the `k`th largest: the top `k` labels, ties at the cut included. */
function topLabels(labels: Digest["labels"], k: number): number[] {
  // The k largest so far, ascending: a month holds 100k labels, too many to sort for twenty.
  const top: number[] = [];
  for (const [, ms] of labels.values()) {
    if (top.length === k && ms <= (top[0] as number)) continue;
    let i = 0;
    while (i < top.length && (top[i] as number) < ms) i++;
    top.splice(i, 0, ms);
    if (top.length > k) top.shift();
  }
  const cut = top.length === k ? (top[0] as number) : Number.NEGATIVE_INFINITY;
  const out: number[] = [];
  for (const [id, [, ms]] of labels) if (ms >= cut) out.push(id);
  return out;
}

function expectedLabelRows(labels: Digest["labels"], ids: number[]): number {
  let n = 0;
  for (let i = 0; i < ids.length; i++) {
    const v = labels.get(ids[i] as number);
    if (v) n += v[0];
  }
  return n;
}

/** The spans of these labels that a selection reads in the period: commands only. */
function labelRows(c: Database, sel: Selection, ids: number[], since: number, until: number, expectedRows = 0): Row[] {
  const projectScoped = sel.filter.project !== undefined || sel.filter.lead !== undefined;
  const preferStartIndex = expectedRows >= 500 || (projectScoped && expectedRows >= 100);
  const skipCache = expectedRows > 120_000;
  return readCommandLabels(c, sel.filter, sel.mayRead, ids, since, until, sel.cacheKey, preferStartIndex, skipCache);
}

/** Open spans starting inside whole UTC days are absent from `time_rollups`; read them through `time_spans_open`. */
function openWholeTotals(c: Database, sel: Selection, from: number, to: number, until: number, add: Add): void {
  const f = sel.filter;
  const rows = c
    .query<
      { kind: number; start_ms: number; excl_ms: number | null; machine_id: string | null; project_id: string | null; role: string | null },
      [number, number]
    >(
      `SELECT kind, start_ms, excl_ms, machine_id, project_id, role
       FROM time_spans INDEXED BY time_spans_open
       WHERE end_ms IS NULL AND start_ms >= ?1 AND start_ms < ?2`,
    )
    .all(from, to);
  for (const r of rows) {
    const kind = kindOf(r.kind);
    if (kind === undefined || isDetail(kind)) continue;
    const m = r.machine_id ?? undefined;
    const p = r.project_id ?? undefined;
    const role = r.role ?? undefined;
    if (!sel.mayRead(m, p)) continue;
    if (f.machineId !== undefined && m !== f.machineId) continue;
    if (f.project && (m !== f.project[0] || p !== f.project[1])) continue;
    if (f.lead && (m !== f.lead[0] || p !== f.lead[1] || role !== "lead")) continue;
    if (f.role !== undefined && role !== f.role) continue;
    const ms = r.excl_ms ?? Math.max(Math.max(until, r.start_ms) - r.start_ms, 0);
    add(categoryOf(kind), kind, ms, 1);
  }
}

/** A period's wall and agent time per category, from the digests. */
function digestTotals(j: Reading, scope: TimeScope, sel: Selection, role: string | undefined, since: number, until: number, totalsOnly = false) {
  const whole = wholeDays(scope, role, since, until);
  const addKinds = (m: Merged, add: Add) => {
    for (const [code, [ms, n]] of m.d.kinds) {
      const kind = kindOf(code);
      if (kind !== undefined && !isDetail(kind)) add(categoryOf(kind), kind, ms, n);
    }
  };
  let m: Merged;
  let restKinds: (add: Add) => void;
  if (totalsOnly) {
    if (whole) {
      // Whole UTC days come from time_rollups; read only the partial edge fragments from digests,
      // clipping live/open spans to the full compare period [since, until].
      const left = since < whole[0] ? digestRead(j.c, sel, since, whole[0], undefined, "totals", [since, until]) : undefined;
      const right = whole[1] < until ? digestRead(j.c, sel, whole[1], until, undefined, "totals", [since, until]) : undefined;
      m = left ?? right ?? { d: { kinds: new Map(), profiles: new Map(), labels: new Map(), seqs: new Map(), rows: [] }, seqs: new Map() };
      restKinds = (add) => {
        if (left) addKinds(left, add);
        if (right) addKinds(right, add);
        openWholeTotals(j.c, sel, whole[0], whole[1], until, add);
      };
    } else {
      m = digestRead(j.c, sel, since, until, undefined, "totals");
      restKinds = (add) => addKinds(m, add);
    }
  } else {
    m = digestRead(j.c, sel, since, until, whole);
    restKinds = (add) => {
      addKinds(m, add);
      if (whole) openWholeTotals(j.c, sel, whole[0], whole[1], until, add);
    };
  }
  const { agent, cats } = totals(j.c, scope, whole, restKinds);
  const orders = ordersIn(j.c, scope, since, until);
  return { m, orders, wall: wall(j.c, scope, NO_SPANS, since, until, orders), agent, cats };
}

const NO_SPANS: Loaded = { rows: [], metas: [], weights: [], truncated: false };

/** `repeated`, from the threads' folded commands. */
function repeatedOf(c: Database, m: Merged): RepeatStat[] {
  // Maintain only the top 10 runs instead of flattening and sorting thousands of threads.
  type Entry = { thread: string; r: { label: number; n: number; ms: number; task?: string; start: number; id: number } };
  const cmpEntry = (a: Entry, b: Entry) =>
    b.r.ms - a.r.ms || (a.thread < b.thread ? -1 : a.thread > b.thread ? 1 : 0) || a.r.start - b.r.start || a.r.id - b.r.id;
  const top: Entry[] = [];
  const consider = (thread: string, r: Entry["r"]) => {
    if (r.n < 3) return;
    if (top.length === 10 && r.ms < (top[9] as Entry).r.ms) return;
    const entry: Entry = { thread, r };
    if (top.length === 10 && cmpEntry(entry, top[9] as Entry) >= 0) return;
    let i = top.length;
    while (i > 0 && cmpEntry(entry, top[i - 1] as Entry) < 0) i--;
    top.splice(i, 0, entry);
    if (top.length > 10) top.pop();
  };
  for (const [thread, s] of m.seqs) {
    if (s.one) {
      if (s.first) consider(thread, s.first);
    } else {
      if (s.first) consider(thread, s.first);
      for (let i = 0; i < s.done.length; i++) consider(thread, s.done[i]!);
      if (s.last) consider(thread, s.last);
    }
  }
  const text = c.query<{ text: string }, [number]>("SELECT text FROM time_labels WHERE id = ?1");
  return top.map(({ thread, r }) => ({
    label: text.get(r.label)?.text ?? "",
    threadId: thread,
    ...(r.task === undefined ? {} : { taskId: r.task }),
    n: r.n,
    totalMs: r.ms,
  }));
}

/** `breakdown` from the digests: the same answer, without reading each span of the period. */
function digestBreakdown(j: Reading, scope: TimeScope, sel: Selection, input: ToolMap["time_breakdown"]["input"], role: string | undefined) {
  const { c, now } = j;
  const [since, until] = period(input.since, input.until, now);
  const cmp = input.compare ? period(input.compare.since, input.compare.until, now) : undefined;
  let compare: { since: string; until: string; wallMs: number; agentMs: number; byCategory: CategoryTotal[] } | undefined;
  if (cmp) {
    const p = digestTotals(j, scope, sel, role, cmp[0], cmp[1], true);
    compare = { since: isoMs(cmp[0]), until: isoMs(cmp[1]), wallMs: Math.max(p.wall, 0), agentMs: Math.max(p.agent, 0), byCategory: p.cats };
  }
  const { m, orders, wall: wallMs, agent, cats } = digestTotals(j, scope, sel, role, since, until);
  const topIds = topLabels(m.d.labels, 20);
  const commands = labelRows(c, sel, topIds, since, until, expectedLabelRows(m.d.labels, topIds));
  const gaps = readMeta(c, { ...sel.filter, sinceMs: since, untilMs: until, startFrom: since - DAY, kind: "gap" }, ALL).filter(([r]) =>
    sel.mayRead(r.machineId, r.projectId),
  );
  const cov = coverage(c, scope, { rows: gaps.map(([r]) => r), metas: gaps.map(([, mt]) => mt), weights: gaps.map(() => 1), truncated: false }, undefined, since, now);
  const profiles = profilesOut(m.d.profiles);
  return {
    wallMs: Math.max(wallMs, 0),
    agentMs: Math.max(agent, 0),
    byCategory: cats,
    ...(profiles.length > 0 ? { byProfile: profiles } : {}),
    topCommands: topCommands(commands),
    repeated: repeatedOf(c, m),
    ciChecks: ciChecks(
      m.d.rows.filter((r) => r.kind === "ci.check"),
      ciPaths(c, scope, since, until, now, pathCache(c), orders),
    ),
    humanWait: humanWait(m.d.rows),
    retentionDays: retentionDays(c),
    storedBytes: storedBytesOf(c, now),
    coverage: cov,
    ...(compare ? { compare } : {}),
    next: "time_insights reads the same spans for findings; time_spans lists them.",
  };
}

/** The rules' input from the digests: every span of the labels that can fire or that `want` names, and the edits. */
function digestRuleInput(c: Database, sel: Selection, m: Merged, want: number[], since: number, until: number): RuleInput {
  const rows = labelRows(c, sel, want, since, until, expectedLabelRows(m.d.labels, want));
  if (m.edits) return { rows, taskTitles: new LazyTaskTitles(c), editsByThread: m.edits };
  for (let i = 0; i < m.d.rows.length; i++) {
    const r = m.d.rows[i] as Row;
    if (r.kind === "tool.edit" && r.startMs >= since && r.startMs < until) rows.push(r);
  }
  return { rows, taskTitles: new LazyTaskTitles(c) };
}

/**
 * The labels the rules need spans of: a finding needs a label run REPEAT_MIN_RUNS times (FULL_SUITE_MIN_RUNS for a
 * suite), or among the SLOW_TOP slowest.
 */
function ruleLabels(m: Merged): number[] {
  const runs = Math.min(REPEAT_MIN_RUNS, FULL_SUITE_MIN_RUNS);
  const out = new Set(topLabels(m.d.labels, SLOW_TOP));
  for (const [id, [n]] of m.d.labels) if (n >= runs) out.add(id);
  return [...out];
}

/** `insightsOf` from the digests: the rules run on the spans that can make a finding, which are the same findings. */
function digestInsights(j: Reading, sel: Selection, input: ToolMap["time_insights"]["input"]): ToolMap["time_insights"]["output"] {
  const { c, now } = j;
  const [since, until] = period(input.since, input.until, now);
  const cmp = input.compare ? period(input.compare.since, input.compare.until, now) : undefined;
  const cur = digestRead(c, sel, since, until, undefined, "insights");
  const prev = cmp ? digestRead(c, sel, cmp[0], cmp[1], undefined, "insights") : undefined;
  // Both periods read the same labels, so a finding of one has its numbers in the other.
  const want = [...new Set([...ruleLabels(cur), ...(prev ? ruleLabels(prev) : [])])].sort((a, b) => a - b);
  const a = digestRuleInput(c, sel, cur, want, since, until);
  const found = cmp && prev ? compareRules(a, digestRuleInput(c, sel, prev, want, cmp[0], cmp[1])) : findInsights(a);
  return insightsOut(found, sel.filter.role);
}

const insightsOut = (found: Insight[], role: string | undefined): ToolMap["time_insights"]["output"] => ({
  next: "time_spans with rule lists every span a finding links to.",
  insights: found.slice(0, MAX_INSIGHTS),
  ...(role === undefined ? {} : { role: role as AgentRole }),
});

/** One read's job, as the read worker gets it: the tool, its decoded input, the key it is for and the hub's now. */
export type TimeJob =
  | { tool: "time_spans"; input: ToolMap["time_spans"]["input"]; caller: Caller; now: number }
  | { tool: "time_breakdown"; input: ToolMap["time_breakdown"]["input"]; caller: Caller; now: number }
  | { tool: "time_insights"; input: ToolMap["time_insights"]["input"]; caller: Caller; now: number };

/** What a read has to hand: its connection, its key, and now. */
type Reading = { c: Database; caller: Caller; now: number; spansOnly: boolean };

/** Short per-connection cache for `time_breakdown` and `time_insights`, keyed on query + DB head + minute. */
const answerCache = new WeakMap<Database, Map<string, { sig: string; value: unknown }>>();
const signatures = new WeakMap<Database, { revision: string; byScope: Map<string, string> }>();

function timeSignature(c: Database, now: number, scope: TimeScope): string {
  const revision = c.inTransaction
    ? undefined
    : c.query<{ revision: string }, []>("SELECT data_version || '/' || total_changes() AS revision FROM pragma_data_version").get()?.revision;
  const minute = Math.floor(now / 60_000);
  const [kind, id] = rollupScope(scope) ?? ["", ""];
  const key = `${kind}:${id}`;
  let last = signatures.get(c);
  if (revision !== undefined && last?.revision !== revision) {
    last = { revision, byScope: new Map() };
    signatures.set(c, last);
  }
  const cached = revision !== undefined ? last?.byScope.get(key) : undefined;
  if (cached !== undefined) return `${cached}|${minute}`;
  const row = c
    .query<{ s: number; so: number; o: string; p: string; ci: string; h: string; r: string; lr: number; st: string | null }, [string, string]>(
      `SELECT
         (SELECT COALESCE(MAX(id), 0) FROM time_spans) AS s,
         (SELECT COUNT(*) FROM time_spans WHERE end_ms IS NULL) AS so,
         (SELECT COUNT(*) || ',' || COUNT(end_ms) || ',' || COALESCE(SUM(end_ms), 0) FROM time_orders) AS o,
         (SELECT COUNT(*) || ',' || COALESCE(MAX(computed_ms), 0) || ',' || COALESCE(SUM(computed_ms), 0) FROM time_paths) AS p,
         (SELECT COUNT(*) || ',' || COALESCE(MAX(computed_ms), 0) || ',' || COALESCE(SUM(done), 0) FROM time_order_ci) AS ci,
         (SELECT COUNT(*) || ',' || COALESCE(SUM(version), 0) || ',' || COALESCE(SUM(reset), 0) || ',' || COALESCE(MAX(built_ms), 0) FROM time_hours) AS h,
         (SELECT COUNT(*) || ',' || COALESCE(SUM(n), 0) || ',' || COALESCE(SUM(ms), 0) FROM time_rollups WHERE scope = ?1 AND scope_id = ?2) AS r,
         (SELECT COUNT(*) FROM time_lead_runs) AS lr,
         (SELECT GROUP_CONCAT(key || '=' || value, ',') FROM (SELECT key, value FROM time_settings ORDER BY key)) AS st`,
    )
    .get(kind, id);
  const sig = `${row?.s},${row?.so}|${row?.o}|${row?.p}|${row?.ci}|${row?.h}|${row?.r}|${row?.lr}|${row?.st ?? ""}`;
  if (revision !== undefined && last) {
    if (last.byScope.size >= 32) last.byScope.clear();
    last.byScope.set(key, sig);
  }
  return `${sig}|${minute}`;
}

function callerKey(caller: Caller): string {
  if (allowsEverywhere(caller, "read")) return "*";
  return caller.grants
    .map((g) => `${g.role}:${Array.isArray(g.machines) ? [...g.machines].sort().join(",") : g.machines}`)
    .sort()
    .join("|");
}

/**
 * The job's answer, read on `c`; throws the ToolError the tool answers with. `spansOnly` reads every span instead of
 * the hourly digests, as the test that holds the two answers equal does.
 */
export function answer(c: Database, job: TimeJob, spansOnly = false): unknown {
  const j: Reading = { c, caller: job.caller, now: job.now, spansOnly };
  if (job.tool === "time_spans") return spans(j, job.input);
  if (!spansOnly) {
    // Authorization check runs before cache lookup so forbidden callers never read cached entries.
    const scope = narrow(job.input.scope, job.input.filters);
    check(c, job.caller, scope);
    const sig = timeSignature(c, job.now, scope);
    const key = `${job.tool}|${callerKey(job.caller)}|${JSON.stringify(job.input)}`;
    let map = answerCache.get(c);
    const hit = map?.get(key);
    if (hit && hit.sig === sig) return hit.value;
    const value = job.tool === "time_breakdown" ? breakdown(j, job.input) : insightsOf(j, job.input);
    if (!map) {
      map = new Map();
      answerCache.set(c, map);
    }
    if (map.size >= 32) map.clear();
    map.set(key, { sig, value });
    return value;
  }
  switch (job.tool) {
    case "time_breakdown":
      return breakdown(j, job.input);
    case "time_insights":
      return insightsOf(j, job.input);
  }
}

function spans(j: Reading, input: ToolMap["time_spans"]["input"]): ToolMap["time_spans"]["output"] {
  const { c, caller, now } = j;
  const [since, until] = period(input.since, input.until, now);
  const limit = input.limit ?? 200;
  const scope = narrow(input.scope, input.filters);
  const role = input.filters?.role;
  const { ids, label } = input;
  check(c, caller, scope);
  const f = filterOf(scope, since, until);
  if (role !== undefined) f.role = role;
  if (input.kinds) f.kinds = input.kinds;
  if (input.afterId !== undefined) f.afterId = input.afterId;
  if (ids) f.ids = ids;
  if (input.check !== undefined) f.check = input.check;
  // Every run of a command the breakdown lists, whether or not it is slow enough to be a finding.
  const command = input.rule === "slow_commands" && label !== undefined;
  // A command's or a check's runs are the ones the breakdown counts: those that started in the period.
  if (command || input.check !== undefined) f.startFrom = since;
  let rows: [Row, Meta][];
  if (input.rule !== undefined && !ids && !command) {
    const l = readable(j, load(c, scope, since, until, role));
    const { input: ri, metas } = ruleInput(c, l, since, until);
    const after = f.afterId ?? 0;
    const wanted = new Set(ruleSpans(ri, input.rule).filter((i) => i > after));
    rows = ri.rows
      .map((r, i): [Row, Meta] => [r, metas[i] as Meta])
      .filter(([r]) => wanted.has(r.id) && (label === undefined || r.label === label))
      .slice(0, limit + 1);
  } else {
    if (label !== undefined) f.labelIds = labelIdsOf(c, label);
    if (command) f.kinds = ["tool.bash", "git"];
    let seek: "end" | "kind" | "first" | undefined;
    if (!ids && label === undefined && (scope.kind === "machine" || scope.kind === "fleet")) {
      if (since >= now - DAY) seek = "end";
      else if (f.kinds?.length && f.kinds.every((kind) => kindCode(kind) >= 20)) seek = "kind";
      else if (since >= now - 8 * DAY && f.afterId === undefined) seek = "first";
    }
    rows = readMeta(c, f, limit + 1, seek);
  }
  rows = rows.filter(([r]) => mayRead(caller, r));
  const cov = coverage(c, scope, { rows: rows.map(([r]) => r), metas: rows.map(([, m]) => m), weights: rows.map(() => 1), truncated: false }, undefined, since, now);
  const more = rows.length > limit;
  const shown = rows.slice(0, limit);
  const last = shown[shown.length - 1];
  return {
    ...(more && last ? { nextAfterId: last[0].id } : {}),
    ...(role === undefined ? {} : { role }),
    spans: shown.map(([r, m]) => toSpan(r, m)),
    coverage: cov,
    next: more ? "More spans: call again with afterId." : "time_breakdown sums these; thread_window opens a span's transcript by its itemId.",
    ...(more ? { truncated: true } : {}),
  };
}

function breakdown(j: Reading, input: ToolMap["time_breakdown"]["input"]): ToolMap["time_breakdown"]["output"] {
  const { c, caller, now } = j;
  const [since, until] = period(input.since, input.until, now);
  const cmp = input.compare ? period(input.compare.since, input.compare.until, now) : undefined;
  const role = input.filters?.role;
  const scope = narrow(input.scope, input.filters);
  check(c, caller, scope);
  const sel = j.spansOnly || !built(c, since, until, now) || (cmp && !built(c, cmp[0], cmp[1], now)) ? undefined : selectionOf(j, scope, role);
  if (sel) return digestBreakdown(j, scope, sel, input, role);
  // The compared period first, so its spans are gone before this period's load.
  let compare: { since: string; until: string; wallMs: number; agentMs: number; byCategory: CategoryTotal[] } | undefined;
  if (cmp) {
    const p = periodBreakdown(j, scope, cmp[0], cmp[1], role);
    compare = { since: isoMs(cmp[0]), until: isoMs(cmp[1]), wallMs: Math.max(p.wall, 0), agentMs: Math.max(p.agent, 0), byCategory: p.cats };
  }
  const { l, orders, wall: wallMs, agent, cats } = periodBreakdown(j, scope, since, until, role);
  const inPeriod = l.rows.filter((r) => r.startMs >= since && r.startMs < until);
  const ps = paths(c, scope, since, until, now, pathCache(c), orders);
  const path = scope.kind === "order" ? ps.find(([w]) => w === scope.workstreamId)?.[1] : undefined;
  const cov = coverage(c, scope, l, path, since, now);
  const profiles = byProfile(l, since, until);
  return {
    wallMs: Math.max(wallMs, 0),
    agentMs: Math.max(agent, 0),
    byCategory: cats,
    ...(profiles.length > 0 ? { byProfile: profiles } : {}),
    topCommands: topCommands(inPeriod),
    repeated: repeated(inPeriod),
    ciChecks: ciChecks(inPeriod, ps.map(([w, p]) => [w, ciOf(p)])),
    humanWait: humanWait(inPeriod),
    ...(path ? { criticalPath: forOutput(path) } : {}),
    retentionDays: retentionDays(c),
    storedBytes: storedBytesOf(c, now),
    coverage: cov,
    ...(compare ? { compare } : {}),
    next: "time_insights reads the same spans for findings; time_spans lists them.",
    ...(l.truncated ? { truncated: true } : {}),
  };
}

function insightsOf(j: Reading, input: ToolMap["time_insights"]["input"]): ToolMap["time_insights"]["output"] {
  const { c, caller, now } = j;
  const [since, until] = period(input.since, input.until, now);
  const cmp = input.compare ? period(input.compare.since, input.compare.until, now) : undefined;
  const role = input.filters?.role;
  const scope = narrow(input.scope, input.filters);
  check(c, caller, scope);
  const sel = j.spansOnly || !built(c, since, until, now) || (cmp && !built(c, cmp[0], cmp[1], now)) ? undefined : selectionOf(j, scope, role);
  if (sel) return digestInsights(j, sel, input);
  const cur = ruleInput(c, readable(j, load(c, scope, since, until, role)), since, until).input;
  const found = cmp
    ? compareRules(cur, ruleInput(c, readable(j, load(c, scope, cmp[0], cmp[1], role)), cmp[0], cmp[1]).input)
    : findInsights(cur);
  return insightsOut(found, role);
}
