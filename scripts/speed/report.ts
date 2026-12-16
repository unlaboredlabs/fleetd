import { SQL } from "bun";
import { kindCode } from "../../fleetd/src/hub/time/kinds.ts";
import { unionMs } from "../../fleetd/src/hub/time/stats.ts";
import { estimateReviewCostUsd } from "../../fleetd/src/hub/workspace_usage/read.ts";
import { landingAudit, type Landing } from "./activity.ts";

type Grade = {
  correctSha: string | null;
  passMs: number | null;
  hidden: boolean | null;
  full: boolean | null;
  missed: number | null;
  reverts: number | null;
  lost: number | null;
};
type Attempt = {
  order: string; endMs: number; capMs: number; requestMs?: number; grade?: Grade;
  gradeQueues?: [number, number][];
};
type Merge = Landing & { lines: number | null };
type Interval = { start: number; end: number | null };
type Run = Interval & {
  writer: boolean;
  model: string | null;
  profileModel?: string | null;
  input: number | null;
  write: number | null;
  read: number | null;
  output: number | null;
};
type Facts = { request: number; merges: Merge[]; runs: Run[]; rounds: number; rebases: Interval[]; missingThreads: number };

const count = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const minute = 60_000;

function usage(runs: Run[], endMs: number) {
  let missing = 0, inferredModels = 0;
  const total = { fresh: 0, write: 0, read: 0, output: 0, tokens: 0, usd: 0 };
  for (const { model: recorded, profileModel, input, write, read, output, end } of runs) {
    const model = recorded || profileModel;
    if (end === null || end > endMs || !model || !count(input) || !count(write) || !count(read) || !count(output)) {
      missing++;
      continue;
    }
    if (!recorded) inferredModels++;
    const { costUsd, totalInputTokens } = estimateReviewCostUsd(model, {
      inputTokens: input, cacheReadTokens: read, cacheWriteTokens: write, outputTokens: output,
    });
    total.fresh += totalInputTokens - read - write;
    total.write += write;
    total.read += read;
    total.output += output;
    total.tokens += totalInputTokens + output;
    total.usd += costUsd;
  }
  return { runs: runs.length, missing, inferredModels, ...total };
}

export function score(attempt: Attempt, facts: Facts) {
  const { endMs, capMs, grade, gradeQueues = [] } = attempt;
  const { request, merges, runs, rounds, rebases, missingThreads } = facts;
  if (!count(request) || !count(endMs) || endMs < request || !count(capMs) || !capMs) throw Error("Invalid window");
  for (const [start, end] of gradeQueues) {
    if (!count(start) || !count(end) || end < start) throw Error("Invalid grading queue");
  }
  const excluded = (at: number) => unionMs(gradeQueues.filter(([start, end]) => start < at && end > request)
    .map(([start, end]) => [Math.max(start, request), Math.min(end, at)]));
  const elapsedMs = (at: number) => at - request - excluded(at);
  const correct = grade?.correctSha ? merges.find(merge => merge.sha === grade.correctSha) : undefined;
  if (grade) {
    if (![grade.hidden, grade.full].every(value => value === null || typeof value === "boolean") ||
        ![grade.missed, grade.reverts, grade.lost].every(value => value === null || count(value)) ||
        (grade.correctSha !== null && !correct) ||
        (grade.passMs !== null && (!count(grade.passMs) || grade.passMs < request || grade.passMs > endMs)) ||
        (correct && (grade.passMs === null || grade.hidden === false || grade.full === false))) throw Error("Invalid grade");
  }
  const pass = grade?.passMs;
  const last = merges.at(-1)?.at;
  const success = grade ? !!correct && pass != null && elapsedMs(Math.max(pass, last!)) <= capMs : null;
  const elapsed = (at?: number) => at === undefined ? null : elapsedMs(at) / minute;
  const capped = (at?: number | null) => success === null ? null : (success ? elapsedMs(at!) : capMs) / minute;
  const until = (run: Run) => Math.min(run.end ?? endMs, endMs);
  const events = runs.flatMap(run => [[run.start, 1], [until(run), -1]] as [number, number][]);
  let active = 0, peak = 0;
  for (const [, delta] of events.sort(([at, delta], [other, change]) => at - other || delta - change)) {
    active += delta;
    peak = Math.max(peak, active);
  }
  return {
    success, observedFirst: elapsed(merges[0]?.at), observedLast: elapsed(last), gradeQueueMinutes: excluded(endMs) / minute,
    first: capped(correct?.at), last: capped(last), pass: capped(pass),
    lines: merges.some(merge => merge.lines === null) ? null : merges.reduce((sum, merge) => sum + merge.lines!, 0),
    rounds, sendBacks: rebases.length, rebaseMinutes: unionMs(rebases.map(span => [span.start, span.end ?? endMs])) / minute,
    workerMinutes: runs.reduce((sum, run) => sum + until(run) - run.start, 0) / minute, peak,
    workers: usage(runs, endMs), writers: usage(runs.filter(run => run.writer), endMs), missingThreads,
    hidden: grade?.hidden ?? null, full: grade?.full ?? null, missed: grade?.missed ?? null,
    reverts: grade?.reverts ?? null, lost: grade?.lost ?? null,
  };
}

function quantiles(values: number[]) {
  if (!values.length) return null;
  values.sort((left, right) => left - right);
  const at = (fraction: number) => {
    const position = (values.length - 1) * fraction;
    const low = values[Math.floor(position)]!;
    return low + (values[Math.ceil(position)]! - low) * (position % 1);
  };
  return { p50: at(0.5), p90: at(0.9) };
}

export function summarize(rows: ReturnType<typeof score>[]) {
  const successes = rows.filter(row => row.success);
  const graded = rows.every(row => row.success !== null);
  const complete = rows.every(row => row.workers.runs && !row.workers.missing && !row.missingThreads);
  const clocks = (selected: typeof rows) => ({
    first: quantiles(selected.map(row => row.first!)), last: quantiles(selected.map(row => row.last!)),
    pass: quantiles(selected.map(row => row.pass!)),
  });
  const fields = ["fresh", "write", "read", "output", "tokens", "usd"] as const;
  return {
    attempts: rows.length, successes: graded ? successes.length : null,
    observedFirst: quantiles(rows.flatMap(row => row.observedFirst ?? [])),
    observedLast: quantiles(rows.flatMap(row => row.observedLast ?? [])),
    capped: graded ? clocks(rows) : null, successful: graded ? clocks(successes) : null,
    perSuccess: graded && complete && successes.length ? Object.fromEntries(fields.map(field =>
      [field, rows.reduce((sum, row) => sum + row.workers[field], 0) / successes.length])) : null,
    rows,
  };
}

async function read(tx: SQL, team: string, attempt: Attempt, audit: boolean): Promise<Facts> {
  const { order, endMs } = attempt;
  if (!/^W[1-9]\d*$/.test(order)) throw Error("Invalid order");
  const [stamp] = await tx`SELECT requested_ms::float8 AS request FROM workstreams
    WHERE team_id = ${team} AND n = ${order.slice(1)}`;
  if (!stamp) throw Error("Unknown order");
  const request = attempt.requestMs ?? stamp.request;
  const merges = await tx`SELECT merged_ms::float8 AS at, merged_sha AS sha, repo, pr_number::int AS pr, (additions + deletions)::float8 AS lines
    FROM metric_merges WHERE team_id = ${team} AND workstream_id = ${order} AND (route = 'train' OR (${!audit} AND route = 'fleetd_by_hand'))
    AND merged_ms BETWEEN ${request} AND ${endMs} ORDER BY merged_ms, pr_number`;
  const [reviews] = await tx`SELECT count(DISTINCT (v.pr_key, v.sha))::int AS rounds
    FROM review_verdicts v JOIN tasks t ON t.team_id = v.team_id AND v.task_id = 'T' || t.n
    WHERE t.team_id = ${team} AND t.workstream_id = ${order} AND v.pr_key IS NOT NULL AND v.at_ms BETWEEN ${request} AND ${endMs}`;
  const rebases = await tx`SELECT greatest(start_ms, ${request})::float8 AS start, least(end_ms, ${endMs})::float8 AS end
    FROM time_spans WHERE team_id = ${team} AND workstream_id = ${order} AND kind = ${kindCode("change.blocked")}
    AND start_ms < ${endMs} AND (end_ms IS NULL OR end_ms > ${request}) AND extra::jsonb->>'reason' = 'needs_rebase'`;
  const spans = await tx`WITH threads AS (
      SELECT DISTINCT ref->>'machineId' AS machine, ref->>'threadId' AS thread, data->>'kind' = 'write' AS writer
      FROM tasks CROSS JOIN LATERAL jsonb_array_elements(coalesce(data->'previousThreads', '[]') || jsonb_build_array(data->'threadRef')) ref
      WHERE team_id = ${team} AND workstream_id = ${order} AND ref->>'threadId' IS NOT NULL
        AND (data->>'createdAt')::timestamptz <= to_timestamp(${endMs} / 1000.0)
    ) SELECT writer, start_ms::float8 AS start, end_ms::float8 AS end, extra::jsonb->>'model' AS model, p.model AS "profileModel",
      (extra::jsonb->>'inputTokens')::float8 AS input, (extra::jsonb->>'cacheWriteTokens')::float8 AS write,
      (extra::jsonb->>'cacheReadTokens')::float8 AS read, (extra::jsonb->>'runOutputTokens')::float8 AS output
    FROM threads LEFT JOIN time_spans s ON s.team_id = ${team} AND machine_id = machine AND thread_id = thread
      AND kind = ${kindCode("run")} AND start_ms BETWEEN ${request} AND ${endMs}
    LEFT JOIN profiles p ON p.team_id = s.team_id AND p.name = s.profile
    WHERE s.start_ms IS NOT NULL OR coalesce((
      SELECT min(seen.start_ms) FROM time_spans seen
      WHERE seen.team_id = ${team} AND seen.machine_id = machine AND seen.thread_id = thread
    ), 0) <= ${endMs}`;
  const runs = spans.filter((span: Run) => span.start !== null);
  return { request, merges, rounds: reviews.rounds, rebases, runs, missingThreads: spans.length - runs.length };
}

if (import.meta.main) {
  try {
    const { team, attempts }: { team: string; attempts: Attempt[] } = await Bun.stdin.json();
    if (!attempts.length || new Set(attempts.map(row => row.order)).size !== attempts.length) throw Error("Invalid set");
    const url = new URL(Bun.env.PLANETSCALE_ADMIN_URL!);
    url.searchParams.delete("sslrootcert");
    url.searchParams.set("sslmode", "require");
    const db = new SQL(url.href);
    try {
      const audit = Bun.argv.includes("--activity") || attempts.some(attempt => attempt.grade !== undefined);
      const facts = await db.begin("read only", async tx => {
        await tx`SET LOCAL statement_timeout = '15s'`;
        const orders = [];
        for (const attempt of attempts) orders.push(await read(tx, team, attempt, audit));
        return orders;
      });
      const rows = facts.map((order, index) => score(attempts[index]!, order));
      if (audit) {
        const check = landingAudit();
        for (const [index, order] of facts.entries()) {
          const landings = [];
          for (const merge of order.merges) landings.push(await check(merge));
          Object.assign(rows[index]!, { landings });
        }
      }
      console.log(JSON.stringify(summarize(rows)));
    } finally {
      await db.close();
    }
  } catch {
    console.error("Unable to score. Check the private manifest, clock bounds, grades and read connection.");
    process.exitCode = 1;
  }
}
