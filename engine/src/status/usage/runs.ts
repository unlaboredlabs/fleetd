// Run envelopes (kind 1) alone carry the provider's final totals. The leaves below them can
// carry individual calls' tokens too. Never fetch labels, messages, prompts or tool output.
import { modelOf, runRows, SLOT_MS, workKind } from "fleetd/hub/workspace_usage/tokens";
import type { Tx } from "../../area.ts";
import { WAKE_SLACK_MS } from "../time/others.ts";

export type RunSpan = {
  id: string;
  src: string;
  src_key: string;
  start_ms: string;
  end_ms: string | null;
  m: string | null;
  p: string | null;
  role: string | null;
  task: string | null;
  profile: string | null;
  model: string | null;
  session_model: string | null;
  speed: string;
  imported: boolean;
  people: (string | null)[];
  sender: string | null;
  extra: Record<string, unknown>;
  replay: boolean;
};

/** Receipts written without token-gap flags leave missing_tokens unset.
 * Mark known gaps while Time still has the raw envelope. No totals change. */
export async function markMissingCounters(tx: Tx, after: number, batch: number): Promise<number | undefined> {
  const [page] = await tx<{ next: string | null }[]>`
    with runs as materialized (
      select id, src, src_key, end_ms, case when pg_input_is_valid(extra, 'jsonb') then extra::jsonb end as x
      from time_spans where kind = 1 and id > ${after}
        and id <= (select coalesce(max(n), 0) from usage_cursors where source = 'run_spans')
      order by id limit ${batch}
    ), marked as (
      update usage_run_spans r set missing_tokens = true from runs s
      where r.src = s.src and r.src_key = s.src_key and r.span_id = s.id
        and not r.is_open and not r.missing_tokens and s.end_ms is not null
        and not coalesce(jsonb_typeof(x->'inputTokens') = 'number' and jsonb_typeof(x->'cacheReadTokens') = 'number'
          and jsonb_typeof(x->'cacheWriteTokens') = 'number'
          and (jsonb_typeof(x->'runOutputTokens') = 'number' or jsonb_typeof(x->'outputTokens') = 'number'), false)
    )
    select case when count(*) = ${batch} then max(id) end as next from runs`;
  return page?.next == null ? undefined : Number(page.next);
}

/**
 * The team's time writer serializes span ids. Seek after the last batch, plus point lookups
 * for earlier opens that now have an end. A cursor rewind (history import) needs no special
 * case: the two sets are disjoint and only a new close can contribute to the sums.
 *
 * Compute order numbers before the joins. Under RLS, a cast in the index condition
 * turns each lookup into a scan of all orders. Look up the order itself, since its
 * usage fact can still be in another batch or already expired. The order of a task run
 * on another machine also names the bot's home machine. A lead turn can serve several orders. With none,
 * take the last human sender since the previous turn.
 * Only what the asker sees, counts too: a step of `stepReads`, empty for a viewer who misses a bot.
 */
export function readRuns(tx: Tx, batch: number, ids?: string[]) {
  return tx<RunSpan[]>`
    with cursor as (
      select coalesce(max(n), 0) as last from usage_cursors where source = 'run_spans'
    ), first_owner as materialized (
      select person_id, created_ms from people where role = 'owner' order by created_ms limit 1
    ), starters as not materialized (
      -- Match the activity fold for a hub's history from before it recorded people.
      select n, coalesce(data #>> '{startedBy,personId}', case
        when data #>> '{source,by}' = 'human' or starts_with(data #>> '{source,by}', 'lead:')
        then (select person_id from first_owner where created_ms > case
          when pg_input_is_valid(data->>'createdAt', 'timestamptz')
          then extract(epoch from (data->>'createdAt')::timestamptz) * 1000 else 0 end)
        end) as person
      from workstreams
    ), page as materialized (
      ${ids ? tx`select unnest(${tx.array(ids, "bigint")}) as id` : tx`
      (select id from time_spans where kind = 1 and id > (select last from cursor) order by id limit ${batch})
      union all
      (select r.span_id from usage_run_spans r
        where r.is_open and r.span_id <= (select last from cursor)
          and exists (select 1 from time_spans t where t.id = r.span_id and t.end_ms is not null offset 0)
        order by r.span_id limit ${batch})
      order by id limit ${batch}`}
    ), spans as materialized (
      select s.id, s.src, s.src_key, s.start_ms, s.end_ms, s.machine_id, s.project_id, s.thread_id, s.run_id,
        s.workstream_id, s.task_id, s.role, s.profile,
        case when s.task_id ~ '^T[0-9]{1,15}$' then substring(s.task_id from 2)::bigint
          else (select n from task_threads where machine_id = s.machine_id and thread_id = s.thread_id) end as task_n,
        case when pg_input_is_valid(s.extra, 'jsonb') then s.extra::jsonb end as x
      from page b cross join lateral (
        select id, src, src_key, start_ms, end_ms, machine_id, project_id, thread_id, run_id,
          workstream_id, task_id, role, profile, extra from time_spans where id = b.id offset 0
      ) s
    ), sessions as materialized (
      select b.id, b.src, b.src_key, b.start_ms, b.end_ms, b.machine_id, b.project_id, b.thread_id, b.run_id,
        b.profile, b.x, b.task_id, b.task_n, b.start_ms + 2000 as latest, coalesce(t.machine_id, l.machine_id, home.m, b.machine_id) as m,
        coalesce(t.project_id, l.project_id, b.project_id) as p,
        coalesce(b.role, t.role, case when l.thread_id is not null then 'lead' end) as role,
        case when coalesce(b.workstream_id, t.workstream_id) ~ '^W[0-9]{1,15}$'
          then substring(coalesce(b.workstream_id, t.workstream_id) from 2)::bigint end as order_n
      from spans b
      left join lateral (
        select machine_id, project_id, workstream_id,
          case when data->>'kind' = 'review' then case when data->>'qa' = 'true' then 'qa' else 'reviewer' end
            when data->>'kind' = 'read' then 'reader' else 'implementer' end as role
        from tasks where n = b.task_n offset 0
      ) t on true
      left join lateral (
        select machine_id, project_id, thread_id from leads where thread_id = b.thread_id
          and coalesce(thread_machine, machine_id) = b.machine_id limit 1
      ) l on true
      left join (select project_id, min(machine_id) as m from projects group by project_id having count(*) = 1) home
        on home.project_id = b.project_id
    )
    select s.id, s.src, s.src_key, s.start_ms, s.end_ms, s.m, s.p, s.role, s.task_n as task,
      s.profile, p.model, coalesce(p.fast, 0) as speed,
      coalesce(nullif(th.data ->> 'model', ''), rt.model) as session_model,
      s.id <= (select coalesce(max(n), 0) from usage_cursors where source = 'imported_runs')
        and not exists (select 1 from usage_runs_new where span_id = s.id offset 0) as imported,
      exists (select 1 from usage_run_spans r where r.src = s.src and r.src_key = s.src_key and not r.is_open offset 0) as replay,
      case when s.role = 'lead' then l.people else array[o.person] end as people,
      case when s.role = 'lead' and cardinality(l.people) = 0 then (
        select coalesce(c.data #>> '{person,personId}', (select person_id from first_owner where created_ms > c.created_ms))
        from chat_messages c
        where c.machine_id = s.m and c.project_id = s.p
          and c.created_ms <= s.latest and c.created_ms > (
            select coalesce(max(t.start_ms), s.start_ms - 86400000) from time_spans t where t.kind = 1
              and t.machine_id = s.machine_id and t.thread_id = s.thread_id and t.start_ms < s.start_ms
          )
          and c.data ->> 'author' = 'human' and c.data #>> '{history}' is null
        order by c.created_ms desc, c.seq desc limit 1
      ) end as sender,
      jsonb_build_object('model', s.x->'model', 'paid', s.x->'paid', 'priceUnknown', s.x->'priceUnknown', 'costUsd', s.x->'costUsd', 'inputTokens', s.x->'inputTokens',
        'cacheReadTokens', s.x->'cacheReadTokens', 'cacheWriteTokens', s.x->'cacheWriteTokens',
        'longInputTokens', s.x->'longInputTokens', 'longCacheReadTokens', s.x->'longCacheReadTokens',
        'longCacheWriteTokens', s.x->'longCacheWriteTokens', 'longOutputTokens', s.x->'longOutputTokens',
        'runOutputTokens', s.x->'runOutputTokens', 'outputTokens', s.x->'outputTokens') as extra
    from sessions s
    left join profiles p on p.name = s.profile
    left join threads th on th.machine_id = s.machine_id and th.thread_id = s.thread_id
    left join review_tasks rt on rt.task_id = s.task_id
    left join lateral (
      select person from starters where n = s.order_n
      offset 0
    ) o on true
    left join lateral (
      select array(
        select distinct w.person from (
          select case when workstream_id ~ '^W[0-9]{1,15}$' then substring(workstream_id from 2)::bigint end as n
          -- Fall back to the matching wake for a lead run away from its home machine
          -- only when no assignment (not even an explicit empty one) was recorded.
          from unnest(coalesce(
            (select array_agg(workstream_id) from time_lead_runs
              where machine_id = s.machine_id and thread_id = s.thread_id and run_id = s.run_id),
            case when s.machine_id <> s.m then array(
              select jsonb_array_elements_text(case when w.workstreams is json array then w.workstreams::jsonb end) from (
                select workstreams from time_wakes where machine_id = s.m and thread_id = s.thread_id
                  and at_ms between s.start_ms - ${WAKE_SLACK_MS} and s.latest order by at_ms desc limit 1
              ) w
            ) end
          )) as ids(workstream_id) where workstream_id <> '' offset 0
        ) lr
        left join lateral (
          select person from starters where n = lr.n
          offset 0
        ) w on true
        order by w.person
      ) as people
      where s.role = 'lead' offset 0
    ) l on true
    order by s.id`;
}

export function parts(r: RunSpan) {
  return runRows({
    startMs: Number(r.start_ms),
    endMs: Number(r.end_ms),
    m: r.m,
    p: r.p,
    kind: workKind(r.role, r.task !== null),
    who: r.people.length ? r.people : [r.sender],
    profileModel: r.model,
    speed: Number(r.speed),
    extra: { ...r.extra, model: typeof r.extra.model === "string" ? r.extra.model : undefined },
  }).map((row) => ({ ...row, slot: row.at / SLOT_MS, who: row.who ?? "" }));
}

/** One receipt per source run. Only insertions and transitions from open to closed feed
 * the sums. These writes and the cursor commit in the same team transaction. */
export function keepRuns(tx: Tx, runs: RunSpan[], head: number) {
  if (!head) return Promise.resolve();
  const incoming = runs.map((r) => ({
    id: Number(r.id), src: r.src, key: r.src_key, at: Number(r.start_ms), open: r.end_ms === null,
    missing: r.end_ms !== null && [r.extra.inputTokens, r.extra.cacheReadTokens, r.extra.cacheWriteTokens,
      r.extra.runOutputTokens ?? r.extra.outputTokens].some((n) => n == null),
    // `usage_review_daily` already holds ordinary counts, duration and reported cost.
    review: r.role !== "reviewer" ? null : {
      model: modelOf(typeof r.extra.model === "string" ? r.extra.model : null, r.model),
      speed: Number(r.speed),
      priceUnknown: r.extra.priceUnknown,
      long: {
        longInputTokens: r.extra.longInputTokens, longCacheReadTokens: r.extra.longCacheReadTokens,
        longCacheWriteTokens: r.extra.longCacheWriteTokens, longOutputTokens: r.extra.longOutputTokens,
      },
    },
    parts: r.end_ms === null || r.imported ? [] : parts(r),
  }));
  return tx`with incoming as (
      select id, src, key, at, open, missing, review, parts from jsonb_to_recordset(${JSON.stringify(incoming)}::text::jsonb)
        as i(id bigint, src text, key text, at bigint, open boolean, missing boolean, review jsonb, parts jsonb)
    ), advanced as (
      insert into usage_cursors (source, n) values ('run_spans', ${head})
      on conflict (team_id, source) do update set n = greatest(usage_cursors.n, excluded.n)
    ), fresh as (
      insert into usage_run_spans (src, src_key, span_id, start_ms, is_open, missing_tokens, review)
      select src, key, id, at, open, missing, review from incoming
      on conflict (team_id, src, src_key) do update set
        span_id = excluded.span_id, start_ms = excluded.start_ms, is_open = excluded.is_open, missing_tokens = excluded.missing_tokens, review = excluded.review
      where usage_run_spans.is_open
      returning span_id, is_open
    ), dequeued as (
      delete from usage_runs_new where span_id in (select span_id from fresh where not is_open)
    )
    insert into usage_tokens (slot, machine_id, project_id, person_id, kind, model, speed, paid, reported,
      runs, ms, input, cache_read, cache_write, output, long_input, long_read, long_write, long_output, micro_usd)
    select slot, m, p, who, kind, model, speed, paid, reported,
      sum(runs), sum(ms), sum(input), sum("cacheRead"), sum("cacheWrite"), sum(output),
      sum("longInput"), sum("longRead"), sum("longWrite"), sum("longOutput"), sum("microUsd")
    from fresh f join incoming i on i.id = f.span_id
    cross join lateral jsonb_to_recordset(i.parts) as t(slot bigint, m text, p text, who text, kind text,
      model text, speed bigint, paid text, reported bigint, runs bigint, ms bigint, input bigint, "cacheRead" bigint,
      "cacheWrite" bigint, output bigint, "longInput" bigint, "longRead" bigint, "longWrite" bigint, "longOutput" bigint, "microUsd" bigint)
    where not f.is_open
    group by 1,2,3,4,5,6,7,8,9
    order by 1,2,3,4,5,6,7,8,9
    on conflict (team_id, slot, machine_id, project_id, person_id, kind, model, speed, paid, reported)
    do update set
      runs = usage_tokens.runs + excluded.runs,
      ms = usage_tokens.ms + excluded.ms,
      input = usage_tokens.input + excluded.input,
      cache_read = usage_tokens.cache_read + excluded.cache_read,
      cache_write = usage_tokens.cache_write + excluded.cache_write,
      output = usage_tokens.output + excluded.output,
      long_input = usage_tokens.long_input + excluded.long_input,
      long_read = usage_tokens.long_read + excluded.long_read,
      long_write = usage_tokens.long_write + excluded.long_write,
      long_output = usage_tokens.long_output + excluded.long_output,
      micro_usd = usage_tokens.micro_usd + excluded.micro_usd`.then(() => undefined);
}
