// `workspace_usage` (the hub's hub/workspace_usage/tools.ts and read.ts): Settings › Workspace › Usage & billing, for the team's
// owners and admins only. The period's windows and the figures are the hub's own (fleetd/hub/workspace_usage/read
// `period` and `assemble`), from the same rows read here from the team's tables, so a cloud workspace and a hub give
// the same numbers, including model usage from all folded runs. What the cloud adds: on every
// set of counts and each day, the time on fleetd's computers and what it cost (`computerMs`, `spendCents`, in
// `currency`), as `usageSpend` answers: a person's is that of the orders they started, a bot's its own, and the rest
// (leads, jobs, approved commands, older rows) the "No one" row's.
//
// Fold a small tail before reading the totals. A larger run backlog stays entirely on
// the paced worker. Span ids can arrive out of calendar order, so until it catches
// up even an older day may be incomplete. Omit the token section in that case.
import type {
  Person,
  WorkspaceUsageBot,
  WorkspaceUsageCounts,
  WorkspaceUsageInput,
  WorkspaceUsageMember,
  WorkspaceUsageOutput,
} from "fleetd/contracts";
import { zone } from "fleetd/hub/metrics/zone";
import {
  assemble,
  type EndpointModelOf,
  type Frame,
  KEY_FALLBACK_DAYS,
  KEY_FALLBACKS,
  ownUsage,
  type Kind,
  period,
  type ReviewSpanRow,
  type Rows,
} from "fleetd/hub/workspace_usage/read";
import { SLOT_MS, type TokenRow } from "fleetd/hub/workspace_usage/tokens";
import { isConnectionModel } from "fleetd/shared/connections";
import { ToolError } from "fleetd/shared/errors";
import { type Call, isHuman, type Tx } from "../../area.ts";
import { type Db, together } from "../../db.ts";
import { listPeople } from "../../people/store.ts";
import { computerUsageJob, type UsageSpent, usageSpend } from "../../plugs/train.ts";
import { usageOf } from "../../projects/connections.ts";
import { administrator } from "../../people/tools.ts";
import { forAll } from "../../seeing.ts";
import { BATCH, DAY_MS, ended, fold, keep, PAGE_RUNS, RUN_BACKFILL_KIND, scheduleUsageBackfill, type Step, stepReads } from "./fold.ts";

const refused = () =>
  new ToolError("forbidden", "Usage is for the workspace's owners and admins.", "Ask an owner or admin of the workspace: it is on the Workspace pages of the app's Settings.");

export async function workspaceUsage({ service, team, caller, clock }: Omit<Call, "tx">, input: WorkspaceUsageInput): Promise<WorkspaceUsageOutput> {
  const at = { now: clock.now(), tz: zone(input.tz), days: input.days };
  // Set once the workspace's sums were folded for a caller who doesn't see every bot: whether older runs still wait.
  let folded: { moreRuns: boolean } | undefined;
  for (;;) {
    let partial = false;
    const out = await service.db.transaction(team, async (tx) => {
      const frame = period(at);
      const [admin, step, early] = await together(
        administrator(tx, caller),
        stepReads(tx, at.now, BATCH, PAGE_RUNS + 1),
        earlyReads(tx, frame),
      );
      // A member's own device reads its person's counts alone; an agent's or a script's key reads none.
      const member = admin === undefined && isHuman(caller) ? caller.person?.personId : undefined;
      if (admin === undefined && member === undefined) throw refused();
      if (step.partial) {
        if (!folded) return void (partial = true);
        step.moreRuns = folded.moreRuns;
      } else await olderLater(tx, step);
      if (step.more) return void (await keep(tx, step, at.now));
      // The daily activity rebuild takes multiple statements. Other writes can
      // pipeline with the reads that follow them on this same connection.
      if (step.backfillDaily) await keep(tx, step, at.now);
      const [, counted] = await together(
        step.backfillDaily ? Promise.resolve() : keep(tx, step, at.now),
        countReads(tx, frame, step.moreRuns),
      );
      const models = counted.reviewSpans.flatMap((r) => r.model && isConnectionModel(r.model) ? [r.model] : []);
      // A model used only by leads or agents has no review lane. usageOf deduplicates the names.
      for (const row of counted.tokens ?? []) if (isConnectionModel(row.model)) models.push(row.model);
      const endpointModel = await usageOf(tx, models);
      const out = usageFrom(at, frame, early, counted, endpointModel);
      const whole = counted.pending ? { ...out, tokensPending: true } : counted.missingTokenRuns ? { ...out, missingTokenRuns: counted.missingTokenRuns } : out;
      return member === undefined ? whole : ownUsage(whole, member);
    });
    if (out) return out;
    if (partial) {
      folded = await foldWhole(service.db, team, at.now);
      continue;
    }
    // A long history (the first read of a year of it): the rest folds a step at a time, a transaction each with none of
    // the page's reads, which then go again once, above.
    while (await service.db.transaction(team, (tx) => fold(tx, at.now, BATCH, true)));
  }
}

/** More runs than a page of them are left to the job. */
async function olderLater(tx: Tx, step: Step): Promise<void> {
  if (!step.moreRuns) return;
  step.runs = [];
  step.runHead = 0;
  await scheduleUsageBackfill(tx, RUN_BACKFILL_KIND);
}

/** The page's fold in transactions of its own, over every bot: for a caller who doesn't see them all. */
const foldWhole = forAll("the workspace's sums are folded over every bot, for whoever reads them next", async (db: Db, team: string, now: number) => {
  for (;;) {
    const step = await db.transaction(team, async (tx) => {
      const step = await stepReads(tx, now, BATCH, PAGE_RUNS + 1);
      await olderLater(tx, step);
      await keep(tx, step, now);
      return step;
    });
    if (!step.more) return { moreRuns: step.moreRuns };
  }
});

type Early = Awaited<ReturnType<typeof earlyReads>>;
type Counted = Awaited<ReturnType<typeof countReads>>;

type MergeAggRow = {
  g: number;
  cur: number;
  m: string | null;
  p: string | null;
  who: string | null;
  day_idx: number | null;
  n: number;
  med: number | null;
};

/** Inclusive [min, max] bounds for a non-empty ascending UTC-day list. */
function dayRange(list: readonly number[]): [number, number] {
  return list.length === 0 ? [1, 0] : [list[0]!, list[list.length - 1]!];
}

/**
 * Splits `[from, to)` into the full UTC days `[fullStart, fullEnd]` strictly contained inside it (served from daily
 * rollup tables) plus up to two partial boundary millisecond slices `edges` (served from raw rows) so every timezone
 * produces exact boundaries.
 */
function splitUtcDays(from: number, to: number): { fullStart: number; fullEnd: number; edges: [number, number][] } {
  const fullStart = Math.ceil(from / DAY_MS);
  const fullEnd = Math.floor(to / DAY_MS) - 1;
  if (fullStart > fullEnd) return { fullStart: 1, fullEnd: 0, edges: from < to ? [[from, to]] : [] };
  const edges: [number, number][] = [];
  const leftEnd = fullStart * DAY_MS;
  if (from < leftEnd) edges.push([from, leftEnd]);
  const rightStart = (fullEnd + 1) * DAY_MS;
  if (rightStart < to) edges.push([rightStart, to]);
  return { fullStart, fullEnd, edges };
}

/**
 * Everything the page reads that a fold doesn't write, sent together.
 * Only what the asker sees, counts too: the Usage page adds up the bots of whoever looks.
 */
async function earlyReads(tx: Tx, frame: Frame) {
  const { until } = frame;
  const [allMin, allMax] = dayRange(frame.allDays);
  const [perMin, perMax] = dayRange(frame.periodDays);
  const [people, bots, spend, fleetMs, botMs, [now], keyFallbacks] = await together(
    listPeople(tx, true),
    botNames(tx),
    usageSpend(tx, [[frame.prevSince, frame.since], ...frame.bounds]),
    // The workspace's own sums are of every bot: who doesn't see them all gets the sum of those they see.
    tx<{ day: string; ms: string }[]>`
      select r.day, sum(r.ms) as ms from time_rollups r
      where r.scope = (select case when fleetd_none_hidden() then 'fleet' else 'project' end) and r.day >= ${allMin} and r.day <= ${allMax} and r.cat in (0, 1, 2) and r.kind not in (1, 20, 21, 25)
      group by r.day`,
    tx<{ key: string; ms: string }[]>`
      select r.scope_id as key, sum(r.ms) as ms from time_rollups r
      where r.scope = 'project' and r.day >= ${perMin} and r.day <= ${perMax} and r.cat in (0, 1, 2) and r.kind not in (1, 20, 21, 25)
      group by r.scope_id`,
    tx<{ queued: number; running: number; waiting: number }[]>`
      select (select count(*) from tasks where state = 'queued')::int as queued, (select count(*) from tasks where state = 'running')::int as running,
        (select count(*) from requests where state = 'open')::int as waiting`,
    // The moves to the workspace's key of the last 30 days whatever the period (the hub's event log keeps 30 days, and
    // Usage says "Last 30 days"), newest first, as the hub reads them (its read.ts `keyFallbacks`).
    tx<{ at: string; m: string | null; p: string | null; data: unknown }[]>`
      select created_ms as at, machine_id as m, data ->> 'projectId' as p, data -> 'data' as data from events
      where type = 'usage.key_fallback' and created_ms >= ${until - KEY_FALLBACK_DAYS * 86_400_000} and created_ms <= ${until} order by created_ms desc, seq desc limit ${KEY_FALLBACKS}`,
  );
  return { people, bots, spend, fleetMs, botMs, now, keyFallbacks };
}

/**
 * Read activity by UTC day with exact boundary slices and tokens from quarter-hour sums.
 * Reviews need their numeric receipts for per-run prices. No raw Time history is read.
 * Only what the asker sees, counts too: the Usage page adds up the bots of whoever looks.
 */
async function countReads(tx: Tx, frame: Frame, pending: boolean) {
  const { since, prevSince, until } = frame;
  const [perMin, perMax] = dayRange(frame.periodDays);
  const boundStarts = frame.bounds.map((b) => b[0]);
  const prevSplit = splitUtcDays(prevSince, since);
  const curSplit = splitUtcDays(since, until);
  const edgeCur: number[] = [];
  const edgeStarts: number[] = [];
  const edgeEnds: number[] = [];
  for (const [a, z] of prevSplit.edges) {
    edgeCur.push(0);
    edgeStarts.push(a);
    edgeEnds.push(z);
  }
  for (const [a, z] of curSplit.edges) {
    edgeCur.push(1);
    edgeStarts.push(a);
    edgeEnds.push(z);
  }
  const firstSlot = Math.floor(since / SLOT_MS);
  // Group one day at a time so even a busy team's splits fit in memory. Previous
  // days need only the fields used for pricing. They follow UTC as on the hub.
  const starts = boundStarts.map((start) => Math.floor(start / SLOT_MS));
  const previous = [Math.floor(prevSince / SLOT_MS)];
  const slotsPerDay = DAY_MS / SLOT_MS;
  for (let slot = (Math.floor(prevSince / DAY_MS) + 1) * slotsPerDay; slot < firstSlot; slot += slotsPerDay) previous.push(slot);
  const from = [...previous, ...starts];
  const stops = [...from.slice(1), Math.floor(frame.end / SLOT_MS)];
  const [facts, perDayOrders, endedNow, mergesAgg, personMs, tokens, [coverage], reviews] = await together(
    tx<{ kind: Kind; m: string; p: string; who: string | null; cur: number; n: number }[]>`
      with daily as (
        select kind, machine_id as m, project_id as p, nullif(person_id, '') as who,
          case when day >= ${curSplit.fullStart} then 1 else 0 end as cur,
          sum(n)::int as n
        from usage_facts_daily
        where ((day >= ${prevSplit.fullStart} and day <= ${prevSplit.fullEnd})
            or (day >= ${curSplit.fullStart} and day <= ${curSplit.fullEnd}))
          and n > 0
        group by 1, 2, 3, 4, 5
      ),
      edges as (
        select f.kind, f.machine_id as m, f.project_id as p,
          coalesce(f.person_id, case when f.kind = 'agent' then (
            select o.person_id from usage_facts o where o.kind = 'order' and o.key = f.workstream_id
          ) end) as who,
          e.cur,
          count(*)::int as n
        from unnest(${tx.array(edgeCur, "int4")}::int[], ${tx.array(edgeStarts, "bigint")}::bigint[], ${tx.array(edgeEnds, "bigint")}::bigint[]) as e(cur, a, z)
        join usage_facts f on f.at_ms >= e.a and f.at_ms < e.z and f.kind not in ('failed', 'stopped')
        group by 1, 2, 3, 4, 5
      )
      select kind, m, p, who, cur, sum(n)::int as n
      from (
        select kind, m, p, who, cur, n from daily
        union all
        select kind, m, p, who, cur, n from edges
      ) u
      group by 1, 2, 3, 4, 5
      having sum(n) > 0`,
    tx<{ day_idx: number; n: number }[]>`
      select width_bucket(at_ms, ${tx.array(boundStarts, "bigint")}::bigint[]) - 1 as day_idx, count(*)::int as n
      from usage_facts
      where at_ms >= ${since} and at_ms < ${until} and kind = 'order'
      group by 1`,
    ended(tx),
    tx<MergeAggRow[]>`
      with cur_m as materialized (
        select
          case when p.project_id is not null then mm.machine_id else null end as m,
          case when p.project_id is not null then mm.project_id else null end as p,
          o.person_id as who,
          width_bucket(mm.merged_ms, ${tx.array(boundStarts, "bigint")}::bigint[]) - 1 as day_idx,
          case when mm.requested_ms is not null and mm.requested_ms > 0 and mm.requested_ms <= mm.merged_ms
            then (mm.merged_ms - mm.requested_ms)::double precision end as ask
        from metric_merges mm
        left join usage_facts o on o.kind = 'order' and o.key = mm.workstream_id
        left join projects p on p.machine_id = mm.machine_id and p.project_id = mm.project_id
        where mm.merged_ms >= ${since} and mm.merged_ms < ${until}
          and mm.route in ('train', 'fleetd_by_hand') and mm.machine_id is not null
      )
      select
        grouping(m, p, who)::int as g,
        1 as cur, m, p, who, null::int as day_idx,
        count(*)::int as n,
        percentile_cont(0.5) within group (order by ask) as med
      from cur_m
      group by grouping sets ((), (m, p), (who))
      union all
      select
        8 as g,
        1 as cur, null::text as m, null::text as p, null::text as who, day_idx,
        count(*)::int as n,
        null::double precision as med
      from cur_m
      group by day_idx
      union all
      select
        7 as g,
        0 as cur, null::text as m, null::text as p, null::text as who, null::int as day_idx,
        count(*)::int as n,
        percentile_cont(0.5) within group (order by
          case when mm.requested_ms is not null and mm.requested_ms > 0 and mm.requested_ms <= mm.merged_ms
            then (mm.merged_ms - mm.requested_ms)::double precision end) as med
      from metric_merges mm
      where mm.merged_ms >= ${prevSince} and mm.merged_ms < ${since}
        and mm.route in ('train', 'fleetd_by_hand') and mm.machine_id is not null`,
    tx<{ who: string; ms: string }[]>`
      with by_order as (
        select r.scope_id as w, sum(r.ms) as ms
        from time_rollups r
        where r.scope = 'order' and r.day >= ${perMin} and r.day <= ${perMax}
          and r.cat in (0, 1, 2) and r.kind not in (1, 20, 21, 25)
        group by r.scope_id
      )
      select o.person_id as who, sum(b.ms) as ms
      from by_order b
      join usage_facts o on o.kind = 'order' and o.key = b.w and o.person_id is not null
      group by o.person_id`,
    // Current slots by local day and all splits. The comparison needs only daily totals
    // per price lane. Keep aggregation in Postgres and pricing in fleetd's shared table.
    pending ? Promise.resolve(undefined) : tx<TokenRow[]>`
      select t.at, t.m, t.p, t.who, t.kind, t.model, t.speed, t.paid, t.reported, t.runs, t.ms,
        t.input, t."cacheRead", t."cacheWrite", t.output, t."longInput", t."longRead", t."longWrite", t."longOutput", t."microUsd"
      from unnest(${tx.array(from, "bigint")}::bigint[], ${tx.array(stops, "bigint")}::bigint[]) as d(lo, hi)
      cross join lateral (
        select ((case when d.lo < ${firstSlot} then min(slot) else d.lo end) * ${SLOT_MS}::bigint)::float8 as at,
          case when d.lo >= ${firstSlot} then machine_id else '' end as m,
          case when d.lo >= ${firstSlot} then project_id else '' end as p,
          case when d.lo >= ${firstSlot} then nullif(person_id, '') end as who,
          case when d.lo >= ${firstSlot} then kind else 'other' end as kind,
          model, speed::int as speed, paid, reported::int as reported,
          sum(runs::float8) as runs, sum(ms::float8) as ms, sum(input::float8) as input,
          sum(cache_read::float8) as "cacheRead", sum(cache_write::float8) as "cacheWrite", sum(output::float8) as output,
          sum(long_input::float8) as "longInput", sum(long_read::float8) as "longRead", sum(long_write::float8) as "longWrite",
          sum(long_output::float8) as "longOutput", sum(micro_usd::float8) as "microUsd"
        from usage_tokens where slot >= d.lo and slot < d.hi
        group by 2,3,4,5,6,7,8,9
      ) t`,
    // A move may bring the sums before the file with the remaining closed runs.
    tx<{ slot: string | null; billed: string | null; missing: number; waiting: boolean }[]>`
      select (select min(slot) from usage_tokens) as slot,
        (select min(slot) from usage_tokens where paid <> '') as billed,
        (select count(*)::int from usage_run_spans where missing_tokens and start_ms >= ${since} and start_ms < ${until}) as missing,
        exists (select 1 from usage_cursors where source = 'run_history')
          or exists (select 1 from jobs where kind = ${computerUsageJob() ?? null}) as waiting`,
    // One retained receipt per review, even if a bot was erased or Time expired.
    // A delayed run can move the first slot back past a gap anywhere in this period.
    tx<{
      span_model: string | null; profile_model: string | null; profile: string | null; speed: number;
      start_ms: number; ms: number; inp: number; cr: number; cw: number; out: number; cost: number | null; has_usage: boolean;
      detail: { model: string; speed: number; priceUnknown?: true; long: Record<string, number> } | null; missing: boolean;
    }[]>`
      select r.model as span_model, p.model as profile_model, r.profile, coalesce(p.fast, 0)::int as speed,
        r.start_ms::float8 as start_ms, r.ms::float8 as ms, r.input_tokens::float8 as inp,
        r.cache_read_tokens::float8 as cr, r.cache_write_tokens::float8 as cw, r.output_tokens::float8 as out,
        r.cost_usd as cost, r.has_usage, s.review as detail, not r.is_open and s.span_id is null as missing
      from usage_review_runs r
      left join profiles p on p.name = r.profile
      left join lateral (
        select span_id, review from usage_run_spans
        where start_ms = r.start_ms and span_id = r.span_id and not is_open limit 1
      ) s on true
      where r.start_ms >= ${since} and r.start_ms < ${until}`,
  );
  let earlierRuns = 0;
  const reviewSpans: ReviewSpanRow[] = reviews.map((r) => {
    if (r.missing) earlierRuns++;
    return {
      startMs: r.start_ms, ms: r.ms, speed: r.detail?.speed ?? r.speed,
      model: (r.detail?.model ?? r.span_model ?? r.profile_model) || null, profile: r.profile,
      extra: JSON.stringify({
        ...(r.has_usage || r.inp || r.cr || r.cw || r.out ? {
          inputTokens: r.inp, cacheReadTokens: r.cr, cacheWriteTokens: r.cw, runOutputTokens: r.out,
        } : {}),
        costUsd: r.cost ?? undefined, priceUnknown: r.detail?.priceUnknown, ...r.detail?.long,
      }),
    };
  });
  return {
    facts, perDayOrders, ended: endedNow, mergesAgg, personMs, reviewSpans, earlierRuns,
    missingTokenRuns: coverage?.missing ?? 0,
    billedSince: coverage?.billed == null ? null : Number(coverage.billed) * SLOT_MS,
    pending: pending || coverage?.waiting === true,
    tokens: coverage?.waiting ? undefined : tokens,
    tokensSince: coverage?.slot == null ? null : Number(coverage.slot) * SLOT_MS,
  };
}

/** The page's answer from its reads. */
function usageFrom(at: { now: number; tz: string; days: WorkspaceUsageInput["days"] }, frame: Frame, early: Early, counted: Counted, endpointModel: EndpointModelOf): WorkspaceUsageOutput {
  const { people, bots } = early;
  const hub = assemble(rowsOf(frame, early, counted), { ...at, people, bots, endpointModel }, frame);
  const withPerDay = applyPerDayOrders(hub, counted.perDayOrders);
  const withMerges = applyMerges(withPerDay, counted.mergesAgg, people, bots);
  if (withMerges.review && !counted.pending && counted.earlierRuns > 0) withMerges.review.earlierRuns = counted.earlierRuns;
  return early.spend === undefined
    ? withMerges
    : withSpend(withMerges, early.spend.spent, people, bots, early.spend.currency, early.spend.unitsPerCent);
}

/** Each bot's name by "<machine>/<project>", as the projects list reads it. Only what the asker sees: the Usage page adds up the bots of whoever looks. */
async function botNames(tx: Tx): Promise<Map<string, string>> {
  const rows = await tx<{ m: string; p: string; title: string | null }[]>`select machine_id as m, project_id as p, data ->> 'title' as title from projects`;
  return new Map(rows.map((r) => [`${r.m}/${r.p}`, r.title ?? r.p]));
}

function rowsOf(frame: Frame, early: Early, counted: Counted): Rows {
  const { since, prevSince, until } = frame;
  const { fleetMs, botMs, now } = early;
  const facts: Rows["facts"] = [...counted.facts];
  const perDay: Rows["perDay"] = [];
  for (const f of counted.ended) {
    if (f.at < prevSince || f.at >= until) continue;
    facts.push({ kind: f.kind, m: f.m, p: f.p, who: f.person, cur: f.at >= since ? 1 : 0, n: 1 });
    if (f.at >= since) perDay.push({ kind: f.kind, at: f.at });
  }
  return {
    facts,
    perDay,
    merges: [],
    fleetMs: fleetMs.map((r) => ({ day: Number(r.day), ms: Number(r.ms) })),
    botMs: botMs.map((r) => ({ key: r.key, ms: Number(r.ms) })),
    personMs: counted.personMs.map((r) => ({ who: r.who, ms: Number(r.ms) })),
    now: now ? [now] : [],
    keyFallbacks: early.keyFallbacks.map((r) => ({ at: Number(r.at), m: r.m, p: r.p, data: JSON.stringify(r.data ?? null) })),
    ...(counted.tokens ? { tokens: counted.tokens } : {}),
    tokensSince: counted.tokensSince,
    billedSince: counted.billedSince,
    reviewSpans: counted.reviewSpans,
  };
}

function applyPerDayOrders(out: WorkspaceUsageOutput, perDayOrders: readonly { day_idx: number; n: number }[]): WorkspaceUsageOutput {
  if (perDayOrders.length === 0) return out;
  const days = out.days.map((d) => ({ ...d }));
  for (const r of perDayOrders) {
    const day = days[r.day_idx];
    if (day) day.orders += r.n;
  }
  return { ...out, days };
}

/** The row of the bots removed since, by the hub's name for it: the one row without a bot that has merges and a bill. */
const REMOVED_BOTS = "Removed bots";

/** A row's key. Those of no bot the workspace has carry no `projectRef`, and there are several: their names tell them apart. */
const botKey = ({ name, projectRef: ref }: WorkspaceUsageBot) => (ref ? `${ref.machineId}/${ref.projectId}` : name);

export function applyMerges(
  out: WorkspaceUsageOutput,
  rows: readonly MergeAggRow[],
  people: readonly Person[],
  bots: Map<string, string>,
): WorkspaceUsageOutput {
  if (rows.length === 0) return out;
  const total = { ...out.total };
  const previous = { ...out.previous };
  const days = out.days.map((d) => ({ ...d }));
  const botMap = new Map<string, WorkspaceUsageBot>();
  for (const b of out.bots) botMap.set(botKey(b), { ...b, counts: { ...b.counts } });
  const memberMap = new Map<string, WorkspaceUsageMember>();
  for (const m of out.members) memberMap.set(m.person.personId, { ...m, counts: { ...m.counts } });
  const personById = new Map(people.map((p) => [p.personId, p]));

  const setMerge = (c: WorkspaceUsageCounts, n: number, med: number | null) => {
    c.merged = n;
    if (med !== null && Number.isFinite(med)) c.askToMergeMs = Math.round(med);
  };

  for (const r of rows) {
    // grouping(m, p, who): () => 7, (m, p) => 1, (who) => 6; per-day branch => 8
    if (r.g === 8 && r.day_idx !== null) {
      const day = days[r.day_idx];
      if (day) day.merged = r.n;
    } else if (r.g === 7) {
      if (r.cur === 1) setMerge(total, r.n, r.med);
      else setMerge(previous, r.n, r.med);
    } else if (r.g === 1 && r.cur === 1 && r.n > 0) {
      const key = r.m !== null && r.p !== null ? `${r.m}/${r.p}` : REMOVED_BOTS;
      let bot = botMap.get(key);
      if (!bot) {
        bot =
          key === REMOVED_BOTS
            ? { counts: zero(), name: REMOVED_BOTS }
            : { counts: zero(), name: bots.get(key) ?? key, projectRef: { machineId: r.m!, projectId: r.p! } };
        botMap.set(key, bot);
      }
      setMerge(bot.counts, r.n, r.med);
    } else if (r.g === 6 && r.cur === 1 && r.who !== null && r.n > 0) {
      let member = memberMap.get(r.who);
      if (!member) {
        const p = personById.get(r.who);
        if (!p) continue;
        member = {
          counts: zero(),
          person: { name: p.name, personId: p.personId },
          ...(p.removedAt === undefined ? {} : { removed: true }),
          role: p.role,
        };
        memberMap.set(r.who, member);
      }
      setMerge(member.counts, r.n, r.med);
    }
  }

  const members = [...memberMap.values()];
  const unattributed = {
    ...out.unattributed,
    merged: Math.max(0, total.merged - members.reduce((s, m) => s + m.counts.merged, 0)),
  };
  return { ...out, bots: [...botMap.values()], days, members, previous, total, unattributed };
}

type Sum = { ms: number; units: number };
const cents = (s: Sum | undefined, unitsPerCent: number) => Math.floor((s?.units ?? 0) / unitsPerCent);
const zero = (): WorkspaceUsageCounts => ({ agents: 0, agentMs: 0, approvals: 0, failed: 0, merged: 0, messages: 0, orders: 0 });
const byTime = <T extends { counts: WorkspaceUsageCounts }>(name: (x: T) => string) => (a: T, b: T) =>
  b.counts.agentMs - a.counts.agentMs || b.counts.orders - a.counts.orders || name(a).localeCompare(name(b));

/**
 * The hub's answer with each set of counts' computer time and spend: range 0 is the period before, range k+1 the
 * period's k-th day. A bot or a removed person with only computer time gets a row of its own, as one with any count
 * has; what is no listed person's is the "No one" row's.
 */
export function withSpend(
  out: WorkspaceUsageOutput,
  spent: UsageSpent[],
  people: Person[],
  bots: Map<string, string>,
  currency = "USD",
  unitsPerCent = 3_600_000,
): WorkspaceUsageOutput {
  const sums = new Map<string, Sum>();
  const add = (key: string, s: UsageSpent) => {
    let t = sums.get(key);
    if (!t) sums.set(key, (t = { ms: 0, units: 0 }));
    t.ms += s.ms;
    t.units += s.units;
  };
  for (const s of spent) {
    if (s.range === 0) {
      add("previous", s);
      continue;
    }
    add("total", s);
    add(`day ${s.range - 1}`, s);
    if (s.bot !== undefined) add(`bot ${bots.has(s.bot) ? s.bot : REMOVED_BOTS}`, s);
    if (s.person !== undefined) add(`person ${s.person}`, s);
  }
  const of = (key: string) => ({ computerMs: sums.get(key)?.ms ?? 0, spendCents: cents(sums.get(key), unitsPerCent) });
  const keyOf = (b: WorkspaceUsageBot) => `bot ${botKey(b)}`;

  const listed = new Set(out.bots.map(keyOf));
  const extraBots = [...sums.keys()]
    .filter((k) => k.startsWith("bot ") && !listed.has(k) && (sums.get(k)?.ms ?? 0) > 0)
    .map((k) => {
      const key = k.slice(4);
      if (key === REMOVED_BOTS) return { counts: zero(), name: REMOVED_BOTS };
      const slash = key.indexOf("/");
      return { counts: zero(), name: bots.get(key) ?? key, projectRef: { machineId: key.slice(0, slash), projectId: key.slice(slash + 1) } };
    });
  const botRows = [...out.bots, ...extraBots]
    .map((b) => ({ ...b, counts: { ...b.counts, ...of(keyOf(b)) } }))
    .sort(byTime((b) => b.name));

  const shown = new Set(out.members.map((m) => m.person.personId));
  const extraMembers: WorkspaceUsageMember[] = people
    .filter((p) => !shown.has(p.personId) && (sums.get(`person ${p.personId}`)?.ms ?? 0) > 0)
    .map((p) => ({ counts: zero(), person: { name: p.name, personId: p.personId }, ...(p.removedAt === undefined ? {} : { removed: true }), role: p.role }));
  const members = [...out.members, ...extraMembers]
    .map((m) => ({ ...m, counts: { ...m.counts, ...of(`person ${m.person.personId}`) } }))
    .sort(byTime((m) => m.person.name));

  // No one's: what is in the total and in no listed person's row, summed in units before it is rounded.
  const total = sums.get("total") ?? { ms: 0, units: 0 };
  const theirs = members.reduce((n, m) => {
    const s = sums.get(`person ${m.person.personId}`);
    return { ms: n.ms + (s?.ms ?? 0), units: n.units + (s?.units ?? 0) };
  }, { ms: 0, units: 0 });
  const nobody = { ms: Math.max(0, total.ms - theirs.ms), units: Math.max(0, total.units - theirs.units) };

  return {
    ...out,
    bots: botRows,
    currency,
    days: out.days.map((d, k) => ({ ...d, ...of(`day ${k}`) })),
    members,
    previous: { ...out.previous, ...of("previous") },
    total: { ...out.total, ...of("total") },
    unattributed: { ...out.unattributed, computerMs: nobody.ms, spendCents: cents(nobody, unitsPerCent) },
  };
}
