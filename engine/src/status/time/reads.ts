// What `time_spans`, `time_breakdown` and `time_insights` answer (the hub's hub/time/reads.ts), read as the
// caller's team. Reads are bounded: at most MAX_ROWS spans per period are loaded, and a read that hits the bound
// says so in coverage (`truncated`, `coverage.capped`). Every statement reads through an index that starts with the
// team (test/status/time.test.ts explains some of them on a large team).
//
// - A breakdown or insights of the fleet, a machine, a project or a lead come from the summaries of finished hours
//   and days (./hours.ts) where those are built, and from the spans themselves otherwise. Both give the same answer
//   (test/status/time_summaries.test.ts).
// - A read runs in the request's own transaction, so a long one holds one pooled connection.
// - Running orders' critical paths are kept a minute per instance and team (`KeptPaths`), at most RUNNING_PATHS worked
//   out on a read; a finished order's is stored at its end.
import type {
  Category,
  CategoryTotal,
  CiCheckStat,
  CommandStat,
  Coverage,
  CriticalPath,
  FiredIn,
  Gap,
  Insight,
  InsightNumber,
  ProfileTotal,
  RepeatStat,
  SpanKind,
  TimeScope,
  ToolMap,
} from "fleetd/contracts";
import { isoMs } from "fleetd/hub/store/time";
import { categoryOf, kindCode, kindOf } from "fleetd/hub/time/kinds";
import { isDetail, type Row, type RuleInput } from "fleetd/hub/time/model";
import { criticalPath, decodeStored, forOutput } from "fleetd/hub/time/path";
import {
  compare as compareRules,
  fmtDur,
  FULL_SUITE_MIN_RUNS,
  FULL_SUITE_MIN_TOTAL,
  insights as findInsights,
  MAX_INSIGHTS,
  MAX_SPAN_IDS,
  REPEAT_MIN_RUNS,
  ruleSpans,
  SLOW_MIN_TOTAL,
  SLOW_TOP,
} from "fleetd/hub/time/rules";
import {
  type Add,
  byProfile,
  ciChecks,
  ciOf,
  type CiSegments,
  filterOf,
  humanWait,
  type Loaded,
  MAX_ROWS,
  narrow,
  p50,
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
} from "fleetd/hub/time/stats";
import { ToolError } from "fleetd/shared/errors";
import { allows, allowsEverywhere, type Caller, perInstance, requireRole, together, type Tx } from "../../area.ts";
import { IDLE_IN_TRANSACTION_MS } from "../../db.ts";
import { hiddenHere, NOTHING, sharesFolder } from "../../hidden.ts";
import { andWhere, type CmdLeanRow, projectCommands, projectSummary, scopeBreakdownSummary, scopeConditions, scopeInsightsSummary } from "./hours.ts";
import { reviewedChanges, taskById, taskSessions, taskTitles, workstreamMachine } from "./others.ts";
import { DAY, type Filter, headUtf16, labelIdsOf, type Meta, num, read, readMeta, retentionAndBytes, retentionDays, rollupTotals } from "./store.ts";
import {
  breakdownCandidateLabelIds,
  cmpStr,
  commandStats,
  type CommandSum,
  finalizeHumanWait,
  finalizeInsightCandidates,
  finalizeRepeated,
  finalizeTopCommands,
  type InsightCandidate,
  insightsCandidateLabelIds,
  type LabelInfo,
  parseExtraObj,
  TOP_COMMANDS,
} from "./summary.ts";

/** Kinds inspected by `fleetd/hub/time/rules` (`full_suite_repeat`, `repeat_no_change`, `slow_commands`). */
const INSIGHT_KINDS: SpanKind[] = ["tool.bash", "tool.edit", "git"];

/** How long a path worked out on a read is used again: the hub's cache of running orders' paths keeps one a minute. */
export const KEPT_PATH_MS = 60_000;
/**
 * How long a read waits for the same path another read is working out before it works it out itself: well inside
 * IDLE_IN_TRANSACTION_MS, since its own transaction sits idle meanwhile.
 */
const JOIN_PATH_MS = IDLE_IN_TRANSACTION_MS / 3;
/** Paths kept per instance, all teams together; the oldest go first past it. */
const KEPT_PATHS_MAX = 5_000;

/**
 * `head`: the team's newest span id before the path was worked out; `until`: when the path stops. A CI span of the
 * order past `head`, or ending (or begun, while it runs) after `until`, isn't on it as a fresh read would have it.
 */
type Worked = { readonly head: number; readonly until: number; readonly path: CriticalPath | undefined };
type KeptPath = { readonly at: number; readonly path: Promise<Worked>; done: boolean };

/**
 * Orders' critical paths worked out on a read (running orders', and finished ones' with none stored), kept a minute
 * per instance by team, order and bounds. Each is a read of every span of its order since it began, up to PATH_ROWS,
 * and the Time screen asks for the same orders' paths again within seconds, often at once: each filter it changes, the
 * app's retries of a slow answer and a reopen are each a breakdown of their own. A read that finds the path being
 * worked out by another waits for that one, up to JOIN_PATH_MS; one that failed is worked out again. A kept path is
 * used only while the order has no CI span newer than the team's newest when it was worked out (a check that just
 * ran), nor one ending after the path stops (a check that finished or began since the read's clock, written while it
 * read), as the breakdown reads its checks afresh and joins them to the path: ids rise in the order their writes
 * commit (`fleetd_next` locks the team's counter). Other spans leave it a minute old at most, as the hub's live CI
 * segments.
 */
export type KeptPaths = { readonly team: string; readonly paths: Map<string, KeptPath> };
const keptPathsOf = perInstance(() => new Map<string, KeptPath>());
export const keptPaths = (service: Parameters<typeof keptPathsOf>[0], team: string): KeptPaths => ({ team, paths: keptPathsOf(service) });

/** `path`, or undefined once `ms` pass or it fails. */
async function within(path: Promise<Worked>, ms: number): Promise<Worked | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      path.then(
        (p) => p,
        () => undefined,
      ),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** The kinds whose spans a breakdown reads beside a kept path, and joins to it (`ciOf`): a new one makes it stale. */
const CI_KINDS = [kindCode("change.ci"), kindCode("ci.check")];

/**
 * Batched `keptOrderPath` for many orders: checks staleness in one query and fetches `max(id)` once.
 * Only what the asker sees: a path it kept is read again after a newer piece of work its asker sees.
 */
async function keptOrderPaths(
  tx: Tx,
  kept: KeptPaths | undefined,
  items: [string, number, number | undefined][],
  now: number,
): Promise<[string, CriticalPath | undefined][]> {
  if (items.length === 0) return [];
  if (kept === undefined) {
    return Promise.all(items.map(async ([w, s, e]) => [w, await orderPath(tx, w, now, [s, e])] as [string, CriticalPath | undefined]));
  }
  const results = new Map<string, CriticalPath | undefined>();
  const toCheck: { w: string; s: number; e: number | undefined; got: Worked }[] = [];
  const toRun: [string, number, number | undefined][] = [];

  for (const [w, s, e] of items) {
    const key = `${kept.team}\u0000${w}\u0000${s}\u0000${e ?? ""}`;
    const had = kept.paths.get(key);
    if (had !== undefined && now >= had.at && now - had.at < KEPT_PATH_MS) {
      const got = had.done ? await had.path : await within(had.path, JOIN_PATH_MS);
      if (got !== undefined) {
        toCheck.push({ w, s, e, got });
        continue;
      }
    }
    toRun.push([w, s, e]);
  }

  if (toCheck.length > 0) {
    const payload = JSON.stringify(toCheck.map((c) => ({ w: c.w, head: c.got.head, until: c.got.until })));
    const staleRows = await tx<{ w: string }[]>`
      select k.w from jsonb_to_recordset(${payload}::text::jsonb) as k(w text, head bigint, until bigint)
      where exists (
        select 1 from time_spans s
        where s.workstream_id = k.w and s.kind = any(${tx.array(CI_KINDS, "int8")})
          and (s.id > k.head or coalesce(s.end_ms, s.start_ms) > k.until)
      )`;
    const stale = new Set(staleRows.map((r) => r.w));
    for (const c of toCheck) {
      if (stale.has(c.w)) toRun.push([c.w, c.s, c.e]);
      else results.set(c.w, c.got.path);
    }
  }

  if (toRun.length > 0) {
    const heads = await tx<{ head: string }[]>`select coalesce(max(id), 0) as head from time_spans`;
    const head = Number(heads[0]?.head ?? 0);
    await Promise.all(
      toRun.map(async ([w, s, e]) => {
        const key = `${kept.team}\u0000${w}\u0000${s}\u0000${e ?? ""}`;
        const path = (async (): Promise<Worked> => ({
          head,
          until: Math.max(e ?? now, s),
          path: await orderPath(tx, w, now, [s, e]),
        }))();
        const mine: KeptPath = { at: now, path, done: false };
        kept.paths.delete(key);
        kept.paths.set(key, mine);
        for (const old of kept.paths.keys()) {
          if (kept.paths.size <= KEPT_PATHS_MAX) break;
          kept.paths.delete(old);
        }
        try {
          const p = await path;
          mine.done = true;
          results.set(w, p.path);
        } catch (error) {
          if (kept.paths.get(key) === mine) kept.paths.delete(key);
          throw error;
        }
      }),
    );
  }

  return items.map(([w]) => [w, results.get(w)]);
}

/** The machine a scope needs a read grant on; undefined for the fleet, or for an order or task that doesn't exist. */
async function scopeMachine(tx: Tx, scope: TimeScope): Promise<string | undefined> {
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
      return await workstreamMachine(tx, scope.workstreamId);
    case "task":
      return (await taskById(tx, scope.taskId))?.machineId;
  }
  return undefined;
}

async function check(tx: Tx, caller: Caller, scope: TimeScope): Promise<void> {
  const m = await scopeMachine(tx, scope);
  if (m !== undefined) return requireRole(caller, "read", m);
  if (scope.kind !== "fleet") throw new ToolError("not_found", "No such work or task.");
  if (!allowsEverywhere(caller, "read")) {
    throw new ToolError("forbidden", "The fleet scope needs read on every machine.", "Ask for a machine, project or order scope instead.");
  }
}

/** An order's start (intake submit, else `workstream.created`) and end (`workstream.done`, else none). */
export async function orderBounds(tx: Tx, w: string): Promise<[number, number | undefined] | undefined> {
  const [row] = await tx<{ start_ms: string; end_ms: string | null }[]>`select start_ms, end_ms from time_orders where workstream_id = ${w}`;
  if (!row) return undefined;
  // The kind as a literal, so the intake index answers it.
  const [intake] = (await tx.unsafe(`select min(start_ms) as s from time_spans where workstream_id = $1 and kind = ${kindCode("intake.route")}`, [w])) as { s: string | null }[];
  const start = Number(row.start_ms);
  const s = num(intake?.s);
  return [s === undefined ? start : Math.min(s, start), num(row.end_ms)];
}

/** Which lane each lane waits on: a task on the lead that spawned it, a change on its writer, a review on its change. */
async function waitsOn(tx: Tx, rows: Row[]): Promise<Map<string, string[]>> {
  const leadLanes = [...new Set(rows.filter((r) => r.lane.startsWith("thread:") && r.taskId === undefined && r.workstreamId === undefined).map((r) => r.lane))].sort();
  const taskLanes = new Map<string, string>();
  const taskIds = new Set<string>();
  for (const r of rows) {
    if (r.taskId !== undefined) {
      taskIds.add(r.taskId);
      if (r.lane.startsWith("thread:")) taskLanes.set(r.taskId, r.lane);
    }
  }
  const reviews = await reviewedChanges(tx, [...taskIds]);
  const out = new Map<string, string[]>();
  for (const r of rows) {
    if (out.has(r.lane)) continue;
    const on: string[] = [];
    if (r.taskId !== undefined) {
      const review = reviews.get(r.taskId);
      if (review) on.push(`change:${review.repo}#${review.prNumber}`);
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
export async function orderPath(tx: Tx, w: string, end: number, knownBounds?: [number, number | undefined]): Promise<CriticalPath | undefined> {
  const bounds = knownBounds ?? (await orderBounds(tx, w));
  if (!bounds) return undefined;
  const [start, done] = bounds;
  const stop = Math.max(done ?? end, start);
  const rows = await read(tx, { sinceMs: start, untilMs: stop, workstreamId: w, noExtra: true }, PATH_ROWS);
  return criticalPath({ startMs: start, endMs: stop, rows, waitsOn: await waitsOn(tx, rows) });
}

/** Lead rows of an order count once over the orders their wake served. */
async function weightsOf(tx: Tx, rows: Row[], metas: Meta[], order: string | undefined): Promise<number[]> {
  if (order === undefined) return rows.map(() => 1);
  const keys = new Map<string, { m: string; t: string; r: string }>();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i] as Row;
    const m = metas[i] as Meta;
    if (r.workstreamId === order || m.role !== "lead") continue;
    const k = `${r.machineId ?? ""}\u0000${r.threadId ?? ""}\u0000${m.runId ?? ""}`;
    if (!keys.has(k)) keys.set(k, { m: r.machineId ?? "", t: r.threadId ?? "", r: m.runId ?? "" });
  }
  const cache = new Map<string, number>();
  if (keys.size > 0) {
    const found = await tx<{ m: string; t: string; r: string; n: string }[]>`
      select k.m, k.t, k.r, lr.n
      from jsonb_to_recordset(${[...keys.values()]}::jsonb) as k(m text, t text, r text)
      cross join lateral (
        select n from time_lead_runs where machine_id = k.m and thread_id = k.t and run_id = k.r limit 1
      ) lr`;
    for (const row of found) cache.set(`${row.m}\u0000${row.t}\u0000${row.r}`, 1 / Math.max(num(row.n) ?? 1, 1));
  }
  const out: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i] as Row;
    const m = metas[i] as Meta;
    if (r.workstreamId === order || m.role !== "lead") out.push(1);
    else out.push(cache.get(`${r.machineId ?? ""}\u0000${r.threadId ?? ""}\u0000${m.runId ?? ""}`) ?? 1);
  }
  return out;
}

async function load(tx: Tx, scope: TimeScope, since: number, until: number, role?: string, opts?: { kinds?: SpanKind[]; noExtra?: boolean }): Promise<Loaded> {
  const f: Filter = filterOf(scope, since, until);
  if (role !== undefined) f.role = role;
  if (opts?.kinds) f.kinds = opts.kinds;
  if (opts?.noExtra) f.noExtra = true;
  // Spans that start a day before the period at most: keeps the read on the start index.
  f.startFrom = opts?.kinds ? since : since - DAY;
  f.newest = true;
  const got = await readMeta(tx, f, MAX_ROWS + 1);
  const truncated = got.length > MAX_ROWS;
  const kept = got.slice(0, MAX_ROWS);
  const rows = kept.map(([r]) => r);
  const metas = kept.map(([, m]) => m);
  return { rows, metas, weights: await weightsOf(tx, rows, metas, scope.kind === "order" ? scope.workstreamId : undefined), truncated };
}

/**
 * Agent time per category and kind. Whole UTC days inside the period come from the daily roll-ups; `rest` adds the
 * partial days at its edges, and scopes without a roll-up (a thread, a role filter). Every span counts in the day it
 * started.
 */
async function totals(tx: Tx, scope: TimeScope, whole: [number, number] | undefined, rest: (add: Add) => void): Promise<{ agent: number; cats: CategoryTotal[] }> {
  const { add, out } = totalsFold();
  const sc = rollupScope(scope);
  if (sc && whole) {
    for (const [cat, kind, ms, n] of await rollupTotals(tx, sc[0], sc[1], whole[0] / DAY, whole[1] / DAY)) if (!isDetail(kind)) add(cat, kind, ms, n);
  }
  rest(add);
  return out();
}

/**
 * Orders whose span overlaps the period, with their bounds clipped to it: (order, start, end, done).
 * Only what the asker sees: the Time page adds up the bots of whoever looks.
 */
async function ordersIn(tx: Tx, scope: TimeScope, since: number, until: number): Promise<[string, number, number, boolean][]> {
  let clause = "true";
  const args: (string | number)[] = [since, until];
  if (scope.kind === "machine") {
    clause = "machine_id = $3";
    args.push(scope.machineId);
  } else if (scope.kind === "project" || scope.kind === "lead") {
    clause = "machine_id = $3 and project_id = $4";
    args.push(scope.projectRef.machineId, scope.projectRef.projectId);
  } else if (scope.kind === "order") {
    clause = "workstream_id = $3";
    args.push(scope.workstreamId);
  } else if (scope.kind !== "fleet") return [];
  const rows = (await tx.unsafe(
    `select workstream_id, start_ms, end_ms from time_orders where start_ms < $2 and coalesce(end_ms, 9223372036854775807) > $1 and ${clause} order by start_ms desc limit 5000`,
    args,
  )) as { workstream_id: string; start_ms: string; end_ms: string | null }[];
  if (rows.length === 0) return [];
  // One batched LATERAL intake query using `time_spans_intake` (LIMIT 1 per order instead of GroupAggregate over all intake rows).
  const ids = rows.map((r) => r.workstream_id);
  const intakeKind = kindCode("intake.route");
  const intakes = await tx.unsafe<{ workstream_id: string; s: string }[]>(
    `select u.w as workstream_id, i.start_ms as s
     from unnest(string_to_array($1, ',')) as u(w)
     cross join lateral (
       select start_ms from time_spans where workstream_id = u.w and kind = ${intakeKind} order by start_ms asc limit 1
     ) i`,
    [ids.join(",")],
  );
  const intakeBy = new Map(intakes.map((r) => [r.workstream_id, Number(r.s)]));
  return rows.map((row) => {
    const start = Number(row.start_ms);
    const intake = intakeBy.get(row.workstream_id);
    const s = intake === undefined ? start : Math.min(intake, start);
    const e = num(row.end_ms);
    return [row.workstream_id, s, e ?? until, e !== undefined];
  });
}

function wallFromOrders(orders: [string, number, number, boolean][], since: number, until: number): number {
  return unionMs(orders.map(([, s, e]): [number, number] => [Math.max(s, since), Math.min(e, until)]).filter(([s, e]) => e > s));
}

async function wall(tx: Tx, scope: TimeScope, l: Loaded, since: number, until: number, orders?: [string, number, number, boolean][]): Promise<number> {
  if (scope.kind === "task" || scope.kind === "thread") {
    let s = since;
    let e = since;
    if (l.rows.length > 0) {
      s = l.rows.reduce((m, r) => Math.min(m, r.startMs), Number.POSITIVE_INFINITY);
      e = l.rows.reduce((m, r) => Math.max(m, r.endMs), Number.NEGATIVE_INFINITY);
    }
    return Math.max(Math.min(e, until) - Math.max(s, since), 0);
  }
  return wallFromOrders(orders ?? (await ordersIn(tx, scope, since, until)), since, until);
}

/** Critical paths of the orders in the period: stored for finished orders (fetched in one query), computed for running ones. */
async function paths(
  tx: Tx,
  scope: TimeScope,
  since: number,
  until: number,
  now: number,
  preloadedOrders?: [string, number, number, boolean][],
  kept?: KeptPaths,
): Promise<[string, CriticalPath][]> {
  // An order's own timeline shows its path and is asked again at each of its events: always worked out afresh.
  const reuse = scope.kind === "order" ? undefined : kept;
  const listed = (preloadedOrders ?? (await ordersIn(tx, scope, since, until))).slice(0, 500);
  const doneIds = listed.filter(([, , , done]) => done).map(([w]) => w);
  const storedBy = new Map<string, CriticalPath>();
  if (doneIds.length > 0) {
    const storedRows = await tx<{ workstream_id: string; data: unknown }[]>`
      select workstream_id, data from time_paths where workstream_id = any(${tx.array(doneIds, "text")})`;
    for (const row of storedRows) {
      const p = decodeStored(JSON.stringify(row.data));
      if (p) storedBy.set(row.workstream_id, p);
    }
  }
  const out: [string, CriticalPath][] = [];
  const toCompute: [string, number, number | undefined][] = [];
  for (const [w, s, e, done] of listed) {
    const stored = done ? storedBy.get(w) : undefined;
    if (stored) out.push([w, stored]);
    else if (toCompute.length < RUNNING_PATHS) toCompute.push([w, s, done ? e : undefined]);
  }
  if (toCompute.length > 0) {
    // Compute missing/running order paths, passing already-known bounds so orderBounds doesn't re-query.
    const computed = await keptOrderPaths(tx, reuse, toCompute, now);
    const computedBy = new Map<string, CriticalPath>();
    for (const [w, p] of computed) if (p) computedBy.set(w, p);
    // Preserve exact order of `listed`.
    out.length = 0;
    for (const [w, , , done] of listed) {
      const p = (done ? storedBy.get(w) : undefined) ?? computedBy.get(w);
      if (p) out.push([w, p]);
    }
  }
  return out;
}

async function coverage(
  tx: Tx,
  scope: TimeScope,
  l: { rows: Row[]; metas: Meta[]; truncated: boolean },
  path: CriticalPath | undefined,
  since: number,
  now: number,
  retDays?: number,
): Promise<Coverage> {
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
  const [sessions, days] = await together(
    scope.kind === "order" ? taskSessions(tx, { workstreamId: scope.workstreamId }) : scope.kind === "task" ? taskSessions(tx, { taskId: scope.taskId }) : Promise.resolve([]),
    retDays === undefined ? retentionDays(tx) : Promise.resolve(retDays),
  );
  if (sessions.length > 0 && gaps.length < 50) {
    const keys = sessions.map((t) => ({ m: t.machineId, t: t.threadId }));
    const present = await tx<{ m: string; t: string }[]>`
      select k.m, k.t from jsonb_to_recordset(${keys}::jsonb) as k(m text, t text)
      where exists (select 1 from time_spans s where s.machine_id = k.m and s.thread_id = k.t and s.src like 'n:%')`;
    const hasSet = new Set(present.map((r) => `${r.m}\u0000${r.t}`));
    for (const t of sessions) {
      if (!hasSet.has(`${t.machineId}\u0000${t.threadId}`) && gaps.length < 50) {
        gaps.push({ why: "no_node_spans", lane: `thread:${t.machineId}/${t.threadId}`, machineId: t.machineId, fromMs: 0, toMs: 0 });
      }
    }
  }
  if (path && path.nothingRunningMs > 0) {
    for (const s of path.segments.filter((s) => s.spanId === undefined)) {
      if (gaps.length >= 50) break;
      gaps.push({ why: "nothing_running", fromMs: s.startMs, toMs: s.endMs });
    }
  }
  const keptFrom = now - days * DAY;
  const detailSince = since < keptFrom ? isoMs(keptFrom) : undefined;
  return {
    complete: gaps.length === 0 && !l.truncated && detailSince === undefined,
    gaps,
    ...(detailSince === undefined ? {} : { detailSince }),
    ...(l.truncated ? { capped: true } : {}),
  };
}

/** What a read has to hand: its transaction, its key, and now. */
type Reading = { tx: Tx; caller: Caller; now: number };

/** Whether the key may read `r`: on a machine it has a grant on. */
function mayRead(j: Reading, r: Row): boolean {
  return r.machineId === undefined || allows(j.caller, "read", r.machineId);
}

function readable(j: Reading, l: Loaded): Loaded {
  if (allowsEverywhere(j.caller, "read")) return l;
  const keep = l.rows.map((r) => mayRead(j, r));
  return {
    rows: l.rows.filter((_, i) => keep[i]),
    metas: l.metas.filter((_, i) => keep[i]),
    weights: l.weights.filter((_, i) => keep[i]),
    truncated: l.truncated,
  };
}

/** The rules' input over the period's spans of `l`, with those spans' metas in the same order. */
async function ruleInput(tx: Tx, l: Loaded, since: number, until: number): Promise<{ input: RuleInput; metas: Meta[] }> {
  const ids = [...new Set(l.rows.flatMap((r) => (r.taskId === undefined ? [] : [r.taskId])))].sort().slice(0, 2000);
  const titles = await taskTitles(tx, ids);
  const rows: Row[] = [];
  const metas: Meta[] = [];
  l.rows.forEach((r, i) => {
    if (r.startMs >= since && r.startMs < until) {
      rows.push(r);
      metas.push(l.metas[i] as Meta);
    }
  });
  return { input: { rows, taskTitles: titles }, metas };
}

async function periodBreakdown(j: Reading, scope: TimeScope, since: number, until: number, role?: string, preloadedOrders?: [string, number, number, boolean][]) {
  const l = readable(j, await load(j.tx, scope, since, until, role));
  const whole = wholeDays(scope, role, since, until);
  const { agent, cats } = await totals(j.tx, scope, whole, (add) =>
    l.rows.forEach((r, i) => {
      if (r.startMs < since || r.startMs >= until || isDetail(r.kind)) return;
      if (whole && !l.metas[i]?.open && r.startMs >= whole[0] && r.startMs < whole[1]) return;
      add(categoryOf(r.kind), r.kind, r.exclMs * (l.weights[i] as number), 1);
    }),
  );
  return { l, wall: await wall(j.tx, scope, l, since, until, preloadedOrders), agent, cats };
}

/** SQL WHERE clause (starting at `$startIdx`) for scopes eligible for the SQL aggregation fast path. */
function fastScopeClause(scope: TimeScope, role: string | undefined, startIdx: number): [string, (string | number)[]] | undefined {
  if (!["machine", "project", "lead", "fleet"].includes(scope.kind)) return undefined;
  const conditions = scopeConditions(scope);
  if (scope.kind === "lead") conditions.push(["s.role = 'lead'"]);
  if (role !== undefined) conditions.push(["s.role = ?", role]);
  return andWhere(startIdx, conditions);
}

const TEST_FAMILIES = ["cargo test", "cargo nextest", "npm test", "pnpm test", "yarn test", "vp test", "pytest", "go test", "jest", "vitest"];

function matchFullSuite(lab: string, fam: string): boolean {
  const family = TEST_FAMILIES.find((f) => fam === f || lab === f || lab.startsWith(`${f} `));
  if (family === undefined) return false;
  const pos = lab.indexOf(family);
  if (pos < 0) return true;
  const rest = lab
    .slice(pos + family.length)
    .split(/\s+/)
    .filter(Boolean);
  if (rest[0] === "run") rest.shift();
  let afterDashes = false;
  for (const tok of rest) {
    if (["|", "||", "&&", ";"].includes(tok) || tok.includes(">") || tok.includes("<")) break;
    if (tok === "--") {
      afterDashes = true;
      continue;
    }
    if (afterDashes || !tok.startsWith("-")) return false;
  }
  return true;
}

async function fetchLabelsById(tx: Tx, ids: readonly number[]): Promise<Map<number, LabelInfo>> {
  const out = new Map<number, LabelInfo>();
  if (ids.length === 0) return out;
  const found = await tx<{ id: string; text: string; family: string | null }[]>`
    select id, text, family from time_labels where id = any(${tx.array([...ids], "int8")})`;
  for (const r of found) {
    const fam = r.family ?? "";
    out.set(Number(r.id), { text: r.text, family: fam, isFullSuite: matchFullSuite(r.text, fam) });
  }
  return out;
}

async function commandLabels(tx: Tx, report: "breakdown" | "insights", ...periods: [readonly CmdLeanRow[], number][]): Promise<Map<number, LabelInfo>> {
  const totals = new Map<number, { runs: number; ms: number }>();
  for (const [rows, until] of periods) {
    for (const row of rows) {
      if (row.label_id === null || Number(row.kind) === 12) continue;
      const id = Number(row.label_id);
      const total = totals.get(id) ?? { runs: 0, ms: 0 };
      total.runs++;
      total.ms += Math.max(0, Number(row.end_ms ?? until) - Number(row.start_ms));
      totals.set(id, total);
    }
  }
  const cutoff = report === "insights"
    ? Math.min(SLOW_MIN_TOTAL, FULL_SUITE_MIN_TOTAL)
    : ([...totals.values()].map((total) => total.ms).sort((a, b) => b - a)[TOP_COMMANDS - 1] ?? 0);
  const ids: number[] = [];
  for (const [id, total] of totals) if (total.runs >= REPEAT_MIN_RUNS || total.ms >= cutoff) ids.push(id);
  return fetchLabelsById(tx, ids);
}

function fastTopCommands(rows: readonly CmdLeanRow[], labels: ReadonlyMap<number, LabelInfo>, until: number): CommandStat[] {
  const by = new Map<string, CommandSum>();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    const k = Number(r.kind);
    if ((k !== 10 && k !== 17) || r.label_id === null) continue;
    const info = labels.get(Number(r.label_id));
    if (!info) continue;
    const id = Number(r.id);
    const st = Number(r.start_ms);
    const en = r.end_ms === null ? Math.max(until, st) : Number(r.end_ms);
    const d = Math.max(en - st, 0);
    let e = by.get(info.text);
    if (!e) {
      e = { firstId: id, family: info.family, durs: [], total: 0, max: 0, failed: 0 };
      by.set(info.text, e);
    } else if (id < e.firstId) {
      e.firstId = id;
      e.family = info.family;
    }
    e.durs.push(d);
    e.total += d;
    if (d > e.max) e.max = d;
    if ((r.exit_code != null && Number(r.exit_code) !== 0) || Number(r.status) === 1) e.failed += 1;
  }
  return commandStats(by);
}

function fastRepeated(rows: readonly CmdLeanRow[], labels: ReadonlyMap<number, LabelInfo>, until: number): RepeatStat[] {
  const byThread = new Map<string, CmdLeanRow[]>();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    if (r.thread_id === null) continue;
    let list = byThread.get(r.thread_id);
    if (!list) {
      list = [];
      byThread.set(r.thread_id, list);
    }
    list.push(r);
  }
  const out: RepeatStat[] = [];
  for (const [thread, rs] of [...byThread.entries()].sort(([a], [b]) => cmpStr(a, b))) {
    rs.sort((a, b) => Number(a.start_ms) - Number(b.start_ms) || Number(a.id) - Number(b.id));
    let i = 0;
    while (i < rs.length) {
      if (Number(rs[i]!.kind) === 12) {
        i++;
        continue;
      }
      const first = rs[i]!;
      const label = first.label_id === null ? "" : (labels.get(Number(first.label_id))?.text ?? "");
      let j = i;
      let total = 0;
      while (j < rs.length) {
        const cur = rs[j]!;
        if (Number(cur.kind) === 12) break;
        const curLabel = cur.label_id === null ? undefined : labels.get(Number(cur.label_id))?.text;
        // Exact match to `repeated()`: `(rs[j].label) === (rs[i].label ?? "")` (note: undefined !== "" if label_id is null).
        if (curLabel !== label) break;
        const st = Number(cur.start_ms);
        const en = cur.end_ms === null ? Math.max(until, st) : Number(cur.end_ms);
        total += Math.max(en - st, 0);
        j++;
      }
      if (j - i >= 3) {
        const task = first.task_id;
        out.push({ label, threadId: thread, ...(task === null ? {} : { taskId: task }), n: j - i, totalMs: total });
      }
      i = Math.max(j, i + 1);
    }
  }
  return out.sort((a, b) => b.totalMs - a.totalMs).slice(0, 10);
}

/** Only what the asker sees, counts too: the Time page adds up the bots of whoever looks. */
function partialTotalsQuery(tx: Tx, since: number, until: number, whole: [number, number] | undefined, scopeSql: string, scopeArgs: (string | number)[]) {
  if (whole) {
    return tx.unsafe<{ k: string; ms: string; n: string }[]>(
      `select kind as k,
         sum(coalesce(excl_ms, greatest(greatest($2::bigint, start_ms) - start_ms, 0))) as ms,
         count(*) as n
       from (
         select s.kind, s.excl_ms, s.start_ms from time_spans s where s.start_ms >= $1 and s.start_ms < ${whole[0]} and s.kind not in (1, 54, 55, 61)${scopeSql}
         union all
         select s.kind, s.excl_ms, s.start_ms from time_spans s where s.start_ms >= ${whole[1]} and s.start_ms < $2 and s.kind not in (1, 54, 55, 61)${scopeSql}
       ) e
       group by kind`,
      [since, until, ...scopeArgs],
    );
  }
  return tx.unsafe<{ k: string; ms: string; n: string }[]>(
    `select s.kind as k,
       sum(coalesce(s.excl_ms, greatest(greatest($2::bigint, s.start_ms) - s.start_ms, 0))) as ms,
       count(*) as n
     from time_spans s
     where s.start_ms >= $1 and s.start_ms < $2 and s.kind not in (1, 54, 55, 61)${scopeSql}
     group by s.kind`,
    [since, until, ...scopeArgs],
  );
}

/**
 * Open spans starting inside whole UTC days are absent from `time_rollups`; read them through `time_spans_open`.
 * Only what the asker sees, counts too: the Time page adds up the bots of whoever looks.
 */
async function openWholeTotalsQuery(
  tx: Tx,
  from: number,
  to: number,
  until: number,
  scopeSql: string,
  scopeArgs: (string | number)[],
): Promise<{ k: number; ms: number; n: number }[]> {
  const rows = await tx.unsafe<{ k: string; ms: string; n: string }[]>(
    `select s.kind as k,
       sum(coalesce(s.excl_ms, greatest(greatest($3::bigint, s.start_ms) - s.start_ms, 0))) as ms,
       count(*) as n
     from time_spans s
     where s.end_ms is null and s.start_ms >= $1 and s.start_ms < $2 and s.kind not in (1, 54, 55, 61)${scopeSql}
     group by s.kind`,
    [from, to, until, ...scopeArgs],
  );
  return rows.map((r) => ({ k: Number(r.k), ms: Number(r.ms), n: Number(r.n) }));
}

type CiLeanRow = { start_ms: string; end_ms: string | null; workstream_id: string | null; chk: string | null };

function ciSegmentsFromStored(data: unknown): CiSegments | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const segs = (data as { segments?: unknown }).segments;
  if (!Array.isArray(segs)) return undefined;
  const out: CiSegments = [];
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i] as { kind?: unknown; startMs?: unknown; endMs?: unknown } | null;
    if (s && s.kind === "change.ci" && typeof s.startMs === "number" && typeof s.endMs === "number") {
      out.push([s.startMs, s.endMs]);
    }
  }
  return out;
}

/**
 * Fetches `change.ci` critical-path segments only for orders that actually have `ci.check` spans in the period,
 * reading stored JSONB segments directly without stringify+parse and skipping running orders with no CI checks.
 */
async function ciPaths(
  tx: Tx,
  orders: [string, number, number, boolean][],
  now: number,
  ciOrderIds: ReadonlySet<string>,
  kept?: KeptPaths,
): Promise<[string, CiSegments][]> {
  if (ciOrderIds.size === 0) return [];
  const listed = orders.slice(0, 500);
  const doneIds = listed.filter(([w, , , done]) => done && ciOrderIds.has(w)).map(([w]) => w);
  const storedBy = new Map<string, CiSegments>();
  // Check existence of stored time_paths for done orders (to keep RUNNING_PATHS slot counting identical to `paths()`).
  const allDoneIds = listed.filter(([, , , done]) => done).map(([w]) => w);
  const hasStored = new Set<string>();
  if (allDoneIds.length > 0) {
    const storedRows = await tx<{ workstream_id: string; data: unknown }[]>`
      select workstream_id, case when workstream_id = any(${tx.array(doneIds, "text")}) then data else null end as data
      from time_paths where workstream_id = any(${tx.array(allDoneIds, "text")})`;
    for (const row of storedRows) {
      if (row.data !== null) {
        const segs = ciSegmentsFromStored(row.data);
        if (segs !== undefined) {
          hasStored.add(row.workstream_id);
          storedBy.set(row.workstream_id, segs);
        }
      } else {
        hasStored.add(row.workstream_id);
      }
    }
  }
  const toCompute: [string, number, number | undefined][] = [];
  let computeSlots = 0;
  for (const [w, s, e, done] of listed) {
    if (done && hasStored.has(w)) continue;
    if (computeSlots < RUNNING_PATHS) {
      computeSlots += 1;
      if (ciOrderIds.has(w)) toCompute.push([w, s, done ? e : undefined]);
    }
  }
  const computedBy = new Map<string, CiSegments>();
  if (toCompute.length > 0) {
    const computed = await keptOrderPaths(tx, kept, toCompute, now);
    for (const [w, p] of computed) if (p) computedBy.set(w, ciOf(p));
  }
  const out: [string, CiSegments][] = [];
  for (const [w, , , done] of listed) {
    if (!ciOrderIds.has(w)) continue;
    const segs = (done ? storedBy.get(w) : undefined) ?? computedBy.get(w);
    if (segs !== undefined) out.push([w, segs]);
  }
  return out;
}

function fastCiChecks(rows: readonly CiLeanRow[], pathSegs: [string, CiSegments][], until: number): CiCheckStat[] {
  if (rows.length === 0) return [];
  const by = new Map<string, number[]>();
  const ofOrder = new Map<string, { startMs: number; endMs: number; name: string }[]>();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    const name = r.chk ?? "";
    const startMs = Number(r.start_ms);
    const endMs = r.end_ms === null ? Math.max(until, startMs) : Number(r.end_ms);
    const d = Math.max(endMs - startMs, 0);
    let list = by.get(name);
    if (!list) {
      list = [];
      by.set(name, list);
    }
    list.push(d);
    if (r.workstream_id !== null) {
      let olist = ofOrder.get(r.workstream_id);
      if (!olist) {
        olist = [];
        ofOrder.set(r.workstream_id, olist);
      }
      olist.push({ startMs, endMs, name });
    }
  }
  const excess = new Map<string, number>();
  for (const [w, segs] of pathSegs) {
    const own = ofOrder.get(w);
    if (!own) continue;
    for (const [segStart, segEnd] of segs) {
      const checks = own.filter((r) => r.startMs < segEnd && r.endMs > segStart).sort((a, b) => a.endMs - b.endMs);
      const last = checks[checks.length - 1];
      if (!last) continue;
      const before = checks.length >= 2 ? checks[checks.length - 2]!.endMs : segStart;
      const e = Math.min(last.endMs, segEnd) - Math.max(before, segStart);
      excess.set(last.name, (excess.get(last.name) ?? 0) + Math.max(e, 0));
    }
  }
  return [...by.entries()]
    .filter(([n]) => n !== "")
    .sort(([a], [b]) => cmpStr(a, b))
    .map(([name, d]) => ({
      criticalExcessMs: excess.get(name) ?? 0,
      name: headUtf16(name, 200),
      n: d.length,
      totalMs: d.reduce((a, b) => a + b, 0),
      p50Ms: p50(d),
      maxMs: Math.max(0, ...d),
    }))
    .sort((a, b) => b.totalMs - a.totalMs)
    .slice(0, 20);
}

/** Each profile's sums, as the summaries keep them or Postgres answers them, as the tool shows them. */
const profileTotals = (rows: readonly { profile: string; agent: number | string; model: number | string; tokens: number | string }[]): ProfileTotal[] =>
  profilesOut(new Map(rows.map((p) => [p.profile, [Number(p.agent), Number(p.model), Math.round(Number(p.tokens))]])));

/**
 * How far this viewer may be answered from the sums of whole days, where they don't see every bot. A day's sums of a
 * folder that bots share are kept from them, and its spans are not: so the days that still have spans are counted from
 * those, and the list of commands says the same. `own` is whether a bot's own sums say all of it.
 */
async function summed(tx: Tx, scope: TimeScope): Promise<{ own: boolean; until: number }> {
  const hidden = await hiddenHere(tx);
  const all = { own: true, until: Number.POSITIVE_INFINITY };
  if (hidden === NOTHING) return all;
  const bot = scope.kind === "project" || scope.kind === "lead" ? scope.projectRef : undefined;
  if (bot && !sharesFolder(hidden, bot)) return all;
  const [oldest] = await tx<{ hour: string | null }[]>`select min(hour) as hour from time_hours`;
  return { own: !bot, until: oldest?.hour == null ? all.until : Math.floor(Number(oldest.hour) / 24) * DAY };
}

/** Only what the asker sees, counts too: the Time page adds up the bots of whoever looks. */
async function fastBreakdown(
  tx: Tx,
  scope: TimeScope,
  since: number,
  until: number,
  now: number,
  role: string | undefined,
  cmp: [number, number] | undefined,
  kept?: KeptPaths,
): Promise<ToolMap["time_breakdown"]["output"] | undefined> {
  const sc = fastScopeClause(scope, role, 3);
  if (!sc) return undefined;
  const [scopeSql, scopeArgs] = sc;
  const [openSql, openArgs] = fastScopeClause(scope, role, 4)!;
  const sums = await summed(tx, scope);
  const whole = wholeDays(scope, role, since, Math.min(until, sums.until));
  const rScope = rollupScope(scope);
  const cmpWhole = cmp && wholeDays(scope, role, cmp[0], Math.min(cmp[1], sums.until));
  const project = scope.kind === "project" && role === undefined && sums.own ? scope.projectRef : undefined;
  const effectiveRole = scope.kind === "lead" ? (role === undefined || role === "lead" ? "lead" : role) : role;

  const [scopeSum, cmpScopeSum, rollupRows, cmpRollupRows, openWholeRows, cmpOpenWholeRows, orders, cmpOrders, settings] = await together(
    sums.own ? scopeBreakdownSummary(tx, scope, role, since, until, whole, MAX_ROWS) : Promise.resolve(undefined),
    cmp && sums.own ? scopeBreakdownSummary(tx, scope, role, cmp[0], cmp[1], cmpWhole) : Promise.resolve(undefined),
    rScope && whole ? rollupTotals(tx, rScope[0], rScope[1], whole[0] / DAY, whole[1] / DAY) : Promise.resolve([]),
    cmp && rScope && cmpWhole ? rollupTotals(tx, rScope[0], rScope[1], cmpWhole[0] / DAY, cmpWhole[1] / DAY) : Promise.resolve([]),
    rScope && whole ? openWholeTotalsQuery(tx, whole[0], whole[1], until, openSql, openArgs) : Promise.resolve([]),
    cmp && rScope && cmpWhole ? openWholeTotalsQuery(tx, cmpWhole[0], cmpWhole[1], cmp[1], openSql, openArgs) : Promise.resolve([]),
    ordersIn(tx, scope, since, until),
    cmp ? ordersIn(tx, scope, cmp[0], cmp[1]) : Promise.resolve([]),
    retentionAndBytes(tx),
  );

  const buildTotals = (rollups: [Category, SpanKind, number, number][], partials: { k: number; ms: number; n: number }[]) => {
    const { add, out } = totalsFold();
    for (const [cat, kind, ms, n] of rollups) if (!isDetail(kind)) add(cat, kind, ms, n);
    for (const r of partials) {
      const kind = kindOf(r.k) ?? "runner.other";
      if (!isDetail(kind)) add(categoryOf(kind), kind, r.ms, r.n);
    }
    return out();
  };

  // Fast summary path: finished days & hours answered every detail section with zero raw span scans.
  if (scopeSum && scopeSum.extras) {
    const extras = scopeSum.extras;
    const cmpPartialRows = cmpScopeSum
      ? cmpScopeSum.partials
      : cmp
        ? (await partialTotalsQuery(tx, cmp[0], cmp[1], cmpWhole, scopeSql, scopeArgs)).map((r) => ({ k: Number(r.k), ms: Number(r.ms), n: Number(r.n) }))
        : [];
    const { agent, cats } = buildTotals(rollupRows, [...scopeSum.partials, ...openWholeRows]);
    const wallMs = wallFromOrders(orders, since, until);

    const ciRows: CiLeanRow[] =
      extras.ci === false
        ? []
        : extras.ci.map((c) => ({
            start_ms: String(c[0]),
            end_ms: c[1] === null ? null : String(c[1]),
            workstream_id: c[2],
            chk: c[3],
          }));
    const ciOrderIds = new Set<string>();
    for (let i = 0; i < ciRows.length; i++) {
      const w = ciRows[i]!.workstream_id;
      if (w !== null) ciOrderIds.add(w);
    }
    const candidateIds = breakdownCandidateLabelIds(extras, until);
    const [ciPathSegs, labelsById] = await together(ciPaths(tx, orders, now, ciOrderIds, kept), fetchLabelsById(tx, candidateIds));

    const profiles = profileTotals(scopeSum.profiles);

    const topCmds = finalizeTopCommands(extras, labelsById, until);
    const repStats = finalizeRepeated(extras, labelsById, until, until, effectiveRole);
    const waitStats = finalizeHumanWait(extras, until);

    const seenGapIds = new Set<number>();
    const mergedGaps: { id: number; startMs: number; endMs: number | null; lane: string; machineId: string | null; srcKey: string; count: number | null }[] = [];
    const pushGap = (g: readonly [number, number, number | null, string, string | null, string, number | null, string | null]) => {
      if (seenGapIds.has(g[0])) return;
      if ((g[2] ?? until) < since) return;
      seenGapIds.add(g[0]);
      mergedGaps.push({ id: g[0], startMs: g[1], endMs: g[2], lane: g[3], machineId: g[4], srcKey: g[5], count: g[6] });
    };
    if (scopeSum.lookbackGaps) for (let i = 0; i < scopeSum.lookbackGaps.length; i++) pushGap(scopeSum.lookbackGaps[i]!);
    if (extras.gaps !== false) for (let i = 0; i < extras.gaps.length; i++) pushGap(extras.gaps[i]!);
    mergedGaps.sort((a, b) => a.id - b.id);
    const topGaps = mergedGaps.slice(0, 50);
    const gapLightRows: Row[] = topGaps.map((g) => ({
      id: g.id,
      kind: "gap",
      startMs: g.startMs,
      endMs: g.endMs ?? Math.max(until, g.startMs),
      exclMs: 0,
      lane: g.lane,
      status: "ok",
      ...(g.machineId !== null ? { machineId: g.machineId } : {}),
      extra: g.count !== null ? { count: g.count } : {},
    }));
    const gapLightMetas: Meta[] = topGaps.map((g) => ({ srcKey: g.srcKey, open: g.endMs === null }));
    const cov = await coverage(tx, scope, { rows: gapLightRows, metas: gapLightMetas, truncated: !!scopeSum.excluded }, undefined, since, now, settings.retentionDays);

    let compare: { since: string; until: string; wallMs: number; agentMs: number; byCategory: CategoryTotal[] } | undefined;
    if (cmp) {
      const cmpBuilt = buildTotals(cmpRollupRows, [...cmpPartialRows, ...cmpOpenWholeRows]);
      compare = {
        since: isoMs(cmp[0]),
        until: isoMs(cmp[1]),
        wallMs: Math.max(wallFromOrders(cmpOrders, cmp[0], cmp[1]), 0),
        agentMs: Math.max(cmpBuilt.agent, 0),
        byCategory: cmpBuilt.cats,
      };
    }

    return {
      wallMs: Math.max(wallMs, 0),
      agentMs: Math.max(agent, 0),
      byCategory: cats,
      ...(profiles.length > 0 ? { byProfile: profiles } : {}),
      topCommands: topCmds,
      repeated: repStats,
      ciChecks: fastCiChecks(ciRows, ciPathSegs, until),
      humanWait: waitStats,
      retentionDays: settings.retentionDays,
      storedBytes: settings.storedBytes,
      coverage: cov,
      ...(scopeSum.excluded ? { truncated: true } : {}),
      ...(compare ? { compare } : {}),
      next: "time_insights reads the same spans for findings; time_spans lists them.",
    };
  }

  // Fallback path (before summaries are built, or when an hour overflowed its command/CI/gap cap).
  const [summary, comparison] = await together(
    scopeSum ? Promise.resolve(scopeSum) : project ? projectSummary(tx, project, since, until, whole, MAX_ROWS) : Promise.resolve(undefined),
    cmpScopeSum ? Promise.resolve(cmpScopeSum) : project && cmp ? projectSummary(tx, project, cmp[0], cmp[1], cmpWhole) : Promise.resolve(undefined),
  );
  const [excluded] = summary ? [summary.excluded] : await tx.unsafe<{ start_ms: string; id: string }[]>(
    `select s.start_ms, s.id from time_spans s
     where s.start_ms >= $1 and s.start_ms < $2${scopeSql}
     order by s.start_ms desc, s.id desc offset ${MAX_ROWS} limit 1`,
    [since, until, ...scopeArgs],
  );
  const detailSql = excluded ? `${scopeSql} and (s.start_ms, s.id) > ($${scopeArgs.length + 3}, $${scopeArgs.length + 4})` : scopeSql;
  const detailArgs = excluded ? [...scopeArgs, excluded.start_ms, excluded.id] : scopeArgs;
  const detailStart = Number(excluded?.start_ms ?? since);
  const commands = (from: number, to: number) => tx.unsafe<CmdLeanRow[]>(
    `select s.id, s.kind, s.start_ms, s.end_ms, s.thread_id, s.task_id, s.label_id, s.exit_code, s.status
     from time_spans s
     where s.start_ms >= $1 and s.start_ms < $2 and s.kind in (10, 12, 17)${detailSql}`,
    [from, to, ...detailArgs],
  );

  const [
    profileRows,
    partialRows,
    cmdRows,
    ciRows,
    waitRows,
    gapRows,
    cmpPartialRows,
  ] = await together(
    summary ? Promise.resolve(summary.profiles) : tx.unsafe<{ profile: string; agent: string; model: string; tokens: string }[]>(
      `select s.profile,
         sum(case when s.kind not in (1, 54, 55, 61) then coalesce(s.excl_ms, greatest(greatest($2::bigint, s.start_ms) - s.start_ms, 0)) else 0 end) as agent,
         sum(case when s.kind in (2, 3, 4, 5) then coalesce(s.excl_ms, greatest(greatest($2::bigint, s.start_ms) - s.start_ms, 0)) else 0 end) as model,
         sum(case when s.extra is not null and strpos(s.extra, '"outputTokens"') > 0
           then round(coalesce((s.extra::jsonb ->> 'outputTokens')::double precision, 0))
           else 0 end) as tokens
       from time_spans s
       where s.start_ms >= $1 and s.start_ms < $2 and s.profile is not null${detailSql}
       group by s.profile`,
      [detailStart, until, ...detailArgs],
    ),
    summary ? Promise.resolve(summary.partials) : partialTotalsQuery(tx, since, until, whole, scopeSql, scopeArgs),
    project ? projectCommands(tx, project, detailStart, until, excluded, commands) : commands(detailStart, until),
    tx.unsafe<CiLeanRow[]>(
      `select s.start_ms, s.end_ms, s.workstream_id,
         case when s.extra is not null then s.extra::jsonb ->> 'check' else null end as chk
       from time_spans s
       where s.start_ms >= $1 and s.start_ms < $2 and s.kind = 54${detailSql}`,
      [detailStart, until, ...detailArgs],
    ),
    tx.unsafe<{ id: string; kind: string; start_ms: string; end_ms: string | null; extra: string | null }[]>(
      `select s.id, s.kind, s.start_ms, s.end_ms, s.extra
       from time_spans s
       where s.start_ms >= $1 and s.start_ms < $2 and s.kind in (40, 41)${detailSql}`,
      [detailStart, until, ...detailArgs],
    ),
    tx.unsafe<{ id: string; start_ms: string; end_ms: string | null; lane: string; machine_id: string | null; src_key: string; extra: string | null }[]>(
      `select s.id, s.start_ms, s.end_ms, s.lane, s.machine_id, s.src_key, s.extra
       from time_spans s
       where s.start_ms >= $1 and s.start_ms < $2 and coalesce(s.end_ms, $2) >= ${since} and s.kind = 61${detailSql}
       order by s.id + 0 asc limit 50`,
      [Number(excluded?.start_ms ?? since - DAY), until, ...detailArgs],
    ),
    comparison ? Promise.resolve(comparison.partials) : cmp ? partialTotalsQuery(tx, cmp[0], cmp[1], cmpWhole, scopeSql, scopeArgs) : Promise.resolve([]),
  );

  const { agent, cats } = buildTotals(
    rollupRows,
    [...partialRows.map((r) => ({ k: Number(r.k), ms: Number(r.ms), n: Number(r.n) })), ...openWholeRows],
  );
  const wallMs = wallFromOrders(orders, since, until);

  const ciOrderIds = new Set<string>();
  for (let i = 0; i < ciRows.length; i++) {
    const w = ciRows[i]!.workstream_id;
    if (w !== null) ciOrderIds.add(w);
  }
  const [ciPathSegs, labelsById] = await together(ciPaths(tx, orders, now, ciOrderIds, kept), commandLabels(tx, "breakdown", [cmdRows, until]));

  const profiles = profileTotals(profileRows);
  const topCmds = fastTopCommands(cmdRows, labelsById, until);
  const repStats = fastRepeated(cmdRows, labelsById, until);

  const toLightRow = (r: { id: string; kind: SpanKind; start_ms: string; end_ms: string | null; extra?: string | null; thread_id?: string; task_id?: string | null; workstream_id?: string | null; label?: string | null; lane?: string; machine_id?: string | null }): Row => {
    const start = Number(r.start_ms);
    return {
      id: Number(r.id),
      kind: r.kind,
      startMs: start,
      endMs: num(r.end_ms) ?? Math.max(until, start),
      exclMs: 0,
      lane: r.lane ?? "",
      status: "ok",
      ...(r.label != null ? { label: r.label } : {}),
      ...(r.thread_id !== undefined ? { threadId: r.thread_id } : {}),
      ...(r.task_id != null ? { taskId: r.task_id } : {}),
      ...(r.workstream_id != null ? { workstreamId: r.workstream_id } : {}),
      ...(r.machine_id != null ? { machineId: r.machine_id } : {}),
      extra: parseExtraObj(r.extra ?? null),
    };
  };

  const waitLight = waitRows.map((r) => toLightRow({ ...r, kind: kindOf(Number(r.kind)) ?? "wait.request" }));
  const gapLightRows = gapRows.map((r) => toLightRow({ ...r, kind: "gap" }));
  const gapLightMetas: Meta[] = gapRows.map((r) => ({ srcKey: r.src_key, open: r.end_ms === null }));
  const cov = await coverage(tx, scope, { rows: gapLightRows, metas: gapLightMetas, truncated: !!excluded }, undefined, since, now, settings.retentionDays);

  let compare: { since: string; until: string; wallMs: number; agentMs: number; byCategory: CategoryTotal[] } | undefined;
  if (cmp) {
    const cmpBuilt = buildTotals(
      cmpRollupRows,
      [...cmpPartialRows.map((r) => ({ k: Number(r.k), ms: Number(r.ms), n: Number(r.n) })), ...cmpOpenWholeRows],
    );
    compare = {
      since: isoMs(cmp[0]),
      until: isoMs(cmp[1]),
      wallMs: Math.max(wallFromOrders(cmpOrders, cmp[0], cmp[1]), 0),
      agentMs: Math.max(cmpBuilt.agent, 0),
      byCategory: cmpBuilt.cats,
    };
  }

  return {
    wallMs: Math.max(wallMs, 0),
    agentMs: Math.max(agent, 0),
    byCategory: cats,
    ...(profiles.length > 0 ? { byProfile: profiles } : {}),
    topCommands: topCmds,
    repeated: repStats,
    ciChecks: fastCiChecks(ciRows, ciPathSegs, until),
    humanWait: humanWait(waitLight),
    retentionDays: settings.retentionDays,
    storedBytes: settings.storedBytes,
    coverage: cov,
    ...(excluded ? { truncated: true } : {}),
    ...(compare ? { compare } : {}),
    next: "time_insights reads the same spans for findings; time_spans lists them.",
  };
}

function shortInsightLabel(label: string): string {
  let out = "";
  for (const ch of label) {
    if (out.length + ch.length > 150) return `${out}…`;
    out += ch;
  }
  return out;
}

function clipInsightMsg(m: string): string {
  let s = m;
  while (s.length > 600) s = s.slice(0, -1);
  return s || "-";
}

/**
 * Single-pass O(N) equivalent of `fleetd/hub/time/rules.ts` (`full_suite_repeat`, `repeat_no_change`, `slow_commands`)
 * over covering-index command rows, avoiding 21-column `readMeta`, `ORDER BY id DESC` disk sorts, and O(R*E) edit scans.
 */
function fastInsightCandidates(rows: readonly CmdLeanRow[], labels: ReadonlyMap<number, LabelInfo>, until: number): InsightCandidate[] {
  type CmdItem = { id: number; kind: number; startMs: number; dur: number; taskId: string | null; label: string; isFullSuite: boolean };
  const byThread = new Map<string, CmdItem[]>();
  const slowBy = new Map<string, { durs: number[]; total: number; spans: [number, number][] }>();
  const fullBy = new Map<string, { n: number; total: number; noEdit: number; spans: [number, number][] }>();

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    const kind = Number(r.kind);
    const id = Number(r.id);
    const startMs = Number(r.start_ms);
    if (kind === 12) {
      if (r.thread_id !== null) {
        let list = byThread.get(r.thread_id);
        if (!list) {
          list = [];
          byThread.set(r.thread_id, list);
        }
        list.push({ id, kind, startMs, dur: 0, taskId: null, label: "", isFullSuite: false });
      }
      continue;
    }
    if (r.label_id === null) continue;
    const info = labels.get(Number(r.label_id));
    if (!info) continue;
    const endMs = r.end_ms === null ? Math.max(until, startMs) : Number(r.end_ms);
    const d = Math.max(endMs - startMs, 0);
    const lab = info.text;

    let sl = slowBy.get(lab);
    if (!sl) {
      sl = { durs: [], total: 0, spans: [] };
      slowBy.set(lab, sl);
    }
    sl.durs.push(d);
    sl.total += d;
    sl.spans.push([startMs, id]);

    const isFull = kind === 10 && info.isFullSuite;
    if (isFull) {
      let fl = fullBy.get(lab);
      if (!fl) {
        fl = { n: 0, total: 0, noEdit: 0, spans: [] };
        fullBy.set(lab, fl);
      }
      fl.n += 1;
      fl.total += d;
      fl.spans.push([startMs, id]);
    }

    if (r.thread_id !== null) {
      let list = byThread.get(r.thread_id);
      if (!list) {
        list = [];
        byThread.set(r.thread_id, list);
      }
      list.push({ id, kind, startMs, dur: d, taskId: r.task_id, label: lab, isFullSuite: isFull });
    }
  }

  const out: InsightCandidate[] = [];

  // Process each thread once sorted by (startMs, isEdit, id) so edit_epoch matches `editedBetween(prev.startMs, cur.startMs)` exactly.
  const repeatCandidates: InsightCandidate[] = [];
  for (const [thread, items] of byThread) {
    items.sort((a, b) => a.startMs - b.startMs || (a.kind === 12 ? 1 : 0) - (b.kind === 12 ? 1 : 0) || a.id - b.id);
    let epoch = 0;
    const lastFullEpoch = new Map<string, number>();
    const streakBy = new Map<string, { curEpoch: number; cur: CmdItem[]; best: CmdItem[] }>();

    for (let i = 0; i < items.length; i++) {
      const it = items[i]!;
      if (it.kind === 12) {
        epoch += 1;
        continue;
      }
      if (it.isFullSuite) {
        const prevEpoch = lastFullEpoch.get(it.label);
        if (prevEpoch !== undefined && prevEpoch === epoch) {
          const fl = fullBy.get(it.label);
          if (fl) fl.noEdit += 1;
        }
        lastFullEpoch.set(it.label, epoch);
      }
      let st = streakBy.get(it.label);
      if (!st) {
        const arr = [it];
        streakBy.set(it.label, { curEpoch: epoch, cur: arr, best: arr });
      } else {
        if (st.curEpoch !== epoch) {
          st.curEpoch = epoch;
          st.cur = [it];
        } else {
          st.cur.push(it);
        }
        if (st.cur.length > st.best.length) st.best = st.cur;
      }
    }

    for (const [lab, st] of streakBy) {
      const best = st.best;
      if (best.length === 0) continue;
      let sum = 0;
      const spans: [number, number][] = [];
      for (let i = 0; i < best.length; i++) {
        const b = best[i]!;
        sum += b.dur;
        spans.push([b.startMs, b.id]);
      }
      const first = best[0]!;
      repeatCandidates.push({
        rule: "repeat_no_change",
        key: `${thread}|${lab}`,
        fired: best.length >= REPEAT_MIN_RUNS,
        label: lab,
        threadId: thread,
        ...(first.taskId !== null ? { taskId: first.taskId } : {}),
        numbers: [
          ["runs", best.length],
          ["total_ms", sum],
        ],
        spans,
        weight: sum,
      });
    }
  }

  // 1. full_suite_repeat
  for (const [lab, fl] of fullBy) {
    out.push({
      rule: "full_suite_repeat",
      key: lab,
      fired: fl.n >= FULL_SUITE_MIN_RUNS && fl.total >= FULL_SUITE_MIN_TOTAL,
      label: lab,
      numbers: [
        ["runs", fl.n],
        ["total_ms", fl.total],
        ["no_edit", fl.noEdit],
      ],
      spans: fl.spans,
      weight: fl.total,
    });
  }

  // 2. repeat_no_change
  for (const c of repeatCandidates) out.push(c);

  // 3. slow_commands
  const slowSorted = [...slowBy.entries()].sort((a, b) => b[1].total - a[1].total || cmpStr(a[0], b[0]));
  for (let i = 0; i < slowSorted.length; i++) {
    const [lab, sl] = slowSorted[i]!;
    const fired = i < SLOW_TOP && sl.total >= SLOW_MIN_TOTAL;
    // Compute p50 eagerly only when fired or small, or lazily on demand — p50 on durs is fast once per unique label.
    const med = p50(sl.durs);
    out.push({
      rule: "slow_commands",
      key: lab,
      fired,
      label: lab,
      numbers: [
        ["runs", sl.durs.length],
        ["total_ms", sl.total],
        ["p50_ms", med],
      ],
      spans: sl.spans,
      weight: sl.total,
    });
  }

  return out;
}

function materializeInsight(c: InsightCandidate, titles: ReadonlyMap<string, string>, overrideNumbers?: [string, number][]): Insight {
  const nums = overrideNumbers ?? c.numbers;
  const sorted = [...c.spans].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const spanIds: number[] = [];
  for (let i = 0; i < sorted.length && spanIds.length < MAX_SPAN_IDS; i++) {
    if (i === 0 || sorted[i]![0] !== sorted[i - 1]![0] || sorted[i]![1] !== sorted[i - 1]![1]) spanIds.push(sorted[i]![1]);
  }
  let msg: string;
  if (c.rule === "full_suite_repeat") {
    const runs = c.numbers[0]![1];
    const sum = c.numbers[1]![1];
    const k = c.numbers[2]![1];
    msg = `agents ran the full test suite \`${shortInsightLabel(c.label)}\` ${runs}× (${fmtDur(sum)}); ${k} runs followed no edit since the previous run`;
  } else if (c.rule === "repeat_no_change") {
    const runs = c.numbers[0]![1];
    const sum = c.numbers[1]![1];
    let who: string;
    if (c.taskId !== undefined) {
      const title = titles.get(c.taskId);
      who = title === undefined ? c.taskId : `${c.taskId} ${title}`;
    } else {
      who = c.threadId !== undefined ? `thread ${c.threadId}` : "a session";
    }
    msg = `\`${shortInsightLabel(c.label)}\` ran ${runs}× in a row in ${who} with nothing changed between runs (${fmtDur(sum)})`;
  } else {
    const runs = c.numbers[0]![1];
    const sum = c.numbers[1]![1];
    const med = c.numbers[2]![1];
    msg = `\`${shortInsightLabel(c.label)}\`: ${runs}×, ${fmtDur(sum)}, median ${fmtDur(med)}`;
  }
  return {
    rule: c.rule,
    message: clipInsightMsg(msg),
    numbers: nums.slice(0, 12).map(([name, value]): InsightNumber => ({ name, value })),
    spanIds,
  };
}

/** Only what the asker sees: the Time page adds up the bots of whoever looks. */
async function fastInsights(
  tx: Tx,
  scope: TimeScope,
  since: number,
  until: number,
  cmp: [number, number] | undefined,
  role: string | undefined,
): Promise<Insight[] | undefined> {
  const sc = fastScopeClause(scope, role, 3);
  if (!sc) return undefined;
  const [scopeSql, scopeArgs] = sc;
  const byStrength = (a: InsightCandidate, b: InsightCandidate, wa: number, wb: number) => wb - wa || cmpStr(a.rule, b.rule) || cmpStr(a.key, b.key);

  const commands = (start: number, end: number) =>
    tx.unsafe<CmdLeanRow[]>(
      `select s.id, s.kind, s.start_ms, s.end_ms, s.thread_id, s.task_id, s.label_id
       from time_spans s
       where s.start_ms >= $1 and s.start_ms < $2 and s.kind in (10, 12, 17)${scopeSql}
       order by s.start_ms desc, s.id desc limit ${MAX_ROWS}`,
      [start, end, ...scopeArgs],
    );

  // The kept summaries hold every role together: one role's findings come from its commands.
  const kept = role === undefined && (await summed(tx, scope)).own;
  const [curSummary, cmpSummary] = await together(
    kept ? scopeInsightsSummary(tx, scope, since, until, MAX_ROWS) : Promise.resolve(undefined),
    cmp && kept ? scopeInsightsSummary(tx, scope, cmp[0], cmp[1], MAX_ROWS) : Promise.resolve(undefined),
  );

  let curCandidates: InsightCandidate[];
  let prevCandidates: InsightCandidate[] | undefined;
  let allLabels: Map<number, LabelInfo>;

  if (curSummary && (!cmp || cmpSummary)) {
    const labelIds = insightsCandidateLabelIds(
      [curSummary.core, until],
      ...(cmp && cmpSummary ? [[cmpSummary.core, cmp[1]] as [typeof cmpSummary.core, number]] : []),
    );
    allLabels = await fetchLabelsById(tx, labelIds);
    curCandidates = finalizeInsightCandidates(curSummary.core, allLabels, until, until);
    if (cmp && cmpSummary) prevCandidates = finalizeInsightCandidates(cmpSummary.core, allLabels, cmp[1], cmp[1]);
  } else {
    const [cmdRows, cmpCmdRows] = await together(
      curSummary ? Promise.resolve<CmdLeanRow[]>([]) : commands(since, until),
      !cmp || cmpSummary ? Promise.resolve<CmdLeanRow[]>([]) : commands(...cmp),
    );
    const idSet = new Set<number>();
    if (curSummary) for (const id of insightsCandidateLabelIds([curSummary.core, until])) idSet.add(id);
    if (cmp && cmpSummary) for (const id of insightsCandidateLabelIds([cmpSummary.core, cmp[1]])) idSet.add(id);
    allLabels =
      cmdRows.length > 0 || cmpCmdRows.length > 0
        ? await commandLabels(tx, "insights", [cmdRows, until], [cmpCmdRows, cmp?.[1] ?? until])
        : new Map<number, LabelInfo>();
    const missing = [...idSet].filter((id) => !allLabels.has(id));
    if (missing.length > 0) {
      for (const [id, info] of await fetchLabelsById(tx, missing)) allLabels.set(id, info);
    }
    curCandidates = curSummary ? finalizeInsightCandidates(curSummary.core, allLabels, until, until) : fastInsightCandidates(cmdRows, allLabels, until);
    if (cmp) prevCandidates = cmpSummary ? finalizeInsightCandidates(cmpSummary.core, allLabels, cmp[1], cmp[1]) : fastInsightCandidates(cmpCmdRows, allLabels, cmp[1]);
  }

  // Fetch exact `spanIds` on demand ONLY for the <= 15 fired `slow_commands` / `full_suite_repeat` winners
  // built from summaries, via one `LATERAL` index scan on `time_spans_by_label (team_id, label_id, start_ms)`.
  const fillLabelSpans = async (
    targets: InsightCandidate[],
    summary: typeof curSummary,
    pSince: number,
    pUntil: number,
  ) => {
    if (!summary || targets.length === 0) return;
    const lids: number[] = [];
    const flags: string[] = [];
    const byKey = new Map<string, InsightCandidate[]>();
    for (const c of targets) {
      if (!c.labelIds || c.labelIds.length === 0) continue;
      const onlyBash = c.rule === "full_suite_repeat";
      for (const lid of c.labelIds) {
        const k = `${lid}:${onlyBash ? 1 : 0}`;
        let list = byKey.get(k);
        if (!list) {
          list = [];
          byKey.set(k, list);
          lids.push(lid);
          flags.push(onlyBash ? "t" : "f");
        }
        list.push(c);
      }
    }
    if (lids.length === 0) return;
    const startBound = summary.cutoff ? summary.cutoff[0] : pSince;
    const pLids = scopeArgs.length + 3;
    const pFlags = scopeArgs.length + 4;
    const extraCut = summary.cutoff ? ` and (s.start_ms, s.id) >= ($${pFlags + 1}, $${pFlags + 2})` : "";
    const rows = await tx.unsafe<{ lid: string; only_bash: boolean; start_ms: string; id: string }[]>(
      `select u.lid, u.only_bash, s.start_ms, s.id
       from unnest(string_to_array($${pLids}, ',')::bigint[], string_to_array($${pFlags}, ',')::boolean[]) as u(lid, only_bash)
       cross join lateral (
         select s.start_ms, s.id
         from time_spans s
         where s.label_id = u.lid
           and s.start_ms >= $1 and s.start_ms < $2
           and ((u.only_bash and s.kind = 10) or (not u.only_bash and s.kind in (10, 17)))${scopeSql}${extraCut}
         order by s.start_ms asc, s.id asc
         limit ${MAX_SPAN_IDS}
       ) s`,
      [startBound, pUntil, ...scopeArgs, lids.join(","), flags.join(","), ...(summary.cutoff ? [summary.cutoff[0], summary.cutoff[1]] : [])],
    );
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]!;
      const list = byKey.get(`${r.lid}:${r.only_bash ? 1 : 0}`);
      if (!list) continue;
      const pair: [number, number] = [Number(r.start_ms), Number(r.id)];
      for (let j = 0; j < list.length; j++) list[j]!.spans.push(pair);
    }
  };

  if (!cmp) {
    const fired = curCandidates
      .filter((c) => c.fired)
      .sort((a, b) => byStrength(a, b, a.weight, b.weight))
      .slice(0, MAX_INSIGHTS);
    const taskIds = [...new Set(fired.flatMap((c) => (c.rule === "repeat_no_change" && c.taskId !== undefined ? [c.taskId] : [])))];
    const [titles] = await together(
      taskIds.length > 0 ? taskTitles(tx, taskIds) : Promise.resolve(new Map<string, string>()),
      fillLabelSpans(fired.filter((c) => c.labelIds !== undefined), curSummary, since, until),
    );
    return fired.map((c) => materializeInsight(c, titles));
  }

  const keyOf = (c: InsightCandidate) => `${c.rule}\u0000${c.key}`;
  const cur = new Map(curCandidates.map((c) => [keyOf(c), c]));
  const prev = new Map((prevCandidates ?? []).map((c) => [keyOf(c), c]));
  const keys = [...new Set([...[...cur.entries(), ...prev.entries()].filter(([, c]) => c.fired).map(([k]) => k)])].sort(cmpStr);
  const zeros = (n: [string, number][]): [string, number][] => n.map(([k]) => [k, 0]);
  const found = keys.map((k): [number, InsightCandidate, [string, number][], InsightCandidate | undefined, FiredIn] => {
    const c = cur.get(k);
    const p = prev.get(k);
    const fired: FiredIn = c?.fired && p?.fired ? "both" : c?.fired ? "current" : "compare";
    const shown = (fired === "compare" ? p : c) as InsightCandidate;
    const mainNums = c ? c.numbers : zeros(shown.numbers);
    return [Math.max(c?.weight ?? 0, p?.weight ?? 0), shown, mainNums, p, fired];
  });
  // Summaries drop strictly-interior `repeat_no_change` streaks with n < 3. If a winner fired in one period
  // and its thread had edits in the non-firing period, resolve exact non-firing numbers for those threads before
  // ranking/slicing so both compare numbers and top-30 ordering match the direct path (0 queries in the normal case).
  const fillMissing = async (
    which: "cur" | "prev",
    summary: NonNullable<typeof curSummary>,
    pSince: number,
    pUntil: number,
  ) => {
    const editedThreads = new Set<string>();
    for (let i = 0; i < summary.core.threads.length; i++) {
      const t = summary.core.threads[i]!;
      if (t[1] === 1) editedThreads.add(t[0]);
    }
    const wantThreads = new Set<string>();
    for (const [, shown, , , fired] of found) {
      if (shown.rule !== "repeat_no_change" || shown.threadId === undefined) continue;
      if (which === "prev" && fired === "current" && editedThreads.has(shown.threadId)) wantThreads.add(shown.threadId);
      if (which === "cur" && fired === "compare" && editedThreads.has(shown.threadId)) wantThreads.add(shown.threadId);
    }
    if (wantThreads.size === 0) return;
    const threadList = [...wantThreads];
    const startBound = summary.cutoff ? summary.cutoff[0] : pSince;
    const extraCut = summary.cutoff ? ` and (s.start_ms, s.id) >= ($${scopeArgs.length + 4}, $${scopeArgs.length + 5})` : "";
    const rows = await tx.unsafe<CmdLeanRow[]>(
      `select s.id, s.kind, s.start_ms, s.end_ms, s.thread_id, s.task_id, s.label_id
       from time_spans s
       where s.start_ms >= $1 and s.start_ms < $2 and s.kind in (10, 12, 17)
         and s.thread_id = any(string_to_array($${scopeArgs.length + 3}, ','))${scopeSql}${extraCut}`,
      [startBound, pUntil, ...scopeArgs, threadList.join(","), ...(summary.cutoff ? [summary.cutoff[0], summary.cutoff[1]] : [])],
    );
    const resolved = new Map(fastInsightCandidates(rows, allLabels, pUntil).map((c) => [keyOf(c), c]));
    for (const item of found) {
      const k = keyOf(item[1]);
      const hit = resolved.get(k);
      if (!hit) continue;
      if (which === "prev" && item[4] === "current") {
        item[3] = hit;
        item[0] = Math.max(cur.get(k)?.weight ?? 0, hit.weight);
      }
      if (which === "cur" && item[4] === "compare") {
        item[2] = hit.numbers;
        item[0] = Math.max(hit.weight, prev.get(k)?.weight ?? 0);
      }
    }
  };
  await together(
    curSummary ? fillMissing("cur", curSummary, since, until) : Promise.resolve(),
    cmpSummary ? fillMissing("prev", cmpSummary, cmp[0], cmp[1]) : Promise.resolve(),
  );
  found.sort((a, b) => byStrength(a[1], b[1], a[0], b[0]));
  const top = found.slice(0, MAX_INSIGHTS);
  const taskIds = [...new Set(top.flatMap(([, shown]) => (shown.rule === "repeat_no_change" && shown.taskId !== undefined ? [shown.taskId] : [])))];
  const curSpanTargets = top.filter(([, shown, , , fired]) => fired !== "compare" && shown.labelIds !== undefined).map(([, shown]) => shown);
  const cmpSpanTargets = top.filter(([, shown, , , fired]) => fired === "compare" && shown.labelIds !== undefined).map(([, shown]) => shown);
  const [titles] = await together(
    taskIds.length > 0 ? taskTitles(tx, taskIds) : Promise.resolve(new Map<string, string>()),
    fillLabelSpans(curSpanTargets, curSummary, since, until),
    fillLabelSpans(cmpSpanTargets, cmpSummary, cmp[0], cmp[1]),
  );
  return top.map(([, shown, mainNums, p, fired]) => ({
    ...materializeInsight(shown, titles, mainNums),
    compare: (p ? p.numbers : zeros(shown.numbers)).slice(0, 12).map(([name, value]): InsightNumber => ({ name, value })),
    firedIn: fired,
  }));
}

async function reading(tx: Tx, caller: Caller, now: number): Promise<Reading> {
  return { tx, caller, now };
}

export async function timeSpans(tx: Tx, caller: Caller, input: ToolMap["time_spans"]["input"], now: number): Promise<ToolMap["time_spans"]["output"]> {
  const j = await reading(tx, caller, now);
  const [since, until] = period(input.since, input.until, now);
  const limit = input.limit ?? 200;
  const scope = narrow(input.scope, input.filters);
  const role = input.filters?.role;
  const { ids, label } = input;
  await check(tx, caller, scope);
  const f: Filter = filterOf(scope, since, until);
  if (role !== undefined) f.role = role;
  if (input.kinds) f.kinds = input.kinds;
  if (input.afterId !== undefined) f.afterId = input.afterId;
  if (ids) f.ids = ids;
  if (input.check !== undefined) {
    f.check = input.check;
    // Only CI checks have the name, and the kind in the statement's own text keeps a kept plan on their index.
    f.kind = "ci.check";
  }
  // Every run of a command the breakdown lists, whether or not it is slow enough to be a finding.
  const command = input.rule === "slow_commands" && label !== undefined;
  // A command's or a check's runs are the ones the breakdown counts: those that started in the period.
  if (command || input.check !== undefined) f.startFrom = since;
  let rows: [Row, Meta][];
  if (input.rule !== undefined && !ids && !command) {
    const l = readable(j, await load(tx, scope, since, until, role, { kinds: INSIGHT_KINDS }));
    const { input: ri, metas } = await ruleInput(tx, l, since, until);
    const after = f.afterId ?? 0;
    const wanted = new Set(ruleSpans(ri, input.rule).filter((i) => i > after));
    rows = ri.rows
      .map((r, i): [Row, Meta] => [r, metas[i] as Meta])
      .filter(([r]) => wanted.has(r.id) && (label === undefined || r.label === label))
      .sort(([a], [b]) => a.id - b.id)
      .slice(0, limit + 1);
  } else {
    if (label !== undefined) f.labelIds = await labelIdsOf(tx, label);
    if (command) f.kinds = ["tool.bash", "git"];
    const every = scope.kind === "fleet" && !input.kinds && !ids && label === undefined && role === undefined && input.check === undefined;
    const nearby = every && input.afterId !== undefined ? input.afterId + 8 * (limit + 1) : undefined;
    rows = await readMeta(tx, f, limit + 1, nearby);
  }
  rows = rows.filter(([r]) => mayRead(j, r));
  const cov = await coverage(tx, scope, { rows: rows.map(([r]) => r), metas: rows.map(([, m]) => m), truncated: false }, undefined, since, now);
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

export async function timeBreakdown(
  tx: Tx,
  caller: Caller,
  input: ToolMap["time_breakdown"]["input"],
  now: number,
  kept?: KeptPaths,
): Promise<ToolMap["time_breakdown"]["output"]> {
  const j = await reading(tx, caller, now);
  const [since, until] = period(input.since, input.until, now);
  const cmp = input.compare ? period(input.compare.since, input.compare.until, now) : undefined;
  const role = input.filters?.role;
  const scope = narrow(input.scope, input.filters);
  await check(tx, caller, scope);
  const fast = await fastBreakdown(tx, scope, since, until, now, role, cmp, kept);
  if (fast) return fast;
  let compare: { since: string; until: string; wallMs: number; agentMs: number; byCategory: CategoryTotal[] } | undefined;
  if (cmp) {
    const p = await periodBreakdown(j, scope, cmp[0], cmp[1], role);
    compare = { since: isoMs(cmp[0]), until: isoMs(cmp[1]), wallMs: Math.max(p.wall, 0), agentMs: Math.max(p.agent, 0), byCategory: p.cats };
  }
  const orders = await ordersIn(tx, scope, since, until);
  const [{ l, wall: wallMs, agent, cats }, ps, settings] = await together(
    periodBreakdown(j, scope, since, until, role, orders),
    paths(tx, scope, since, until, now, orders, kept),
    retentionAndBytes(tx),
  );
  const inPeriod = l.rows.filter((r) => r.startMs >= since && r.startMs < until);
  const path = scope.kind === "order" ? ps.find(([w]) => w === scope.workstreamId)?.[1] : undefined;
  const cov = await coverage(tx, scope, l, path, since, now, settings.retentionDays);
  const profiles = byProfile(l, since, until);
  return {
    wallMs: Math.max(wallMs, 0),
    agentMs: Math.max(agent, 0),
    byCategory: cats,
    ...(profiles.length > 0 ? { byProfile: profiles } : {}),
    topCommands: topCommands(inPeriod),
    repeated: repeated(inPeriod),
    ciChecks: ciChecks(
      inPeriod,
      ps.map(([w, p]) => [w, ciOf(p)]),
    ),
    humanWait: humanWait(inPeriod),
    ...(path ? { criticalPath: forOutput(path) } : {}),
    retentionDays: settings.retentionDays,
    storedBytes: settings.storedBytes,
    coverage: cov,
    ...(compare ? { compare } : {}),
    next: "time_insights reads the same spans for findings; time_spans lists them.",
    ...(l.truncated ? { truncated: true } : {}),
  };
}

export async function timeInsights(tx: Tx, caller: Caller, input: ToolMap["time_insights"]["input"], now: number): Promise<ToolMap["time_insights"]["output"]> {
  const j = await reading(tx, caller, now);
  const [since, until] = period(input.since, input.until, now);
  const cmp = input.compare ? period(input.compare.since, input.compare.until, now) : undefined;
  const scope = narrow(input.scope, input.filters);
  const role = input.filters?.role;
  await check(tx, caller, scope);
  const answer = (found: Insight[]) => ({
    next: "time_spans with rule lists every span a finding links to.",
    insights: found.slice(0, MAX_INSIGHTS),
    ...(role === undefined ? {} : { role }),
  });
  const fast = await fastInsights(tx, scope, since, until, cmp, role);
  if (fast !== undefined) return answer(fast);
  // Insight rules only inspect tool.bash, tool.edit, and git spans and never read `extra`.
  const opts = { kinds: INSIGHT_KINDS, noExtra: true };
  if (cmp) {
    const [curLoaded, prevLoaded] = await together(
      load(tx, scope, since, until, role, opts),
      load(tx, scope, cmp[0], cmp[1], role, opts),
    );
    const [cur, prev] = await together(
      ruleInput(tx, readable(j, curLoaded), since, until),
      ruleInput(tx, readable(j, prevLoaded), cmp[0], cmp[1]),
    );
    return answer(compareRules(cur.input, prev.input));
  }
  const cur = (await ruleInput(tx, readable(j, await load(tx, scope, since, until, role, opts)), since, until)).input;
  return answer(findInsights(cur));
}
