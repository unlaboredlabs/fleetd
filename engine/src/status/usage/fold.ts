// The Usage page's counts table (the hub's hub/workspace_usage/fold.ts): each thing it counts in `usage_facts`, plus
// incrementally folded runs (`usage_tokens`) and pre-aggregated activity and legacy review totals (`usage_facts_daily`,
// `usage_review_daily`), folded from the source tables a batch at a time from each one's last row read (`usage_cursors`).
// The same rules as the hub's: rows only ever added (chat messages, orders, agents) fold once; answers that come later
// (an approval) and open run spans fold again until settled. Before people existed every message and lead's order
// was the owner's (a team imported from a hub), so those count for the owner. A message copied into the chat from
// before it (`history`) is no one's message to a lead.
//
// What differs from the hub: no loop folds it each minute. A read of the page folds what is new first (./read.ts),
// and `status.usage_backfill` keeps rollups caught up in the background on team creation, hub imports, and every 5
// minutes while a team is active (scheduled by `status.metrics`, parked when idle), so opening the Usage page has
// little left to fold. A step runs under the team's fold lock, so concurrent reads and background runs fold
// each row once and hold no connection long. Agents failed and orders stopped aren't folded: they can change back (a
// retry, an order reopened), so the read takes them as they stand (`ended`); rows of theirs folded before age out.
import { parseMs } from "fleetd/hub/store/time";
import { profileModelOf, SLOT_MS } from "fleetd/hub/workspace_usage/tokens";
import type { Kind } from "fleetd/hub/workspace_usage/read";
import { addJob, type Run, type Tx } from "../../area.ts";
import { together } from "../../db.ts";
import { keepRuns, readRuns, type RunSpan } from "./runs.ts";
import { ROLLUP_DAYS } from "../time/store.ts";

/** Rows read per source table per foreground step, as the hub's. */
export const BATCH = 2_000;
/** Pick up the tail between background jobs. A larger run backlog stays on the queue. */
export const PAGE_RUNS = 100;
/** Runs per background batch. One team's history is folded at a time across all instances, yielding between batches. */
export const RUN_BATCH = 250;
/** Rows per background `status.usage_backfill` step: half of `BATCH`, so a step that reads old rows from disk stays short. */
export const BACKFILL_BATCH = 1_000;
// A kind of its own, so only a version that knows how to fold every run picks the job up.
export const RUN_BACKFILL_KIND = "status.usage_runs";
export const USAGE_BACKFILL_KIND = "status.usage_backfill";
export const DAY_MS = 86_400_000;
/** The counts are kept as long as the Time view's roll-ups, which hold the agent time beside them. */
export const KEEP_DAYS = ROLLUP_DAYS;

/** The advisory lock's text one team's fold holds, with the team. */
export const FOLD_LOCK = "status.usage_fold ";

/** Rewinding a cursor on import takes the same lock as advancing it. */
export function lockUsage(tx: Tx) {
  return tx`select pg_advisory_xact_lock(hashtextextended(${FOLD_LOCK} || current_setting('fleetd.team'), 0))`;
}

// Keep receipts still across export pages and background run imports that add
// spans by run id rather than by time. Wait for them to finish before committing the previous-turn boundary
// used to assign a human message. Check before reading spans under READ COMMITTED.
function runPause(tx: Tx) {
  return tx<{ recovering: boolean; exporting: boolean }[]>`
    select exists (select 1 from jobs where kind = 'hosted.usage') as recovering,
      exists (select 1 from transfer_runs where kind = 'export' and state = 'running' and alive_until >= now()) as exporting`;
}

export type Fact = { kind: Kind; key: string; at: number; m: string; p: string; order: string | null; person: string | null };
type ReviewRun = {
  span_id: number;
  start_ms: number;
  ms: number;
  profile: string | null;
  model: string | null;
  input_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  output_tokens: number;
  cost_usd: number | null;
  has_usage: boolean;
  is_open: boolean;
};
type Owner = { id: string; since: number } | undefined;

/** What one step folds: its facts, its runs, the cursors that move, and whether more work remains. */
export type Step = {
  facts: Fact[];
  runs: RunSpan[];
  moreRuns: boolean;
  runHead: number;
  cursors: { source: string; n: number }[];
  backfillDaily: boolean;
  more: boolean;
  /** Its viewer doesn't see every bot: nothing was read to be kept. */
  partial?: true;
};

type RequestRow = { n: string; key: string; at: string | null; by: string | null; person: string | null; order: string | null; open: boolean };
const before = (o: Owner, at: number) => (o !== undefined && at < o.since ? o.id : null);
const hasNum = (v: unknown): boolean => typeof v === "number" && Number.isFinite(v) && v >= 0;
const nonNegInt = (v: unknown): number => (hasNum(v) ? Math.round(v as number) : 0);

/** Restores a model name SpanBuilder cut to 120 UTF-16 units when the session or task holds the full name. */
export function fullModelOf(spanModel: string | null | undefined, full: string | null | undefined): string | null {
  const cut = spanModel?.trim() || null;
  const whole = full?.trim() || null;
  if (!cut) return whole;
  if (whole && cut.length >= 119 && whole.length > cut.length && whole.startsWith(cut)) return whole;
  return cut;
}

/** Parses one `time_spans` review-run row (`role = 'reviewer' AND kind = 1`) into a compact `usage_review_runs` row. */
function reviewRunFrom(r: RunSpan): ReviewRun {
  const startMs = Number(r.start_ms);
  const endMs = r.end_ms === null ? startMs : Number(r.end_ms);
  const ms = Math.max(0, endMs - startMs);
  const { extra } = r;
  const model = typeof extra.model === "string" && extra.model.trim() ? extra.model.trim() : null;
  const cost = typeof extra.costUsd === "number" && Number.isFinite(extra.costUsd) && extra.costUsd >= 0 ? extra.costUsd : null;
  const hasUsage =
    hasNum(extra.inputTokens) ||
    hasNum(extra.cacheReadTokens) ||
    hasNum(extra.cacheWriteTokens) ||
    hasNum(extra.runOutputTokens) ||
    hasNum(extra.outputTokens);
  return {
    span_id: Number(r.id),
    start_ms: startMs,
    ms,
    profile: r.profile,
    model,
    input_tokens: nonNegInt(extra.inputTokens),
    cache_read_tokens: nonNegInt(extra.cacheReadTokens),
    cache_write_tokens: nonNegInt(extra.cacheWriteTokens),
    output_tokens: nonNegInt(extra.runOutputTokens ?? extra.outputTokens),
    cost_usd: cost,
    has_usage: hasUsage,
    is_open: r.end_ms === null,
  };
}

/**
 * A request a person answered from one of their devices (`answeredBy` "human:<device>"). Not one the workspace closed
 * ("hub": its run ended, or it was answered elsewhere), a no-ask rule approved ("fleetd:no-ask") or a lead withdrew
 * ("lead:…"). From before people, the owner's.
 */
function answered(r: RequestRow, o: Owner): Fact | undefined {
  const at = r.at === null ? undefined : parseMs(r.at);
  if (at === undefined || r.by === null || !r.by.startsWith("human:")) return undefined;
  const slash = r.key.indexOf("/");
  return { kind: "approval", key: String(r.n), at, m: r.key.slice(0, slash), p: r.key.slice(slash + 1), order: r.order, person: r.person ?? before(o, at) };
}

/**
 * One step's reads, sent together after the team's fold lock: the owner, the cursors, and past each cursor a batch of
 * chat messages, orders, agents, requests and run spans. The sums and their cursors are the workspace's, one for
 * everyone: for a viewer who doesn't see every bot the step is empty and `partial`, as what they don't see would never
 * be counted once the cursors are past it. Whoever answers them folds first, as `system`.
 *
 * Each cursor lookup uses `n > (select coalesce(max(n), 0) ...)` rather than `n > coalesce((select n ...), 0)`:
 * Postgres keeps a bare scalar InitPlan as an Index Cond (`team_id = ... AND n > $1`), whereas wrapping an InitPlan
 * inside `COALESCE()` turns it into a post-scan Filter that scans every historical row of the team when caught up.
 * Only what the asker sees, counts too: a step of a viewer who misses a bot is empty (`whole`), and no cursor moves.
 */
export async function stepReads(tx: Tx, nowMs = Date.now(), batch = BATCH, runBatch = batch): Promise<Step> {
  const [, [looks], owners, cursorRows, chat, agents, orders, again, requests, [paused], spans] = await together(
    lockUsage(tx),
    tx<{ whole: boolean }[]>`select fleetd_none_hidden() as whole`,
    // The owner, and since when people are known: what came before is theirs.
    tx<{ person_id: string; created_ms: string }[]>`select person_id, created_ms from people where role = 'owner' order by created_ms limit 1`,
    tx<{ source: string; n: string }[]>`select source, n from usage_cursors`,
    tx<{ n: string; m: string; p: string; at: string; human: boolean; person: string | null }[]>`
      select n, machine_id as m, project_id as p, created_ms as at,
        coalesce(data ->> 'author' = 'human' and data #>> '{history}' is null, false) as human, data #>> '{person,personId}' as person
      from chat_messages where n > (select coalesce(max(n), 0) from usage_cursors where source = 'chat') order by n limit ${batch}`,
    // Read tasks before workstreams: under READ COMMITTED each statement takes its own snapshot, so reading tasks
    // first guarantees a concurrently committed (workstream, task) pair never surfaces a task without its order.
    tx<{ n: string; m: string; p: string; id: string; order: string; at: string | null }[]>`
      select n, machine_id as m, project_id as p, data ->> 'taskId' as id, workstream_id as "order", data ->> 'createdAt' as at
      from tasks where n > (select coalesce(max(n), 0) from usage_cursors where source = 'tasks') order by n limit ${batch}`,
    tx<{ n: string; m: string; p: string; id: string; at: string | null; person: string | null; by: string | null }[]>`
      select n, machine_id as m, project_id as p, data ->> 'workstreamId' as id, data ->> 'createdAt' as at,
        data #>> '{startedBy,personId}' as person, data #>> '{source,by}' as by
      from workstreams where n > (select coalesce(max(n), 0) from usage_cursors where source = 'orders') order by n limit ${batch}`,
    // Its bot, when it was answered (none while open), by what and whom, for which order: again only those not counted
    // yet, so an answer already folded isn't written again at every read.
    tx<RequestRow[]>`
      select n, project_key as key, case when state = 'open' then null else data ->> 'answeredAt' end as at, state = 'open' as open,
        data ->> 'answeredBy' as by, data #>> '{answeredByPerson,personId}' as person, data ->> 'workstreamId' as "order"
      from requests
      where n > (select coalesce(max(case when source = 'requests_open' then n end), max(case when source = 'requests' then n end), 0) from usage_cursors where source in ('requests_open', 'requests'))
        and n <= (select coalesce(max(n), 0) from usage_cursors where source = 'requests')
        and (state = 'open' or starts_with(data ->> 'answeredBy', 'human:'))
        and not exists (select 1 from usage_facts f where f.kind = 'approval' and f.key = requests.n::text offset 0)`,
    tx<RequestRow[]>`
      select n, project_key as key, case when state = 'open' then null else data ->> 'answeredAt' end as at, state = 'open' as open,
        data ->> 'answeredBy' as by, data #>> '{answeredByPerson,personId}' as person, data ->> 'workstreamId' as "order"
      from requests where n > (select coalesce(max(n), 0) from usage_cursors where source = 'requests') order by n limit ${batch}`,
    runBatch ? runPause(tx) : Promise.resolve([]),
    runBatch ? readRuns(tx, runBatch) : Promise.resolve([]),
  );
  if (!looks?.whole) return { facts: [], runs: [], runHead: 0, moreRuns: false, cursors: [], backfillDaily: false, more: false, partial: true };
  const o: Owner = owners[0] ? { id: owners[0].person_id, since: Number(owners[0].created_ms) } : undefined;
  const at = new Map(cursorRows.map((r) => [r.source, Number(r.n)]));
  const facts: Fact[] = [];
  const cursors: Step["cursors"] = [];
  const moved = (source: string, rows: { n: string }[]) => {
    if (rows.length > 0) cursors.push({ source, n: Number(rows.at(-1)!.n) });
  };

  for (const r of orders) {
    const when = parseMs(r.at ?? "") ?? 0;
    // A lead's order from before people was the owner's; an automation's or the train's is nobody's.
    const lead = r.by !== null && (r.by === "human" || r.by.startsWith("lead:"));
    facts.push({ kind: "order", key: r.id, at: when, m: r.m, p: r.p, order: r.id, person: r.person ?? (lead ? before(o, when) : null) });
  }
  moved("orders", orders);
  for (const r of agents) facts.push({ kind: "agent", key: r.id, at: parseMs(r.at ?? "") ?? 0, m: r.m, p: r.p, order: r.order, person: null });
  moved("tasks", agents);
  for (const r of chat) {
    if (!r.human) continue;
    const when = Number(r.at);
    facts.push({ kind: "message", key: String(r.n), at: when, m: r.m, p: r.p, order: null, person: r.person ?? before(o, when) });
  }
  moved("chat", chat);

  // Requests: the oldest still waiting is where the next step reads again from.
  for (const r of [...again, ...requests]) {
    const f = answered(r, o);
    if (f) facts.push(f);
  }
  const seen = at.get("requests") ?? 0;
  const last = requests.length > 0 ? Number(requests.at(-1)!.n) : seen;
  const waiting = [...again, ...requests].filter((r) => r.open).map((r) => Number(r.n));
  const open = waiting.length > 0 ? Math.min(...waiting) - 1 : last;
  if (last !== seen || !at.has("requests")) cursors.push({ source: "requests", n: last });
  if (open !== (at.get("requests_open") ?? seen) || !at.has("requests_open")) cursors.push({ source: "requests_open", n: open });

  const more = [chat, orders, agents, requests].some((rows) => rows.length === batch);
  const backfillDaily = !at.has("facts_daily");
  const step = paused?.recovering || (paused?.exporting && spans.length) ? { runs: [], runHead: 0, moreRuns: true } : runStep(spans, nowMs, runBatch);
  return { facts, ...step, cursors, backfillDaily, more };
}

export function runStep(spans: RunSpan[], nowMs: number, batch: number) {
  const cutoff = nowMs - KEEP_DAYS * DAY_MS;
  const runs = spans.filter((s) => !s.replay && Number(s.start_ms) >= cutoff);
  // A malformed node counter must not prevent this team from folding later runs.
  for (const run of runs) {
    const { extra } = run;
    extra.model = fullModelOf(typeof extra.model === "string" ? extra.model : null, run.session_model);
    run.model = profileModelOf(run.model, run.profile) ?? null;
    for (const [field, n] of Object.entries(extra)) {
      if (field === "model" || (field === "priceUnknown" && n === true)) continue;
      if (field === "paid") {
        if (n !== "key" && n !== "plan") delete extra[field];
        continue;
      }
      if (typeof n !== "number" || !Number.isSafeInteger(Math.round(field === "costUsd" ? n * 1e6 : n))) delete extra[field];
    }
  }
  return { runs, moreRuns: batch > 0 && spans.length >= batch, runHead: Number(spans.at(-1)?.id ?? 0) };
}

/** A step's writes, sent together: its facts, daily rollups, runs, cursors, and old rows pruned. */
export async function keep(tx: Tx, step: Step, nowMs: number): Promise<void> {
  const needsBackfill = step.backfillDaily && !step.more;
  if (step.facts.length === 0 && !step.runHead && step.cursors.length === 0 && !needsBackfill) return;
  const cutoff = nowMs - KEEP_DAYS * DAY_MS;
  const cutoffDay = Math.floor(cutoff / DAY_MS);
  const cursors = needsBackfill ? [...step.cursors, { source: "facts_daily", n: 1 }] : step.cursors;
  // Older apps still read review. Feed it from this same batch, without another span walk.
  const reviewRuns = step.runs.filter((s) => s.role === "reviewer").map(reviewRunFrom);
  const batchOrders = step.facts
    .filter((f) => f.kind === "order" && f.person !== null && f.person !== "")
    .map((f) => ({ key: f.key, person: f.person! }));

  await together(
    step.facts.length === 0
      ? Promise.resolve()
      : step.backfillDaily
        ? // Backfill runs once below after all batches finish: insert into usage_facts only for now.
          tx`with incoming as (
              select kind, key, at, m, p, "order", person
              from jsonb_to_recordset(${JSON.stringify(step.facts)}::text::jsonb)
                as f(kind text, key text, at bigint, m text, p text, "order" text, person text)
            ),
            batch_orders as (
              select distinct on (key) key, person from incoming where kind = 'order' and person is not null and person <> ''
            )
            insert into usage_facts (kind, key, at_ms, machine_id, project_id, workstream_id, person_id)
            select i.kind, i.key, i.at, i.m, i.p, i."order",
              coalesce(i.person, case when i.kind = 'agent' and i."order" is not null then coalesce(bo.person, eo.person_id) end)
            from incoming i
            left join batch_orders bo on i.kind = 'agent' and i.person is null and bo.key = i."order"
            left join usage_facts eo on i.kind = 'agent' and i.person is null and bo.person is null and eo.kind = 'order' and eo.key = i."order"
            on conflict (team_id, kind, key) do update set at_ms = excluded.at_ms, person_id = coalesce(excluded.person_id, usage_facts.person_id)`.then(() => undefined)
        : tx`with incoming as (
              select kind, key, at, m, p, "order", person
              from jsonb_to_recordset(${JSON.stringify(step.facts)}::text::jsonb)
                as f(kind text, key text, at bigint, m text, p text, "order" text, person text)
            ),
            batch_orders as (
              select distinct on (key) key, person from incoming where kind = 'order' and person is not null and person <> ''
            ),
            inserted as (
              insert into usage_facts (kind, key, at_ms, machine_id, project_id, workstream_id, person_id)
              select i.kind, i.key, i.at, i.m, i.p, i."order",
                coalesce(i.person, case when i.kind = 'agent' and i."order" is not null then coalesce(bo.person, eo.person_id) end)
              from incoming i
              left join batch_orders bo on i.kind = 'agent' and i.person is null and bo.key = i."order"
              left join usage_facts eo on i.kind = 'agent' and i.person is null and bo.person is null and eo.kind = 'order' and eo.key = i."order"
              on conflict (team_id, kind, key) do nothing
              returning kind, at_ms, machine_id, project_id, person_id
            )
            insert into usage_facts_daily (day, kind, machine_id, project_id, person_id, n)
            select floor(at_ms / 86400000.0)::bigint, kind, machine_id, project_id, coalesce(person_id, ''), count(*)::int
            from inserted
            where kind not in ('failed', 'stopped')
            group by 1, 2, 3, 4, 5
            on conflict (team_id, day, kind, machine_id, project_id, person_id)
            do update set n = usage_facts_daily.n + excluded.n`.then(() => undefined),
    // Repair any agents folded in an earlier batch/transaction before their order folded: fill their `person_id`
    // in `usage_facts` (via `usage_facts_by_order`) and move their `usage_facts_daily` counts from '' to the starter.
    batchOrders.length === 0
      ? Promise.resolve()
      : step.backfillDaily
        ? tx`update usage_facts f
            set person_id = bo.person
            from (
              select distinct on (key) key, person
              from jsonb_to_recordset(${JSON.stringify(batchOrders)}::text::jsonb) as b(key text, person text)
            ) bo
            where f.kind = 'agent' and f.workstream_id = bo.key and f.person_id is null`.then(() => undefined)
        : tx`with bo as (
              select distinct on (key) key, person
              from jsonb_to_recordset(${JSON.stringify(batchOrders)}::text::jsonb) as b(key text, person text)
            ),
            repaired as (
              update usage_facts f
              set person_id = bo.person
              from bo
              where f.kind = 'agent' and f.workstream_id = bo.key and f.person_id is null
              returning floor(f.at_ms / 86400000.0)::bigint as day, f.machine_id, f.project_id, bo.person as person_id
            ),
            counts as (
              select day, machine_id, project_id, person_id, count(*)::int as n
              from repaired
              where day >= ${cutoffDay}
              group by 1, 2, 3, 4
            ),
            decr as (
              update usage_facts_daily d
              set n = greatest(0, d.n - u.n)
              from (
                select day, machine_id, project_id, sum(n)::int as n
                from counts
                group by 1, 2, 3
              ) u
              where d.day = u.day
                and d.kind = 'agent'
                and d.machine_id = u.machine_id
                and d.project_id = u.project_id
                and d.person_id = ''
            )
            insert into usage_facts_daily (day, kind, machine_id, project_id, person_id, n)
            select day, 'agent', machine_id, project_id, person_id, n
            from counts
            on conflict (team_id, day, kind, machine_id, project_id, person_id)
            do update set n = usage_facts_daily.n + excluded.n`.then(() => undefined),
    keepRuns(tx, step.runs, step.runHead),
    reviewRuns.length === 0
      ? Promise.resolve()
      : tx`with incoming as (
            select span_id, start_ms, ms, profile, model, input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, cost_usd, has_usage, is_open
            from jsonb_to_recordset(${JSON.stringify(reviewRuns)}::text::jsonb)
              as r(span_id bigint, start_ms bigint, ms bigint, profile text, model text, input_tokens bigint, cache_read_tokens bigint, cache_write_tokens bigint, output_tokens bigint, cost_usd double precision, has_usage boolean, is_open boolean)
          ),
          upserted as (
            insert into usage_review_runs (span_id, start_ms, ms, profile, model, input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, cost_usd, has_usage, is_open)
            select span_id, start_ms, ms, profile, model, input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, cost_usd, has_usage, is_open from incoming
            on conflict (team_id, span_id) do update set
              start_ms = excluded.start_ms,
              ms = excluded.ms,
              profile = excluded.profile,
              model = excluded.model,
              input_tokens = excluded.input_tokens,
              cache_read_tokens = excluded.cache_read_tokens,
              cache_write_tokens = excluded.cache_write_tokens,
              output_tokens = excluded.output_tokens,
              cost_usd = excluded.cost_usd,
              has_usage = excluded.has_usage,
              is_open = excluded.is_open
            where usage_review_runs.is_open
            returning start_ms, ms, profile, model, input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, cost_usd, has_usage, is_open
          )
          insert into usage_review_daily (day, model, profile, reported, runs, ms, input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, oa_uncached, oa_total_inp, cost_usd, has_tokens, has_usage)
          select
            floor(start_ms / 86400000.0)::bigint,
            coalesce(model, ''),
            coalesce(profile, ''),
            (cost_usd is not null),
            count(*)::int,
            sum(ms)::bigint,
            sum(input_tokens)::bigint,
            sum(cache_read_tokens)::bigint,
            sum(cache_write_tokens)::bigint,
            sum(output_tokens)::bigint,
            sum(greatest(0, input_tokens - (cache_read_tokens + cache_write_tokens)))::bigint,
            sum(greatest(input_tokens, cache_read_tokens + cache_write_tokens))::bigint,
            coalesce(sum(cost_usd), 0)::double precision,
            bool_or(input_tokens + cache_read_tokens + cache_write_tokens + output_tokens > 0),
            bool_or(has_usage)
          from upserted
          where not is_open
          group by 1, 2, 3, 4
          on conflict (team_id, day, model, profile, reported) do update set
            runs = usage_review_daily.runs + excluded.runs,
            ms = usage_review_daily.ms + excluded.ms,
            input_tokens = usage_review_daily.input_tokens + excluded.input_tokens,
            cache_read_tokens = usage_review_daily.cache_read_tokens + excluded.cache_read_tokens,
            cache_write_tokens = usage_review_daily.cache_write_tokens + excluded.cache_write_tokens,
            output_tokens = usage_review_daily.output_tokens + excluded.output_tokens,
            oa_uncached = usage_review_daily.oa_uncached + excluded.oa_uncached,
            oa_total_inp = usage_review_daily.oa_total_inp + excluded.oa_total_inp,
            cost_usd = usage_review_daily.cost_usd + excluded.cost_usd,
            has_tokens = usage_review_daily.has_tokens or excluded.has_tokens,
            has_usage = usage_review_daily.has_usage or excluded.has_usage`.then(() => undefined),
    cursors.length === 0
      ? Promise.resolve()
      : tx`insert into usage_cursors (source, n)
        select source, n from jsonb_to_recordset(${JSON.stringify(cursors)}::text::jsonb) as c(source text, n bigint)
        on conflict (team_id, source) do update set n = excluded.n`.then(() => undefined),
    step.facts.length || needsBackfill ? tx`delete from usage_facts where at_ms < ${cutoff}` : Promise.resolve(),
    step.facts.length || needsBackfill ? tx`delete from usage_facts_daily where day < ${cutoffDay}` : Promise.resolve(),
    tx`delete from usage_review_runs where span_id in (
      select span_id from usage_review_runs where start_ms < ${cutoff} order by start_ms limit ${BACKFILL_BATCH}
    )`,
    tx`delete from usage_review_daily where day < ${cutoffDay}`,
    step.runHead ? pruneTokens(tx, cutoff) : Promise.resolve(),
  );

  // One-time per-team backfill of `usage_facts_daily` from existing `usage_facts` once all batches have folded.
  if (needsBackfill) {
    await tx`delete from usage_facts_daily`;
    await tx`insert into usage_facts_daily (day, kind, machine_id, project_id, person_id, n)
      select floor(f.at_ms / 86400000.0)::bigint, f.kind, f.machine_id, f.project_id,
        coalesce(f.person_id, o.person_id, ''), count(*)::int
      from usage_facts f
      left join usage_facts o on f.kind = 'agent' and f.person_id is null and o.kind = 'order' and o.key = f.workstream_id
      where f.kind not in ('failed', 'stopped') and f.at_ms >= ${cutoff}
      group by 1, 2, 3, 4, 5`;
  }
}

/** Bound the work even if a team has been asleep for months. */
function pruneTokens(tx: Tx, cutoff: number) {
  return together(
    tx`delete from usage_tokens where ctid in (
      select ctid from usage_tokens where slot < ${Math.floor(cutoff / SLOT_MS)} order by slot limit ${BACKFILL_BATCH}
    )`,
    tx`delete from usage_run_spans where (src, src_key) in (
      select src, src_key from usage_run_spans where start_ms < ${cutoff} order by start_ms limit ${BACKFILL_BATCH}
    )`,
  );
}

/** One fold step, under the team's fold lock; true while some table has more to fold. */
export async function fold(tx: Tx, nowMs = Date.now(), batch = BATCH, activityOnly = false): Promise<boolean> {
  const step = await stepReads(tx, nowMs, batch, activityOnly ? 0 : batch);
  await keep(tx, step, nowMs);
  return step.more || step.moreRuns;
}

/**
 * Enqueues `status.usage_backfill` for the team when none is already pending so its daily rollups backfill in the
 * background rather than on the first open of the Usage page.
 */
export async function scheduleUsageBackfill(tx: Tx, kind = USAGE_BACKFILL_KIND): Promise<void> {
  if ((await tx`select 1 from jobs where kind = ${kind} limit 1`).length === 0) {
    await addJob(tx, kind, {}, 0);
  }
}

/**
 * Leave historical runs to the paced job, also picking up any that arrived on an old instance.
 */
export async function backfillUsage({ tx, clock }: Run): Promise<void> {
  const more = await fold(tx, clock.now(), BACKFILL_BATCH, true);
  if (more) await addJob(tx, USAGE_BACKFILL_KIND, {}, 0);
  else await scheduleUsageBackfill(tx, RUN_BACKFILL_KIND);
}

// A span can disappear before export on the hub or after import when a bot is erased.
// Only the interval between a split move's two files can leave a real run in transit.
export function dropMissingRuns(tx: Tx) {
  return tx`delete from usage_runs_new q where not exists (select 1 from usage_cursors where source = 'run_history')
    and not exists (select 1 from time_spans s where s.id = q.span_id and s.kind = 1 offset 0)`;
}

/** On deploy or a run close, take one short turn. No activity rebuild, even for an idle team. */
export async function backfillRuns({ tx, clock }: Run): Promise<void> {
  const now = clock.now();
  const [locked] = await tx<{ ok: boolean }[]>`
    select pg_try_advisory_xact_lock(hashtextextended('status.usage_runs', 0))
      and pg_try_advisory_xact_lock(hashtextextended(${FOLD_LOCK} || current_setting('fleetd.team'), 0)) as ok`;
  const [paused] = locked?.ok ? await runPause(tx) : [];
  if (!locked?.ok || paused?.recovering || paused?.exporting) {
    await addJob(tx, RUN_BACKFILL_KIND, {}, 1);
    return;
  }
  const step = runStep(await readRuns(tx, RUN_BATCH), now, RUN_BATCH);
  await keep(tx, { ...step, facts: [], cursors: [], backfillDaily: false, more: false }, now);
  if (!step.runHead) await pruneTokens(tx, now - KEEP_DAYS * DAY_MS);
  if (step.moreRuns) await addJob(tx, RUN_BACKFILL_KIND, {}, 1);
  else await dropMissingRuns(tx);
}

/**
 * Agents failed and orders stopped, as they stand now, with their order's starter resolved in SQL.
 * Only what the asker sees: the usage page's own figures (./read.ts).
 */
export async function ended(tx: Tx): Promise<Fact[]> {
  const [failed, stopped] = await together(
    tx<{ m: string; p: string; id: string; order: string; at: string | null; person: string | null }[]>`
      select t.machine_id as m, t.project_id as p, t.data ->> 'taskId' as id, t.workstream_id as "order",
        coalesce(t.data ->> 'endedAt', t.ended_at) as at, o.person_id as person
      from tasks t left join usage_facts o on o.kind = 'order' and o.key = t.workstream_id
      where t.state = 'failed'`,
    tx<{ m: string; p: string; id: string; at: string | null; person: string | null }[]>`
      select w.machine_id as m, w.project_id as p, w.data ->> 'workstreamId' as id,
        w.data ->> 'updatedAt' as at, o.person_id as person
      from workstreams w left join usage_facts o on o.kind = 'order' and o.key = w.data ->> 'workstreamId'
      where w.state = 'stopped'`,
  );
  return [
    ...failed.map((r): Fact => ({ kind: "failed", key: r.id, at: parseMs(r.at ?? "") ?? 0, m: r.m, p: r.p, order: r.order, person: r.person })),
    ...stopped.map((r): Fact => ({ kind: "stopped", key: r.id, at: parseMs(r.at ?? "") ?? 0, m: r.m, p: r.p, order: r.id, person: r.person })),
  ];
}
