import type { ProjectRef, TimeScope } from "fleetd/contracts";
import { DAY, HOUR } from "fleetd/hub/time/spans";
import { addJob, together, type Run, type Tx } from "../../area.ts";
import { lockWriter } from "./store.ts";
import {
  type Bucket,
  buildExtras,
  buildInsights,
  type DetailSpanRow,
  extractInsCore,
  type GapEntry,
  type HourExtras,
  type HourInsights,
  type InsCore,
  mergeBuckets,
  mergeExtras,
  mergeHourInsights,
  mergeInsCores,
} from "./summary.ts";

export const BOT_HOURS_KIND = "status.bot_hours";
export const HOUR_COMMANDS_KIND = "status.hour_commands";
const MAX_COMMANDS = 4096;
const BATCH = 50_000;
const MAX_HOURS = 30 * 24;
const MAX_GAPS = 12;

const sums = `count(*) as n, sum(coalesce(excl_ms, $1::bigint - start_ms)) as ms, count(*) filter (where excl_ms is null) as live,
  sum(case when profile is not null and extra is not null and strpos(extra, '"outputTokens"') > 0
    then round(coalesce((extra::jsonb ->> 'outputTokens')::double precision, 0)) else 0 end) as tokens`;

type Command = [id: string, kind: string, start: string, end: string | null, thread: string | null, task: string | null, label: string | null, exit: string | null, status: string];
type Hour = { hour: string; version: string };

const botKey = (m: string, p: string) => `${m}\u0000${p}`;

/** Folds one finished hour into `time_project_hours`, and folds its UTC day into `time_project_days` once complete. */
export async function botHours({ tx, clock }: Run, kind = BOT_HOURS_KIND): Promise<void> {
  const curHour = Math.floor(clock.now() / HOUR);
  const [next] =
    kind === HOUR_COMMANDS_KIND
      ? await tx<Hour[]>`
          select hour, version from time_hours where hour = (select hour from time_project_hours where commands is null order by hour desc limit 1)`
      : await tx<Hour[]>`
          select hour, version from time_hours where hour < ${curHour} and summary_version is distinct from version
          order by hour desc limit 1`;
  if (!next) {
    if (kind === BOT_HOURS_KIND) {
      const curDay = Math.floor(clock.now() / DAY);
      const [unfolded] = await tx<{ day: string }[]>`
        with finished as (
          select (hour / 24)::bigint as day,
            count(*)::int as hc,
            coalesce(sum(version), 0)::bigint as vs
          from time_hours
          where hour < ${curDay * 24}
          group by 1
          having bool_and(coalesce(summary_version = version and not project_overflow, false))
        )
        select f.day
        from finished f
        left join time_days d on d.day = f.day
        where d.day is null or d.hours_count <> f.hc or d.version_sum <> f.vs
        order by f.day desc
        limit 1`;
      if (unfolded) {
        await lockWriter(tx);
        await maybeFoldDay(tx, Number(unfolded.day));
        await addJob(tx, kind, {});
      }
    }
    return;
  }
  const hourNum = Number(next.hour);
  const start = hourNum * HOUR;

  const bucketRows = await tx.unsafe<
    { machine_id: string; project_id: string; kind: string; profile: string | null; role: string | null; n: string; ms: string; live: string; tokens: string }[]
  >(
    `with spans as materialized (
       select machine_id, project_id, kind, profile, role, start_ms, excl_ms, extra
       from time_spans where start_ms >= $1 and start_ms < $2 limit ${BATCH + 1}
     )
     select coalesce(machine_id, '') as machine_id, coalesce(project_id, '') as project_id,
       kind, profile, role, ${sums}
     from spans group by 1, 2, 3, 4, 5`,
    [start, start + HOUR],
  );

  let totalSpans = 0;
  const byBotBuckets = new Map<string, { machine_id: string; project_id: string; n: number; buckets: Bucket[] }>();
  for (let i = 0; i < bucketRows.length; i++) {
    const r = bucketRows[i]!;
    const n = Number(r.n);
    totalSpans += n;
    const k = botKey(r.machine_id, r.project_id);
    let entry = byBotBuckets.get(k);
    if (!entry) {
      entry = { machine_id: r.machine_id, project_id: r.project_id, n: 0, buckets: [] };
      byBotBuckets.set(k, entry);
    }
    entry.n += n;
    entry.buckets.push({
      kind: Number(r.kind),
      profile: r.profile,
      role: r.role,
      n,
      ms: Number(r.ms),
      live: Number(r.live),
      tokens: Number(r.tokens),
    });
  }
  const overflow = totalSpans > BATCH;

  const detailByBot = new Map<string, DetailSpanRow[]>();
  if (!overflow && totalSpans > 0) {
    const detailRows = await tx.unsafe<DetailSpanRow[]>(
      `select id, kind, start_ms, end_ms, machine_id, project_id, workstream_id, thread_id, task_id, label_id,
         exit_code, status, role, lane, src_key,
         case when kind in (40, 41, 54, 61) then extra else null end as extra
       from time_spans
       where start_ms >= $1 and start_ms < $2 and kind in (10, 12, 17, 40, 41, 54, 61)`,
      [start, start + HOUR],
    );
    for (let i = 0; i < detailRows.length; i++) {
      const r = detailRows[i]!;
      const m = r.machine_id ?? "";
      const p = r.project_id ?? "";
      const k = botKey(m, p);
      let list = detailByBot.get(k);
      if (!list) {
        list = [];
        detailByBot.set(k, list);
      }
      list.push(r);
    }
  }

  const rowsToInsert: {
    machine_id: string;
    project_id: string;
    data: Bucket[];
    commands: Command[] | false;
    extras: HourExtras;
    insights: HourInsights | false;
    span_n: number;
    cmd_n: number;
    lead_cmd_n: number;
  }[] = [];

  if (!overflow) {
    for (const [k, entry] of byBotBuckets) {
      const details = detailByBot.get(k) ?? [];
      const cmds: Command[] = [];
      let cmdsOverflow = false;
      let leadCmdCount = 0;
      for (let i = 0; i < details.length; i++) {
        const d = details[i]!;
        const kd = Number(d.kind);
        if (kd === 10 || kd === 12 || kd === 17) {
          if (d.role === "lead") leadCmdCount += 1;
          if (!cmdsOverflow) {
            if (cmds.length >= MAX_COMMANDS) {
              cmdsOverflow = true;
              cmds.length = 0;
            } else {
              cmds.push([d.id, d.kind, d.start_ms, d.end_ms, d.thread_id, d.task_id, d.label_id, d.exit_code, d.status]);
            }
          }
        }
      }
      const extras = buildExtras(details, entry.n, start);
      const insights = buildInsights(details, start);
      const leadCmdN = insights === false ? leadCmdCount : insights.allLead ? insights.cmdN : (insights.lead?.cmdN ?? 0);
      rowsToInsert.push({
        machine_id: entry.machine_id,
        project_id: entry.project_id,
        data: entry.buckets,
        commands: cmdsOverflow ? false : cmds,
        extras,
        insights,
        span_n: entry.n,
        cmd_n: extras.cmdN,
        lead_cmd_n: leadCmdN,
      });
    }
  }

  await lockWriter(tx);
  const updated = await tx`update time_hours set project_version = version, summary_version = version, project_overflow = ${overflow}
    where hour = ${next.hour} and version = ${next.version} returning 1`;
  if (updated.length) {
    await tx`delete from time_project_hours where hour = ${next.hour}`;
    if (!overflow && rowsToInsert.length > 0) {
      await tx`insert into time_project_hours (machine_id, project_id, hour, data, commands, extras, insights, span_n, cmd_n, lead_cmd_n)
        select machine_id, project_id, ${next.hour}::bigint, data, commands, extras, insights, span_n, cmd_n, lead_cmd_n
        from jsonb_to_recordset(${JSON.stringify(rowsToInsert)}::text::jsonb)
        as bots(machine_id text, project_id text, data jsonb, commands jsonb, extras jsonb, insights jsonb, span_n int, cmd_n int, lead_cmd_n int)`;
    }
    const day = Math.floor(hourNum / 24);
    if (day < Math.floor(clock.now() / DAY)) {
      await maybeFoldDay(tx, day);
    }
  }
  await addJob(tx, kind, {});
}

/** Folds finished UTC day `day` into `time_days` + `time_project_days` if all its hours are folded and clean. */
export async function maybeFoldDay(tx: Tx, day: number): Promise<boolean> {
  const fromHour = day * 24;
  const toHour = fromHour + 24;
  const [status] = await tx<{ hc: number; vs: string; ok: boolean | null }[]>`
    select count(*)::int as hc, coalesce(sum(version), 0)::bigint as vs,
      bool_and(coalesce(summary_version = version and not project_overflow, false)) as ok
    from time_hours where hour >= ${fromHour} and hour < ${toHour}`;
  if (!status || status.hc === 0 || !status.ok) {
    await tx`delete from time_days where day = ${day}`;
    return false;
  }
  const [existing] = await tx<{ hours_count: number; version_sum: string; ok: boolean }[]>`
    select hours_count, version_sum, data is not null as ok from time_days where day = ${day}`;
  if (existing && existing.hours_count === status.hc && existing.version_sum === status.vs) return existing.ok;

  const markUnfoldable = async (): Promise<false> => {
    await tx`insert into time_days (day, hours_count, version_sum, data, extras, insights, span_n, cmd_n)
      values (${day}, ${status.hc}, ${status.vs}::bigint, null, null, null, 0, 0)
      on conflict (team_id, day) do update set hours_count = excluded.hours_count, version_sum = excluded.version_sum,
        data = null, extras = null, insights = null, span_n = 0, cmd_n = 0`;
    await tx`delete from time_project_days where day = ${day}`;
    return false;
  };

  const hourRows = await tx<
    { machine_id: string; project_id: string; hour: string; data: Bucket[]; extras: HourExtras | null; insights: HourInsights | false | null }[]
  >`
    select machine_id, project_id, hour, data, extras, insights
    from time_project_hours
    where hour >= ${fromHour} and hour < ${toHour}
    order by hour asc`;

  const dayStart = day * DAY;
  const byBot = new Map<
    string,
    { machine_id: string; project_id: string; buckets: [number, Bucket[]][]; extras: [number, HourExtras][]; insights: [number, HourInsights][] }
  >();
  for (let i = 0; i < hourRows.length; i++) {
    const r = hourRows[i]!;
    if (
      !r.extras ||
      r.extras.labels === false ||
      r.extras.rep === false ||
      r.extras.ci === false ||
      r.extras.gaps === false ||
      !r.insights ||
      (r.insights as unknown) === false
    ) {
      return markUnfoldable();
    }
    const k = botKey(r.machine_id, r.project_id);
    const hStart = Number(r.hour) * HOUR;
    let entry = byBot.get(k);
    if (!entry) {
      entry = { machine_id: r.machine_id, project_id: r.project_id, buckets: [], extras: [], insights: [] };
      byBot.set(k, entry);
    }
    entry.buckets.push([hStart, r.data]);
    entry.extras.push([hStart, r.extras]);
    entry.insights.push([hStart, r.insights]);
  }

  const dayRows: {
    machine_id: string;
    project_id: string;
    data: Bucket[];
    extras: HourExtras;
    insights: HourInsights;
    span_n: number;
    cmd_n: number;
    lead_cmd_n: number;
  }[] = [];

  for (const entry of byBot.values()) {
    const data = mergeBuckets(entry.buckets, dayStart);
    const { merged: extras, repOverlap } = mergeExtras(entry.extras, dayStart);
    if (repOverlap) {
      return markUnfoldable();
    }
    const insights = mergeHourInsights(entry.insights, dayStart);
    const leadCmdN = insights.allLead ? insights.cmdN : (insights.lead?.cmdN ?? 0);
    dayRows.push({
      machine_id: entry.machine_id,
      project_id: entry.project_id,
      data,
      extras,
      insights,
      span_n: extras.n,
      cmd_n: extras.cmdN,
      lead_cmd_n: leadCmdN,
    });
  }

  const fleetData = mergeBuckets(
    dayRows.map((r): [number, Bucket[]] => [dayStart, r.data]),
    dayStart,
  );
  const fleetExMerged = mergeExtras(
    dayRows.map((r): [number, HourExtras] => [dayStart, r.extras]),
    dayStart,
  );
  const fleetInsMerged = mergeInsCores(
    dayRows.map((r): [number, InsCore] => [dayStart, r.insights]),
    dayStart,
  );
  const fleetExtras = fleetExMerged.repOverlap ? null : fleetExMerged.merged;
  const fleetInsights = fleetInsMerged.threadOverlap ? null : fleetInsMerged.merged;
  const fleetSpanN = dayRows.reduce((s, r) => s + r.span_n, 0);
  const fleetCmdN = dayRows.reduce((s, r) => s + r.cmd_n, 0);

  await tx`insert into time_days (day, hours_count, version_sum, data, extras, insights, span_n, cmd_n)
    values (${day}, ${status.hc}, ${status.vs}::bigint, ${JSON.stringify(fleetData)}::text::jsonb,
      ${fleetExtras === null ? null : JSON.stringify(fleetExtras)}::text::jsonb,
      ${fleetInsights === null ? null : JSON.stringify(fleetInsights)}::text::jsonb,
      ${fleetSpanN}, ${fleetCmdN})
    on conflict (team_id, day) do update set hours_count = excluded.hours_count, version_sum = excluded.version_sum,
      data = excluded.data, extras = excluded.extras, insights = excluded.insights, span_n = excluded.span_n, cmd_n = excluded.cmd_n`;
  await tx`delete from time_project_days where day = ${day}`;
  if (dayRows.length > 0) {
    await tx`insert into time_project_days (machine_id, project_id, day, data, extras, insights, span_n, cmd_n, lead_cmd_n)
      select machine_id, project_id, ${day}::bigint, data, extras, insights, span_n, cmd_n, lead_cmd_n
      from jsonb_to_recordset(${JSON.stringify(dayRows)}::text::jsonb)
      as bots(machine_id text, project_id text, data jsonb, extras jsonb, insights jsonb, span_n int, cmd_n int, lead_cmd_n int)`;
  }
  return true;
}

type Boundary = { start_ms: string; id: string };
type Piece<Row> = { from: number; to: number; row?: Row };

function splitHours<Row extends { hour: string }>(hours: Row[], start: number, stop: number) {
  const result: Piece<Row>[] = [];
  let end = stop;
  let gaps = 0;
  for (const row of hours) {
    const from = Number(row.hour) * HOUR;
    if (from < start || from >= stop) continue;
    if (from + HOUR < end) {
      if (++gaps >= MAX_GAPS) break;
      result.push({ from: from + HOUR, to: end });
    }
    result.push({ from, to: from + HOUR, row });
    end = from;
  }
  if (start < end) result.push({ from: start, to: end });
  return result;
}

export type CmdLeanRow = {
  id: string;
  kind: string;
  start_ms: string;
  end_ms: string | null;
  thread_id: string | null;
  task_id: string | null;
  label_id: string | null;
  exit_code?: string | null;
  status?: string;
};

/** Legacy single-bot commands reader (kept for unit tests and compatibility). */
export async function projectCommands(
  tx: Tx,
  bot: ProjectRef,
  since: number,
  until: number,
  excluded: Boundary | undefined,
  read: (from: number, to: number) => Promise<CmdLeanRow[]>,
) {
  const first = Math.ceil((since + (excluded ? 1 : 0)) / HOUR);
  const last = Math.floor(until / HOUR);
  if (first >= last) return read(since, until);
  const hours = await tx<{ hour: string; commands: Command[] | null }[]>`
    select h.hour, p.commands from time_hours h left join time_project_hours p
      on p.hour = h.hour and p.machine_id = ${bot.machineId} and p.project_id = ${bot.projectId}
    where h.hour >= ${Math.max(first, last - MAX_HOURS)} and h.hour < ${last}
      and h.project_version = h.version and not h.project_overflow
      and (p.hour is null or jsonb_typeof(p.commands) = 'array') order by h.hour desc`;
  const commands: CmdLeanRow[] = [];
  for (const { from, to, row } of splitHours(hours, since, until)) {
    if (!row) {
      for (const command of await read(from, to)) commands.push(command);
      continue;
    }
    for (const [id, kind, start_ms, end_ms, thread_id, task_id, label_id, exit_code, status] of row.commands ?? []) {
      commands.push({ id, kind, start_ms, end_ms, thread_id, task_id, label_id, exit_code, status });
    }
  }
  return commands;
}

async function pieces(tx: Tx, bot: ProjectRef, since: number, until: number, whole: [number, number] | undefined, compare: boolean) {
  const intervals = whole ? ([[whole[1], until], ...(compare ? [] : [whole]), [since, whole[0]]] as const) : ([[since, until]] as const);
  const oldest = Math.ceil(since / HOUR);
  const newest = Math.floor(until / HOUR);
  const hours = await tx<{ hour: string; data: Bucket[] | null }[]>`
    select h.hour, p.data from time_hours h left join time_project_hours p
      on p.hour = h.hour and p.machine_id = ${bot.machineId} and p.project_id = ${bot.projectId}
    where h.hour >= ${oldest} and h.hour < ${newest}
      and h.project_version = h.version and not h.project_overflow
      and (h.hour < ${whole ? whole[0] / HOUR : newest} or h.hour >= ${compare && whole ? whole[1] / HOUR : newest - MAX_HOURS})
    order by h.hour desc limit ${MAX_HOURS + 24}`;
  return intervals.flatMap(([start, stop]) => splitHours(hours, start, stop));
}

type LiveBucket = Bucket & { part: number; first_ms: string; first_id: string };

async function liveProject(tx: Tx, bot: ProjectRef, piece: Piece<unknown>, left: number | undefined, partial: boolean, until: number) {
  if (left === undefined) {
    return tx<{ data: Bucket[] | null }[]>`select jsonb_agg(b) as data from (
      select kind, count(*) as n, sum(coalesce(excl_ms, ${until}::bigint - start_ms)) as ms, 0 as live from time_spans
      where start_ms >= ${piece.from} and start_ms < ${piece.to} and machine_id = ${bot.machineId} and project_id = ${bot.projectId}
      group by kind) b`;
  }
  return tx.unsafe<{ data: LiveBucket[] | null }[]>(
    `select jsonb_agg(b) as data from (
       select kind, profile, case when seq <= $5 then 0 when seq = $5 + 1 then 1 else 2 end as part,
         min(start_ms)::text as first_ms, min(id)::text as first_id, ${sums} from (
           select kind, profile, start_ms, id, coalesce(excl_ms, $7::bigint - start_ms) as excl_ms, extra, row_number() over (order by start_ms desc, id desc) as seq
           from time_spans where start_ms >= $1 and start_ms < $2 and machine_id = $3 and project_id = $4
           order by start_ms desc, id desc limit $6
         ) spans group by 1, 2, 3
     ) b`,
    [piece.from, piece.to, bot.machineId, bot.projectId, left, partial ? null : left + 1, until],
  );
}

/** Legacy single-bot summary reader (kept exported for existing unit tests). */
export async function projectSummary(tx: Tx, bot: ProjectRef, since: number, until: number, whole: [number, number] | undefined, budget?: number) {
  const ranges = await pieces(tx, bot, since, until, whole, budget === undefined);
  let left = budget ?? 0;
  let excluded: Boundary | undefined;
  const profiles = new Map<string, { profile: string; agent: number; model: number; tokens: number }>();
  const totals = new Map<number, { k: number; ms: number; n: number }>();
  for (const piece of ranges) {
    const partial = !whole || piece.from < whole[0] || piece.from >= whole[1];
    const detail = budget !== undefined && !excluded;
    if (!partial && !detail) continue;
    let rows: (Bucket | LiveBucket)[] | undefined = piece.row ? (piece.row.data ?? []) : undefined;
    if (!rows || (detail && rows.reduce((n, row) => n + row.n, 0) > left)) {
      const [raw] = await liveProject(tx, bot, piece, detail ? left : undefined, partial, until);
      rows = raw?.data ?? [];
    }
    for (const row of rows) {
      const ms = row.ms + row.live * (until - piece.from);
      const counted = ![1, 54, 55, 61].includes(row.kind);
      if (partial && counted) {
        const total = totals.get(row.kind) ?? { k: row.kind, ms: 0, n: 0 };
        total.ms += ms;
        total.n += row.n;
        totals.set(row.kind, total);
      }
      if (!detail) continue;
      if ("part" in row && row.part !== 0) {
        if (row.part === 1) excluded = { start_ms: row.first_ms, id: row.first_id };
        continue;
      }
      left -= row.n;
      if (row.profile === null) continue;
      const profile = profiles.get(row.profile) ?? { profile: row.profile, agent: 0, model: 0, tokens: 0 };
      if (counted) profile.agent += ms;
      if (row.kind >= 2 && row.kind <= 5) profile.model += ms;
      profile.tokens += row.tokens;
      profiles.set(row.profile, profile);
    }
  }
  return { excluded, profiles: [...profiles.values()], partials: [...totals.values()] };
}

// ---------------------------------------------------------------------------
// Unified multi-scope (fleet, machine, project, lead) + role summary readers
// ---------------------------------------------------------------------------

type ScopeFilter = {
  /** SQL filter on `time_project_hours` / `time_project_days` starting at `$startIdx`. */
  summaryWhere: (startIdx: number) => [string, (string | number)[]];
  /** SQL filter on `time_spans s` starting at `$startIdx`. */
  spansWhere: (startIdx: number) => [string, (string | number)[]];
  effectiveRole: string | undefined;
  empty: boolean;
};

type Condition = [sql: string, ...values: (string | number)[]];

/** The conditions on `time_spans s` that keep a scope's machine or project; none for the fleet. */
export function scopeConditions(scope: TimeScope): Condition[] {
  if (scope.kind === "machine") return [["s.machine_id = ?", scope.machineId]];
  if (scope.kind === "project" || scope.kind === "lead") return [["s.machine_id = ? and s.project_id = ?", scope.projectRef.machineId, scope.projectRef.projectId]];
  return [];
}

/** ` and …` for a statement that has a `where`, each `?` numbered from `$startIdx`, and the values they stand for. */
export function andWhere(startIdx: number, conditions: readonly Condition[]): [string, (string | number)[]] {
  let next = startIdx;
  return [conditions.map(([sql]) => ` and ${sql.replace(/\?/g, () => `$${next++}`)}`).join(""), conditions.flatMap(([, ...values]) => values)];
}

function makeScopeFilter(scope: TimeScope, role: string | undefined): ScopeFilter | undefined {
  let effectiveRole = role;
  if (scope.kind === "lead") {
    if (role !== undefined && role !== "lead") {
      return { summaryWhere: () => ["", []], spansWhere: () => ["", []], effectiveRole: undefined, empty: true };
    }
    effectiveRole = "lead";
  } else if (scope.kind !== "fleet" && scope.kind !== "machine" && scope.kind !== "project") {
    return undefined;
  }
  const summaryWhere = (startIdx: number): [string, (string | number)[]] => {
    if (scope.kind === "machine") return [` and machine_id = $${startIdx}`, [scope.machineId]];
    if (scope.kind === "project" || scope.kind === "lead") {
      return [` and machine_id = $${startIdx} and project_id = $${startIdx + 1}`, [scope.projectRef.machineId, scope.projectRef.projectId]];
    }
    return ["", []];
  };
  const spansWhere = (startIdx: number): [string, (string | number)[]] => {
    const conditions = scopeConditions(scope);
    if (effectiveRole !== undefined) conditions.push(["s.role = ?", effectiveRole]);
    return andWhere(startIdx, conditions);
  };
  return { summaryWhere, spansWhere, effectiveRole, empty: false };
}

type Segment =
  | { kind: "day"; day: number; from: number; to: number }
  | { kind: "hour"; hour: number; from: number; to: number }
  | { kind: "live"; from: number; to: number };

/**
 * Inspects `time_days` + `time_hours` in one statement and returns a newest-first partition of `intervals`
 * into valid whole UTC days, valid finished hours, and live ranges. An hour whose sums leave out work the viewer sees
 * is live too: its spans are counted instead.
 * Only what the asker sees: the hours are of the bots of whoever looks.
 */
async function planSegments(tx: Tx, scope: TimeScope, intervals: readonly (readonly [number, number])[]): Promise<{ segments: Segment[]; validHours: Set<number> }> {
  if (intervals.length === 0) return { segments: [], validHours: new Set() };
  let minMs = Number.POSITIVE_INFINITY;
  let maxMs = Number.NEGATIVE_INFINITY;
  for (const [s, e] of intervals) {
    if (e <= s) continue;
    if (s < minMs) minMs = s;
    if (e > maxMs) maxMs = e;
  }
  if (!(maxMs > minMs)) return { segments: [], validHours: new Set() };

  const oldestHour = Math.ceil(minMs / HOUR);
  const newestHour = Math.floor(maxMs / HOUR);
  const firstFullDay = Math.ceil(minMs / DAY);
  const lastFullDay = Math.floor(maxMs / DAY);

  const validDays = new Set<number>();
  const validHours = new Set<number>();
  const dirtyHours = new Set<number>();
  const dayActual = new Map<number, { hc: number; vs: bigint; ok: boolean }>();

  if (oldestHour < newestHour) {
    const metaRows = await tx<{ t: number; k: string; a: number; b: string; ok: boolean }[]>`
      select 0 as t, day as k, hours_count as a, version_sum as b, data is not null as ok
      from time_days where day >= ${firstFullDay} and day < ${lastFullDay}
      union all
      select 1 as t, hour as k, 1 as a, version as b, coalesce(summary_version = version and not project_overflow, false) as ok
      from time_hours where hour >= ${oldestHour} and hour < ${newestHour}
      union all
      select 2 as t, h as k, 0 as a, 0 as b, false as ok
      from fleetd_unsummed_hours(${oldestHour}, ${newestHour}, ${scope.kind === "machine" ? scope.machineId : null}) h`;

    const unsummed: number[] = [];
    const dayStored = new Map<number, { hc: number; vs: bigint }>();
    for (let i = 0; i < metaRows.length; i++) {
      const r = metaRows[i]!;
      const k = Number(r.k);
      if (r.t === 0) {
        if (r.ok) dayStored.set(k, { hc: Number(r.a), vs: BigInt(r.b) });
      } else if (r.t === 2) {
        unsummed.push(k);
      } else {
        if (r.ok) validHours.add(k);
        else dirtyHours.add(k);
        const d = Math.floor(k / 24);
        const cur = dayActual.get(d);
        const v = BigInt(r.b);
        if (!cur) dayActual.set(d, { hc: 1, vs: v, ok: r.ok });
        else {
          cur.hc += 1;
          cur.vs += v;
          cur.ok = cur.ok && r.ok;
        }
      }
    }
    for (const [d, stored] of dayStored) {
      const act = dayActual.get(d);
      if (act && act.ok && act.hc === stored.hc && act.vs === stored.vs) {
        validDays.add(d);
      }
    }
    for (const h of unsummed) {
      validDays.delete(Math.floor(h / 24));
      validHours.delete(h);
      dirtyHours.add(h);
    }
  }

  const segments: Segment[] = [];
  for (const [start, stop] of intervals) {
    if (stop <= start) continue;
    const minH = Math.ceil(start / HOUR);
    const maxH = Math.floor(stop / HOUR);

    if (minH > maxH) {
      segments.push({ kind: "live", from: start, to: stop });
      continue;
    }

    // Trailing partial hour [maxH * HOUR, stop)
    if (maxH * HOUR < stop) {
      segments.push({ kind: "live", from: maxH * HOUR, to: stop });
    }

    let gaps = 0;
    let aborted = false;
    let dirtyFrom = 0;
    let dirtyTo: number | undefined;
    const flushDirty = (): boolean => {
      if (dirtyTo === undefined) return false;
      if (++gaps >= MAX_GAPS) {
        segments.push({ kind: "live", from: start, to: dirtyTo });
        dirtyTo = undefined;
        aborted = true;
        return true;
      }
      segments.push({ kind: "live", from: dirtyFrom, to: dirtyTo });
      dirtyTo = undefined;
      return false;
    };

    let h = maxH - 1;
    while (h >= minH) {
      const day = Math.floor(h / 24);
      const dayStart = day * DAY;
      const dayEnd = dayStart + DAY;
      if (h === day * 24 + 23 && dayStart >= start && dayEnd <= maxH * HOUR) {
        if (validDays.has(day)) {
          if (flushDirty()) break;
          segments.push({ kind: "day", day, from: dayStart, to: dayEnd });
          h -= 24;
          continue;
        }
        if (!dayActual.has(day)) {
          if (flushDirty()) break;
          h -= 24;
          continue;
        }
      }
      const hStart = h * HOUR;
      const hEnd = hStart + HOUR;
      if (validHours.has(h)) {
        if (flushDirty()) break;
        segments.push({ kind: "hour", hour: h, from: hStart, to: hEnd });
      } else if (dirtyHours.has(h)) {
        if (dirtyTo === undefined) dirtyTo = hEnd;
        dirtyFrom = hStart;
      } else {
        // Hour absent from `time_hours` has zero spans in `time_spans`; skip without a live scan or gap penalty.
        if (flushDirty()) break;
      }
      h -= 1;
    }

    if (!aborted) {
      if (dirtyTo !== undefined) {
        segments.push({ kind: "live", from: start < minH * HOUR ? start : dirtyFrom, to: dirtyTo });
      } else if (start < minH * HOUR) {
        segments.push({ kind: "live", from: start, to: minH * HOUR });
      }
    }
  }

  return { segments, validHours };
}

/** Only what the asker sees, counts too: the time page of their own scope. */
async function liveScopeBuckets(
  tx: Tx,
  sf: ScopeFilter,
  from: number,
  to: number,
  left: number | undefined,
  partial: boolean,
  until: number,
): Promise<LiveBucket[]> {
  if (left === undefined) {
    const [sw, sargs] = sf.spansWhere(4);
    const [row] = await tx.unsafe<{ data: LiveBucket[] | null }[]>(
      `select jsonb_agg(b) as data from (
         select s.kind, null::text as profile, 0 as part, null::text as first_ms, null::text as first_id,
           count(*) as n, sum(coalesce(s.excl_ms, greatest(greatest($3::bigint, s.start_ms) - s.start_ms, 0))) as ms, 0 as live, 0 as tokens
         from time_spans s
         where s.start_ms >= $1 and s.start_ms < $2${sw}
         group by s.kind
       ) b`,
      [from, to, until, ...sargs],
    );
    return row?.data ?? [];
  }
  const [sw, sargs] = sf.spansWhere(6);
  const [row] = await tx.unsafe<{ data: LiveBucket[] | null }[]>(
    `select jsonb_agg(b) as data from (
       select kind, profile, case when seq <= $3 then 0 when seq = $3 + 1 then 1 else 2 end as part,
         min(start_ms)::text as first_ms, min(id)::text as first_id,
         count(*) as n, sum(excl_ms) as ms, 0 as live,
         sum(case when profile is not null and extra is not null and strpos(extra, '"outputTokens"') > 0
           then round(coalesce((extra::jsonb ->> 'outputTokens')::double precision, 0)) else 0 end) as tokens
       from (
         select s.kind, s.profile, s.start_ms, s.id,
           coalesce(s.excl_ms, greatest(greatest($5::bigint, s.start_ms) - s.start_ms, 0)) as excl_ms,
           s.extra, row_number() over (order by s.start_ms desc, s.id desc) as seq
         from time_spans s
         where s.start_ms >= $1 and s.start_ms < $2${sw}
         order by s.start_ms desc, s.id desc limit $4
       ) spans group by 1, 2, 3
     ) b`,
    [from, to, left, partial ? null : left + 1, until, ...sargs],
  );
  return row?.data ?? [];
}

/** Only what the asker sees: the time page of their own scope. */
async function liveScopeDetailRows(
  tx: Tx,
  sf: ScopeFilter,
  from: number,
  to: number,
  excluded: Boundary | undefined,
): Promise<DetailSpanRow[]> {
  const [sw, sargs] = sf.spansWhere(3);
  if (excluded) {
    const p1 = 3 + sargs.length;
    const p2 = p1 + 1;
    return tx.unsafe<DetailSpanRow[]>(
      `select s.id, s.kind, s.start_ms, s.end_ms, s.machine_id, s.project_id, s.workstream_id, s.thread_id, s.task_id, s.label_id,
         s.exit_code, s.status, s.role, s.lane, s.src_key,
         case when s.kind in (40, 41, 54, 61) then s.extra else null end as extra
       from time_spans s
       where s.start_ms >= $1 and s.start_ms < $2 and s.kind in (10, 12, 17, 40, 41, 54, 61)${sw}
         and (s.start_ms, s.id) > ($${p1}, $${p2})`,
      [from, to, ...sargs, excluded.start_ms, excluded.id],
    );
  }
  return tx.unsafe<DetailSpanRow[]>(
    `select s.id, s.kind, s.start_ms, s.end_ms, s.machine_id, s.project_id, s.workstream_id, s.thread_id, s.task_id, s.label_id,
       s.exit_code, s.status, s.role, s.lane, s.src_key,
       case when s.kind in (40, 41, 54, 61) then s.extra else null end as extra
     from time_spans s
     where s.start_ms >= $1 and s.start_ms < $2 and s.kind in (10, 12, 17, 40, 41, 54, 61)${sw}`,
    [from, to, ...sargs],
  );
}

export type BreakdownSummaryResult = {
  excluded: Boundary | undefined;
  profiles: { profile: string; agent: number; model: number; tokens: number }[];
  partials: { k: number; ms: number; n: number }[];
  /** Present when `budget !== undefined` and every detail slice succeeded cleanly; undefined if any slice needs live fallback. */
  extras?: HourExtras;
  /** Extra gaps from `[since - DAY, since)` (only when `excluded === undefined`). */
  lookbackGaps?: GapEntry[];
};

/**
 * Unified Breakdown summary reader for `fleet`, `machine`, `project`, `lead` and any `role` filter.
 * Reads finished UTC days from `time_project_days`, finished edge/boundary hours from `time_project_hours`,
 * and live `time_spans` ONLY for partial edge hours, unbuilt hours, or the single boundary hour where `budget` cuts.
 * Only what the asker sees: the hours are of the bots of whoever looks.
 */
export async function scopeBreakdownSummary(
  tx: Tx,
  scope: TimeScope,
  role: string | undefined,
  since: number,
  until: number,
  whole: [number, number] | undefined,
  budget?: number,
): Promise<BreakdownSummaryResult | undefined> {
  const sf = makeScopeFilter(scope, role);
  if (!sf) return undefined;
  if (sf.empty) {
    return {
      excluded: undefined,
      profiles: [],
      partials: [],
      ...(budget !== undefined ? { extras: { n: 0, cmdN: 0, labels: [], rep: [], ci: [], waits: [], gaps: [] }, lookbackGaps: [] } : {}),
    };
  }

  const needDetail = budget !== undefined;
  const intervals = whole
    ? ([[whole[1], until], ...(needDetail ? [whole] : []), [since, whole[0]]] as const)
    : ([[since, until]] as const);

  const { segments } = await planSegments(tx, scope, intervals);

  const neededDays: number[] = [];
  const neededHours: number[] = [];
  for (const seg of segments) {
    if (seg.kind === "day") neededDays.push(seg.day);
    else if (seg.kind === "hour") neededHours.push(seg.hour);
  }
  // No finished summaries built in this period yet (e.g. before backfill): let caller use its direct path.
  if (neededDays.length === 0 && neededHours.length === 0) return undefined;

  // When `whole` is defined and no role filter is active, whole UTC days are only needed for detail (up to `budget`):
  // read only their `span_n` counts first, so a long period never fetches `data` for days past `budget`.
  // For the `fleet` scope, read `time_days`, which holds one merged row a day, rather than a row a day for each bot.
  const isFleet = scope.kind === "fleet";
  const dayTable = isFleet ? "time_days" : "time_project_days";
  const [swDay, argsDay] = sf.summaryWhere(2);
  const [swHour, argsHour] = sf.summaryWhere(2);
  const dayCountOnly = whole !== undefined && sf.effectiveRole === undefined && neededDays.length > 0;
  const [dayCountRows, dayDataRows, hourDataRows] = await together(
    dayCountOnly
      ? tx.unsafe<{ day: string; n: string }[]>(
          isFleet
            ? `select day, span_n as n from time_days where day = any(string_to_array($1, ',')::bigint[])`
            : `select day, sum(span_n) as n from time_project_days where day = any(string_to_array($1, ',')::bigint[])${swDay} group by day`,
          isFleet ? [neededDays.join(",")] : [neededDays.join(","), ...argsDay],
        )
      : Promise.resolve([]),
    !dayCountOnly && neededDays.length > 0
      ? tx.unsafe<{ day: string; data: Bucket[] | null }[]>(
          `select day, data from ${dayTable} where day = any(string_to_array($1, ',')::bigint[])${swDay}`,
          [neededDays.join(","), ...argsDay],
        )
      : Promise.resolve([]),
    neededHours.length > 0
      ? tx.unsafe<{ hour: string; data: Bucket[] }[]>(
          `select hour, data from time_project_hours where hour = any(string_to_array($1, ',')::bigint[])${swHour}`,
          [neededHours.join(","), ...argsHour],
        )
      : Promise.resolve([]),
  );

  const daySpanNMap = new Map<number, number>();
  for (let i = 0; i < dayCountRows.length; i++) daySpanNMap.set(Number(dayCountRows[i]!.day), Number(dayCountRows[i]!.n));

  const bucketsByDay = new Map<number, Bucket[]>();
  for (let i = 0; i < dayDataRows.length; i++) {
    const r = dayDataRows[i]!;
    if (!r.data) continue;
    const d = Number(r.day);
    let list = bucketsByDay.get(d);
    if (!list) {
      list = [];
      bucketsByDay.set(d, list);
    }
    for (let j = 0; j < r.data.length; j++) list.push(r.data[j]!);
  }

  const bucketsByHour = new Map<number, Bucket[]>();
  for (let i = 0; i < hourDataRows.length; i++) {
    const r = hourDataRows[i]!;
    const h = Number(r.hour);
    let list = bucketsByHour.get(h);
    if (!list) {
      list = [];
      bucketsByHour.set(h, list);
    }
    for (let j = 0; j < r.data.length; j++) list.push(r.data[j]!);
  }

  const matchRole = (b: Bucket) => sf.effectiveRole === undefined || (b.role ?? null) === sf.effectiveRole;
  const countBuckets = (list: readonly Bucket[]) => {
    let n = 0;
    for (let i = 0; i < list.length; i++) if (matchRole(list[i]!)) n += list[i]!.n;
    return n;
  };

  let left = budget ?? 0;
  let excluded: Boundary | undefined;
  const profiles = new Map<string, { profile: string; agent: number; model: number; tokens: number }>();
  const totals = new Map<number, { k: number; ms: number; n: number }>();

  const detailDays: number[] = [];
  const detailHours: number[] = [];
  const liveSlices: [number, HourExtras][] = [];

  const applyBuckets = (rows: readonly (Bucket | LiveBucket)[], baseMs: number, partial: boolean, detail: boolean) => {
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      if (!("part" in row) && !matchRole(row)) continue;
      const ms = row.ms + row.live * (until - baseMs);
      const counted = ![1, 54, 55, 61].includes(row.kind);
      if (partial && counted) {
        const total = totals.get(row.kind) ?? { k: row.kind, ms: 0, n: 0 };
        total.ms += ms;
        total.n += row.n;
        totals.set(row.kind, total);
      }
      if (!detail) continue;
      if ("part" in row && row.part !== 0) {
        if (row.part === 1) excluded = { start_ms: row.first_ms, id: row.first_id };
        continue;
      }
      left -= row.n;
      if (row.profile === null) continue;
      const profile = profiles.get(row.profile) ?? { profile: row.profile, agent: 0, model: 0, tokens: 0 };
      if (counted) profile.agent += ms;
      if (row.kind >= 2 && row.kind <= 5) profile.model += ms;
      profile.tokens += row.tokens;
      profiles.set(row.profile, profile);
    }
  };

  const processHour = async (h: number, from: number, to: number, partial: boolean, detail: boolean, knownBuckets?: Bucket[]) => {
    const rows = knownBuckets ?? bucketsByHour.get(h) ?? [];
    const n = detail ? countBuckets(rows) : 0;
    if (detail && n > left) {
      // Cutoff falls inside this single hour: read its spans live, once.
      const prevLeft = left;
      const liveRows = await liveScopeBuckets(tx, sf, from, to, left, partial, until);
      applyBuckets(liveRows, from, partial, true);
      const detRows = await liveScopeDetailRows(tx, sf, from, to, excluded);
      liveSlices.push([from, buildExtras(detRows, prevLeft - left, from, false, false)]);
      return;
    }
    applyBuckets(rows, from, partial, detail);
    if (detail) detailHours.push(h);
  };

  for (const seg of segments) {
    const partial = !whole || seg.from < whole[0] || seg.from >= whole[1];
    const detail = needDetail && !excluded;
    if (!partial && !detail) continue;

    if (seg.kind === "live") {
      const prevLeft = left;
      const liveRows = await liveScopeBuckets(tx, sf, seg.from, seg.to, detail ? left : undefined, partial, until);
      applyBuckets(liveRows, seg.from, partial, detail);
      if (detail) {
        const detRows = await liveScopeDetailRows(tx, sf, seg.from, seg.to, excluded);
        liveSlices.push([seg.from, buildExtras(detRows, prevLeft - left, seg.from, false, false)]);
      }
      continue;
    }

    if (seg.kind === "hour") {
      await processHour(seg.hour, seg.from, seg.to, partial, detail);
      continue;
    }

    // seg.kind === "day"
    const dayBuckets = bucketsByDay.get(seg.day) ?? [];
    const dayN = detail ? (dayCountOnly ? (daySpanNMap.get(seg.day) ?? 0) : countBuckets(dayBuckets)) : 0;
    if (detail && dayN > left) {
      // Cutoff falls inside this finished UTC day. Descend into its finished hours, in one query.
      const fromH = seg.day * 24;
      const toH = fromH + 24;
      const [swSub, argsSub] = sf.summaryWhere(3);
      const subRows = await tx.unsafe<{ hour: string; data: Bucket[] }[]>(
        `select hour, data from time_project_hours where hour >= $1 and hour < $2${swSub}`,
        [fromH, toH, ...argsSub],
      );
      const subByHour = new Map<number, Bucket[]>();
      for (let i = 0; i < subRows.length; i++) {
        const r = subRows[i]!;
        const h = Number(r.hour);
        let list = subByHour.get(h);
        if (!list) {
          list = [];
          subByHour.set(h, list);
        }
        for (let j = 0; j < r.data.length; j++) list.push(r.data[j]!);
      }
      for (let h = toH - 1; h >= fromH; h--) {
        const hPartial = !whole || h * HOUR < whole[0] || h * HOUR >= whole[1];
        const hDetail = !excluded;
        if (!hPartial && !hDetail) continue;
        await processHour(h, h * HOUR, (h + 1) * HOUR, hPartial, hDetail, subByHour.get(h) ?? []);
      }
      continue;
    }

    if (dayCountOnly) {
      // Defer applying profiles for this whole day until `data` and `extras` are fetched together in one query below.
      if (detail) {
        left -= dayN;
        detailDays.push(seg.day);
      }
    } else {
      applyBuckets(dayBuckets, seg.from, partial, detail);
      if (detail) detailDays.push(seg.day);
    }
  }

  if (!needDetail) {
    return { excluded, profiles: [...profiles.values()], partials: [...totals.values()] };
  }

  // Fetch `extras` (and `data` when `dayCountOnly`) only for the days and hours inside the MAX_ROWS detail budget.
  const [swExD, argsExD] = sf.summaryWhere(2);
  const [swExH, argsExH] = sf.summaryWhere(2);

  // If `excluded === undefined`, also check `[since - DAY, since)` for gaps that started before `since` and overlap `since`.
  const lookbackPromise: Promise<GapEntry[] | undefined> =
    excluded !== undefined
      ? Promise.resolve([])
      : (async () => {
          const [swGap, argsGap] = sf.spansWhere(4);
          const rows = await tx.unsafe<
            { id: string; start_ms: string; end_ms: string | null; lane: string; machine_id: string | null; src_key: string; extra: string | null; role: string | null }[]
          >(
            `select s.id, s.start_ms, s.end_ms, s.lane, s.machine_id, s.src_key, s.extra, s.role
             from time_spans s
             where s.start_ms >= $1 and s.start_ms < $2 and coalesce(s.end_ms, $3) >= $2 and s.kind = 61${swGap}
             order by s.id + 0 asc limit 50`,
            [since - DAY, since, until, ...argsGap],
          );
          return rows.map((r): GapEntry => {
            let count: number | null = null;
            if (r.extra) {
              try {
                const ex = JSON.parse(r.extra) as { count?: unknown };
                if (typeof ex.count === "number") count = ex.count;
              } catch {}
            }
            return [Number(r.id), Number(r.start_ms), r.end_ms === null ? null : Number(r.end_ms), r.lane, r.machine_id, r.src_key, count, r.role];
          });
        })();

  const [dayExtrasRows, hourExtrasRows, lookbackGaps] = await together(
    detailDays.length > 0
      ? tx.unsafe<{ day: string; data?: Bucket[] | null; extras: HourExtras | null }[]>(
          dayCountOnly
            ? `select day, data, extras from ${dayTable} where day = any(string_to_array($1, ',')::bigint[])${swExD}`
            : `select day, extras from ${dayTable} where day = any(string_to_array($1, ',')::bigint[])${swExD}`,
          [detailDays.join(","), ...argsExD],
        )
      : Promise.resolve([]),
    detailHours.length > 0
      ? tx.unsafe<{ hour: string; extras: HourExtras | null }[]>(
          `select hour, extras from time_project_hours where hour = any(string_to_array($1, ',')::bigint[])${swExH}`,
          [detailHours.join(","), ...argsExH],
        )
      : Promise.resolve([]),
    lookbackPromise,
  );

  const allSlices: [number, HourExtras][] = [...liveSlices];
  let missingExtras = false;
  for (let i = 0; i < dayExtrasRows.length; i++) {
    const r = dayExtrasRows[i]!;
    const dStart = Number(r.day) * DAY;
    if (dayCountOnly && r.data) {
      for (let j = 0; j < r.data.length; j++) {
        const row = r.data[j]!;
        if (row.profile === null) continue;
        const ms = row.ms + row.live * (until - dStart);
        const counted = ![1, 54, 55, 61].includes(row.kind);
        const profile = profiles.get(row.profile) ?? { profile: row.profile, agent: 0, model: 0, tokens: 0 };
        if (counted) profile.agent += ms;
        if (row.kind >= 2 && row.kind <= 5) profile.model += ms;
        profile.tokens += row.tokens;
        profiles.set(row.profile, profile);
      }
    }
    if (!r.extras) {
      missingExtras = true;
    } else if (!missingExtras) {
      allSlices.push([dStart, r.extras]);
    }
  }
  for (let i = 0; i < hourExtrasRows.length && !missingExtras; i++) {
    const r = hourExtrasRows[i]!;
    if (!r.extras) {
      missingExtras = true;
      break;
    }
    allSlices.push([Number(r.hour) * HOUR, r.extras]);
  }

  let extras: HourExtras | undefined;
  if (!missingExtras) {
    allSlices.sort((a, b) => a[0] - b[0]);
    const { merged, repOverlap } = mergeExtras(allSlices, until, sf.effectiveRole);
    if (!repOverlap && merged.labels !== false && merged.rep !== false && merged.ci !== false && merged.gaps !== false) {
      extras = merged;
    }
  }

  return {
    excluded,
    profiles: [...profiles.values()],
    partials: [...totals.values()],
    ...(extras ? { extras, lookbackGaps } : {}),
  };
}

export type InsightsSummaryResult = {
  core: InsCore;
  /** Oldest included `(startMs, id)` boundary when capped at `budget` (used only for rare compare-mode interior lookups). */
  cutoff?: [number, number];
};

/**
 * Reads the summaries Insights needs for a `fleet`, `machine`, `project` or `lead` scope.
 * Walks newest first by `cmd_n` (or `lead_cmd_n`), fetching `insights` only for days and hours inside `budget`, and
 * reading `time_spans` only for partial edge hours, hours with no summary yet, and the hour where the budget ends.
 * Returns `undefined` if any needed summary is missing/overflowed/overlapping so the caller falls back cleanly.
 * Only what the asker sees: the hours are of the bots of whoever looks.
 */
export async function scopeInsightsSummary(
  tx: Tx,
  scope: TimeScope,
  since: number,
  until: number,
  budget: number,
): Promise<InsightsSummaryResult | undefined> {
  const sf = makeScopeFilter(scope, undefined);
  if (!sf) return undefined;
  const leadOnly = scope.kind === "lead";
  const cmdCol = leadOnly ? "lead_cmd_n" : "cmd_n";

  const { segments } = await planSegments(tx, scope, [[since, until]]);
  const neededDays: number[] = [];
  const neededHours: number[] = [];
  for (const seg of segments) {
    if (seg.kind === "day") neededDays.push(seg.day);
    else if (seg.kind === "hour") neededHours.push(seg.hour);
  }
  if (neededDays.length === 0 && neededHours.length === 0) return undefined;

  // Step 1: Read only the `cmd_n` counts, not the summaries themselves, to find where the budget ends.
  // For `fleet`, read `time_days`, which holds one merged row a day.
  const isFleet = scope.kind === "fleet";
  const [swDay, argsDay] = sf.summaryWhere(2);
  const [swHour, argsHour] = sf.summaryWhere(2);
  const [dayCounts, hourCounts] = await together(
    neededDays.length > 0
      ? tx.unsafe<{ day: string; n: string }[]>(
          isFleet
            ? `select day, cmd_n as n from time_days where day = any(string_to_array($1, ',')::bigint[])`
            : `select day, sum(${cmdCol}) as n from time_project_days where day = any(string_to_array($1, ',')::bigint[])${swDay} group by day`,
          isFleet ? [neededDays.join(",")] : [neededDays.join(","), ...argsDay],
        )
      : Promise.resolve([]),
    neededHours.length > 0
      ? tx.unsafe<{ hour: string; n: string }[]>(
          `select hour, case when bool_or(${cmdCol} is null) then -1 else sum(${cmdCol}) end as n from time_project_hours where hour = any(string_to_array($1, ',')::bigint[])${swHour} group by hour`,
          [neededHours.join(","), ...argsHour],
        )
      : Promise.resolve([]),
  );

  const dayNMap = new Map<number, number>();
  for (let i = 0; i < dayCounts.length; i++) dayNMap.set(Number(dayCounts[i]!.day), Number(dayCounts[i]!.n));
  const hourNMap = new Map<number, number>();
  for (let i = 0; i < hourCounts.length; i++) hourNMap.set(Number(hourCounts[i]!.hour), Number(hourCounts[i]!.n));

  let left = budget;
  let cutoff: [number, number] | undefined;
  const detailDays: number[] = [];
  const detailHours: number[] = [];
  const liveSlices: [number, InsCore][] = [];

  const readLiveCommands = async (from: number, to: number, limit: number): Promise<DetailSpanRow[]> => {
    const [sw, sargs] = sf.spansWhere(3);
    return tx.unsafe<DetailSpanRow[]>(
      `select s.id, s.kind, s.start_ms, s.end_ms, s.machine_id, s.project_id, s.workstream_id, s.thread_id, s.task_id, s.label_id,
         s.exit_code, s.status, s.role, s.lane, s.src_key, null::text as extra
       from time_spans s
       where s.start_ms >= $1 and s.start_ms < $2 and s.kind in (10, 12, 17)${sw}
       order by s.start_ms desc, s.id desc limit ${limit}`,
      [from, to, ...sargs],
    );
  };

  for (const seg of segments) {
    if (left <= 0) break;

    if (seg.kind === "live") {
      const rows = await readLiveCommands(seg.from, seg.to, left);
      if (rows.length === left && rows.length > 0) {
        const last = rows[rows.length - 1]!;
        cutoff = [Number(last.start_ms), Number(last.id)];
      }
      const built = buildInsights(rows, seg.from, false);
      if (built === false) return undefined;
      liveSlices.push([seg.from, extractInsCore(built, leadOnly)]);
      left -= rows.length;
      continue;
    }

    if (seg.kind === "hour") {
      const n = hourNMap.get(seg.hour) ?? 0;
      if (n < 0) return undefined;
      if (n > left) {
        const rows = await readLiveCommands(seg.from, seg.to, left);
        if (rows.length > 0) {
          const last = rows[rows.length - 1]!;
          cutoff = [Number(last.start_ms), Number(last.id)];
        }
        const built = buildInsights(rows, seg.from, false);
        if (built === false) return undefined;
        liveSlices.push([seg.from, extractInsCore(built, leadOnly)]);
        left = 0;
        break;
      }
      if (n > 0) detailHours.push(seg.hour);
      left -= n;
      if (left === 0) cutoff = [seg.from, 0];
      continue;
    }

    // seg.kind === "day"
    const dn = dayNMap.get(seg.day) ?? 0;
    if (dn > left) {
      // Cutoff falls inside this finished day: check its hours' `cmd_n`.
      const fromH = seg.day * 24;
      const toH = fromH + 24;
      const [swSub, argsSub] = sf.summaryWhere(3);
      const subCounts = await tx.unsafe<{ hour: string; n: string }[]>(
        `select hour, case when bool_or(${cmdCol} is null) then -1 else sum(${cmdCol}) end as n from time_project_hours where hour >= $1 and hour < $2${swSub} group by hour`,
        [fromH, toH, ...argsSub],
      );
      const subMap = new Map<number, number>();
      for (let i = 0; i < subCounts.length; i++) subMap.set(Number(subCounts[i]!.hour), Number(subCounts[i]!.n));
      for (let h = toH - 1; h >= fromH && left > 0; h--) {
        const hn = subMap.get(h) ?? 0;
        if (hn < 0) return undefined;
        if (hn > left) {
          const rows = await readLiveCommands(h * HOUR, (h + 1) * HOUR, left);
          if (rows.length > 0) {
            const last = rows[rows.length - 1]!;
            cutoff = [Number(last.start_ms), Number(last.id)];
          }
          const built = buildInsights(rows, h * HOUR, false);
          if (built === false) return undefined;
          liveSlices.push([h * HOUR, extractInsCore(built, leadOnly)]);
          left = 0;
          break;
        }
        if (hn > 0) detailHours.push(h);
        left -= hn;
        if (left === 0) cutoff = [h * HOUR, 0];
      }
      break;
    }
    if (dn > 0) detailDays.push(seg.day);
    left -= dn;
    if (left === 0) cutoff = [seg.from, 0];
  }

  // Step 2: Fetch `insights` only for the selected days and hours.
  const [swInsD, argsInsD] = sf.summaryWhere(2);
  const [swInsH, argsInsH] = sf.summaryWhere(2);
  const [dayInsRows, hourInsRows] = await together(
    detailDays.length > 0
      ? tx.unsafe<{ day: string; insights: HourInsights | null }[]>(
          isFleet
            ? `select day, insights from time_days where day = any(string_to_array($1, ',')::bigint[]) and cmd_n > 0`
            : `select day, insights from time_project_days where day = any(string_to_array($1, ',')::bigint[]) and ${cmdCol} > 0${swInsD}`,
          isFleet ? [detailDays.join(",")] : [detailDays.join(","), ...argsInsD],
        )
      : Promise.resolve([]),
    detailHours.length > 0
      ? tx.unsafe<{ hour: string; insights: HourInsights | false | null }[]>(
          `select hour, insights from time_project_hours where hour = any(string_to_array($1, ',')::bigint[]) and ${cmdCol} > 0${swInsH}`,
          [detailHours.join(","), ...argsInsH],
        )
      : Promise.resolve([]),
  );

  const allSlices: [number, InsCore][] = [...liveSlices];
  for (let i = 0; i < dayInsRows.length; i++) {
    const r = dayInsRows[i]!;
    if (!r.insights) return undefined;
    allSlices.push([Number(r.day) * DAY, isFleet ? r.insights : extractInsCore(r.insights, leadOnly)]);
  }
  for (let i = 0; i < hourInsRows.length; i++) {
    const r = hourInsRows[i]!;
    if (!r.insights || (r.insights as unknown) === false) return undefined;
    allSlices.push([Number(r.hour) * HOUR, extractInsCore(r.insights, leadOnly)]);
  }

  if (allSlices.length === 0) return { core: { cmdN: 0, labels: [], threads: [] } };
  allSlices.sort((a, b) => a[0] - b[0]);
  const { merged, threadOverlap } = mergeInsCores(allSlices, until);
  if (threadOverlap) return undefined;
  return { core: merged, ...(cutoff ? { cutoff } : {}) };
}
