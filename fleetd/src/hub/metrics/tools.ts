// `metrics_get`. A project's view covers its repos (the trains it owns, its
// Changes' repos and the merges it owns), with every landed change on them; the fleet's covers every repo a caller can
// read on some machine, each counted once. The two big reads (landed changes and touches) run on the read worker,
// each answering in one JSON text.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import type { GitHost, MetricsCoverage, MetricsDay, MetricsGetOutput, RepoCoverage, RepoStale } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { allows } from "../auth/index.ts";
import { requireRole } from "../api/grants.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller, Registry } from "../api/registry.ts";
import { isoMs, parseMs } from "../store/time.ts";
import { cursor as readCursor } from "../time/store.ts";
import * as compute from "./compute.ts";
import * as pipeline from "./pipeline.ts";
import { pipelineOfValues, pipelineSql, PIPELINE_COLUMN_LIST } from "./pipeline_store.ts";
import { read as readReviews } from "./escapes_store.ts";
import { Identities, attributed, REVIEW_MAX_MS } from "./human.ts";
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

/** Lightweight per-hub cache of `metrics_get` answers, invalidated whenever metric tables or source freshness change. */
const metricsCache = new WeakMap<Hub, Map<string, { sig: string; repos: string[]; out: MetricsGetOutput }>>();

function callerScopeKey(caller: Caller): string {
  if (readsEverywhere(caller)) return "*";
  return caller.grants
    .map((g) => `${g.role}:${Array.isArray(g.machines) ? [...g.machines].sort().join(",") : g.machines}`)
    .sort()
    .join("|");
}

function metricsSignature(hub: Hub, c: Database, stored: store.RepoRow[], knownSince: number | undefined, now: number): string {
  const stats = c
    .query<
      {
        m: string;
        t: string;
        p: string;
        rc: string;
        rv: string;
        rf: string;
        re: string;
        ids: string;
        ch: string;
        tr: string;
        mpr: string;
      },
      []
    >(
      `SELECT
         (SELECT COUNT(*) || ',' || COALESCE(SUM(CASE WHEN route = 'train' THEN 1 WHEN route = 'skipped' THEN 2 ELSE 0 END), 0)
            || ',' || COALESCE(SUM(requested_ms), 0) || ',' || COALESCE(SUM(review_passed_ms), 0)
            || ',' || COALESCE(SUM(merged_ms), 0) || ',' || COALESCE(SUM(additions), 0) || ',' || COALESCE(SUM(deletions), 0)
            || ',' || COUNT(change_id) || ',' || COUNT(workstream_id) FROM metric_merges) AS m,
         (SELECT COUNT(*) || ',' || COALESCE(MAX(at_ms), 0) || ',' || COALESCE(SUM(credit_ms), 0) || ',' || COALESCE(SUM(end_ms), 0) FROM metric_touches) AS t,
         (SELECT COUNT(*) || ',' || COALESCE(SUM(known), 0) || ',' || COALESCE(SUM(review_ms + back_ms + queue_ms + ci_ms + merge_ms), 0)
            || ',' || COALESCE(SUM(conflicts + red_ci + reviews + blocking), 0) FROM metric_pipeline) AS p,
         (SELECT COUNT(*) || ',' || COALESCE(SUM(panel), 0) || ',' || COALESCE(SUM(reviews), 0) || ',' || COALESCE(SUM(checked), 0) FROM metric_review_changes) AS rc,
         (SELECT COUNT(*) || ',' || COALESCE(SUM(verdicts), 0) || ',' || COALESCE(SUM(blocking), 0) || ',' || COALESCE(SUM(tokens), 0) FROM metric_reviews) AS rv,
         (SELECT COUNT(*) || ',' || COALESCE(SUM(blocking), 0) || ',' || COUNT(outcome) FROM metric_findings) AS rf,
         (SELECT COUNT(*) || ',' || COALESCE(SUM(flagged), 0) || ',' || COALESCE(MAX(found_ms), 0) FROM metric_escapes) AS re,
         (SELECT COUNT(*) || ',' || COALESCE(GROUP_CONCAT(identity || ':' || src, ','), '') FROM (SELECT identity, src FROM metric_identities ORDER BY identity)) AS ids,
         (SELECT COUNT(*) || ',' || COALESCE(MAX(rowid), 0) FROM changes) AS ch,
         (SELECT COUNT(*) || ',' || COALESCE(MAX(rowid), 0) FROM trains) AS tr,
         (SELECT COUNT(*) || ',' || COALESCE(MAX(checked_ms), 0) FROM metric_project_repos) AS mpr`,
    )
    .get();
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
  return `v${store.metricsVersion(c)}|${stats?.m}|${stats?.t}|${stats?.p}|${stats?.rc}|${stats?.rv}|${stats?.rf}|${stats?.re}|${stats?.ids}|${stats?.ch}|${stats?.tr}|${stats?.mpr}|${knownSince ?? ""}|${repoSig}|${freshSig}`;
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
  const untilKey = input.until === undefined ? Math.floor(until / 60_000) : until;
  const cacheKey = `${callerScopeKey(caller)}|${p ? `${p.machineId}/${p.projectId}` : "*"}|${since}|${untilKey}|${tz}|${input.compare ? 1 : 0}|${email ?? ""}`;
  const sig = metricsSignature(hub, c, stored, knownSince, now);
  let map = metricsCache.get(hub);
  const cached = map?.get(cacheKey);
  if (cached && cached.sig === sig) {
    // Still nudge the sweep on cache hits so revisiting Factory requests fresh reads for these repos.
    sweepArea(hub).want(cached.repos);
    return input.until === undefined ? { ...cached.out, until: isoMs(until) } : cached.out;
  }
  const projects = repoProjects(c);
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
  // The big reads, off the event loop: landed changes of both periods, and touches up to a review's credit past
  // `until` (one recorded then may have started before it).
  const [mergeSql, mergeParams] = store.mergesSql(prevSince, until, repos);
  const [touchSql, touchParams] = store.touchesSql(prevSince, until + REVIEW_MAX_MS);
  const [pipeSql, pipeParams] = pipelineSql(prevSince, until);
  const [mergeAnswer, touchAnswer, pipeAnswer] = await Promise.all([
    hub.db.read<{ j: string }>(store.asJson(mergeSql, store.MERGE_COLUMN_LIST), mergeParams),
    hub.db.read<{ j: string }>(store.asJson(touchSql, store.TOUCH_COLUMN_LIST), touchParams),
    hub.db.read<{ j: string }>(store.asJson(pipeSql, PIPELINE_COLUMN_LIST), pipeParams),
  ]);
  const rows = store.fromJson(mergeAnswer).map(store.mergeOfValues);
  const touches = store.fromJson(touchAnswer).map(store.touchOfValues).filter((t) => {
    const onRepo = t.repo !== undefined && projects.has(t.repo);
    if (onRepo) return attributed(t, ids);
    const project = t.machineId !== undefined && t.projectId !== undefined;
    const kept = p
      ? project && t.machineId === p.machineId && t.projectId === p.projectId
      : project
        ? allows(caller, "read", t.machineId!)
        : everywhere;
    return kept && attributed(t, ids);
  });
  const cur = rows.filter((r) => r.mergedMs >= since);
  const prevRows = rows.filter((r) => r.mergedMs < since);
  const days = compute.days(since, until, tz);
  const prevDays = compute.days(prevSince, since, tz);
  const curPeriod: compute.Period = { rows: cur, touches, days };
  const prevPeriod: compute.Period = { rows: prevRows, touches, days: prevDays };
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
  const onPrs = compute.prTouches(touches);
  // The train's figures, for the landed changes in scope: a pipeline row is its Change's.
  const pipes = new Map(store.fromJson(pipeAnswer).map(pipelineOfValues).map((r) => [r.changeId, r]));
  const pipeOf = (rows: store.MergeRow[]) => rows.flatMap((r) => (r.route === "train" && r.changeId !== undefined ? (pipes.get(r.changeId) ?? []) : []));
  const curPipes = pipeOf(cur);
  const prevPipes = prevKnown ? pipeOf(prevRows) : undefined;
  const items = cur.flatMap((r) => {
    const item = compute.mergeItem(r, onPrs);
    const pipe = r.changeId === undefined ? undefined : pipes.get(r.changeId);
    return item === undefined ? [] : [pipe?.known === true && r.route === "train" ? { ...item, pipeline: pipeline.item(pipe) } : item];
  });
  const tiles = compute.tiles(curPeriod, prevKnown ? prevPeriod : undefined);
  const reviews = readReviews(c, since, until, repos);
  const dayList = withPipeline(compute.dayList(curPeriod), days, curPipes);
  const out: MetricsGetOutput = {
    since: isoMs(since),
    until: isoMs(until),
    tiles: curPipes.length > 0 || (prevPipes?.length ?? 0) > 0 ? { ...tiles, pipeline: pipeline.tiles(curPipes, days, prevPipes) } : tiles,
    days: dayList,
    ...(curPipes.length > 0 ? { ciJobs: pipeline.jobs(curPipes, prevPipes) } : {}),
    merges: items.slice(0, MAX_MERGES),
    mergesTotal: items.length,
    ...(p ? {} : { repos: compute.repoRows(curPeriod, projects).slice(0, MAX_REPOS) }),
    ...(reviews ? { reviews } : {}),
    coverage: coverage(hub, repos, stored, knownSince, retainedFrom, now, tz),
    ...(input.compare
      ? { compare: { since: isoMs(prevSince), until: isoMs(since), days: withPipeline(compute.dayList(prevPeriod), prevDays, pipeOf(prevRows)) } }
      : {}),
    next: NEXT,
    ...(items.length > MAX_MERGES ? { truncated: true } : {}),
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
