// The metrics tables (the hub's hub/metrics/store.ts): landed changes (idempotent on `(repo, unit_key)`), when each
// Change passed review, each repo's read state, the person's touches and identities, retention. The rows' shapes are
// the package's (fleetd/hub/metrics/rows); the SQL is the hub's, on Postgres, each statement in the caller's
// transaction as the team and through an index that starts with it (test/status/metrics/metrics.test.ts explains
// them on a large team).
//
// What the hub leans on that an instance doesn't have: its one writer. Here every writer of these tables (the
// projector, the sweep's writes, the upkeep) takes the team's metrics writer lock first (`lockWriter`), so a team's
// writes run one after another and take their rows in one order.
//
// Bounds a team can't pass: rows older than the retention go at the hourly upkeep, and so do the oldest past
// MERGES_MAX landed changes and TOUCHES_MAX touches; the train's figures (./pipeline_store.ts) go with their merges.
import { HOSTS } from "fleetd/shared/git_host";
import type { ProjectRef } from "fleetd/contracts";
import { DAY_MS, type MergeRow, type TouchRow } from "fleetd/hub/metrics/rows";
import { isoMs, parseMs } from "fleetd/hub/store/time";
import type { Tx } from "../../area.ts";
import { keptRows, type KeptRow } from "../../kept_rows.ts";
import { together } from "../../db.ts";
import { outsideMachine } from "../../plugs.ts";
import { cursor, lockCursor, num, ROLLUP_DAYS } from "../time/store.ts";
import { LOOKBACK_MS as REVIEWS_LOOKBACK_MS, prune as pruneReviews, scheduleFold } from "./reviews.ts";

/** Landed changes and touches outlive the event log and spans: as long as the time roll-ups. */
export const DEFAULT_RETENTION_DAYS = ROLLUP_DAYS;
export const PRUNE_BATCH = 5_000;
/** Landed changes a team keeps at most: past it, the oldest go at the next upkeep. */
export const MERGES_MAX = 200_000;
/** Touches a team keeps at most, the same way. */
export const TOUCHES_MAX = 500_000;
const RETENTION_KEY = "metrics_retention_days";
const LEGACY_CAP = "metrics:merges_pruned";
const MERGES_PRUNED = "metrics:merges_pruned:";
/** In `time_cursors`: the event log's oldest event when the projector first ran. Merges are known from there on. */
export const KNOWN_SINCE = "metrics:known_since";

/** The team's metrics writer lock, until the transaction ends: every writer of these tables takes it first. */
export async function lockWriter(tx: Tx): Promise<void> {
  await lockCursor(tx, "metrics:writer");
}

export const knownSince = (tx: Tx) => cursor(tx, KNOWN_SINCE);

/** Only what the asker sees: it is kept only when nobody was hidden. */
async function initializeLegacyCap(tx: Tx): Promise<number> {
  await lockWriter(tx);
  const initialized = await cursor(tx, LEGACY_CAP);
  if (initialized !== undefined) return initialized;
  // Kept only when every bot's merges were counted: whoever sees fewer gets it for this read.
  const [row] = await tx<{ value: string }[]>`with cap as (
      select coalesce((select merged_ms from metric_merges order by merged_ms desc limit 1 offset ${MERGES_MAX - 1}), 0) as value
    ), kept as (insert into time_cursors (source, value) select ${LEGACY_CAP}, value from cap where fleetd_none_hidden())
    select value from cap`;
  return Number(row!.value);
}

export async function prunedThrough(tx: Tx, repos: string[]): Promise<Map<string, number>> {
  const rows = await tx<{ source: string; value: string }[]>`select source, value from time_cursors
    where source = any(${tx.array([LEGACY_CAP, ...repos.map((repo) => MERGES_PRUNED + repo)], "text")})`;
  const cursors = new Map(rows.map((row) => [row.source, Number(row.value)]));
  const legacy = cursors.get(LEGACY_CAP) ?? await initializeLegacyCap(tx);
  const result = new Map<string, number>();
  for (const repo of repos) {
    const through = Math.max(legacy, cursors.get(MERGES_PRUNED + repo) ?? 0);
    if (through > 0) result.set(repo, through);
  }
  return result;
}

export async function retentionDays(tx: Tx): Promise<number> {
  const [row] = await tx<{ value: string }[]>`select value from time_settings where key = ${RETENTION_KEY}`;
  return num(row?.value) ?? DEFAULT_RETENTION_DAYS;
}

/**
 * Deletes up to PRUNE_BATCH landed changes and touches older than the retention, or the oldest past the team's
 * bounds; true when there may be more.
 */
export async function prune(tx: Tx, nowMs: number): Promise<boolean> {
  const cutoff = nowMs - (await retentionDays(tx)) * DAY_MS;
  const merges = await tx`delete from metric_merges where (team_id, repo, unit_key) in
    (select team_id, repo, unit_key from metric_merges where merged_ms < ${cutoff} order by merged_ms limit ${PRUNE_BATCH}) returning 1`;
  const touches = await tx`delete from metric_touches where (team_id, id) in
    (select team_id, id from metric_touches where at_ms < ${cutoff} order by at_ms limit ${PRUNE_BATCH}) returning 1`;
  // A Change's stamp is read when it lands; one older than the retention would land outside every range.
  await tx`delete from metric_changes where review_passed_ms < ${cutoff}`;
  await tx`delete from metric_pipeline where merged_ms < ${cutoff}`;
  // Review figures go with their merges, at the hub's lookback at most.
  const reviewsLeft = await pruneReviews(tx, Math.max(cutoff, nowMs - REVIEWS_LOOKBACK_MS), PRUNE_BATCH);
  let more = merges.length === PRUNE_BATCH || touches.length === PRUNE_BATCH || reviewsLeft;
  // The team's bounds: the newest rows are kept, the oldest beyond them go, a batch at a time.
  const [over] = await tx<{ m: string; t: string; initialized: boolean }[]>`
    select (select count(*) from metric_merges) as m, (select count(*) from metric_touches) as t,
      exists (select 1 from time_cursors where source = ${LEGACY_CAP}) as initialized`;
  const mergesOver = Math.min(Number(over?.m ?? 0) - MERGES_MAX, PRUNE_BATCH);
  if (!over?.initialized) await initializeLegacyCap(tx);
  if (mergesOver > 0) {
    await tx`with removed as (
      delete from metric_merges where (team_id, repo, unit_key) in
        (select team_id, repo, unit_key from metric_merges order by merged_ms limit ${mergesOver}) returning repo, merged_ms
    ) insert into time_cursors (source, value)
      select ${MERGES_PRUNED} || repo, max(merged_ms) from removed group by repo
      on conflict (team_id, source) do update set value = greatest(time_cursors.value, excluded.value)`;
    // The train's figures go with their merges.
    await tx`delete from metric_pipeline where merged_ms < (select min(merged_ms) from metric_merges)`;
    more = true;
  }
  const touchesOver = Math.min(Number(over?.t ?? 0) - TOUCHES_MAX, PRUNE_BATCH);
  if (touchesOver > 0) {
    await tx`delete from metric_touches where (team_id, id) in (select team_id, id from metric_touches order by at_ms limit ${touchesOver})`;
    more = true;
  }
  return more;
}

const MERGE_COLUMNS = `repo, unit_key, machine_id, project_id, pr_number, merged_ms, merged_sha, route, skip_why,
  workstream_id, task_id, change_id, batch_pr, requested_ms, requested_basis, pr_created_ms, first_pr_ms,
  review_passed_ms, author_kind, merged_by_kind, additions, deletions, title, url, seen_claim, src`;

const UPSERT_MERGE = `insert into metric_merges (${MERGE_COLUMNS})
 values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26)
 on conflict (team_id, repo, unit_key) do update set
   route = case when metric_merges.route = 'train' then 'train' else excluded.route end,
   skip_why = case when metric_merges.route = 'train' then null else excluded.skip_why end,
   merged_ms = case when metric_merges.route = 'train' and excluded.route <> 'train' then metric_merges.merged_ms
     else excluded.merged_ms end,
   machine_id = coalesce(excluded.machine_id, metric_merges.machine_id),
   project_id = coalesce(excluded.project_id, metric_merges.project_id),
   pr_number = coalesce(excluded.pr_number, metric_merges.pr_number),
   merged_sha = coalesce(excluded.merged_sha, metric_merges.merged_sha),
   workstream_id = coalesce(excluded.workstream_id, metric_merges.workstream_id),
   task_id = coalesce(excluded.task_id, metric_merges.task_id),
   change_id = coalesce(excluded.change_id, metric_merges.change_id),
   batch_pr = coalesce(excluded.batch_pr, metric_merges.batch_pr),
   requested_ms = coalesce(excluded.requested_ms, metric_merges.requested_ms),
   requested_basis = coalesce(excluded.requested_basis, metric_merges.requested_basis),
   pr_created_ms = coalesce(excluded.pr_created_ms, metric_merges.pr_created_ms),
   first_pr_ms = coalesce(excluded.first_pr_ms, metric_merges.first_pr_ms),
   review_passed_ms = coalesce(excluded.review_passed_ms, metric_merges.review_passed_ms),
   author_kind = coalesce(excluded.author_kind, metric_merges.author_kind),
   merged_by_kind = case when metric_merges.route = 'train' then metric_merges.merged_by_kind
     else coalesce(excluded.merged_by_kind, metric_merges.merged_by_kind) end,
   additions = coalesce(excluded.additions, metric_merges.additions),
   deletions = coalesce(excluded.deletions, metric_merges.deletions),
   title = coalesce(excluded.title, metric_merges.title),
   url = coalesce(excluded.url, metric_merges.url),
   seen_claim = coalesce(excluded.seen_claim, metric_merges.seen_claim),
   src = excluded.src`;

const n = <T>(v: T | undefined): T | null => v ?? null;

/**
 * Writes a landed change. The train's word is final; other fields fill in, a later report's value winning. A merge
 * first recorded, or first known as the train's, gets its review figures folded once it settled (./reviews.ts).
 */
export async function upsertMerge(tx: Tx, m: MergeRow): Promise<void> {
  const [was] = await tx<{ change_id: string | null }[]>`select change_id from metric_merges where repo = ${m.repo} and unit_key = ${m.unitKey}`;
  await tx.unsafe(UPSERT_MERGE, [
    m.repo,
    m.unitKey,
    n(m.machineId),
    n(m.projectId),
    n(m.prNumber),
    m.mergedMs,
    n(m.mergedSha),
    m.route,
    n(m.skipWhy),
    n(m.workstreamId),
    n(m.taskId),
    n(m.changeId),
    n(m.batchPr),
    n(m.requestedMs),
    n(m.requestedBasis),
    n(m.prCreatedMs),
    n(m.firstPrMs),
    n(m.reviewPassedMs),
    n(m.authorKind),
    n(m.mergedByKind),
    n(m.additions),
    n(m.deletions),
    n(m.title),
    n(m.url),
    n(m.seenClaim),
    m.src,
  ]);
  if (!was || (was.change_id === null && m.changeId !== undefined)) await scheduleFold(tx, m.repo, m.unitKey, m.mergedMs);
}

/** A repo the metrics read, created on first sight. */
export async function seeRepo(tx: Tx, repo: string, host: string): Promise<void> {
  await tx`insert into metric_repos (repo, host) values (${repo}, ${host}) on conflict do nothing`;
}

/** When a Change first passed review: the earliest kept. A Change that already landed takes it too. */
export async function stampReview(tx: Tx, changeId: string, atMs: number): Promise<void> {
  await tx`insert into metric_changes (change_id, review_passed_ms) values (${changeId}, ${atMs})
    on conflict (team_id, change_id) do update set review_passed_ms = least(metric_changes.review_passed_ms, excluded.review_passed_ms)`;
  await tx`update metric_merges set review_passed_ms = (select review_passed_ms from metric_changes where change_id = ${changeId})
    where change_id = ${changeId} and review_passed_ms is null`;
}

export async function reviewPassed(tx: Tx, changeId: string): Promise<number | undefined> {
  const [row] = await tx<{ v: string }[]>`select review_passed_ms as v from metric_changes where change_id = ${changeId}`;
  return num(row?.v);
}

/** Gives an order's landed changes its request time once it is known. */
export async function setRequested(tx: Tx, workstreamId: string, atMs: number, basis: string): Promise<void> {
  await tx`update metric_merges set requested_ms = ${atMs}, requested_basis = ${basis} where workstream_id = ${workstreamId} and requested_ms is null`;
}

/**
 * Every stored row with `merged_ms` in `[since, until)`, in `repos` when given, newest first: through
 * `metric_merges_by_day`.
 * Only what the asker sees: the merges are of the bots of whoever looks.
 */
export async function merges(tx: Tx, sinceMs: number, untilMs: number, repos?: string[]): Promise<MergeRow[]> {
  if (repos !== undefined && repos.length === 0) return [];
  // Check all matching row versions in one pass. Each day can be reused only for the exact rows
  // visible in this range and repo set. A changed day loads those tuples in this same statement,
  // in the original order, with absent fields omitted. Tuple locations never cross statements.
  // The caller sorts the repos. Keep each selection's days when switching between fleet and project.
  const list = repos?.join(",");
  const kept = keptRows<MergeRow[]>(tx, list === undefined ? "metrics/merges" : `metrics/merges/${list}`);
  const scope = list === undefined ? tx`` : tx`and repo = any(string_to_array(${list}, ','))`;
  const pages = await tx<KeptRow[]>`
    select p.day::text as key, p.version, ${kept.body(tx`p.day::text`, tx`p.version`, tx`(
      select json_strip_nulls(json_agg(entries))::text from (
        select repo, unit_key as "unitKey", machine_id as "machineId", project_id as "projectId",
          pr_number as "prNumber", merged_ms as "mergedMs", merged_sha as "mergedSha", route, skip_why as "skipWhy",
          workstream_id as "workstreamId", task_id as "taskId", change_id as "changeId", batch_pr as "batchPr",
          requested_ms as "requestedMs", requested_basis as "requestedBasis", pr_created_ms as "prCreatedMs", first_pr_ms as "firstPrMs",
          review_passed_ms as "reviewPassedMs", author_kind as "authorKind", merged_by_kind as "mergedByKind",
          additions, deletions, title, url, seen_claim as "seenClaim", src
        from metric_merges where ctid = any(p.tids)
        order by merged_ms desc, repo, unit_key
      ) entries
    )`)} as body
    from (
      select merged_ms / ${DAY_MS}::bigint as day, array_agg(ctid) as tids, string_agg(${kept.version}, ',') as version
      from metric_merges
      where merged_ms >= ${sinceMs} and merged_ms < ${untilMs} ${scope}
      group by 1
    ) p order by p.day desc`;
  return pages.flatMap((page) => kept.take(page));
}

/** A repo's read state. */
export type RepoRow = {
  repo: string;
  /** GitHost as stored: "github", "gitlab", ... or "git". */
  host: string;
  defaultBranch?: string;
  lastOkMs?: number;
  lastError?: string;
  backfilledMs?: number;
  /** A read of its merged PRs was cut short and goes on at the next one. */
  partlyRead: boolean;
  /** Whether a metrics read still needs to mark this repo wanted (`wanted_ms is null or wanted_ms <= coalesce(tried_ms, 0)`). */
  needsWant?: boolean;
};

/** Only what the asker sees: the repositories are of the bots of whoever looks. */
export async function repos(tx: Tx): Promise<RepoRow[]> {
  const rows = await tx<{
    repo: string;
    host: string;
    default_branch: string | null;
    last_ok_ms: string | null;
    last_error: string | null;
    backfilled_ms: string | null;
    partly: boolean;
    needs_want: boolean;
  }[]>`
    select repo, host, default_branch, last_ok_ms, last_error, backfilled_ms, merged_resume is not null as partly,
      (wanted_ms is null or wanted_ms <= coalesce(tried_ms, 0)) as needs_want
    from metric_repos order by repo`;
  return rows.map((r) => ({
    repo: r.repo,
    host: r.host,
    ...(r.default_branch === null ? {} : { defaultBranch: r.default_branch }),
    ...(r.last_ok_ms === null ? {} : { lastOkMs: Number(r.last_ok_ms) }),
    ...(r.last_error === null ? {} : { lastError: r.last_error }),
    ...(r.backfilled_ms === null ? {} : { backfilledMs: Number(r.backfilled_ms) }),
    partlyRead: r.partly,
    ...(r.needs_want ? { needsWant: true } : {}),
  }));
}

/** Writes a touch; a later read of the same act replaces what an earlier one said. */
export async function upsertTouch(tx: Tx, t: TouchRow): Promise<void> {
  await writeTouches(tx, [t]);
}

/** A page in event order. One INSERT cannot update the same act twice, so keep repeated acts sequential. */
export async function upsertTouches(tx: Tx, touches: TouchRow[]): Promise<void> {
  if (touches.length === 0) return;
  if (touches.length > 1 && new Set(touches.map((t) => `${t.src}\0${t.srcKey}`)).size !== touches.length) {
    for (const touch of touches) await upsertTouch(tx, touch);
  } else await writeTouches(tx, touches);
}

async function writeTouches(tx: Tx, touches: TouchRow[]): Promise<void> {
  const rows = touches.map((t) => ({
    src: t.src, src_key: t.srcKey, kind: t.kind, at_ms: t.atMs, credit_ms: t.creditMs, end_ms: n(t.endMs),
    machine_id: n(t.machineId), project_id: n(t.projectId), repo: n(t.repo), workstream_id: n(t.workstreamId),
    pr_number: n(t.prNumber), key_id: n(t.keyId), estimated: t.estimated ? 1 : 0, outside: t.outside ? 1 : 0,
  }));
  await tx`insert into metric_touches ${tx(rows)}
    on conflict (team_id, src, src_key) do update set kind = excluded.kind, at_ms = excluded.at_ms,
      credit_ms = excluded.credit_ms, end_ms = excluded.end_ms,
      machine_id = coalesce(excluded.machine_id, metric_touches.machine_id),
      project_id = coalesce(excluded.project_id, metric_touches.project_id), repo = coalesce(excluded.repo, metric_touches.repo),
      workstream_id = coalesce(excluded.workstream_id, metric_touches.workstream_id),
      pr_number = coalesce(excluded.pr_number, metric_touches.pr_number), key_id = coalesce(excluded.key_id, metric_touches.key_id),
      estimated = excluded.estimated, outside = excluded.outside`;
}

type TouchSql = {
  src: string;
  src_key: string;
  kind: string;
  at_ms: string;
  credit_ms: string;
  end_ms: string | null;
  machine_id: string | null;
  project_id: string | null;
  repo: string | null;
  workstream_id: string | null;
  pr_number: string | null;
  key_id: string | null;
  estimated: string;
  outside: string;
};

export function touchOf(r: TouchSql): TouchRow {
  const t: TouchRow = {
    src: r.src,
    srcKey: r.src_key,
    kind: r.kind,
    atMs: Number(r.at_ms),
    creditMs: Number(r.credit_ms),
    estimated: Number(r.estimated) !== 0,
    outside: Number(r.outside) !== 0,
  };
  if (r.end_ms !== null) t.endMs = Number(r.end_ms);
  if (r.machine_id !== null) t.machineId = r.machine_id;
  if (r.project_id !== null) t.projectId = r.project_id;
  if (r.repo !== null) t.repo = r.repo;
  if (r.workstream_id !== null) t.workstreamId = r.workstream_id;
  if (r.pr_number !== null) t.prNumber = Number(r.pr_number);
  if (r.key_id !== null) t.keyId = r.key_id;
  return t;
}

/**
 * Touches recorded in `[since, until)`, oldest first, optionally for one project or any of its repos.
 * Only what the asker sees: the touches are of the bots of whoever looks.
 */
export async function touches(tx: Tx, sinceMs: number, untilMs: number, scope?: { project: ProjectRef; repos: string[] }): Promise<TouchRow[]> {
  const filter = scope ? tx`and ((machine_id = ${scope.project.machineId} and project_id = ${scope.project.projectId}) or repo = any(${tx.array(scope.repos, "text")}))` : tx``;
  const rows = await tx<TouchSql[]>`
    select src, src_key, kind, at_ms, credit_ms, end_ms, machine_id, project_id, repo, workstream_id, pr_number, key_id, estimated, outside
    from metric_touches where at_ms >= ${sinceMs} and at_ms < ${untilMs} ${filter} order by at_ms, id`;
  return rows.map(touchOf);
}

/** The person's own git host logins and emails, lowercased. */
export async function identities(tx: Tx): Promise<string[]> {
  return (await tx<{ identity: string }[]>`select identity from metric_identities order by identity`).map((r) => r.identity);
}

/**
 * Erases what the metrics keep of a removed project (src/projects/erase.ts): the landed changes it owns, the touches
 * on it, its checkout's origin and when its node was last asked for it, then each repo no project, train, Change or landed change has any more, so it is
 * no longer read.
 */
export async function forgetProject(tx: Tx, r: { machineId: string; projectId: string }): Promise<void> {
  await lockWriter(tx);
  for (const table of ["metric_merges", "metric_touches", "metric_project_repos", "metric_origin_asks"]) {
    await tx.unsafe(`delete from ${table} where machine_id = $1 and project_id = $2`, [r.machineId, r.projectId]);
  }
  await tx`with forgotten as (delete from metric_repos r where not exists (select 1 from metric_project_repos o where o.repo = r.repo)
    and not exists (select 1 from metric_merges m where m.repo = r.repo)
    and not exists (select 1 from trains t where r.repo in (lower(t.repo), ${HOSTS.github.key} || '/' || lower(t.repo)))
    and not exists (select 1 from changes c where r.repo in (lower(c.repo), ${HOSTS.github.key} || '/' || lower(c.repo))) returning repo)
    delete from time_cursors where source in (select ${MERGES_PRUNED} || repo from forgotten)`;
}

/** Where a repo's reviews and comments were last read up to. */
export async function reviewsCursor(tx: Tx, repo: string): Promise<number | undefined> {
  const [row] = await tx<{ v: string | null }[]>`select reviews_cursor_ms as v from metric_repos where repo = ${repo}`;
  return num(row?.v);
}

export async function setReviewsCursor(tx: Tx, repo: string, atMs: number): Promise<void> {
  await tx`update metric_repos set reviews_cursor_ms = greatest(coalesce(reviews_cursor_ms, 0), ${atMs}) where repo = ${repo}`;
}

/** One order row as read from `workstreams` for request-time calculation, without shipping full brief JSON. */
export type StoredOrderRow = {
  workstreamId: string;
  machineId: string;
  projectId: string;
  state: "open" | "done" | "stopped";
  title?: string;
  channel: string;
  by?: string;
  clientRequestId?: string;
  automationRevision?: string;
  requestedMs?: number;
  requestedBasis?: string;
  createdAt?: string;
  sourceAt?: string;
  closedMs?: number;
  hasBotAsk?: boolean;
  hasStarter?: boolean;
  botArchived?: boolean;
};

/** Input row for `requestMessageIds` (only the ≤200 done + ≤200 open listed orders need message links). */
export type OrderMessageLookup = {
  workstreamId: string;
  machineId: string;
  projectId: string;
  requestedBasis?: string;
  requestedMs?: number;
};

type OrderSql = {
  n: string;
  machine_id: string;
  project_id: string;
  state: string;
  client_request_id: string | null;
  automation_revision: string | null;
  requested_ms: string | null;
  requested_basis: string | null;
  updated_at: string | null;
  title: string | null;
  created_at: string | null;
  channel: string | null;
  by: string | null;
  source_at: string | null;
  has_starter: boolean;
};

function orderOf(r: OrderSql, archived: Set<string>): StoredOrderRow | undefined {
  if (r.state !== "open" && r.state !== "done" && r.state !== "stopped") return undefined;
  const closedMs = r.state === "open" ? undefined : r.updated_at ? parseMs(r.updated_at) : undefined;
  return {
    workstreamId: `W${r.n}`,
    machineId: r.machine_id,
    projectId: r.project_id,
    state: r.state,
    ...(r.title ? { title: r.title } : {}),
    channel: r.channel ?? "app",
    ...(r.by ? { by: r.by } : {}),
    ...(r.client_request_id ? { clientRequestId: r.client_request_id } : {}),
    ...(r.automation_revision ? { automationRevision: r.automation_revision } : {}),
    ...(r.requested_ms !== null ? { requestedMs: Number(r.requested_ms) } : {}),
    ...(r.requested_basis ? { requestedBasis: r.requested_basis } : {}),
    ...(r.created_at ? { createdAt: r.created_at } : {}),
    ...(r.source_at ? { sourceAt: r.source_at } : {}),
    ...(closedMs !== undefined ? { closedMs } : {}),
    ...(r.has_starter ? { hasStarter: true } : {}),
    ...(archived.has(`${r.machine_id}\0${r.project_id}`) ? { botArchived: true } : {}),
  };
}

/** These orders' titles, each with its machine: the ones a request-time read leaves out (another bot's, or closed outside the period). */
export async function orderTitles(tx: Tx, ids: string[]): Promise<{ workstreamId: string; machineId: string; title: string }[]> {
  const rows = await tx<{ n: string; machine_id: string; title: string | null }[]>`
    select n, machine_id, data ->> 'title' as title from workstreams where n = any(string_to_array(${ids.map((id) => id.slice(1)).join(",")}, ',')::bigint[])`;
  return rows.flatMap((r) => (r.title === null ? [] : [{ workstreamId: `W${r.n}`, machineId: r.machine_id, title: r.title }]));
}

/**
 * Open orders and orders closed near `[sinceMs, untilMs)` (with a 1-day buffer on `updated_at` so exact
 * epoch filtering stays in `requestTime`). Uses `workstreams_by_state` / `workstreams_by_project_state`
 * for open rows, `workstreams_closed_at` / `workstreams_project_closed_at` for closed rows, `project_settings`
 * for archived bots, and `project_ask_orders` + `project_asks` for inter-bot asks on unattributed lead orders.
 * Only what the asker sees: the orders are of the bots of whoever looks.
 */
export async function requestOrders(tx: Tx, sinceMs: number, untilMs: number, project?: ProjectRef): Promise<StoredOrderRow[]> {
  const from = isoMs(sinceMs - DAY_MS);
  const to = isoMs(untilMs + DAY_MS);
  // `jsonb_to_record` detoasts `workstreams.data` once per row instead of once per extracted field.
  const obj = tx`case when jsonb_typeof(w.data) = 'object' then w.data else '{}'::jsonb end`;
  const cols = tx`w.n::text, w.machine_id, w.project_id, w.state, w.client_request_id, w.automation_revision, w.requested_ms::text, w.requested_basis, w.updated_at,
    d.title, d."createdAt" as created_at, d.source ->> 'channel' as channel,
    d.source ->> 'by' as by, d.source ->> 'at' as source_at,
    d."startedBy" is not null as has_starter`;
  // As for merges, skip unpacking unchanged days. Read open orders, archived bots and asks afresh.
  const kept = keptRows<OrderSql[]>(tx, project ? `metrics/closed/${project.machineId}/${project.projectId}` : "metrics/closed");
  const scope = project ? tx`and machine_id = ${project.machineId} and project_id = ${project.projectId}` : tx``;
  const [openRows, closedRows, archivedRows] = await together(
    project
      ? tx<OrderSql[]>`select ${cols} from workstreams w
          cross join lateral jsonb_to_record(${obj}) as d(title text, "createdAt" text, source jsonb, "startedBy" text)
          where w.machine_id = ${project.machineId} and w.project_id = ${project.projectId} and w.state = 'open'`
      : tx<OrderSql[]>`select ${cols} from workstreams w
          cross join lateral jsonb_to_record(${obj}) as d(title text, "createdAt" text, source jsonb, "startedBy" text)
          where w.state = 'open'`,
    tx<KeptRow[]>`
      select p.key, p.version, ${kept.body(tx`p.key`, tx`p.version`, tx`(
        select json_agg(entries)::text from (
          select ${cols} from workstreams w
          cross join lateral jsonb_to_record(${obj}) as d(title text, "createdAt" text, source jsonb, "startedBy" text)
          where w.ctid = any(p.tids)
        ) entries
      )`)} as body
      from (
        select left(updated_at, 10) as key, array_agg(ctid) as tids, string_agg(${kept.version}, ',') as version
        from workstreams where state in ('done', 'stopped') and updated_at is not null and updated_at >= ${from} and updated_at < ${to} ${scope}
        group by 1
      ) p`.then((pages) => pages.flatMap((row) => kept.take(row))),
    project
      ? tx<{ machine_id: string; project_id: string }[]>`select machine_id, project_id from project_settings
          where machine_id = ${project.machineId} and project_id = ${project.projectId} and archived_ms is not null`
      : tx<{ machine_id: string; project_id: string }[]>`select machine_id, project_id from project_settings where archived_ms is not null`,
  );
  const archived = new Set(archivedRows.map((r) => `${r.machine_id}\0${r.project_id}`));
  const out: StoredOrderRow[] = [];
  for (const r of openRows) {
    const row = orderOf(r, archived);
    if (row) out.push(row);
  }
  for (const r of closedRows) {
    const row = orderOf(r, archived);
    if (row) out.push(row);
  }
  if (out.length === 0) return out;
  // `compute.requestTime` only checks `hasBotAsk` on unattributed non-chat lead orders.
  const askIds: string[] = [];
  for (const r of out) {
    if (r.channel === "lead" && !r.hasStarter && r.requestedBasis !== "chat") askIds.push(r.workstreamId);
  }
  if (askIds.length > 0) {
    const outside = outsideMachine();
    const botAskRows =
      outside === undefined
        ? await tx<{ workstream_id: string }[]>`
            select distinct o.workstream_id
            from project_ask_orders o
            join project_asks a on a.n = o.n
            where o.workstream_id = any(${tx.array(askIds, "text")})`
        : await tx<{ workstream_id: string }[]>`
            select distinct o.workstream_id
            from project_ask_orders o
            join project_asks a on a.n = o.n
            where o.workstream_id = any(${tx.array(askIds, "text")}) and a.from_machine_id <> ${outside}`;
    if (botAskRows.length > 0) {
      const botAsks = new Set(botAskRows.map((r) => r.workstream_id));
      for (const r of out) {
        if (botAsks.has(r.workstreamId)) r.hasBotAsk = true;
      }
    }
  }
  return out;
}

/**
 * Resolves `messageId` (`m<n>`) for the listed request orders, matching hub's `readRequestOrders`:
 * a single non-history human chat message at `requestedMs` (via `chat_usage_sender`, with the JSONB filter
 * in `FILTER` so the planner never picks `chat_messages_human` over the `created_ms` index) for `chat`-basis orders,
 * falling back to `chat_messages.source = 'order:<workstreamId>'` (via `chat_by_source`) when none or ambiguous.
 */
export async function requestMessageIds(tx: Tx, rows: readonly OrderMessageLookup[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (rows.length === 0) return out;
  const msgIdx: number[] = [];
  const msgMachine: string[] = [];
  const msgProject: string[] = [];
  const msgCreatedMs: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    if (r.requestedBasis === "chat" && r.requestedMs !== undefined && Number.isFinite(r.requestedMs)) {
      msgIdx.push(i);
      msgMachine.push(r.machineId);
      msgProject.push(r.projectId);
      msgCreatedMs.push(r.requestedMs);
    }
  }
  if (msgIdx.length > 0) {
    const chatMsgRows = await tx<{ idx: number; n: string }[]>`
      select q.idx,
        min(m.n) filter (where (m.data ->> 'author') = 'human' and (m.data -> 'history') is null) as n
      from unnest(${tx.array(msgIdx, "int4")}::int4[], ${tx.array(msgMachine, "text")}::text[], ${tx.array(msgProject, "text")}::text[], ${tx.array(msgCreatedMs, "int8")}::bigint[])
        as q(idx, machine_id, project_id, created_ms)
      join chat_messages m
        on m.machine_id = q.machine_id
       and m.project_id = q.project_id
       and m.created_ms = q.created_ms
      group by q.idx
      having count(*) filter (where (m.data ->> 'author') = 'human' and (m.data -> 'history') is null) = 1`;
    for (const r of chatMsgRows) {
      const row = rows[r.idx];
      const id = `m${r.n}`;
      if (row && /^m[1-9][0-9]*$/.test(id)) out.set(row.workstreamId, id);
    }
  }
  const srcIdx: number[] = [];
  const srcMachine: string[] = [];
  const srcProject: string[] = [];
  const srcKey: string[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    if (out.has(r.workstreamId)) continue;
    srcIdx.push(i);
    srcMachine.push(r.machineId);
    srcProject.push(r.projectId);
    srcKey.push(`order:${r.workstreamId}`);
  }
  if (srcIdx.length > 0) {
    const orderMsgRows = await tx<{ idx: number; n: string }[]>`
      select q.idx, m.n
      from unnest(${tx.array(srcIdx, "int4")}::int4[], ${tx.array(srcMachine, "text")}::text[], ${tx.array(srcProject, "text")}::text[], ${tx.array(srcKey, "text")}::text[])
        as q(idx, machine_id, project_id, source)
      join chat_messages m
        on m.machine_id = q.machine_id
       and m.project_id = q.project_id
       and m.source = q.source`;
    for (const r of orderMsgRows) {
      const row = rows[r.idx];
      const id = `m${r.n}`;
      if (row && /^m[1-9][0-9]*$/.test(id)) out.set(row.workstreamId, id);
    }
  }
  return out;
}
