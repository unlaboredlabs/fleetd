// The train's figures' table, `metric_pipeline` (the hub's hub/metrics/pipeline_store.ts): each landed change the train
// merged, folded once with the package's rules (fleetd/hub/metrics/pipeline) from its state spans, the check runs the
// train read for it (../../train/spans.ts) and its PR's review verdicts. The fold runs over every train merge without a
// row, so its first pass is the backfill of what the spans still hold and each pass after it takes the new merges; a
// merge whose spans are gone gets a row that says so, and is never read again.
//
// What differs from the hub:
// - The fold runs in the metrics upkeep (./upkeep.ts), under the metrics writer lock, each minute.
// - The state spans are folded from the event log by the time projector (../time/project.ts), which may be behind the
//   metrics one: a merge is folded once the time projector has passed the merge's time.
// - A change's spans are read by its order (`time_spans_pipeline_held`), not by a key prefix's range.
// - The pass after the first reads the merges from a day before the newest row on, not every merge since the oldest.
// - A rollback's release knows no split review time (../time/project.ts): it leaves such a span open and saves a merge's
//   review without it. Once back, the fold closes those spans first, then folds again each merge past its own cursor
//   that has a row already, as only that release can have saved it.
import { prUrl, repoOfKey } from "fleetd/shared/git_host";
import { DAY_MS } from "fleetd/hub/metrics/rows";
import { type CheckSpan, type CiRun, fold, type Member, type PipelineRow, SETTLE_MS, type StageSpan } from "fleetd/hub/metrics/pipeline";
import { kindCode, kindOf, statusOf } from "fleetd/hub/time/kinds";
import type { Tx } from "../../area.ts";
import { prKey } from "fleetd/hub/reviews/verdict_input";
import { verdictsOf } from "../time/others.ts";
import { closeLeft, CURSOR as TIME_CURSOR, PIPELINE_KINDS } from "../time/project.ts";
import { cursor, setCursor } from "../time/store.ts";

/** Merges folded per batch. */
export const FOLD_BATCH = 50;
/** In `time_cursors`: up to which merge's time this release has folded. */
const FOLDED = "metrics:folded";

const STAGE_KINDS = new Set(["change.review", "change.reviewing", "change.fixing", "change.queue", "change.rebase", "change.ci", "change.merge", "change.blocked"]);

type Pending = { change_id: string; repo: string; pr_number: string | null; merged_ms: string; merged_sha: string | null; workstream_id: string | null };

/** Up to where the time projector has folded the log: the time of the event at its cursor. */
async function projectedMs(tx: Tx): Promise<number> {
  const seq = (await cursor(tx, TIME_CURSOR)) ?? 0;
  if (seq === 0) return 0;
  const [row] = await tx<{ created_ms: string }[]>`select created_ms from events where seq = ${seq}`;
  // Its event gone with the log's retention: nothing came since, so every merge is behind it.
  return row ? Number(row.created_ms) : Number.MAX_SAFE_INTEGER;
}

/** When the team's earliest split review or held span began: no merge before it can have been saved missing those spans. */
async function firstSplit(tx: Tx): Promise<number | undefined> {
  const [first] = await tx<{ ms: string | null }[]>`
    select min(start_ms) as ms from time_spans where src = 'h' and kind in (${kindCode("change.reviewing")}, ${kindCode("change.fixing")}, ${kindCode("change.held")})`;
  return first?.ms == null ? undefined : Number(first.ms);
}

/** Folds up to FOLD_BATCH train merges settled before `nowMs` that this release hasn't yet; true when there may be more. */
export async function foldSome(tx: Tx, nowMs: number): Promise<boolean> {
  const before = Math.min(nowMs - SETTLE_MS, await projectedMs(tx) + 1);
  // After `before` is taken: what an instance of the release before projects from here on is past it.
  await closeLeft(tx);
  const [newest] = await tx<{ ms: string | null }[]>`select max(merged_ms) as ms from metric_pipeline`;
  const day = newest?.ms === null || newest?.ms === undefined ? Number.MIN_SAFE_INTEGER : Number(newest.ms) - DAY_MS;
  let folded = (await cursor(tx, FOLDED)) ?? (await firstSplit(tx));
  if (folded === undefined) await setCursor(tx, FOLDED, (folded = before));
  const from = Math.min(day, folded);
  const pending = await tx<Pending[]>`
    select m.change_id, m.repo, m.pr_number, m.merged_ms, m.merged_sha, m.workstream_id from metric_merges m
    where m.merged_ms >= ${from} and m.merged_ms < ${before} and m.route = 'train' and m.change_id is not null
      and (m.merged_ms >= ${folded} or not exists (select 1 from metric_pipeline p where p.change_id = m.change_id))
    order by m.merged_ms limit ${FOLD_BATCH}`;
  const done = new Set<string>();
  for (const m of pending) {
    if (done.has(m.change_id)) continue;
    // The changes that landed in the same commit fold together: a batch's CI ran once for all of them.
    const ms = Number(m.merged_ms);
    const group =
      m.merged_sha === null
        ? [m]
        : await tx<Pending[]>`
            select change_id, repo, pr_number, merged_ms, merged_sha, workstream_id from metric_merges
            where merged_ms >= ${ms - DAY_MS} and merged_ms < ${ms + DAY_MS} and repo = ${m.repo} and merged_sha = ${m.merged_sha}
              and route = 'train' and change_id is not null`;
    const members: Member[] = [];
    for (const g of group) members.push(await member(tx, g));
    for (const row of fold(members)) {
      if (!done.has(row.changeId)) await write(tx, row);
      done.add(row.changeId);
    }
  }
  const more = pending.length === FOLD_BATCH;
  const upTo = more ? Number(pending[pending.length - 1]!.merged_ms) : before;
  if (upTo > folded) await setCursor(tx, FOLDED, upTo);
  return more;
}

type SpanSql = { src_key: string; kind: string; start_ms: string; end_ms: string | null; status: string; extra: string | null };

const extraOf = (s: SpanSql): Record<string, unknown> => {
  try {
    const v = JSON.parse(s.extra ?? "{}") as unknown;
    return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

async function member(tx: Tx, m: Pending): Promise<Member> {
  const all =
    m.workstream_id === null
      ? []
      : ((await tx.unsafe(
          `select src_key, kind, start_ms, end_ms, status, extra from time_spans
           where workstream_id = $1 and src = 'h' and ${PIPELINE_KINDS} and (starts_with(src_key, $2) or starts_with(src_key, $3))`,
          [m.workstream_id, `change/${m.change_id}/`, `check/${m.change_id}/`],
        )) as SpanSql[]);
  const stages: StageSpan[] = all.flatMap((s) => {
    const kind = kindOf(Number(s.kind)) ?? "";
    if (!s.src_key.startsWith("change/") || !STAGE_KINDS.has(kind)) return [];
    const reason = extraOf(s).reason;
    return [{ kind, startMs: Number(s.start_ms), ...(s.end_ms === null ? {} : { endMs: Number(s.end_ms) }), ...(typeof reason === "string" ? { reason } : {}) }];
  });
  const checks: CheckSpan[] = all.flatMap((s) => {
    if (!s.src_key.startsWith("check/") || kindOf(Number(s.kind)) !== "ci.check") return [];
    // `check/<change>/<sha>/<name>`, the name its own `/`s and all.
    const [, , sha, ...rest] = s.src_key.split("/");
    const extra = extraOf(s);
    const name = typeof extra.check === "string" ? extra.check : rest.join("/");
    if (sha === undefined || name === "") return [];
    const url = typeof extra.url === "string" ? extra.url : "";
    const start = Number(s.start_ms);
    return [
      {
        sha,
        name,
        startMs: start,
        endMs: Math.max(s.end_ms === null ? start : Number(s.end_ms), start),
        failed: statusOf(Number(s.status)) === "failed",
        reran: extra.reran === true,
        actions: url.includes("/actions/runs/"),
      },
    ];
  });
  const pr = m.pr_number === null ? undefined : Number(m.pr_number);
  const repo = repoOfKey(m.repo);
  return {
    changeId: m.change_id,
    repo: m.repo,
    ...(pr === undefined ? {} : { prNumber: pr }),
    mergedMs: Number(m.merged_ms),
    stages,
    checks,
    verdicts: pr === undefined ? [] : await verdictsOf(tx, repo ? prKey(prUrl(repo, pr)) : `${m.repo}/pull/${pr}`),
  };
}

async function write(tx: Tx, r: PipelineRow): Promise<void> {
  await tx`insert into metric_pipeline (change_id, repo, pr_number, merged_ms, known, review_ms, back_ms, queue_ms, ci_ms,
      merge_ms, conflicts, red_ci, reviews, blocking, runs)
    values (${r.changeId}, ${r.repo}, ${r.prNumber ?? null}, ${r.mergedMs}, ${r.known ? 1 : 0}, ${r.stages.review}, ${r.stages.back},
      ${r.stages.queue}, ${r.stages.ci}, ${r.stages.merge}, ${r.sentBack.conflicts}, ${r.sentBack.redCi}, ${r.reviews}, ${r.blocking},
      ${JSON.stringify(r.runs)})
    on conflict (team_id, change_id) do update set
      review_ms = greatest(metric_pipeline.review_ms, excluded.review_ms),
      queue_ms = greatest(metric_pipeline.queue_ms, excluded.queue_ms)
    where metric_pipeline.review_ms < excluded.review_ms or metric_pipeline.queue_ms < excluded.queue_ms`;
}

type PipelineSql = {
  change_id: string;
  repo: string;
  pr_number: string | null;
  merged_ms: string;
  known: string;
  review_ms: string;
  back_ms: string;
  queue_ms: string;
  ci_ms: string;
  merge_ms: string;
  conflicts: string;
  red_ci: string;
  reviews: string;
  blocking: string;
  runs: string;
};

const runsOf = (text: string): CiRun[] => {
  try {
    const v = JSON.parse(text) as unknown;
    return Array.isArray(v) ? (v as CiRun[]) : [];
  } catch {
    return [];
  }
};

/**
 * Every row with `merged_ms` in `[since, until)` (optionally narrowed to `repos`).
 * Only what the asker sees: the merge times are of the bots of whoever looks.
 */
export async function pipelineRows(tx: Tx, sinceMs: number, untilMs: number, repos?: readonly string[]): Promise<PipelineRow[]> {
  if (repos !== undefined && repos.length === 0) return [];
  const rows =
    repos === undefined
      ? await tx<PipelineSql[]>`
          select change_id, repo, pr_number, merged_ms, known, review_ms, back_ms, queue_ms, ci_ms, merge_ms, conflicts, red_ci, reviews,
            blocking, runs from metric_pipeline where merged_ms >= ${sinceMs} and merged_ms < ${untilMs}`
      : await tx<PipelineSql[]>`
          select change_id, repo, pr_number, merged_ms, known, review_ms, back_ms, queue_ms, ci_ms, merge_ms, conflicts, red_ci, reviews,
            blocking, runs from metric_pipeline where merged_ms >= ${sinceMs} and merged_ms < ${untilMs} and repo = any(${tx.array([...repos], "text")})`;
  return rows.map((r) => ({
    changeId: r.change_id,
    repo: r.repo,
    ...(r.pr_number === null ? {} : { prNumber: Number(r.pr_number) }),
    mergedMs: Number(r.merged_ms),
    known: Number(r.known) !== 0,
    stages: { review: Number(r.review_ms), back: Number(r.back_ms), queue: Number(r.queue_ms), ci: Number(r.ci_ms), merge: Number(r.merge_ms) },
    sentBack: { conflicts: Number(r.conflicts), redCi: Number(r.red_ci) },
    reviews: Number(r.reviews),
    blocking: Number(r.blocking),
    runs: runsOf(r.runs),
  }));
}
