// `metrics_get` (the hub's hub/metrics/tools.ts), read as the caller's team. A project's view covers its repos (the
// trains it owns, its Changes' repos and the merges it owns), with every landed change on them; the fleet's covers
// every repo a caller can read on some machine, each counted once. The figures are the package's own
// (fleetd/hub/metrics/compute), from the rows read here.
//
// What differs from the hub:
// - The person's identities, by which a review or merge read from the git host is theirs: those recorded, and the
//   GitHub logins the team's people connected (src/github/people.ts). The hub adds the commit identity `fleetd init`
//   wrote to its home's setup.json; there is no such file here.
// - A read asks the sweep for its repos by marking them (`want`): the team's next tick, within a minute, reads each
//   whose last read is over a minute old.
// - The big reads run in the request's transaction, not on a read worker; they are bounded by the team's rows
//   (./store.ts MERGES_MAX, TOUCHES_MAX, and the train's figures with the merges) and go through indexes that start
//   with the team. They leave together (`together`), in two rounds as many for any workspace: what needs nothing
//   else, then what needs the repos the caller may read. One after another, each would be a round trip of its own.
import { HOSTS as GIT_HOSTS, repoKeyOf } from "fleetd/shared/git_host";
import type { GitHost, MetricsCoverage, MetricsDay, MetricsGetInput, MetricsGetOutput, MetricsMerge, RepoCoverage, RepoStale } from "fleetd/contracts";
import * as compute from "fleetd/hub/metrics/compute";
import * as pipeline from "fleetd/hub/metrics/pipeline";
import { attributed, Identities, REVIEW_MAX_MS } from "fleetd/hub/metrics/human";
import { DAY_MS, trainRepo } from "fleetd/hub/metrics/rows";
import { GIT_UNKNOWN, HAS_API, HOST_NAMES, HOSTS, INVISIBLE, MAX_MERGES, MAX_REPOS, NEXT } from "fleetd/hub/metrics/rules";
import { clock as clockText, zone } from "fleetd/hub/metrics/zone";
import { isoMs } from "fleetd/hub/store/time";
import { invalid, msOf } from "fleetd/hub/time/stats";
import { allows, type Call, type Caller, requireRole, type Tx } from "../../area.ts";
import { together } from "../../db.ts";
import { accounts } from "../../github/people.ts";
import { view as freshView } from "../fresh.ts";
import { pipelineRows } from "./pipeline_store.ts";
import * as store from "./store.ts";
import { want } from "./sweep.ts";
import { ensureUpkeep } from "./upkeep.ts";
import { read as readReviews } from "./reviews.ts";

function projectRepos(tx: Tx, table: "changes" | "metric_merges", only?: { machineId: string; projectId: string }) {
  const source = tx(table);
  const scope = only ? tx`machine_id = ${only.machineId} and project_id = ${only.projectId}` : tx`machine_id is not null and project_id is not null`;
  return tx`(with recursive pairs as (
    (select machine_id, project_id, repo from ${source} where ${scope} order by machine_id, project_id, repo limit 1)
    union all
    select next.machine_id, next.project_id, next.repo from pairs prev cross join lateral (
      select machine_id, project_id, repo from ${source} where ${scope}
        and (machine_id, project_id, repo) > (prev.machine_id, prev.project_id, prev.repo)
      order by machine_id, project_id, repo limit 1
    ) next
  ) select repo, machine_id, project_id, ${table === "changes" ? 1 : 0}::int from pairs)`;
}

/**
 * Every repo the metrics know, with the projects that have it: the trains they own, their Changes' repos, the merges
 * they own and their checkouts' origins. Through each table's own index on the team.
 * Only what the asker sees: the Metrics page has the repos of the bots of whoever looks.
 */
export async function repoProjects(tx: Tx, only?: { machineId: string; projectId: string }): Promise<compute.Projects> {
  const out: compute.Projects = new Map();
  const rows = only
    ? await tx<{ repo: string; m: string | null; p: string | null; github: number }[]>`
        select repo, machine_id as m, project_id as p, 1 as github from trains where machine_id = ${only.machineId} and project_id = ${only.projectId}
        union ${projectRepos(tx, "changes", only)}
        union ${projectRepos(tx, "metric_merges", only)}
        union select repo, machine_id, project_id, 0 from metric_project_repos where machine_id = ${only.machineId} and project_id = ${only.projectId}`
    : await tx<{ repo: string; m: string | null; p: string | null; github: number }[]>`
        select repo, machine_id as m, project_id as p, 1 as github from trains
        union ${projectRepos(tx, "changes")}
        union ${projectRepos(tx, "metric_merges")}
        union select repo, machine_id, project_id, 0 from metric_merges where machine_id is not null and project_id is null
        union select repo, machine_id, project_id, 0 from metric_project_repos
        union select repo, null, null, 0 from metric_repos`;
  for (const row of rows) {
    const repo = Number(row.github) ? repoKeyOf(row.repo.toLowerCase()) : row.repo;
    let refs = out.get(repo);
    if (!refs) out.set(repo, (refs = new Set()));
    if (row.m !== null && row.p !== null) refs.add(compute.pairKey(row.m, row.p));
  }
  return out;
}

const line200 = (s: string) => compute.line(compute.headUtf16(s, 200), 200);

/** The status area's freshness of a source, as its view shows it: when it last answered, and since when it is stale. */
type FreshView = { asOfMs?: number; stale?: { sinceMs: number; reason: string } };

/** The train's `github:<repo>` sources, read from the status area's rows. */
async function freshness(tx: Tx, now: number): Promise<(source: string) => FreshView | undefined> {
  const [rows, stale] = await together(
    tx<{ source: string; as_of_ms: string | null }[]>`select source, as_of_ms from status_sources where source like 'github:%'`,
    freshView(tx, now),
  );
  const asOf = new Map(rows.map((r) => [r.source, r.as_of_ms === null ? undefined : Number(r.as_of_ms)]));
  return (source) => {
    if (!asOf.has(source)) return undefined;
    const s = stale(source);
    const at = asOf.get(source);
    return { ...(at === undefined ? {} : { asOfMs: at }), ...(s ? { stale: { sinceMs: s.sinceMs, reason: s.reason } } : {}) };
  };
}

/** What each repo's figures were read from, and the repos whose reads are failing. */
function coverage(fresh: (source: string) => FreshView | undefined, repos: string[], stored: store.RepoRow[], knownByRepo: Map<string, number>, now: number, tz: string): MetricsCoverage {
  const covered: RepoCoverage[] = [];
  const stale: RepoStale[] = [];
  const byRepo = new Map(stored.map((r) => [r.repo, r]));
  for (const repo of repos.slice(0, MAX_REPOS)) {
    if (!compute.isRemoteRepo(repo)) continue;
    const row = byRepo.get(repo);
    // A train's repo is read by the train's GitHub calls.
    const train = trainRepo(repo);
    const seen = train === undefined ? undefined : fresh(`github:${train}`);
    // A repo read through GitCafe's or Origin's client is stored under that host's id, which the contract has no word for.
    const own = row && Object.values(GIT_HOSTS).find((h) => h.id === row.host && h.id !== "github");
    const storedHost: GitHost | undefined = own ? "git" : row ? HOSTS[row.host] : seen ? "github" : undefined;
    if (storedHost === undefined) continue;
    // A host the sweep has no source for is read from git alone, and says what that can't know.
    const fromGit = row !== undefined && !own && !HAS_API.has(row.host);
    const host: GitHost = fromGit ? "git" : storedHost;
    const reads = [seen?.asOfMs, row?.lastOkMs].filter((v): v is number => v !== undefined);
    const lastRead = reads.length ? Math.max(...reads) : undefined;
    const failing: [number | undefined, string] | undefined = seen?.stale ? [seen.stale.sinceMs, seen.stale.reason] : row?.lastError !== undefined ? [lastRead, row.lastError] : undefined;
    if (failing) {
      const name = own?.name ?? HOST_NAMES[host] ?? "Its git log";
      const [sinceMs, why] = failing;
      const reason = sinceMs === undefined ? `${name} not read yet: ${why}` : `${name} not read since ${clockText(sinceMs, now, tz)}: ${why}`;
      stale.push({ repo, since: isoMs(sinceMs ?? now), reason: line200(reason) ?? "Not read from its git host" });
    }
    const branch = row?.defaultBranch !== undefined ? compute.line(row.defaultBranch, 255) : undefined;
    const known = knownByRepo.get(repo);
    covered.push({
      repo,
      host,
      ...(branch === undefined ? {} : { defaultBranch: branch }),
      ...(lastRead === undefined ? {} : { lastRead: isoMs(lastRead) }),
      ...(known === undefined ? {} : { knownSince: isoMs(known) }),
      ...(row?.partlyRead ? { partlyRead: true } : {}),
      ...(fromGit ? { unknown: GIT_UNKNOWN.flatMap((l) => line200(l) ?? []) } : {}),
    });
  }
  return { repos: covered, stale, invisible: INVISIBLE.flatMap((l) => line200(l) ?? []) };
}

const readsEverywhere = (caller: Caller) => caller.revokedAt === undefined && caller.grants.some((g) => g.machines === "*");

export async function metricsGet({ tx, caller, clock }: Pick<Call, "tx" | "caller" | "clock">, input: MetricsGetInput): Promise<MetricsGetOutput> {
  const p = input.projectRef;
  if (p) requireRole(caller, "read", p.machineId);
  const now = clock.now();
  const tz = zone(input.tz);
  const until = Math.min(input.until === undefined ? now : msOf(input.until), now);
  let since = msOf(input.since);
  if (since >= until) throw invalid("since must be before until, and before now.", "Pass a since in the past, e.g. 30 days ago.");
  since = compute.clampSince(since, until, tz);
  const prevSince = compute.clampSince(since - (until - since), since, tz);
  const [githubAccounts, recorded, projects, knownSince, retentionDays, stored, fresh] = await together(
    accounts(tx),
    store.identities(tx),
    repoProjects(tx, p),
    store.knownSince(tx),
    store.retentionDays(tx),
    store.repos(tx),
    freshness(tx, now),
    ensureUpkeep(tx),
  );
  // The person's identities: those recorded, and the GitHub logins the team's people connected.
  const ids = new Identities([...recorded, ...[...githubAccounts.values()].map((a) => a.login)]);
  const everywhere = readsEverywhere(caller);
  for (const [repo, refs] of projects) {
    const keep = p ? refs.has(compute.pairKey(p.machineId, p.projectId)) : everywhere || [...refs].some((k) => allows(caller, "read", compute.pairOf(k)[0]));
    if (!keep) projects.delete(repo);
  }
  const repos = [...projects.keys()].sort();
  // Only acquire the metrics writer lock in `want` when at least one in-scope repo actually needs marking wanted.
  const byRepo = new Map(stored.map((s) => [s.repo, s]));
  const toWant = repos.filter((r) => byRepo.get(r)?.needsWant === true);
  // Touches go up to a review's credit past `until` (one recorded then may have started before it).
  const [rows, pipeRows, reviews, prunedThrough, allTouches, rawOrders] = await together(
    store.merges(tx, prevSince, until, repos),
    pipelineRows(tx, prevSince, until, repos),
    readReviews(tx, since, until, repos),
    store.prunedThrough(tx, repos),
    store.touches(tx, prevSince, until + REVIEW_MAX_MS, p ? { project: p, repos } : undefined),
    store.requestOrders(tx, prevSince, until, p),
    toWant.length > 0 ? want(tx, toWant, now) : Promise.resolve(),
  );
  const orderRows: compute.RequestOrderRow[] = [];
  for (const row of rawOrders) {
    if (!p && !everywhere && !allows(caller, "read", row.machineId)) continue;
    const req = compute.requestedOf({
      requestedMs: row.requestedMs,
      requestedBasis: row.requestedBasis,
      channel: row.channel,
      createdAt: row.createdAt,
      sourceAt: row.sourceAt,
    });
    orderRows.push({
      workstreamId: row.workstreamId,
      ...(row.title === undefined ? {} : { title: row.title }),
      projectRef: { machineId: row.machineId, projectId: row.projectId },
      state: row.state,
      channel: row.channel,
      ...(row.by === undefined ? {} : { by: row.by }),
      ...(row.clientRequestId === undefined ? {} : { clientRequestId: row.clientRequestId }),
      ...(row.automationRevision === undefined ? {} : { automationRevision: row.automationRevision }),
      ...(row.hasBotAsk ? { hasBotAsk: true } : {}),
      ...(row.hasStarter ? { hasStarter: true } : {}),
      ...(row.botArchived ? { botArchived: true } : {}),
      requestedMs: req.requestedMs,
      requestedBasis: req.requestedBasis,
      ...(row.closedMs === undefined ? {} : { closedMs: row.closedMs }),
    });
  }
  const requests = compute.requestTime(orderRows, { since, until, prevSince, now: until });
  if (requests.doneOrders.length > 0 || requests.openOrders.length > 0) {
    const byId = new Map(orderRows.map((r) => [r.workstreamId, r]));
    const listed: store.OrderMessageLookup[] = [];
    for (const o of [...requests.doneOrders, ...requests.openOrders]) {
      const row = byId.get(o.workstreamId);
      if (row?.projectRef) {
        listed.push({
          workstreamId: row.workstreamId,
          machineId: row.projectRef.machineId,
          projectId: row.projectRef.projectId,
          ...(row.requestedBasis === "chat" ? { requestedBasis: "chat", requestedMs: row.requestedMs } : {}),
        });
      }
    }
    const msgIds = await store.requestMessageIds(tx, listed);
    for (const o of requests.doneOrders) {
      const id = msgIds.get(o.workstreamId);
      if (id !== undefined) o.messageId = id;
    }
    for (const o of requests.openOrders) {
      const id = msgIds.get(o.workstreamId);
      if (id !== undefined) o.messageId = id;
    }
  }
  const touches = allTouches.filter((t) => {
    const project = t.machineId !== undefined && t.projectId !== undefined;
    if (t.repo !== undefined && projects.has(t.repo)) return attributed(t, ids);
    const kept = p ? project && t.machineId === p.machineId && t.projectId === p.projectId : project ? allows(caller, "read", t.machineId as string) : everywhere;
    return kept && attributed(t, ids);
  });
  const cur = rows.filter((r) => r.mergedMs >= since);
  const prevRows = rows.filter((r) => r.mergedMs < since);
  const curPeriod: compute.Period = { rows: cur, touches, days: daysOf(since, until, tz) };
  const prevPeriod: compute.Period = { rows: prevRows, touches, days: daysOf(prevSince, since, tz) };
  // Backfills and the first projected event can predate retention. A partial prior period could reverse the trend.
  const retainedSince = now - retentionDays * DAY_MS;
  const knownByRepo = new Map<string, number>();
  let prevKnown = retainedSince <= prevSince;
  for (const repo of repos) {
    const start = byRepo.get(repo)?.backfilledMs ?? knownSince;
    if (start === undefined) {
      prevKnown = false;
      continue;
    }
    const removed = prunedThrough.get(repo);
    const known = Math.max(start, retainedSince, removed === undefined ? start : removed + 1);
    knownByRepo.set(repo, known);
    if (known > prevSince) prevKnown = false;
  }
  const onPrs = compute.prTouches(touches);
  // The train's figures, for the landed changes in scope: a pipeline row is its Change's.
  const pipes = new Map(pipeRows.map((r) => [r.changeId, r]));
  const pipeOf = (rows: typeof cur) => rows.flatMap((r) => (r.route === "train" && r.changeId !== undefined ? (pipes.get(r.changeId) ?? []) : []));
  const curPipes = pipeOf(cur);
  const prevPipes = prevKnown ? pipeOf(prevRows) : undefined;
  // Count every eligible merge, but only format dates, titles and pipeline details for the ones shown.
  const items = cur.filter(compute.isValidMergeRow);
  const shown = items.slice(0, MAX_MERGES).flatMap((r): MetricsMerge[] => {
    const item = compute.mergeItem(r, onPrs);
    const pipe = r.changeId === undefined ? undefined : pipes.get(r.changeId);
    return item === undefined ? [] : [pipe?.known === true && r.route === "train" ? { ...item, pipeline: pipeline.item(pipe) } : item];
  });
  const titles = new Map(orderRows.map((o) => [o.workstreamId as string, o.title]));
  const others = [...new Set(shown.flatMap((m) => (m.workstreamId === undefined || titles.has(m.workstreamId) ? [] : [m.workstreamId])))];
  if (others.length > 0) {
    for (const o of await store.orderTitles(tx, others)) if (everywhere || allows(caller, "read", o.machineId)) titles.set(o.workstreamId, o.title);
  }
  const named = shown.map((m) => {
    const title = m.workstreamId === undefined ? undefined : titles.get(m.workstreamId);
    const workstreamTitle = title === undefined ? undefined : line200(title);
    return workstreamTitle ? { ...m, workstreamTitle } : m;
  });
  const tiles = compute.tiles(curPeriod, prevKnown ? prevPeriod : undefined);
  const covered = coverage(fresh, repos, stored, knownByRepo, now, tz);
  return {
    since: isoMs(since),
    until: isoMs(until),
    tiles: curPipes.length > 0 || (prevPipes?.length ?? 0) > 0 ? { ...tiles, pipeline: pipeline.tiles(curPipes, curPeriod.days, prevPipes) } : tiles,
    days: withPipeline(compute.dayList(curPeriod), curPeriod.days, curPipes),
    ...(curPipes.length > 0 ? { ciJobs: pipeline.jobs(curPipes, prevPipes) } : {}),
    merges: named,
    mergesTotal: items.length,
    ...(p ? {} : { repos: compute.repoRows(curPeriod, projects).slice(0, MAX_REPOS) }),
    requests,
    ...(reviews ? { reviews } : {}),
    coverage: covered,
    ...(input.compare && prevPipes !== undefined
      ? { compare: { since: isoMs(prevSince), until: isoMs(since), days: withPipeline(compute.dayList(prevPeriod), prevPeriod.days, prevPipes) } }
      : {}),
    next: NEXT,
    ...(items.length > MAX_MERGES ? { truncated: true } : {}),
  };
}

/** Fast UTC calendar day boundaries (zero Intl.DateTimeFormat calls); delegates other zones to `compute.days`. */
function daysOf(since: number, until: number, tz: string): compute.Day[] {
  if (tz !== "UTC") return compute.days(since, until, tz);
  const out: compute.Day[] = [];
  let start = Math.floor(since / DAY_MS) * DAY_MS;
  while (out.length < compute.MAX_DAYS && start < until) {
    const end = start + DAY_MS;
    const d = new Date(start);
    out.push({ date: { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() }, start: Math.max(start, since), end: Math.min(end, until), len: DAY_MS });
    start = end;
  }
  return out;
}

/** Each day with the train's figures of the changes that landed in it, once the train has any in the range (O(days + rows)). */
function withPipeline(list: MetricsDay[], ds: compute.Day[], rows: pipeline.PipelineRow[]): MetricsDay[] {
  if (rows.length === 0 || ds.length === 0) return list;
  const buckets: pipeline.PipelineRow[][] = Array.from({ length: ds.length }, () => []);
  // Binary search each row into its sorted, contiguous day interval.
  const firstStart = ds[0]!.start;
  const lastEnd = ds[ds.length - 1]!.end;
  for (const r of rows) {
    if (r.mergedMs < firstStart || r.mergedMs >= lastEnd) continue;
    let lo = 0;
    let hi = ds.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const d = ds[mid]!;
      if (r.mergedMs < d.start) hi = mid - 1;
      else if (r.mergedMs >= d.end) lo = mid + 1;
      else {
        buckets[mid]!.push(r);
        break;
      }
    }
  }
  return list.map((d, i) => (ds[i] === undefined ? d : { ...d, pipeline: pipeline.day(buckets[i]!) }));
}
