// The workspace's timings, as the hub keeps them (fleetd's hub/timings and shared/timing.ts). Each call an
// app makes over its socket is timed under its request id (`timedCall`), and its steps say where it waited: for a
// connection and in each statement (src/db.ts), on a machine's node (src/link/links.ts), on GitHub
// (src/github/client.ts). One that took SLOW_MS or more is logged with what it waited on (`slow call {…}`) and kept in
// the team's `timings` rows, which every instance reads; a faster one is only counted, in this instance's memory, and
// the counts are written to `timing_counts` once a minute (the status area's beat). The sections the apps time from
// open until their data showed come in with timings_report and are kept the same way. timings_get reads them: the
// workspace's owners and admins in Settings › Workspace › Usage, its agents over MCP. Names and times only: a tool's,
// a section's, a step's; never an input, an answer or a secret.
import type { SlowTiming, TimingCall, TimingCount, TimingsGetInput, TimingsGetOutput, TimingsReportInput, TimingsReportOutput, TimingWhat } from "fleetd/contracts";
import { isoMs } from "fleetd/hub/store/time";
import { ToolError } from "fleetd/shared/errors";
import { inTrace, newRid, SLOW_MS, Trace, waitsLine } from "fleetd/shared/timing";
import { TOOL_LIST } from "fleetd/tools";
import { allowsEverywhere, type Call, isHuman, perInstance, type Service, together, type Tx } from "../area.ts";
import { apart } from "../db.ts";

/** A team's slow ones kept, the newest. */
export const KEPT = 200;
/** A team's slow ones one instance keeps and logs a minute; past it they are only counted. */
export const KEPT_PER_MINUTE = 30;
/** A team's names one instance counts between two writes; past it a new name isn't counted. */
const NAMES = 300;
/** Teams one instance counts between two writes. */
const TEAMS = 5_000;
/** How often the counts are written. */
export const WRITE_MS = 60_000;
/** A name not timed for this long is counted again from nothing; a slow one this old is no longer read. */
const WEEK_MS = 7 * 24 * 60 * 60_000;
/** Names timings_get counts at most, as the hub's. */
const COUNTS = 50;
/** A request id as the hub takes it (its app_ws): one that isn't is replaced. */
const RID = /^[A-Za-z0-9_-]{1,40}$/;

const TOOLS = new Set<string>(TOOL_LIST.map((tool) => tool.name));

type Counted = { what: TimingWhat; name: string; timed: number; slow: number; worstMs: number };
type Team = { counts: Map<string, Counted>; minute: number; kept: number };

/** What this instance timed since it last wrote the counts, and how many of each team's slow ones it kept this minute. */
class Ledger {
  readonly teams = new Map<string, Team>();
  written = 0;

  /** Counts `t` for `team`; whether to keep and log it: slow, with the team's minute not full. */
  add(team: string, t: SlowTiming, now: number): boolean {
    let at = this.teams.get(team);
    if (!at) {
      if (this.teams.size >= TEAMS) return false;
      at = { counts: new Map(), minute: now, kept: 0 };
      this.teams.set(team, at);
    }
    const key = `${t.what}\0${t.name}`;
    let c = at.counts.get(key);
    if (!c && at.counts.size < NAMES) {
      c = { what: t.what, name: t.name, timed: 0, slow: 0, worstMs: 0 };
      at.counts.set(key, c);
    }
    const slow = t.ms >= SLOW_MS;
    if (c) {
      c.timed += 1;
      if (slow) c.slow += 1;
      c.worstMs = Math.max(c.worstMs, t.ms);
    }
    if (!slow) return false;
    if (now - at.minute >= 60_000) {
      at.minute = now;
      at.kept = 0;
    }
    if (at.kept >= KEPT_PER_MINUTE) return false;
    at.kept += 1;
    return true;
  }

  /** Each team's counts to write, taken; a team with none whose minute is over is forgotten. */
  take(now: number): [string, Counted[]][] {
    const out: [string, Counted[]][] = [];
    for (const [team, at] of this.teams) {
      if (at.counts.size > 0) out.push([team, [...at.counts.values()]]);
      else if (now - at.minute >= 60_000) this.teams.delete(team);
      at.counts = new Map();
    }
    return out;
  }
}

const ledger = perInstance(() => new Ledger());

const said = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Writes one slow one to the team's rows, in a transaction of its own, none of the caller's; the oldest past KEPT go.
 * One that can't be written is only warned about.
 */
function keep(service: Service, team: string, t: SlowTiming): Promise<void> {
  const detail = { ...(t.waits ? { waits: t.waits } : {}), ...(t.steps ? { steps: t.steps } : {}), ...(t.calls ? { calls: t.calls } : {}) };
  return apart(() =>
    service.db.transaction(team, async (tx) => {
      await tx`insert into timings (at_ms, what, name, ms, rid, detail) values (${Date.parse(t.at)}, ${t.what}, ${t.name}, ${t.ms}, ${t.rid ?? null}, ${detail}::jsonb)`;
      await tx`delete from timings where n < (select n from timings order by n desc offset ${KEPT - 1} limit 1)`;
    }),
  ).catch((error: unknown) => console.warn(`timings: a slow ${t.what} of team ${team} wasn't kept: ${said(error)}`));
}

/** The request id an app sent with its call, or a new one when it sent none the hub would take. */
export const ridOf = (sent: unknown): string => (typeof sent === "string" && RID.test(sent) ? sent : newRid());

/**
 * A call's timing as kept: a fast one only its time, a slow one with what it waited on. `queuedMs` is how long it waited
 * for its turn before it ran (its socket's other calls, src/app/channel.ts): part of its time, and of its own work's
 * share (`other`: the workspace's own work, and its turn to do it).
 */
function callTiming(trace: Trace, end: number, queuedMs: number, at: SlowTiming["at"]): SlowTiming {
  // Slow or not by the whole milliseconds kept, as the hub's: 299.6 ms is kept as 300, with its breakdown.
  const ms = Math.round(end - trace.start + queuedMs);
  if (ms < SLOW_MS) return { what: "call", name: trace.name, at, ms, rid: trace.rid };
  const ran = trace.breakdown(end);
  return { what: "call", name: trace.name, at, rid: trace.rid, ms, waits: { ...ran.waits, other: ran.waits.other + ms - ran.ms }, steps: ran.steps };
}

/**
 * Runs one app call of `team` timed under `rid`, from when it came (`queuedMs` before it ran). A slow one is logged
 * with what it waited on and kept; a fast one only counted. Its timing never changes what the call answers: a timing
 * that fails is only warned about.
 */
export async function timedCall<T>(service: Service, team: string, rid: string, tool: string, fn: () => Promise<T>, queuedMs = 0): Promise<T> {
  const trace = new Trace(rid, tool);
  try {
    return await inTrace(trace, fn);
  } finally {
    try {
      const end = trace.now();
      const now = service.clock.now();
      const t = callTiming(trace, end, queuedMs, isoMs(now));
      if (ledger(service).add(team, t, now)) {
        const queued = queuedMs >= 1 ? { queuedMs: Math.round(queuedMs) } : {};
        console.info(`slow call ${JSON.stringify({ team, rid, tool, ms: t.ms, waits: waitsLine(t.waits ?? { other: t.ms }, t.steps), ...queued })}`);
        // Past the answer: the app never waits for it.
        void keep(service, team, t);
      }
    } catch (error) {
      console.warn(`timings: ${tool}'s call ${rid} wasn't timed: ${said(error)}`);
    }
  }
}

/** timings_report: the sections an app timed, each counted, the slow ones logged and kept. */
export async function timingsReport({ service, team, clock }: Omit<Call, "tx">, input: TimingsReportInput): Promise<TimingsReportOutput> {
  const now = clock.now();
  const at = isoMs(now);
  const kept: Promise<void>[] = [];
  for (const s of input.sections) {
    // Only the workspace's own tools' names: what an app says it waited on is never free text.
    const calls: TimingCall[] = (s.calls ?? []).filter((c) => TOOLS.has(c.tool)).sort((a, b) => b.ms - a.ms);
    const t: SlowTiming = { what: "section", name: s.name, at, ms: s.ms, ...(calls.length > 0 ? { calls } : {}) };
    if (!ledger(service).add(team, t, now)) continue;
    const waited = calls.map((c) => `${c.tool} ${c.ms} ms${c.rid === undefined ? "" : ` (${c.rid})`}`).join(", ");
    console.info(`slow section ${JSON.stringify({ team, section: s.name, ms: s.ms, waited })}`);
    kept.push(keep(service, team, t));
  }
  // A report waits for its rows: no person waits on it, and what it kept is read once it answers.
  await Promise.all(kept);
  return { kept: kept.length };
}

/** timings_get: the team's slowest kept, the slowest first, and its counts, the name with the most slow ones first. */
export async function timingsGet({ tx, caller, clock }: Call, input: TimingsGetInput): Promise<TimingsGetOutput> {
  // A person reads them as Usage is read, an owner or admin of the workspace; an agent with its key, to debug from them.
  if (isHuman(caller) && (caller.person === undefined || !allowsEverywhere(caller, "admin"))) {
    throw new ToolError("forbidden", "The slowest sections and calls are for the workspace's owners and admins.", "Ask an owner or admin of the workspace: they are on Settings › Usage.");
  }
  return readTimings(tx, clock.now(), input);
}

/** The team's slowest kept and its counts, in the team's transaction `tx`: timings_get's answer, and that of whoever else reads them for the team. */
export async function readTimings(tx: Tx, now: number, input: TimingsGetInput): Promise<TimingsGetOutput> {
  const since = now - WEEK_MS;
  const what = input.what ?? null;
  const [rows, counted] = await together(
    tx<{ at_ms: string; what: TimingWhat; name: string; ms: number; rid: string | null; detail: Pick<SlowTiming, "waits" | "steps" | "calls"> }[]>`
      select at_ms, what, name, ms, rid, detail from timings
      where at_ms >= ${since} and (${what}::text is null or what = ${what})
      order by ms desc limit ${input.limit ?? 20}`,
    tx<{ what: TimingWhat; name: string; since_ms: string; timed: string; slow: string; worst_ms: number }[]>`
      select what, name, since_ms, timed, slow, worst_ms from timing_counts
      where seen_ms >= ${since} and (${what}::text is null or what = ${what})
      order by slow desc, worst_ms desc limit ${COUNTS}`,
  );
  const slowest: SlowTiming[] = rows.map((r) => ({ what: r.what, name: r.name, at: isoMs(Number(r.at_ms)), ms: r.ms, ...(r.rid === null ? {} : { rid: r.rid }), ...r.detail }));
  const counts: TimingCount[] = counted.map((c) => ({ what: c.what, name: c.name, count: Number(c.timed), slow: Number(c.slow), worstMs: c.worst_ms }));
  const from = Math.min(now, ...counted.map((c) => Number(c.since_ms)), ...rows.map((r) => Number(r.at_ms)));
  const sinceIso = isoMs(from);
  return {
    budgetMs: SLOW_MS,
    since: sinceIso,
    counts,
    slowest,
    ...(slowest.length === 0 ? { next: `Nothing took ${SLOW_MS} ms or more since ${sinceIso}.` } : {}),
  };
}

/**
 * Writes what this instance counted since it last did, once WRITE_MS has passed (the status area's beat; `force` as
 * it drains): one transaction a team, adding to its counts. A name not timed for a week starts again from these.
 */
export async function writeCounts(service: Service, force = false): Promise<void> {
  const l = ledger(service);
  const now = service.clock.now();
  if (!force && now - l.written < WRITE_MS) return;
  l.written = now;
  const old = now - WEEK_MS;
  for (const [team, counts] of l.take(now)) {
    try {
      await apart(() =>
        service.db.transaction(team, (tx) =>
          together(
            ...counts.map(
              (c) => tx`
                insert into timing_counts (what, name, since_ms, seen_ms, timed, slow, worst_ms)
                values (${c.what}, ${c.name}, ${now}, ${now}, ${c.timed}, ${c.slow}, ${c.worstMs})
                on conflict (team_id, what, name) do update set
                  since_ms = case when timing_counts.seen_ms < ${old} then excluded.since_ms else timing_counts.since_ms end,
                  timed = case when timing_counts.seen_ms < ${old} then excluded.timed else timing_counts.timed + excluded.timed end,
                  slow = case when timing_counts.seen_ms < ${old} then excluded.slow else timing_counts.slow + excluded.slow end,
                  worst_ms = case when timing_counts.seen_ms < ${old} then excluded.worst_ms else greatest(timing_counts.worst_ms, excluded.worst_ms) end,
                  seen_ms = excluded.seen_ms`,
            ),
          ),
        ),
      );
    } catch (error) {
      console.warn(`timings: team ${team}'s counts weren't written: ${said(error)}`);
    }
  }
}
