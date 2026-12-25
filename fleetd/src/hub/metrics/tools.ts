// `metrics_get`. A project's view covers its repos (the trains it owns, its
// Changes' repos and the merges it owns), with every landed change on them; the fleet's covers every repo a caller can
// read on some machine, each counted once. The two big reads (landed changes and touches) run on the read worker,
// each answering in one JSON text.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import type { GitHost, MetricsCoverage, MetricsDay, MetricsGetOutput, ProjectRef, RepoCoverage, RepoStale } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { allows } from "../auth/index.ts";
import { requireRole } from "../api/grants.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller, Registry } from "../api/registry.ts";
import { tableVersion } from "../store/table_version.ts";
import { isoMs, parseMs } from "../store/time.ts";
import { cursor as readCursor } from "../time/store.ts";
import * as compute from "./compute.ts";
import * as pipeline from "./pipeline.ts";
import type { ChartTouch } from "./rows.ts";
import { pipelineOfValues, pipelineSql, PIPELINE_COLUMN_LIST } from "./pipeline_store.ts";
import { read as readReviews } from "./escapes_store.ts";
import { EMPTY_SPAN_INDEX, ensurePiecePrefixMs, Identities, attributed, indexSpans, REVIEW_MAX_MS, sessionMinutesIndexed, TOUCH_SOURCE, type SpanIndex } from "./human.ts";
import * as store from "./store.ts";
import { sweepArea } from "./sweep.ts";
import { clock, zone } from "./zone.ts";
import { GIT_UNKNOWN, HAS_API, HOST_NAMES, HOSTS, INVISIBLE, MAX_MERGES, MAX_REPOS, NEXT } from "./rules.ts";

export { GIT_UNKNOWN, MAX_MERGES } from "./rules.ts";

const invalid = (message: string, fix?: string) => new ToolError("invalid", message, fix);

function msOf(t: string): number {
  const ms = parseMs(t);
  if (ms === undefined) throw invalid(`${t} is not an ISO time`);
  return ms;
}

/**
 * Every repo the metrics know, with the projects that have it: the trains they own, their Changes' repos, the merges
 * they own and their checkouts' origins.
 */
export function repoProjects(c: Database): compute.Projects {
  const out: compute.Projects = new Map();
  const rows = c
    .query<{ repo: string; m: string | null; p: string | null; github: number }, []>(
      `SELECT repo, machine_id AS m, project_id AS p, 1 AS github FROM trains
       UNION SELECT DISTINCT repo, machine_id, project_id, 1 FROM changes
       UNION SELECT DISTINCT repo, machine_id, project_id, 0 FROM metric_merges WHERE machine_id IS NOT NULL
       UNION SELECT repo, machine_id, project_id, 0 FROM metric_project_repos
       UNION SELECT repo, NULL, NULL, 0 FROM metric_repos`,
    )
    .all();
  for (const row of rows) {
    const repo = row.github ? store.githubRemote(row.repo) : row.repo;
    let refs = out.get(repo);
    if (!refs) out.set(repo, (refs = new Set()));
    if (row.m !== null && row.p !== null) refs.add(compute.pairKey(row.m, row.p));
  }
  return out;
}

/** The status area's freshness of a source, peeked (D355): as its view shows it. */
type FreshView = { asOfMs?: number; stale?: { sinceMs: number; reason: string } };
type Fresh = { view(source: string, nowMs: number): FreshView | undefined };

const line200 = (s: string) => compute.line(compute.headUtf16(s, 200), 200);

/** What each repo's figures were read from, and the repos whose reads are failing. */
function coverage(hub: Hub, repos: string[], stored: store.RepoRow[], knownSince: number | undefined, retainedFrom: number, now: number, tz: string): MetricsCoverage {
  const fresh = hub.peek<Fresh>("status_fresh");
  const covered: RepoCoverage[] = [];
  const stale: RepoStale[] = [];
  const byRepo = new Map(stored.map((r) => [r.repo, r]));
  for (const repo of repos.slice(0, MAX_REPOS)) {
    if (!compute.isRemoteRepo(repo)) continue;
    const row = byRepo.get(repo);
    // A train's repo is read by the train's GitHub calls.
    const trainRepo = store.trainRepo(repo);
    const seen = trainRepo === undefined ? undefined : fresh?.view(`github:${trainRepo}`, now);
    const storedHost: GitHost | undefined = row ? HOSTS[row.host] : seen ? "github" : undefined;
    if (storedHost === undefined) continue;
    // A host the sweep has no source for is read from git alone, and says what that can't know.
    const fromGit = row !== undefined && !HAS_API.has(row.host);
    const host: GitHost = fromGit ? "git" : storedHost;
    const reads = [seen?.asOfMs, row?.lastOkMs].filter((v): v is number => v !== undefined);
    const lastRead = reads.length ? Math.max(...reads) : undefined;
    const failing: [number | undefined, string] | undefined = seen?.stale
      ? [seen.stale.sinceMs, seen.stale.reason]
      : row?.lastError !== undefined
        ? [lastRead, row.lastError]
        : undefined;
    if (failing) {
      const name = HOST_NAMES[host] ?? "Its git log";
      const [sinceMs, why] = failing;
      const reason = sinceMs === undefined ? `${name} not read yet: ${why}` : `${name} not read since ${clock(sinceMs, now, tz)}: ${why}`;
      stale.push({ repo, since: isoMs(sinceMs ?? now), reason: line200(reason) ?? "Not read from its git host" });
    }
    const branch = row?.defaultBranch !== undefined ? compute.line(row.defaultBranch, 255) : undefined;
    const known = row?.backfilledMs ?? knownSince;
    covered.push({
      repo,
      host,
      ...(branch === undefined ? {} : { defaultBranch: branch }),
      ...(lastRead === undefined ? {} : { lastRead: isoMs(lastRead) }),
      ...(known === undefined ? {} : { knownSince: isoMs(Math.max(known, retainedFrom)) }),
      ...(row?.partlyRead ? { partlyRead: true } : {}),
      ...(fromGit ? { unknown: GIT_UNKNOWN.flatMap((l) => line200(l) ?? []) } : {}),
    });
  }
  return { repos: covered, stale, invisible: INVISIBLE.flatMap((l) => line200(l) ?? []) };
}

/** The commit identity `fleetd init` wrote to `<home>/setup.json`, if any. */
function setupEmail(home: string): string | undefined {
  try {
    const v = JSON.parse(readFileSync(join(home, "setup.json"), "utf8")) as { gitIdentity?: { email?: unknown } };
    return typeof v.gitIdentity?.email === "string" ? v.gitIdentity.email : undefined;
  } catch {
    return undefined;
  }
}

const readsEverywhere = (caller: Caller) => caller.revokedAt === undefined && caller.grants.some((g) => g.machines === "*");

type ScopedTouches = {
  scopeKey: string;
  kept: ChartTouch[];
  prefixTouchSrc: Int32Array;
  prTouches: ChartTouch[];
  allPrTouches: compute.PrTouches;
  hasOutside: boolean;
  fleetd: SpanIndex;
  outside: SpanIndex;
  all: SpanIndex;
  byRepo?: Map<string, SpanIndex>;
  mergeItems: Map<number, import("../../shared/contracts.ts").MetricsMerge | null>;
};

const TOUCH_SRC_IDX: Record<string, number> = { chat: 0, reviews: 1, app: 2, sessions: 3, other: 4 };

type ChartEntry = {
  key: string;
  from: number;
  to: number;
  merges: store.MergeRow[];
  touches: ChartTouch[];
  pipes: Map<string, pipeline.PipelineRow>;
  scoped?: ScopedTouches;
};

/** Lightweight per-hub cache of `metrics_get` answers, invalidated whenever metric tables or source freshness change. */
const metricsCache = new WeakMap<Hub, Map<string, { sig: string; repos: string[]; out: MetricsGetOutput }>>();
const projectCache = new WeakMap<Hub, { sig: string; projects: compute.Projects }>();
const chartCache = new WeakMap<Hub, ChartEntry>();
const historyVersion = tableVersion("metrics", [
  "metric_merges", "metric_touches", "metric_pipeline", "metric_review_changes", "metric_reviews", "metric_findings", "metric_escapes",
  "metric_identities", "changes", "trains", "metric_project_repos", "metric_repos", "time_settings", "workstreams",
  "project_ask_orders", "project_asks", "project_settings",
]);

function callerScopeKey(caller: Caller): string {
  if (readsEverywhere(caller)) return "*";
  return caller.grants
    .map((g) => `${g.role}:${Array.isArray(g.machines) ? [...g.machines].sort().join(",") : g.machines}`)
    .sort()
    .join("|");
}

function metricsSignature(hub: Hub, c: Database, stored: store.RepoRow[], knownSince: number | undefined, now: number): string {
  const fresh = hub.peek<Fresh>("status_fresh");
  const repoSig = stored
    .map((r) => `${r.repo}:${r.host}:${r.defaultBranch ?? ""}:${r.lastOkMs ?? ""}:${r.lastError ?? ""}:${r.backfilledMs ?? ""}:${r.partlyRead ? 1 : 0}`)
    .join(";");
  const freshSig = stored
    .map((r) => {
      const tr = store.trainRepo(r.repo);
      const v = tr === undefined ? undefined : fresh?.view(`github:${tr}`, now);
      return v ? `${r.repo}:${v.asOfMs ?? ""}:${v.stale?.sinceMs ?? ""}:${v.stale?.reason ?? ""}` : "";
    })
    .filter(Boolean)
    .join(";");
  return `${historyVersion(c)}|${knownSince ?? ""}|${repoSig}|${freshSig}`;
}

async function chartRows(hub: Hub, sig: string, repos: string[], project: ProjectRef | undefined, since: number, until: number): Promise<ChartEntry> {
  const key = JSON.stringify([sig, repos, project?.machineId, project?.projectId]);
  const saved = chartCache.get(hub);
  if (saved?.key === key && saved.from <= since && saved.to >= until) return saved;
  const bucket = until - since >= store.DAY_MS ? 3_600_000 : 1;
  const from = Math.floor(since / bucket) * bucket;
  const to = Math.ceil(until / bucket) * bucket;
  const [mergeSql, mergeParams] = store.mergesSql(from, to, repos);
  const [touchSql, touchParams] = store.touchesSql(from, to + REVIEW_MAX_MS, project ? { project, repos } : undefined, "chart");
  const [pipeSql, pipeParams] = pipelineSql(from, to);
  const [mergeAnswer, touchAnswer, pipeAnswer] = await Promise.all([
    hub.db.read<{ j: string }>(store.asJson(mergeSql, store.MERGE_COLUMN_LIST), mergeParams),
    hub.db.read<{ j: string }>(touchSql, touchParams),
    hub.db.read<{ j: string }>(store.asJson(pipeSql, PIPELINE_COLUMN_LIST), pipeParams),
  ]);
  const merges = store.fromJson(mergeAnswer).map(store.mergeOfValues);
  const touches = store.fromJson(touchAnswer).map(store.chartTouch);
  const pipes = new Map(store.fromJson(pipeAnswer).map(pipelineOfValues).map((r) => [r.changeId, r]));
  const result: ChartEntry = { key, from, to, merges, touches, pipes };
  const chars = (mergeAnswer[0]?.j.length ?? 0) + (touchAnswer[0]?.j.length ?? 0) + (pipeAnswer[0]?.j.length ?? 0);
  if (merges.length + touches.length <= 50_000 && chars <= 8_000_000) chartCache.set(hub, result);
  return result;
}

function lowerBoundAtMs(touches: readonly ChartTouch[], target: number): number {
  let lo = 0;
  let hi = touches.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (touches[mid]!.atMs < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function sliceByAtMs(touches: readonly ChartTouch[], from: number, to: number): ChartTouch[] {
  const start = lowerBoundAtMs(touches, from);
  const end = lowerBoundAtMs(touches, to);
  return start >= end ? [] : touches.slice(start, end);
}

function getScopedTouches(
  chart: ChartEntry,
  scopeKey: string,
  projects: compute.Projects,
  p: ProjectRef | undefined,
  caller: Caller,
  everywhere: boolean,
  ids: Identities,
): ScopedTouches {
  if (chart.scoped?.scopeKey === scopeKey) return chart.scoped;
  const kept: ChartTouch[] = [];
  const prTouches: ChartTouch[] = [];
  let hasOutside = false;
  for (let i = 0; i < chart.touches.length; i++) {
    const t = chart.touches[i]!;
    const onRepo = t.repo !== undefined && projects.has(t.repo);
    let ok: boolean;
    if (onRepo) {
      ok = attributed(t, ids);
    } else {
      const project = t.machineId !== undefined && t.projectId !== undefined;
      const inScope = p
        ? project && t.machineId === p.machineId && t.projectId === p.projectId
        : project
          ? allows(caller, "read", t.machineId!)
          : everywhere;
      ok = inScope && attributed(t, ids);
    }
    if (!ok) continue;
    kept.push(t);
    if (t.repo !== undefined && t.prNumber !== undefined) prTouches.push(t);
    if (t.outside) hasOutside = true;
  }
  const fleetd = indexSpans(kept, (t) => !t.outside);
  const outside: SpanIndex = hasOutside ? indexSpans(kept, (t) => t.outside) : EMPTY_SPAN_INDEX;
  const all: SpanIndex = hasOutside ? indexSpans(kept) : fleetd;
  ensurePiecePrefixMs(all);
  const prefixTouchSrc = new Int32Array((kept.length + 1) * 5);
  for (let i = 0; i < kept.length; i++) {
    const prev = i * 5;
    const next = prev + 5;
    prefixTouchSrc[next] = prefixTouchSrc[prev]!;
    prefixTouchSrc[next + 1] = prefixTouchSrc[prev + 1]!;
    prefixTouchSrc[next + 2] = prefixTouchSrc[prev + 2]!;
    prefixTouchSrc[next + 3] = prefixTouchSrc[prev + 3]!;
    prefixTouchSrc[next + 4] = prefixTouchSrc[prev + 4]!;
    const src = TOUCH_SOURCE[kept[i]!.kind] ?? "other";
    const k = next + (TOUCH_SRC_IDX[src] ?? 4);
    prefixTouchSrc[k] = prefixTouchSrc[k]! + 1;
  }
  const allPrTouches = compute.prTouches(prTouches);
  let byRepo: Map<string, SpanIndex> | undefined;
  if (!p) {
    const reposOf = new Map<string, string[]>();
    for (const [repo, refs] of projects) {
      for (const k of refs) {
        let list = reposOf.get(k);
        if (!list) reposOf.set(k, (list = []));
        list.push(repo);
      }
    }
    const perRepo = new Map<string, ChartTouch[]>();
    const add = (repo: string, t: ChartTouch) => {
      let list = perRepo.get(repo);
      if (!list) perRepo.set(repo, (list = []));
      list.push(t);
    };
    for (let i = 0; i < kept.length; i++) {
      const t = kept[i]!;
      if (t.outside) continue;
      if (t.repo !== undefined) add(t.repo, t);
      else if (t.machineId !== undefined && t.projectId !== undefined) {
        const list = reposOf.get(compute.pairKey(t.machineId, t.projectId));
        if (list) for (let j = 0; j < list.length; j++) add(list[j]!, t);
      }
    }
    byRepo = new Map();
    for (const [repo, list] of perRepo) byRepo.set(repo, indexSpans(list));
  }
  const scoped: ScopedTouches = {
    scopeKey,
    kept,
    prefixTouchSrc,
    prTouches,
    allPrTouches,
    hasOutside,
    fleetd,
    outside,
    all,
    byRepo,
    mergeItems: new Map(),
  };
  chart.scoped = scoped;
  return scoped;
}

type WorkstreamSqlRow = {
  n: number;
  machine_id: string;
  project_id: string;
  client_request_id: string | null;
  automation_revision: string | null;
  state: string;
  requested_ms: number | null;
  requested_basis: string | null;
  title: string | null;
  created_at: string | null;
  updated_at: string | null;
  channel: string | null;
  source_by: string | null;
  source_at: string | null;
  has_bot_ask: number;
  has_starter: number;
  bot_archived: number;
  message_n: number | null;
};

async function readRequestOrders(
  hub: Hub,
  p: ProjectRef | undefined,
  caller: Caller,
  everywhere: boolean,
): Promise<compute.RequestOrderRow[]> {
  // Use the stamped chat time only when it identifies a single human message. Imported
  // order history has its own exact source key. Both lookups are indexed by project.
  const sql = `SELECT n, machine_id, project_id, client_request_id, automation_revision, state, requested_ms, requested_basis,
         json_extract(data, '$.title') AS title,
         json_extract(data, '$.createdAt') AS created_at,
         json_extract(data, '$.updatedAt') AS updated_at,
         json_extract(data, '$.source.channel') AS channel,
         json_extract(data, '$.source.by') AS source_by,
         json_extract(data, '$.source.at') AS source_at,
         json_extract(data, '$.startedBy') IS NOT NULL AS has_starter,
         EXISTS (SELECT 1 FROM project_ask_orders o JOIN project_asks a ON a.n = o.n
                 WHERE o.workstream_id = 'W' || w.n AND a.from_machine_id <> '') AS has_bot_ask,
         EXISTS (SELECT 1 FROM project_settings s WHERE s.machine_id = w.machine_id
                 AND s.project_id = w.project_id AND s.archived_ms IS NOT NULL) AS bot_archived,
         COALESCE(
           CASE WHEN requested_basis = 'chat' THEN (
             SELECT min(m.n) FROM chat_messages m
             WHERE m.machine_id = w.machine_id AND m.project_id = w.project_id AND m.created_ms = w.requested_ms
               AND json_extract(m.data, '$.author') = 'human' AND json_extract(m.data, '$.history') IS NULL
             HAVING count(*) = 1
           ) END,
           (SELECT m.n FROM chat_messages m WHERE m.machine_id = w.machine_id AND m.project_id = w.project_id
              AND m.source = 'order:W' || w.n)
         ) AS message_n
       FROM workstreams w
       WHERE state IN ('open', 'done', 'stopped')${p ? " AND machine_id = ?1 AND project_id = ?2" : ""}`;
  const params = p ? [p.machineId, p.projectId] : [];
  const raw = await hub.db.read<WorkstreamSqlRow>(sql, params);
  const out: compute.RequestOrderRow[] = [];
  for (const row of raw) {
    if (!p && !everywhere && !allows(caller, "read", row.machine_id)) continue;
    if (row.state !== "open" && row.state !== "done" && row.state !== "stopped") continue;
    const req = compute.requestedOf({
      requestedMs: row.requested_ms,
      requestedBasis: row.requested_basis,
      channel: row.channel,
      createdAt: row.created_at,
      sourceAt: row.source_at,
    });
    const closedMs = row.state === "open" ? undefined : (row.updated_at ? parseMs(row.updated_at) : undefined);
    out.push({
      workstreamId: `W${row.n}`,
      ...(row.title ? { title: row.title } : {}),
      projectRef: { machineId: row.machine_id, projectId: row.project_id },
      state: row.state,
      channel: row.channel ?? "app",
      ...(row.source_by ? { by: row.source_by } : {}),
      ...(row.client_request_id ? { clientRequestId: row.client_request_id } : {}),
      ...(row.automation_revision ? { automationRevision: row.automation_revision } : {}),
      hasBotAsk: !!row.has_bot_ask,
      hasStarter: !!row.has_starter,
      botArchived: !!row.bot_archived,
      ...(row.message_n === null ? {} : { messageId: `m${row.message_n}` }),
      requestedMs: req.requestedMs,
      requestedBasis: req.requestedBasis,
      ...(closedMs === undefined ? {} : { closedMs }),
    });
  }
  return out;
}

/** The titles of the orders these changes landed for. A bot's view also lists what other bots' orders landed in its repos. */
async function orderTitles(
  hub: Hub,
  merges: store.MergeRow[],
  orders: compute.RequestOrderRow[],
  caller: Caller,
  everywhere: boolean,
): Promise<Map<string, string>> {
  const known = new Map(orders.map((o) => [o.workstreamId, o.title]));
  const others = new Set(merges.flatMap((m) => (m.workstreamId === undefined || known.has(m.workstreamId) ? [] : [Number(m.workstreamId.slice(1))])));
  if (others.size > 0) {
    const rows = await hub.db.read<{ n: number; machine_id: string; title: string | null }>(
      "SELECT n, machine_id, json_extract(data, '$.title') AS title FROM workstreams WHERE n IN (SELECT value FROM json_each(?1))",
      [JSON.stringify([...others])],
    );
    for (const r of rows) if (r.title !== null && (everywhere || allows(caller, "read", r.machine_id))) known.set(`W${r.n}`, r.title);
  }
  const titles = new Map<string, string>();
  for (const [id, text] of known) {
    const title = text === undefined ? undefined : compute.line(compute.headUtf16(text, 200), 200);
    if (title) titles.set(id, title);
  }
  return titles;
}

export async function metricsGet(hub: Hub, caller: Caller, input: import("../../shared/contracts.ts").MetricsGetInput): Promise<MetricsGetOutput> {
  const p = input.projectRef;
  if (p) requireRole(caller, "read", p.machineId);
  const now = hub.clock.now();
  const tz = zone(input.tz);
  const until = Math.min(input.until === undefined ? now : msOf(input.until), now);
  let since = msOf(input.since);
  if (since >= until) throw invalid("since must be before until, and before now.", "Pass a since in the past, e.g. 30 days ago.");
  since = compute.clampSince(since, until, tz);
  const prevSince = compute.clampSince(since - (until - since), since, tz);
  const c = hub.db.conn;
  // The person's identities: those recorded (the host's signed-in login) and the commit identity setup wrote.
  const email = setupEmail(hub.config.home);
  const knownSince = readCursor(c, store.KNOWN_SINCE);
  const stored = store.repos(c);
  // Check cache BEFORE `repoProjects(c)` (which scans changes + metric_merges).
  const scopeStr = callerScopeKey(caller);
  const untilKey = input.until === undefined ? Math.floor(until / 60_000) : until;
  const cacheKey = `${scopeStr}|${p ? `${p.machineId}/${p.projectId}` : "*"}|${since}|${untilKey}|${tz}|${input.compare ? 1 : 0}|${email ?? ""}`;
  const sig = metricsSignature(hub, c, stored, knownSince, now);
  let map = metricsCache.get(hub);
  const cached = map?.get(cacheKey);
  if (cached && cached.sig === sig) {
    // Still nudge the sweep on cache hits so revisiting Factory requests fresh reads for these repos.
    sweepArea(hub).want(cached.repos);
    return input.until === undefined ? { ...cached.out, until: isoMs(until) } : cached.out;
  }
  const saved = projectCache.get(hub);
  const projects = saved?.sig === sig ? new Map(saved.projects) : repoProjects(c);
  if (saved?.sig !== sig) projectCache.set(hub, { sig, projects: new Map(projects) });
  const everywhere = readsEverywhere(caller);
  for (const [repo, refs] of projects) {
    const keep = p
      ? refs.has(compute.pairKey(p.machineId, p.projectId))
      : everywhere || [...refs].some((k) => allows(caller, "read", compute.pairOf(k)[0]));
    if (!keep) projects.delete(repo);
  }
  const repos = [...projects.keys()].sort();
  // A read asks the sweep for these repos' latest; it answers with what is stored now.
  sweepArea(hub).want(repos);
  const ids = new Identities([...store.identities(c), ...(email === undefined ? [] : [email])]);
  // The big reads, off the event loop: landed changes of both periods, pipeline rows, touches up to a review's
  // credit past `until` (one recorded then may have started before it), and workstreams for per-order request time.
  const [chart, orderRows] = await Promise.all([
    chartRows(hub, sig, repos, p, prevSince, until),
    readRequestOrders(hub, p, caller, everywhere),
  ]);
  const requests = compute.requestTime(orderRows, { since, until, prevSince, now: until });
  const touchScopeKey = `${scopeStr}|${email ?? ""}`;
  const scoped = getScopedTouches(chart, touchScopeKey, projects, p, caller, everywhere, ids);

  // `chart.merges` is sorted DESC by mergedMs.
  const cur: store.MergeRow[] = [];
  const curIdx: number[] = [];
  const prevRows: store.MergeRow[] = [];
  {
    const merges = chart.merges;
    let lo = 0;
    let hi = merges.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (merges[mid]!.mergedMs >= until) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < merges.length; i++) {
      const r = merges[i]!;
      if (r.mergedMs < prevSince) break;
      if (r.mergedMs >= since) {
        cur.push(r);
        curIdx.push(i);
      } else prevRows.push(r);
    }
  }

  const days = compute.days(since, until, tz);
  const prevDays = compute.days(prevSince, since, tz);
  const atFrom = prevSince;
  const atTo = until + REVIEW_MAX_MS;
  const curTouchStart = lowerBoundAtMs(scoped.kept, since);
  const curTouchEnd = lowerBoundAtMs(scoped.kept, until);
  const curTouchSlice: compute.TouchSlice = {
    touches: scoped.kept,
    start: curTouchStart,
    end: curTouchEnd,
    prefixSrc: scoped.prefixTouchSrc,
  };
  const prevTouchSlice: compute.TouchSlice = input.compare
    ? {
        touches: scoped.kept,
        start: lowerBoundAtMs(scoped.kept, prevSince),
        end: curTouchStart,
        prefixSrc: scoped.prefixTouchSrc,
      }
    : { touches: [], start: 0, end: 0 };
  const curPeriod: compute.Period = { rows: cur, touches: [], days };
  const prevPeriod: compute.Period = { rows: prevRows, touches: [], days: prevDays };
  // The original backfill may reach farther back than the merges still kept after pruning.
  const retainedFrom = now - store.retentionDays(c) * store.DAY_MS;
  const byRepo = new Map(stored.map((s) => [s.repo, s]));
  let knownFrom: number | undefined = retainedFrom;
  for (const r of repos) {
    const k = byRepo.get(r)?.backfilledMs ?? knownSince;
    if (k === undefined) {
      knownFrom = undefined;
      break;
    }
    knownFrom = Math.max(knownFrom, k);
  }
  const prevKnown = knownFrom !== undefined && knownFrom <= prevSince;
  const prT = scoped.prTouches;
  const samePrTouches = prT.length === 0 || (prT[0]!.atMs >= atFrom && prT[prT.length - 1]!.atMs < atTo);
  const onPrs = samePrTouches ? scoped.allPrTouches : compute.prTouches(sliceByAtMs(prT, atFrom, atTo));
  // The train's figures, for the landed changes in scope: a pipeline row is its Change's.
  const pipes = chart.pipes;
  const pipeFor = (id: string) => {
    const row = pipes.get(id);
    return row !== undefined && row.mergedMs >= prevSince && row.mergedMs < until ? row : undefined;
  };
  const pipeOf = (rows: store.MergeRow[]) => {
    const out: pipeline.PipelineRow[] = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]!;
      if (r.route === "train" && r.changeId !== undefined) {
        const pipe = pipeFor(r.changeId);
        if (pipe) out.push(pipe);
      }
    }
    return out;
  };
  const curPipes = pipeOf(cur);
  const prevPipes = prevKnown ? pipeOf(prevRows) : undefined;
  // Read fresh each time (an order can be renamed), so never kept on the cached merge items.
  const titles = await orderTitles(hub, cur, orderRows, caller, everywhere);
  const mergesOut: import("../../shared/contracts.ts").MetricsMerge[] = [];
  let mergesTotal = 0;
  for (let i = 0; i < cur.length; i++) {
    const r = cur[i]!;
    if (mergesOut.length < MAX_MERGES) {
      const mIdx = curIdx[i]!;
      let base = scoped.mergeItems.get(mIdx);
      if (base === undefined) {
        base = compute.mergeItem(r, scoped.allPrTouches) ?? null;
        scoped.mergeItems.set(mIdx, base);
      }
      if (base === null) continue;
      mergesTotal++;
      const pipe = r.changeId === undefined ? undefined : pipeFor(r.changeId);
      const hasPipe = pipe?.known === true && r.route === "train";
      const workstreamTitle = base.workstreamId === undefined ? undefined : titles.get(base.workstreamId);
      if (samePrTouches && !hasPipe && workstreamTitle === undefined) {
        mergesOut.push(base);
      } else {
        const touches = samePrTouches
          ? base.touches
          : Math.max(r.prNumber === undefined ? 0 : (onPrs.get(`${r.repo}#${r.prNumber}`) ?? 0), 0);
        mergesOut.push({
          ...base,
          touches,
          ...(workstreamTitle === undefined ? {} : { workstreamTitle }),
          ...(hasPipe ? { pipeline: pipeline.item(pipe!) } : {}),
        });
      }
    } else if (compute.isValidMergeRow(r)) {
      mergesTotal++;
    }
  }

  const curFleetd = sessionMinutesIndexed(scoped.fleetd, since, until, atFrom, atTo, true);
  const curOutside = scoped.hasOutside
    ? sessionMinutesIndexed(scoped.outside, since, until, atFrom, atTo, false).minutes
    : { totalMs: 0, lowMs: 0 };
  const curAllView = scoped.hasOutside
    ? sessionMinutesIndexed(scoped.all, since, until, atFrom, atTo, true).view
    : curFleetd.view;
  const minutes: compute.HumanMinutes = {
    fleetd: curFleetd.minutes,
    outside: curOutside,
    fleetdPieces: [],
    fleetdView: curFleetd.view,
    allView: curAllView,
  };

  let prevMinutes: compute.HumanMinutes | undefined;
  if (prevKnown || input.compare) {
    const needPrevAll = Boolean(input.compare);
    const prevFleetd = prevKnown || (needPrevAll && !scoped.hasOutside)
      ? sessionMinutesIndexed(scoped.fleetd, prevSince, since, atFrom, atTo, needPrevAll && !scoped.hasOutside)
      : { view: undefined, minutes: { totalMs: 0, lowMs: 0 } };
    const prevAllView = needPrevAll
      ? scoped.hasOutside
        ? sessionMinutesIndexed(scoped.all, prevSince, since, atFrom, atTo, true).view
        : prevFleetd.view
      : undefined;
    prevMinutes = {
      fleetd: prevFleetd.minutes,
      outside: { totalMs: 0, lowMs: 0 },
      fleetdPieces: [],
      fleetdView: prevFleetd.view,
      allView: prevAllView,
    };
  }

  const tiles = compute.tiles(curPeriod, prevKnown ? prevPeriod : undefined, minutes, prevMinutes);
  const reviews = readReviews(c, since, until, repos);
  const dayList = withPipeline(compute.dayList(curPeriod, minutes, curTouchSlice), days, curPipes);
  let repoHumanMs: Map<string, number> | undefined;
  if (!p && scoped.byRepo) {
    repoHumanMs = new Map();
    for (const [repo, idx] of scoped.byRepo) {
      repoHumanMs.set(repo, sessionMinutesIndexed(idx, since, until, atFrom, atTo, false).minutes.totalMs);
    }
  }
  const out: MetricsGetOutput = {
    since: isoMs(since),
    until: isoMs(until),
    tiles: curPipes.length > 0 || (prevPipes?.length ?? 0) > 0 ? { ...tiles, pipeline: pipeline.tiles(curPipes, days, prevPipes) } : tiles,
    days: dayList,
    ...(curPipes.length > 0 ? { ciJobs: pipeline.jobs(curPipes, prevPipes) } : {}),
    merges: mergesOut,
    mergesTotal,
    ...(p ? {} : { repos: compute.repoRows(curPeriod, projects, repoHumanMs).slice(0, MAX_REPOS) }),
    requests,
    ...(reviews ? { reviews } : {}),
    coverage: coverage(hub, repos, stored, knownSince, retainedFrom, now, tz),
    ...(input.compare
      ? { compare: { since: isoMs(prevSince), until: isoMs(since), days: withPipeline(compute.dayList(prevPeriod, prevMinutes, prevTouchSlice), prevDays, pipeOf(prevRows)) } }
      : {}),
    next: NEXT,
    ...(mergesTotal > MAX_MERGES ? { truncated: true } : {}),
  };
  if (!map) {
    map = new Map();
    metricsCache.set(hub, map);
  }
  if (map.size >= 24) map.clear();
  map.set(cacheKey, { sig, repos, out });
  return out;
}

/** Each day with the train's figures of the changes that landed in it, once the train has any in the range. */
function withPipeline(list: MetricsDay[], ds: compute.Day[], rows: pipeline.PipelineRow[]): MetricsDay[] {
  if (rows.length === 0) return list;
  const perDay = compute.byDay(rows, (r) => r.mergedMs, ds);
  return list.map((d, i) => (ds[i] === undefined ? d : { ...d, pipeline: pipeline.day(perDay[i] ?? []) }));
}

export function register(tools: Registry): void {
  tools.add("metrics_get", metricsGet);
}
