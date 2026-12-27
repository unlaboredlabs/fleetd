// The review council's state in Postgres (the hub's hub/reviews/council_store.ts, on `review_councils`,
// `review_rounds` and `review_followups`): a Change's rounds and the extra ones granted, the limit it stopped at
// waiting on `review_choose`, the choice made, follow-ups sent to the lead once, and the latest `PrCouncil` the PR
// views serve. The JSON columns hold the hub's own texts, so a workspace moved here brings its rows as they are.
// Every write is an upsert: running one twice leaves what running it once did.
import { prUrl } from "fleetd/shared/git_host";
import type { PrCouncil, ReviewChoice, TaskId } from "fleetd/contracts";
import { assignMustFixIds, type NeedsYouState, type StoredFinding, type StoredFollowup, type StoredRound } from "fleetd/hub/reviews/council_view";
import type { Tx } from "../area.ts";

/** A `review_choose` choice recorded on a Change. */
export type RecordedChoice = { choice: ReviewChoice; by: string; isPerson: boolean; patchId: string; headSha?: string; atMs: number };

/** One Change's council (`review_councils`). */
export type CouncilRecord = {
  changeId: string;
  extraRounds: number;
  round: number;
  needsYou?: NeedsYouState;
  choice?: RecordedChoice;
  snapshot?: PrCouncil;
  updatedMs: number;
};

type Row = {
  change_id: string;
  extra_rounds: string;
  round: string;
  needs_you: string | null;
  choice: string | null;
  snapshot: string | null;
  updated_ms: string;
};

function parsed<T>(raw: string | null): T | undefined {
  if (raw === null) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

const num = (v: string | null) => (v === null ? undefined : Number(v));

function record(row: Row): CouncilRecord {
  const needsYou = parsed<NeedsYouState>(row.needs_you);
  const choice = parsed<RecordedChoice>(row.choice);
  const snapshot = parsed<PrCouncil>(row.snapshot);
  return {
    changeId: row.change_id,
    extraRounds: Number(row.extra_rounds),
    round: Number(row.round),
    ...(needsYou !== undefined ? { needsYou } : {}),
    ...(choice !== undefined ? { choice } : {}),
    ...(snapshot !== undefined ? { snapshot } : {}),
    updatedMs: Number(row.updated_ms),
  };
}

/** A Change's council; undefined before any is written. */
export async function getCouncil(tx: Tx, changeId: string): Promise<CouncilRecord | undefined> {
  const [row] = await tx<Row[]>`
    select change_id, extra_rounds, round, needs_you, choice, snapshot, updated_ms
    from review_councils where change_id = ${changeId}`;
  return row ? record(row) : undefined;
}

/** Keeps the verdict the PR views serve, leaving the limit it waits on as it is. */
export async function setSnapshot(tx: Tx, changeId: string, council: PrCouncil, nowMs: number): Promise<void> {
  await tx`insert into review_councils (change_id, extra_rounds, round, snapshot, updated_ms)
    values (${changeId}, 0, ${council.round}, ${JSON.stringify(council)}, ${nowMs})
    on conflict (team_id, change_id) do update set
      round = greatest(review_councils.round, excluded.round), snapshot = excluded.snapshot, updated_ms = excluded.updated_ms`;
}

/** Sets, or with undefined clears, the limit the Change waits on a choice at. */
export async function setNeedsYou(tx: Tx, changeId: string, state: NeedsYouState | undefined, nowMs: number): Promise<void> {
  const value = state === undefined ? null : JSON.stringify(state);
  await tx`insert into review_councils (change_id, extra_rounds, round, needs_you, updated_ms) values (${changeId}, 0, 1, ${value}, ${nowMs})
    on conflict (team_id, change_id) do update set needs_you = excluded.needs_you, updated_ms = excluded.updated_ms`;
}

/**
 * A `review_choose` choice: it clears the limit waited on, and One more round grants an extra round. Recording the
 * same choice again (a call run twice) grants none: only a choice made while the Change waited on one counts a round.
 */
export async function recordChoice(tx: Tx, changeId: string, choice: RecordedChoice): Promise<void> {
  const value = JSON.stringify(choice);
  const grant = choice.choice === "round" ? 1 : 0;
  await tx`insert into review_councils (change_id, extra_rounds, round, needs_you, choice, updated_ms)
    values (${changeId}, ${grant}, 1, null, ${value}, ${choice.atMs})
    on conflict (team_id, change_id) do update set
      extra_rounds = review_councils.extra_rounds + case when review_councils.choice is distinct from excluded.choice then ${grant}::bigint else 0 end,
      needs_you = null, choice = excluded.choice, updated_ms = excluded.updated_ms`;
}

/** Moves the round the council is at forward, never back. */
export async function setRound(tx: Tx, changeId: string, round: number, nowMs: number): Promise<void> {
  await tx`insert into review_councils (change_id, extra_rounds, round, updated_ms) values (${changeId}, 0, ${round}, ${nowMs})
    on conflict (team_id, change_id) do update set round = greatest(review_councils.round, excluded.round), updated_ms = excluded.updated_ms`;
}

export function withReservedIds(findings: StoredFinding[], rounds: StoredRound[], retained: StoredFinding[] = []) {
  return assignMustFixIds([...findings, ...retained], rounds).slice(0, findings.length);
}

/** A settled round, numbered on from the last; the same patch and head again rewrites its own round. */
export async function putRound(
  tx: Tx,
  changeId: string,
  patchId: string,
  headSha: string,
  diffSize: number | undefined,
  findings: StoredFinding[],
  nowMs: number,
  fresh = false,
  retained?: StoredFinding[],
): Promise<StoredRound> {
  const rounds = await listRounds(tx, changeId);
  const existing = fresh ? undefined : rounds.findLast((r) => r.patchId === patchId && r.headSha === headSha);
  const round = existing ? existing.round : rounds.length + 1;
  const withIds = withReservedIds(
    findings,
    rounds.filter((r) => r.round <= round),
    retained,
  );
  await tx`insert into review_rounds (change_id, round, patch_id, head_sha, diff_size, findings, at_ms)
    values (${changeId}, ${round}, ${patchId}, ${headSha}, ${diffSize ?? null}, ${JSON.stringify(withIds)}, ${nowMs})
    on conflict (team_id, change_id, round) do update set
      patch_id = excluded.patch_id, head_sha = excluded.head_sha, diff_size = excluded.diff_size, findings = excluded.findings, at_ms = excluded.at_ms`;
  await setRound(tx, changeId, round, nowMs);
  return { round, patchId, headSha, ...(diffSize !== undefined ? { diffSize } : {}), findings: withIds, atMs: nowMs };
}

/** A Change's settled rounds, oldest first. */
export async function listRounds(tx: Tx, changeId: string): Promise<StoredRound[]> {
  const rows = await tx<{ round: string; patch_id: string; head_sha: string; diff_size: string | null; findings: string; at_ms: string }[]>`
    select round, patch_id, head_sha, diff_size, findings, at_ms from review_rounds where change_id = ${changeId} order by round`;
  return rows.map((r) => {
    const diffSize = num(r.diff_size);
    return {
      round: Number(r.round),
      patchId: r.patch_id,
      headSha: r.head_sha,
      ...(diffSize !== undefined ? { diffSize } : {}),
      findings: parsed<StoredFinding[]>(r.findings) ?? [],
      atMs: Number(r.at_ms),
    };
  });
}

/** A follow-up, once per Change and fingerprint: true when it is new, and only then does the lead hear of it. */
export async function recordFollowup(tx: Tx, changeId: string, fingerprint: string, title: string, nowMs: number, taskId?: TaskId): Promise<boolean> {
  const rows = await tx`insert into review_followups (change_id, fingerprint, title, task_id, at_ms)
    values (${changeId}, ${fingerprint}, ${title}, ${taskId ?? null}, ${nowMs}) on conflict do nothing returning 1`;
  return rows.length === 1;
}

/** A Change's follow-ups, oldest first. */
export async function listFollowups(tx: Tx, changeId: string): Promise<StoredFollowup[]> {
  const rows = await tx<{ fingerprint: string; title: string; task_id: string | null }[]>`
    select fingerprint, title, task_id from review_followups where change_id = ${changeId} order by at_ms, fingerprint`;
  return rows.map((r) => ({ fingerprint: r.fingerprint, title: r.title, ...(r.task_id !== null ? { taskId: r.task_id as TaskId } : {}) }));
}

/** The link to fleetd's review comment on the PR, once one is posted: the PR's own where its host names comments by text. */
export async function reviewCommentUrl(tx: Tx, repo: string, prNumber: number, key: string): Promise<string | undefined> {
  const [row] = await tx<{ comment_id: string; comment_ref: string | null }[]>`select comment_id, comment_ref from review_posts where pr_key = ${key}`;
  if (row && row.comment_ref !== null) return prUrl(repo, prNumber);
  return row ? `${prUrl(repo, prNumber)}#issuecomment-${row.comment_id}` : undefined;
}
