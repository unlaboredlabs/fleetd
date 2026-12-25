// The Usage page's answer for a period: the counts table (fold.ts) by person, bot and day; merges from the factory
// metrics' landed changes; agent time from the Time view's daily roll-ups. A person's agents, agent time and merges
// are those of the orders they started; their messages and approvals are their own. Each read touches only the
// period's rows through an index on time, so a year of history reads as fast as a week. `read` is the period's
// windows (`period`), the hub's queries, and `assemble`, which fleetd cloud calls with the same rows from its own
// database so both give the same figures. Nothing here needs bun:sqlite at run time.
import type {
  AiConnectionPrice,
  HubRole,
  KeyFallbackData,
  Person,
  SpanExtra,
  WorkspaceUsageBot,
  WorkspaceUsageCounts,
  WorkspaceUsageDay,
  WorkspaceUsageKeyFallback,
  WorkspaceUsageMember,
  WorkspaceUsageOutput,
  WorkspaceUsageReview,
  WorkspaceUsageReviewLane,
} from "../../shared/contracts.ts";
import { companyOf, shortName } from "../../shared/ai_models.ts";
import { isConnectionModel } from "../../shared/connections.ts";
import { apart, priceOf, valueUsd } from "../../shared/model_prices.ts";
import { COMPANY_DISPLAY, familyOf } from "../reviews/second.ts";
import { isoMs } from "../store/time.ts";
import { addDays, dateText, dayStart, localDate, type LocalDate } from "../metrics/zone.ts";
import { HELPERS, microOf, modelOf, profileModelOf, REMOVED_BOTS, runRows, SHARED_HOURS, SLOT_MS, tallyTokens, type TokenRow } from "./tokens.ts";
const DAY_MS = 86_400_000;

/** What a row of the counts table (fold.ts) counts. */
export type Kind = "message" | "order" | "agent" | "failed" | "stopped" | "approval";

/** A read of the hub's database: the read worker's, or the main connection's in a test. */
export type Read = <T>(sql: string, params: (string | number)[]) => Promise<T[]>;

export type Inputs = {
  now: number;
  tz: string;
  days: 7 | 30 | 90;
  /** Everyone, removed people too. */
  people: Person[];
  /** Each bot's name by "<machine>/<project>". */
  bots: Map<string, string>;
  /** What an added endpoint's model is called and costs; undefined for a built-in provider's. */
  endpointModel?: EndpointModelOf;
};

export type EndpointModel = { company: string; companyName: string; modelName: string; price?: AiConnectionPrice };
export type EndpointModelOf = (model: string) => EndpointModel | undefined;

/**
 * The span kinds that are an agent working, from the Time view's roll-ups: thinking and output (model), tools, and
 * starting up, compacting and the runner's own (machine). Not its waits (retries, offline) nor the run itself, which
 * only frames them.
 */
export const WORKING = "r.cat IN (0, 1, 2) AND r.kind NOT IN (1, 20, 21, 25)";

/** Merges through fleetd, on a bot's repo. */
const THROUGH_FLEETD = "mm.route IN ('train', 'fleetd_by_hand') AND mm.machine_id IS NOT NULL";

const zero = (): WorkspaceUsageCounts => ({ agents: 0, agentMs: 0, approvals: 0, failed: 0, merged: 0, messages: 0, orders: 0 });

const median = (xs: number[]): number | undefined => {
  if (xs.length === 0) return undefined;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return Math.round(s.length % 2 === 1 ? (s[mid] ?? 0) : ((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2);
};

const FIELD: Record<Kind, Exclude<keyof WorkspaceUsageCounts, "tokens">> = {
  message: "messages",
  order: "orders",
  agent: "agents",
  failed: "failed",
  stopped: "failed",
  approval: "approvals",
};

/** Counts under a key, with the ask-to-merge times beside them until the median is taken. */
class Tally {
  readonly by = new Map<string, WorkspaceUsageCounts>();
  readonly asks = new Map<string, number[]>();
  of(key: string): WorkspaceUsageCounts {
    let c = this.by.get(key);
    if (!c) this.by.set(key, (c = zero()));
    return c;
  }
  ask(key: string, ms: number) {
    let l = this.asks.get(key);
    if (!l) this.asks.set(key, (l = []));
    l.push(ms);
  }
  done(key: string): WorkspaceUsageCounts {
    const c = { ...this.of(key) };
    const m = median(this.asks.get(key) ?? []);
    return m === undefined ? c : { ...c, askToMergeMs: m };
  }
}

const any = (c: WorkspaceUsageCounts) => c.agents + c.agentMs + c.approvals + c.failed + c.merged + c.messages + c.orders + (c.tokens?.runs ?? 0) > 0;
/** Who used the most comes first: by token value, then agent time, then orders. */
const most = (a: WorkspaceUsageCounts, b: WorkspaceUsageCounts) =>
  (b.tokens?.valueUsd ?? 0) - (a.tokens?.valueUsd ?? 0) || b.agentMs - a.agentMs || b.orders - a.orders;
const NUMBERS = ["agents", "agentMs", "approvals", "failed", "merged", "messages", "orders"] as const;

/** The period's windows: its calendar days in `tz`, the period before of the same length, and the UTC days of agent time in each. */
export type Frame = {
  /** The start of the period's first day; `prevSince`, of the period before's. */
  since: number;
  prevSince: number;
  /** Now: the period ends here. `end` is when today ends, for the UTC days whose midday is still to come. */
  until: number;
  end: number;
  dates: LocalDate[];
  /** Each day's [start, end), the last ending now. */
  bounds: [number, number][];
  /** The UTC days of the Time view's roll-ups that count for the period: those whose midday falls in it. */
  periodDays: number[];
  /** The same for the period before, and the two together. */
  prevDays: number[];
  allDays: number[];
};

export function period(i: Pick<Inputs, "now" | "tz" | "days">): Frame {
  const today = localDate(i.now, i.tz);
  const first = addDays(today, -(i.days - 1));
  const since = dayStart(first, i.tz);
  const prevSince = dayStart(addDays(first, -i.days), i.tz);
  const until = i.now;
  const dates: LocalDate[] = Array.from({ length: i.days }, (_, k) => addDays(first, k));
  const bounds = dates.map((d, k): [number, number] => [dayStart(d, i.tz), k + 1 < dates.length ? dayStart(dates[k + 1]!, i.tz) : until]);
  // Agent time is kept by UTC day: each counts on the calendar day its midday falls on, in the totals as in `days`,
  // so a period's are the UTC days whose midday is in it, today's included.
  const end = dayStart(addDays(today, 1), i.tz);
  const utcDays = (from: number, to: number) => {
    const out: number[] = [];
    for (let d = Math.floor(from / DAY_MS) - 1; d * DAY_MS + DAY_MS / 2 < to; d++) if (d * DAY_MS + DAY_MS / 2 >= from) out.push(d);
    return out;
  };
  const periodDays = utcDays(since, end);
  const prevDays = utcDays(prevSince, since);
  return { since, prevSince, until, end, dates, bounds, periodDays, prevDays, allDays: [...prevDays, ...periodDays] };
}

/** What the queries answer, row by row: the hub's SQL here, fleetd cloud's from its own tables. */
export type Rows = {
  /** Counted things from the period before's start until now, by kind, bot, person (the order's starter for an agent's, a failure's) and whether in the period. */
  facts: { kind: Kind; m: string; p: string; who: string | null; cur: number; n: number }[];
  /** Orders, failed agents and stopped orders in the period, each when. */
  perDay: { kind: Kind; at: number }[];
  /** PRs merged through fleetd from the period before's start until now: bot, the order's starter, when merged, when asked. */
  merges: { m: string; p: string; who: string | null; at: number; req: number | null }[];
  /** Agent working time per UTC day of `allDays`, the whole workspace's. */
  fleetMs: { day: number; ms: number }[];
  /** Per bot ("<machine>/<project>") and per person, over `periodDays`. `day`: the first of them with any. */
  botMs: { key: string; ms: number; day?: number }[];
  personMs: { who: string; ms: number }[];
  now: { queued: number; running: number; waiting: number }[];
  /** usage.key_fallback events of the last KEY_FALLBACK_DAYS whatever the period (the event log keeps 30 days),
   * newest first, at most KEY_FALLBACKS: when, the bot (machine and project), and the event's KeyFallbackData as JSON.
   * Absent from an older reader: none shown. */
  keyFallbacks?: { at: number; m: string | null; p: string | null; data: string }[];
  /** Review runs (`time_spans` with `role = 'reviewer'` and `kind = 1`) in the period, for Usage › Review per-lane cost.
   * Absent from an older reader: no Review section shown. */
  reviewSpans?: ReviewSpanRow[];
  /** The model runs of both periods (tokens.ts), by when they started: the period's by calendar day (or finer) and
   * everything a row says; the period before's (`at` before `since`) need no bot, person or kind of work. Absent from
   * an older reader: no tokens in the answer. */
  tokens?: TokenRow[];
  /** When the first run kept started; null before there is one. */
  tokensSince?: number | null;
  /** Whether helpers (runs of kind `other`) and others ran in each project over the same UTC days as `botMs`, and the
   * day before them, whose runs can go on into the first. It says whose the hours of a project that is no bot are.
   * Absent from an older reader: a removed bot's. */
  ran?: { key: string; helpers: number; others: number }[];
  /** When the first run whose machine said what it ran on started (`TokenRow.paid`); null before there is one. */
  billedSince?: number | null;
};

/** One review run span read from `time_spans` (joined to `profiles` for legacy rows without `extra.model`). */
export type ReviewSpanRow = {
  model: string | null;
  profile: string | null;
  ms: number;
  extra: string | null;
  /** When it started, and its profile's speed (`TokenRow.speed`). Absent from an older reader: now, and Standard. */
  startMs?: number;
  speed?: number | null;
};

/** The most moves to the workspace's key Usage lists, and over how many days. */
export const KEY_FALLBACKS = 50;
export const KEY_FALLBACK_DAYS = 30;

const dayRange = (list: readonly number[]): [number, number] => (list.length === 0 ? [1, 0] : [list[0]!, list[list.length - 1]!]);

export async function read(q: Read, i: Inputs): Promise<WorkspaceUsageOutput> {
  return (await readWithFacts(q, i)).out;
}

const WEEK_MS = 7 * DAY_MS;

export type WeekSliver = { week: number; rows: Rows["facts"] };

export type WeekCache = {
  curWeeks: Map<number, Rows["facts"]>;
  prevWeeks: Map<number, Rows["facts"]>;
  curSlivers: Map<string, WeekSliver>;
  prevSlivers: Map<string, WeekSliver>;
};

function counts(q: Read, prevSince: number, since: number, until: number) {
  const hi = Math.trunc((until > since ? until - 1 : until) / WEEK_MS);
  return q<Rows["facts"][number]>(
    `WITH grouped AS (
       SELECT kind, machine_id, project_id, person_id, workstream_id, COUNT(*) AS n
       FROM usage_facts INDEXED BY usage_fact_groups
       WHERE at_ms / 604800000 BETWEEN ?4 AND ?5 AND at_ms >= ?1 AND at_ms < ?3
       GROUP BY at_ms / 604800000, kind, machine_id, project_id, person_id, workstream_id
     )
     SELECT f.kind, f.machine_id AS m, f.project_id AS p, COALESCE(f.person_id, o.person_id) AS who, 1 AS cur, SUM(f.n) AS n
     FROM grouped f
     LEFT JOIN usage_facts o ON f.person_id IS NULL AND f.kind IN ('agent', 'failed', 'stopped') AND o.kind = 'order' AND o.key = f.workstream_id
     GROUP BY f.kind, m, p, who
     UNION ALL
     SELECT kind, '', '', NULL, 0, COUNT(*) FROM usage_facts WHERE at_ms >= ?2 AND at_ms < ?1 GROUP BY kind`,
    [since, prevSince, until, Math.trunc(since / WEEK_MS), hi],
  );
}

function countsCurRange(q: Read, from: number, to: number) {
  if (to <= from) return Promise.resolve([] as Rows["facts"]);
  return q<Rows["facts"][number]>(
    `WITH grouped AS (
       SELECT kind, machine_id, project_id, person_id, workstream_id, COUNT(*) AS n
       FROM usage_facts INDEXED BY usage_fact_groups
       WHERE at_ms / 604800000 BETWEEN ?3 AND ?4 AND at_ms >= ?1 AND at_ms < ?2
       GROUP BY at_ms / 604800000, kind, machine_id, project_id, person_id, workstream_id
     )
     SELECT f.kind, f.machine_id AS m, f.project_id AS p, COALESCE(f.person_id, o.person_id) AS who, 1 AS cur, SUM(f.n) AS n
     FROM grouped f
     LEFT JOIN usage_facts o ON f.person_id IS NULL AND f.kind IN ('agent', 'failed', 'stopped') AND o.kind = 'order' AND o.key = f.workstream_id
     GROUP BY f.kind, m, p, who`,
    [from, to, Math.trunc(from / WEEK_MS), Math.trunc((to - 1) / WEEK_MS)],
  );
}

function countsCurWeeks(q: Read, weeks: number[]) {
  if (weeks.length === 0) return Promise.resolve([] as (Rows["facts"][number] & { w: number })[]);
  return q<Rows["facts"][number] & { w: number }>(
    `WITH grouped AS (
       SELECT at_ms / 604800000 AS w, kind, machine_id, project_id, person_id, workstream_id, COUNT(*) AS n
       FROM usage_facts INDEXED BY usage_fact_groups
       WHERE at_ms / 604800000 IN (SELECT value FROM json_each(?1))
       GROUP BY at_ms / 604800000, kind, machine_id, project_id, person_id, workstream_id
     )
     SELECT f.w, f.kind, f.machine_id AS m, f.project_id AS p, COALESCE(f.person_id, o.person_id) AS who, 1 AS cur, SUM(f.n) AS n
     FROM grouped f
     LEFT JOIN usage_facts o ON f.person_id IS NULL AND f.kind IN ('agent', 'failed', 'stopped') AND o.kind = 'order' AND o.key = f.workstream_id
     GROUP BY f.w, f.kind, m, p, who`,
    [JSON.stringify(weeks)],
  );
}

function countsPrevRange(q: Read, from: number, to: number) {
  if (to <= from) return Promise.resolve([] as Rows["facts"]);
  return q<Rows["facts"][number]>(
    `SELECT kind, '' AS m, '' AS p, NULL AS who, 0 AS cur, COUNT(*) AS n
     FROM usage_facts INDEXED BY usage_fact_groups
     WHERE at_ms / 604800000 BETWEEN ?3 AND ?4 AND at_ms >= ?1 AND at_ms < ?2
     GROUP BY kind`,
    [from, to, Math.trunc(from / WEEK_MS), Math.trunc((to - 1) / WEEK_MS)],
  );
}

function countsPrevWeeks(q: Read, weeks: number[]) {
  if (weeks.length === 0) return Promise.resolve([] as (Rows["facts"][number] & { w: number })[]);
  return q<Rows["facts"][number] & { w: number }>(
    `SELECT at_ms / 604800000 AS w, kind, '' AS m, '' AS p, NULL AS who, 0 AS cur, COUNT(*) AS n
     FROM usage_facts INDEXED BY usage_fact_groups
     WHERE at_ms / 604800000 IN (SELECT value FROM json_each(?1))
     GROUP BY at_ms / 604800000, kind`,
    [JSON.stringify(weeks)],
  );
}

function cachedSliver(
  slivers: Map<string, WeekSliver>,
  from: number,
  to: number,
  load: (from: number, to: number) => Promise<Rows["facts"]>,
): Promise<Rows["facts"]> {
  if (to <= from) return Promise.resolve([] as Rows["facts"]);
  const key = `${from}:${to}`;
  const hit = slivers.get(key);
  if (hit) return Promise.resolve(hit.rows);
  const week = Math.trunc(from / WEEK_MS);
  return load(from, to).then((rows) => {
    if (slivers.size >= 64) slivers.clear();
    slivers.set(key, { week, rows });
    return rows;
  });
}

async function countsWithWeeks(q: Read, prevSince: number, since: number, until: number, cache: WeekCache): Promise<Rows["facts"]> {
  if (prevSince < 0 || since < 0 || until <= since) return counts(q, prevSince, since, until);
  const cFirst = Math.ceil(since / WEEK_MS);
  const cLast = Math.floor(until / WEEK_MS);
  const pFirst = Math.ceil(prevSince / WEEK_MS);
  const pLast = Math.floor(since / WEEK_MS);

  const missingCur: number[] = [];
  if (cFirst < cLast) {
    for (let w = cFirst; w < cLast; w++) if (!cache.curWeeks.has(w)) missingCur.push(w);
  }
  const missingPrev: number[] = [];
  if (pFirst < pLast) {
    for (let w = pFirst; w < pLast; w++) if (!cache.prevWeeks.has(w)) missingPrev.push(w);
  }

  const [curMissingRows, curLeft, curRight, prevMissingRows, prevLeft, prevRight] = await Promise.all([
    countsCurWeeks(q, missingCur),
    cFirst <= cLast
      ? cachedSliver(cache.curSlivers, since, cFirst * WEEK_MS, (a, b) => countsCurRange(q, a, b))
      : cachedSliver(cache.curSlivers, since, until, (a, b) => countsCurRange(q, a, b)),
    cFirst <= cLast
      ? cachedSliver(cache.curSlivers, cLast * WEEK_MS, until, (a, b) => countsCurRange(q, a, b))
      : Promise.resolve([] as Rows["facts"]),
    countsPrevWeeks(q, missingPrev),
    pFirst <= pLast
      ? cachedSliver(cache.prevSlivers, prevSince, pFirst * WEEK_MS, (a, b) => countsPrevRange(q, a, b))
      : cachedSliver(cache.prevSlivers, prevSince, since, (a, b) => countsPrevRange(q, a, b)),
    pFirst <= pLast
      ? cachedSliver(cache.prevSlivers, pLast * WEEK_MS, since, (a, b) => countsPrevRange(q, a, b))
      : Promise.resolve([] as Rows["facts"]),
  ]);

  if (missingCur.length > 0) {
    if (cache.curWeeks.size > 128) cache.curWeeks.clear();
    const byW = new Map<number, Rows["facts"]>();
    for (const w of missingCur) byW.set(w, []);
    for (const r of curMissingRows) {
      byW.get(r.w)!.push({ kind: r.kind, m: r.m, p: r.p, who: r.who, cur: 1, n: r.n });
    }
    for (const [w, list] of byW) cache.curWeeks.set(w, list);
  }
  if (missingPrev.length > 0) {
    if (cache.prevWeeks.size > 128) cache.prevWeeks.clear();
    const byW = new Map<number, Rows["facts"]>();
    for (const w of missingPrev) byW.set(w, []);
    for (const r of prevMissingRows) {
      byW.get(r.w)!.push({ kind: r.kind, m: "", p: "", who: null, cur: 0, n: r.n });
    }
    for (const [w, list] of byW) cache.prevWeeks.set(w, list);
  }

  const curMerged = new Map<string, Rows["facts"][number]>();
  const addCur = (list: Rows["facts"]) => {
    for (let k = 0; k < list.length; k++) {
      const r = list[k]!;
      const key = `${r.kind}\u0000${r.m}\u0000${r.p}\u0000${r.who ?? ""}`;
      const prev = curMerged.get(key);
      if (prev) prev.n += r.n;
      else curMerged.set(key, { kind: r.kind, m: r.m, p: r.p, who: r.who, cur: 1, n: r.n });
    }
  };
  addCur(curLeft);
  if (cFirst < cLast) {
    for (let w = cFirst; w < cLast; w++) addCur(cache.curWeeks.get(w) ?? []);
  }
  addCur(curRight);

  const prevMerged = new Map<Kind, number>();
  const addPrev = (list: Rows["facts"]) => {
    for (let k = 0; k < list.length; k++) {
      const r = list[k]!;
      prevMerged.set(r.kind, (prevMerged.get(r.kind) ?? 0) + r.n);
    }
  };
  addPrev(prevLeft);
  if (pFirst < pLast) {
    for (let w = pFirst; w < pLast; w++) addPrev(cache.prevWeeks.get(w) ?? []);
  }
  addPrev(prevRight);

  const out: Rows["facts"] = [...curMerged.values()];
  for (const [kind, n] of prevMerged) out.push({ kind, m: "", p: "", who: null, cur: 0, n });
  return out;
}

export type Rollups = Pick<Rows, "fleetMs" | "botMs" | "personMs">;

function perDayRange(q: Read, from: number, to: number) {
  if (to <= from) return Promise.resolve([] as Rows["perDay"]);
  return q<Rows["perDay"][number]>(
    `WITH RECURSIVE weeks(week) AS (
       SELECT ?1 / 604800000 UNION ALL SELECT week + 1 FROM weeks WHERE week < ?3 / 604800000
     )
     SELECT kind, at_ms AS at FROM weeks CROSS JOIN usage_facts INDEXED BY usage_fact_groups
     WHERE at_ms / 604800000 = week AND kind IN ('order', 'failed', 'stopped') AND at_ms >= ?1 AND at_ms < ?2`,
    [from, to, to - 1],
  );
}

export async function readWithFacts(
  q: Read,
  i: Inputs,
  cached?: {
    cutoff: number;
    frame?: Frame;
    weekCache?: WeekCache;
    history?: Rows["facts"];
    recent?: Rows["facts"];
    perDayHistory?: Rows["perDay"];
    perDayRecent?: Rows["perDay"];
    merges?: Rows["merges"];
    keyFallbacks?: NonNullable<Rows["keyFallbacks"]>;
    now?: Rows["now"];
    review?: WorkspaceUsageReview;
    rollups?: Partial<Rollups>;
    tokens?: { rows: TokenRow[]; ran: NonNullable<Rows["ran"]>; since: number | null; billedSince: number | null };
  },
) {
  const frame = cached?.frame ?? period(i);
  const { since, prevSince, until } = frame;
  const cutoff = cached?.cutoff ?? until;
  const perCutoff = Math.max(since, Math.min(cutoff, until));
  const [allMin, allMax] = dayRange(frame.allDays);
  const [perMin, perMax] = dayRange(frame.periodDays);
  const [history, perDayHistory, perDayRecent, merges, fleetMs, botMs, personMs, now, keyFallbacks, reviewSpans, tokens, ran, first, recent] = await Promise.all([
    cached?.history ?? (cached?.weekCache ? countsWithWeeks(q, prevSince, since, cutoff, cached.weekCache) : counts(q, prevSince, since, cutoff)),
    cached?.perDayHistory ?? perDayRange(q, since, perCutoff),
    cached?.perDayRecent ?? perDayRange(q, perCutoff, until),
    cached?.merges ??
      q<Rows["merges"][number]>(
        `SELECT mm.machine_id AS m, mm.project_id AS p, o.person_id AS who, mm.merged_ms AS at, mm.requested_ms AS req
         FROM metric_merges mm LEFT JOIN usage_facts o ON o.kind = 'order' AND o.key = mm.workstream_id
         WHERE mm.merged_ms >= ?1 AND mm.merged_ms < ?2 AND ${THROUGH_FLEETD}`,
        [prevSince, until],
      ),
    cached?.rollups?.fleetMs ??
      q<Rows["fleetMs"][number]>(
        `SELECT r.day, SUM(r.ms) AS ms FROM time_rollups r
         WHERE r.scope = 'fleet' AND r.day >= ?1 AND r.day <= ?2 AND ${WORKING} GROUP BY r.day`,
        [allMin, allMax],
      ),
    cached?.rollups?.botMs ??
      q<Rows["botMs"][number]>(
        `SELECT r.scope_id AS key, SUM(r.ms) AS ms, MIN(r.day) AS day FROM time_rollups r
         WHERE r.scope = 'project' AND r.day >= ?1 AND r.day <= ?2 AND ${WORKING} GROUP BY r.scope_id`,
        [perMin, perMax],
      ),
    cached?.rollups?.personMs ??
      q<Rows["personMs"][number]>(
        `SELECT o.person_id AS who, SUM(r.ms) AS ms FROM time_rollups r
         JOIN usage_facts o ON o.kind = 'order' AND o.key = r.scope_id
         WHERE r.scope = 'order' AND r.day >= ?1 AND r.day <= ?2 AND ${WORKING} AND o.person_id IS NOT NULL GROUP BY o.person_id`,
        [perMin, perMax],
      ),
    cached?.now ??
      q<Rows["now"][number]>(
        `SELECT (SELECT COUNT(*) FROM tasks WHERE state = 'queued') AS queued, (SELECT COUNT(*) FROM tasks WHERE state = 'running') AS running,
           (SELECT COUNT(*) FROM requests WHERE state IN ('open', 'approved') AND state = 'open') AS waiting`,
        [],
      ),
    cached?.keyFallbacks ??
      q<NonNullable<Rows["keyFallbacks"]>[number]>(
        `SELECT created_ms AS at, machine_id AS m, json_extract(data, '$.projectId') AS p, json_extract(data, '$.data') AS data FROM events
         WHERE type = 'usage.key_fallback' AND created_ms >= ?1 AND created_ms <= ?2 ORDER BY seq DESC LIMIT ${KEY_FALLBACKS}`,
        [until - KEY_FALLBACK_DAYS * DAY_MS, until],
      ),
    cached?.review
      ? []
      : q<ReviewSpanRow>(
          `SELECT p.model, p.fast AS speed, s.profile, s.start_ms AS startMs,
                  MAX(0, COALESCE(s.end_ms, s.start_ms) - s.start_ms) AS ms, s.extra
           FROM time_spans s LEFT JOIN profiles p ON p.name = s.profile
           WHERE s.start_ms >= ?1 AND s.start_ms < ?2 AND s.role = 'reviewer' AND s.kind = 1`,
          [since, until],
        ),
    cached?.tokens?.rows ?? tokenRows(q, frame),
    cached?.tokens?.ran ??
      q<NonNullable<Rows["ran"]>[number]>(
        `SELECT machine_id || '/' || project_id AS key, MAX(kind = 'other') AS helpers, MAX(kind != 'other') AS others
         FROM usage_tokens WHERE slot >= ?1 AND slot < ?2 GROUP BY machine_id, project_id`,
        [((perMin - 1) * DAY_MS) / SLOT_MS, ((perMax + 1) * DAY_MS) / SLOT_MS],
      ),
    cached?.tokens
      ? []
      : q<{ slot: number | null; billed: number | null }>(
          "SELECT MIN(slot) AS slot, (SELECT slot FROM usage_tokens WHERE paid != '' ORDER BY slot LIMIT 1) AS billed FROM usage_tokens",
          [],
        ),
    cached?.recent ?? (cutoff < until ? countsCurRange(q, cutoff, until) : []),
  ]);
  const facts = history.concat(recent);
  if (recent.length)
    facts.sort((left, right) => {
      for (const key of ["kind", "m", "p"] as const) {
        if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1;
      }
      return 0;
    });
  const perDay = perDayRecent.length ? perDayHistory.concat(perDayRecent) : perDayHistory;
  const rollups = { fleetMs, botMs, personMs };
  const startOf = (slot: number | null | undefined) => (slot == null ? null : slot * SLOT_MS);
  const tokensSince = cached?.tokens ? cached.tokens.since : startOf(first[0]?.slot);
  const billedSince = cached?.tokens ? cached.tokens.billedSince : startOf(first[0]?.billed);
  return {
    tokens: { rows: tokens, ran, since: tokensSince, billedSince },
    history,
    recent,
    rollups,
    perDayHistory,
    perDayRecent,
    merges,
    keyFallbacks,
    out: assemble({ facts, perDay, merges, ...rollups, now, keyFallbacks, reviewSpans, tokens, ran, tokensSince, billedSince }, i, frame, cached?.review),
  };
}

/**
 * The runs' sums of the period's days, each a row per bot, person, kind of work and model, and of the period before by
 * its UTC days and models: only prices need its dates.
 */
export function tokenRows(q: Read, frame: Frame): Promise<TokenRow[]> {
  const slot = (ms: number) => Math.floor(ms / SLOT_MS);
  const days = frame.bounds.map(([from], k) => [slot(from), slot(frame.bounds[k + 1]?.[0] ?? frame.end)]);
  const sums = `SUM(runs) AS runs, SUM(ms) AS ms, SUM(input) AS input, SUM(cache_read) AS cacheRead, SUM(cache_write) AS cacheWrite,
      SUM(output) AS output, SUM(long_input) AS longInput, SUM(long_read) AS longRead, SUM(long_write) AS longWrite,
      SUM(long_output) AS longOutput, SUM(micro_usd) AS microUsd`;
  return q<TokenRow>(
    `SELECT d.value ->> 0 AS at, machine_id AS m, project_id AS p, NULLIF(person_id, '') AS who, kind, model, speed, paid, reported, ${sums}
     FROM json_each(?1) d CROSS JOIN usage_tokens WHERE slot >= (d.value ->> 0) AND slot < (d.value ->> 1)
     GROUP BY d.key, machine_id, project_id, person_id, kind, model, speed, paid, reported
     UNION ALL
     SELECT MIN(slot), '', '', NULL, 'other', model, speed, paid, reported, ${sums}
     FROM usage_tokens WHERE slot >= ?2 AND slot < ?3 GROUP BY slot / 96, model, speed, paid, reported`,
    [JSON.stringify(days), slot(frame.prevSince), slot(frame.since)],
  ).then((rows) => {
    for (const r of rows) r.at *= SLOT_MS;
    return rows;
  });
}

/** The page's answer from the rows: the same figures wherever the rows came from. */
export function assemble(rows: Rows, i: Inputs, frame: Frame, review = reviewUsage(rows.reviewSpans ?? [], i.endpointModel, i.now)): WorkspaceUsageOutput {
  const { facts, perDay, merges, fleetMs, botMs, personMs, now } = rows;
  const { since, prevSince, until, dates, bounds, periodDays } = frame;
  const people = new Tally();
  const bots = new Tally();
  const whole = new Tally();
  const dayOf = (ms: number) => {
    if (ms < since || bounds.length === 0) return -1;
    let k = Math.min(bounds.length - 1, Math.floor((ms - since) / DAY_MS));
    while (k > 0 && ms < bounds[k]![0]!) k--;
    while (k + 1 < bounds.length && ms >= bounds[k + 1]![0]!) k++;
    return k;
  };
  const known = new Set(i.people.map((p) => p.personId));
  const spent =
    rows.tokens &&
    tallyTokens(rows.tokens, {
      since,
      dayOf,
      days: dates.length,
      hasBot: (key) => i.bots.has(key),
      person: (id) => (id !== null && known.has(id) ? id : null),
      endpointModel: (model) => i.endpointModel?.(model) ?? unknownEndpointModel(model),
    });
  for (const r of facts) {
    const field = FIELD[r.kind];
    if (r.cur !== 1) {
      whole.of("previous")[field] += r.n;
      continue;
    }
    whole.of("total")[field] += r.n;
    bots.of(`${r.m}/${r.p}`)[field] += r.n;
    if (r.who !== null) people.of(r.who)[field] += r.n;
  }
  for (const r of merges) {
    const ask = r.req !== null && r.req > 0 && r.req <= r.at ? r.at - r.req : undefined;
    if (r.at < since) {
      whole.of("previous").merged += 1;
      if (ask !== undefined) whole.ask("previous", ask);
      continue;
    }
    const keys: [Tally, string][] = [[whole, "total"], [bots, `${r.m}/${r.p}`]];
    if (r.who !== null) keys.push([people, r.who]);
    for (const [t, k] of keys) {
      t.of(k).merged += 1;
      if (ask !== undefined) t.ask(k, ask);
    }
  }
  const inPeriod = new Set(periodDays);
  for (const r of fleetMs) whole.of(inPeriod.has(r.day) ? "total" : "previous").agentMs += r.ms;
  for (const r of botMs) bots.of(r.key).agentMs += r.ms;
  for (const r of personMs) people.of(r.who).agentMs += r.ms;

  const days: WorkspaceUsageDay[] = dates.map((d, k) => ({ agentMs: 0, date: dateText(d), failed: 0, merged: 0, orders: 0, ...spent?.days[k] }));
  for (const r of perDay) {
    const day = days[dayOf(r.at)];
    if (day === undefined) continue;
    if (r.kind === "order") day.orders += 1;
    else day.failed += 1;
  }
  for (const r of merges) {
    const day = r.at >= since ? days[dayOf(r.at)] : undefined;
    if (day) day.merged += 1;
  }
  // A UTC day's agent time goes to the calendar day its midday falls on.
  const index = new Map(days.map((d, k) => [d.date, k]));
  for (const r of fleetMs) {
    const k = index.get(dateText(localDate(r.day * DAY_MS + DAY_MS / 2, i.tz)));
    if (k !== undefined) days[k]!.agentMs += r.ms;
  }

  const roleOf = new Map<string, HubRole>(i.people.map((p) => [p.personId, p.role]));
  const members: WorkspaceUsageMember[] = i.people
    .filter((p) => p.removedAt === undefined || any(people.of(p.personId)) || spent?.members.by.has(p.personId) === true)
    .map((p) => ({
      counts: { ...people.done(p.personId), ...(spent ? { tokens: spent.members.out(p.personId) } : {}) },
      person: { name: p.name, personId: p.personId },
      ...(p.removedAt === undefined ? {} : { removed: true }),
      role: roleOf.get(p.personId) ?? "member",
    }))
    .sort((a, b) => most(a.counts, b.counts) || a.person.name.localeCompare(b.person.name));

  const total: WorkspaceUsageCounts = { ...whole.done("total"), ...(spent ? { tokens: spent.total } : {}) };
  const unattributed: WorkspaceUsageCounts = { ...zero(), ...(spent ? { tokens: spent.members.out(null) } : {}) };
  for (const f of NUMBERS) unattributed[f] = Math.max(0, total[f] - members.reduce((s, m) => s + m.counts[f], 0));

  // Bots removed since are one row: their names went with them. Helpers can run in a project that never was a bot.
  // Hours aren't kept by run, so they are named for one or the other only where the project's runs say so for all of them.
  const gone = new Tally();
  const ran = new Map((rows.ran ?? []).map((r) => [r.key, r]));
  const firstHours = new Map(botMs.map((r) => [r.key, r.day]));
  const hoursRow = (key: string, others: boolean) => {
    const r = ran.get(key);
    if (r === undefined || r.helpers === 0) return REMOVED_BOTS;
    const recorded = (firstHours.get(key) ?? 0) >= Math.floor((rows.tokensSince ?? Infinity) / DAY_MS);
    return others || r.others !== 0 || !recorded ? SHARED_HOURS : HELPERS;
  };
  for (const [key, c] of bots.by) {
    if (i.bots.has(key)) continue;
    const { agentMs, ...counted } = c;
    const others = any({ ...counted, agentMs: 0 });
    if (agentMs > 0) gone.of(hoursRow(key, others)).agentMs += agentMs;
    if (!others) continue;
    const g = gone.of(REMOVED_BOTS);
    for (const f of NUMBERS) if (f !== "agentMs") g[f] += c[f];
    for (const ms of bots.asks.get(key) ?? []) gone.ask(REMOVED_BOTS, ms);
  }
  const tokensOf = (key: string) => (spent ? { tokens: spent.bots.out(key) } : {});
  for (const row of [HELPERS, REMOVED_BOTS]) if (spent?.bots.by.has(row) === true) gone.of(row);
  const usage: WorkspaceUsageBot[] = [...new Set([...bots.by.keys(), ...(spent?.bots.by.keys() ?? [])])]
    .filter((key) => i.bots.has(key))
    .map((key): WorkspaceUsageBot => {
      const slash = key.indexOf("/");
      return { counts: { ...bots.done(key), ...tokensOf(key) }, name: i.bots.get(key) ?? key, projectRef: { machineId: key.slice(0, slash), projectId: key.slice(slash + 1) } };
    })
    .concat([...gone.by.keys()].map((name) => ({ counts: { ...gone.done(name), ...tokensOf(name) }, name })))
    .filter((b) => any(b.counts))
    .sort((a, b) => most(a.counts, b.counts) || a.name.localeCompare(b.name));

  const fallbacks = keyFallbackLines(rows.keyFallbacks ?? [], i.people);
  const first = rows.tokensSince ?? undefined;
  // A period before that runs weren't recorded for in full would only look like growth.
  const compares = spent !== undefined && first !== undefined && first <= prevSince;
  return {
    ...(spent && rows.billedSince != null ? { billedSince: isoMs(rows.billedSince) } : {}),
    bots: usage,
    days,
    ...(fallbacks.length > 0 ? { keyFallbacks: fallbacks } : {}),
    members,
    ...(spent ? { models: spent.models } : {}),
    now: now[0] ?? { queued: 0, running: 0, waiting: 0 },
    previous: { ...whole.done("previous"), ...(compares ? { tokens: spent.previous } : {}) },
    ...(review !== undefined ? { review } : {}),
    since: isoMs(since),
    ...(spent && first !== undefined ? { tokensSince: isoMs(first) } : {}),
    total,
    unattributed,
    until: isoMs(until),
    ...(spent ? { work: spent.work } : {}),
  };
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
const roundUsd = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * What a review run's tokens are worth at published prices (0 without one), when the runner did not report `costUsd`.
 * OpenAI's Responses API reports `inputTokens` inclusive of cached tokens, whereas Claude and Antigravity report
 * uncached `inputTokens` separately from `cacheReadTokens`/`cacheWriteTokens`.
 */
export function estimateReviewCostUsd(
  model: string,
  tokens: { inputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; outputTokens: number },
  atMs = Date.now(),
): { costUsd: number; totalInputTokens: number } {
  const t = apart(familyOf(model), tokens);
  return { costUsd: roundUsd(valueUsd(model, t, { atMs }) ?? 0), totalInputTokens: t.input + t.cacheRead + t.cacheWrite };
}

/** A run on an added endpoint's model at the price it publishes (fleetd cloud reads it too); its `inputTokens` leave out cached ones, as Claude's. */
export function endpointCostUsd(price: AiConnectionPrice | undefined, t: Parameters<typeof estimateReviewCostUsd>[1]): { costUsd: number; totalInputTokens: number } {
  const totalInputTokens = t.inputTokens + t.cacheReadTokens + t.cacheWriteTokens;
  if (price === undefined) return { costUsd: 0, totalInputTokens };
  const cached = t.cacheReadTokens * (price.cacheRead ?? price.input) + t.cacheWriteTokens * (price.cacheWrite ?? price.input);
  return { costUsd: roundUsd((t.inputTokens * price.input + cached + t.outputTokens * price.output) / 1_000_000), totalInputTokens };
}

/** How a review lane names a model whose endpoint is gone. */
export const unknownEndpointModel = (model: string): EndpointModel => ({ company: companyOf(model), companyName: "A removed endpoint", modelName: shortName(model) });

/** Aggregates review run spans per `(company, model)` lane for Settings › Workspace › Usage › Review. */
export function reviewUsage(rows: readonly ReviewSpanRow[], endpointModel?: EndpointModelOf, atMs = Date.now()): WorkspaceUsageReview | undefined {
  if (rows.length === 0) return undefined;
  type Acc = {
    company: string;
    companyName: string;
    model: string;
    modelName: string;
    runs: number;
    agentMs: number;
    inputTokens: number;
    outputTokens: number;
    costUsd: number;
    estimated: boolean;
    noPrice: boolean;
  };
  const byLane = new Map<string, Acc>();
  for (const r of rows) {
    let extra: SpanExtra = {};
    if (r.extra) {
      try {
        extra = (JSON.parse(r.extra) as SpanExtra | null) ?? {};
      } catch {
        extra = {};
      }
    }
    const profileModel = profileModelOf(r.model, r.profile);
    const model = modelOf(typeof extra.model === "string" ? extra.model : undefined, profileModel) || "unknown";
    const added = isConnectionModel(model) ? (endpointModel?.(model) ?? unknownEndpointModel(model)) : undefined;
    const family = familyOf(model);
    const { company, companyName, modelName } = added ?? (model === "unknown" ? { company: family, companyName: "Unknown", modelName: "Unknown model" } : { company: family, companyName: COMPANY_DISPLAY[family], modelName: shortName(model) });
    const key = `${company}\u0000${model}`;
    let acc = byLane.get(key);
    if (!acc) {
      acc = { company, companyName, model, modelName, runs: 0, agentMs: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, estimated: false, noPrice: false };
      byLane.set(key, acc);
    }
    // Counted and valued as in the token sums, so both say the same of it.
    const startMs = r.startMs ?? atMs;
    const [run] = runRows({ startMs, endMs: startMs + r.ms, m: null, p: null, kind: "review", who: [], profileModel, speed: r.speed ?? null, extra });
    const input = run!.input + run!.cacheRead + run!.cacheWrite;
    const micro = microOf(run!);
    acc.runs += 1;
    acc.agentMs += run!.ms;
    acc.inputTokens += input;
    acc.outputTokens += run!.output;
    acc.costUsd += (micro ?? 0) / 1e6;
    // An endpoint's run that told of tokens, if only of none, used the model: without a cost, that isn't known.
    if (micro === undefined && (input + run!.output > 0 || (added !== undefined && extra.inputTokens !== undefined))) acc.noPrice = true;
    if (run!.reported === 0 && micro) acc.estimated = true;
  }
  const lanes: WorkspaceUsageReviewLane[] = [...byLane.values()]
    .map((a) => ({
      agentMs: a.agentMs,
      company: a.company,
      companyName: a.companyName,
      costUsd: roundUsd(a.costUsd),
      ...(a.estimated ? { estimated: true } : {}),
      inputTokens: a.inputTokens,
      model: a.model,
      modelName: a.modelName,
      ...(a.noPrice ? { noPrice: true as const } : {}),
      outputTokens: a.outputTokens,
      runs: a.runs,
    }))
    .sort((a, b) => b.costUsd - a.costUsd || b.runs - a.runs || a.modelName.localeCompare(b.modelName));
  if (lanes.length === 0) return undefined;
  const totalEstimated = lanes.some((l) => l.estimated === true);
  return {
    agentMs: lanes.reduce((s, l) => s + l.agentMs, 0),
    costUsd: roundUsd(lanes.reduce((s, l) => s + l.costUsd, 0)),
    ...(totalEstimated ? { estimated: true } : {}),
    lanes,
    runs: lanes.reduce((s, l) => s + l.runs, 0),
  };
}

/** The moves to the workspace's key as Usage lists them, each with its person (a removed one's id as their name). */
function keyFallbackLines(rows: NonNullable<Rows["keyFallbacks"]>, people: Person[]): WorkspaceUsageKeyFallback[] {
  return rows.flatMap((r) => {
    let data: Partial<KeyFallbackData>;
    try {
      data = (JSON.parse(r.data) as typeof data | null) ?? {};
    } catch {
      return [];
    }
    if (typeof data.personId !== "string" || typeof data.provider !== "string" || typeof data.text !== "string") return [];
    const personId = data.personId;
    const person = people.find((p) => p.personId === personId);
    return [
      {
        at: isoMs(r.at),
        person: { personId, name: person?.name ?? personId },
        ...(r.m !== null && r.p !== null ? { projectRef: { machineId: r.m, projectId: r.p } } : {}),
        provider: data.provider,
        text: data.text,
        ...(data.why === "signed_out" ? { why: data.why } : {}),
      },
    ];
  });
}
