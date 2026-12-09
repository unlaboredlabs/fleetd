// SQLite storage for review council state (`review_councils`, `review_rounds`, `review_followups`).
// Keeps firstSize/budget/lastSize, round history, needs-you holds, review_choose decisions, follow-up task records,
// and the latest `PrCouncil` snapshot so `pr_list`/`pr_get` serve one verdict fast and offline lab hubs can seed it.
import type { Database } from "bun:sqlite";
import type { PrCouncil, ReviewChoice, TaskId } from "../../shared/contracts.ts";
import { sizeBudget } from "./panel_rules.ts";
import { assignMustFixIds, type NeedsYouState, type StoredFinding, type StoredFollowup, type StoredRound } from "./council_view.ts";

/** Recorded `review_choose` decision on a Change. */
export type RecordedChoice = {
  choice: ReviewChoice;
  by: string;
  isPerson: boolean;
  patchId: string;
  atMs: number;
};

/** One Change's persisted council record (`review_councils`). */
export type CouncilRecord = {
  changeId: string;
  firstSize?: number;
  budget?: number;
  lastSize?: number;
  extraRounds: number;
  round: number;
  needsYou?: NeedsYouState;
  choice?: RecordedChoice;
  snapshot?: PrCouncil;
  updatedMs: number;
};

type CouncilSqlRow = {
  change_id: string;
  first_size: number | null;
  budget: number | null;
  last_size: number | null;
  extra_rounds: number;
  round: number;
  needs_you: string | null;
  choice: string | null;
  snapshot: string | null;
  updated_ms: number;
};

function parseJson<T>(raw: string | null): T | undefined {
  if (raw === null) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

function toRecord(row: CouncilSqlRow): CouncilRecord {
  const needsYou = parseJson<NeedsYouState>(row.needs_you);
  const choice = parseJson<RecordedChoice>(row.choice);
  const snapshot = parseJson<PrCouncil>(row.snapshot);
  return {
    changeId: row.change_id,
    ...(row.first_size !== null ? { firstSize: row.first_size } : {}),
    ...(row.budget !== null ? { budget: row.budget } : {}),
    ...(row.last_size !== null ? { lastSize: row.last_size } : {}),
    extraRounds: row.extra_rounds,
    round: row.round,
    ...(needsYou !== undefined ? { needsYou } : {}),
    ...(choice !== undefined ? { choice } : {}),
    ...(snapshot !== undefined ? { snapshot } : {}),
    updatedMs: row.updated_ms,
  };
}

/** Reads a Change's council record; undefined when none has been written yet. */
export function getCouncil(db: Database, changeId: string): CouncilRecord | undefined {
  try {
    const row = db
      .query<CouncilSqlRow, [string]>("SELECT * FROM review_councils WHERE change_id = ?1")
      .get(changeId);
    return row ? toRecord(row) : undefined;
  } catch {
    return undefined;
  }
}

/** Reads the cached `PrCouncil` snapshot for a Change (used by `pr_list`, `pr_get`, and seeded lab hubs). */
export function readCouncilSnapshot(db: Database, changeId: string): PrCouncil | undefined {
  return getCouncil(db, changeId)?.snapshot;
}

/** Updates only the cached `PrCouncil` snapshot on an existing or new council row, never clobbering `needs_you` or size metadata. */
export function setSnapshot(db: Database, changeId: string, council: PrCouncil, nowMs: number): void {
  db.query(
    `INSERT INTO review_councils (change_id, extra_rounds, round, snapshot, updated_ms)
       VALUES (?1, 0, ?2, ?3, ?4)
       ON CONFLICT (change_id) DO UPDATE SET
         round = MAX(review_councils.round, excluded.round),
         snapshot = excluded.snapshot,
         updated_ms = excluded.updated_ms`,
  ).run(changeId, council.round, JSON.stringify(council), nowMs);
}

/** Writes or updates a full `PrCouncil` row on a Change (used by `scripts/phone-lab.sh` and tests to seed PRs). */
export function putCouncilSnapshot(db: Database, changeId: string, council: PrCouncil, nowMs: number): void {
  const first = council.size?.first ?? null;
  const budget = council.size?.budget ?? null;
  const last = council.size?.now ?? null;
  const rawLimit = council.ask?.limit;
  const limit: "rounds" | "repeat" | "size" =
    rawLimit === "repeat" ? "repeat" : rawLimit === "size" ? "size" : "rounds";
  const needsYou =
    council.verdict === "needs-you" && council.ask !== undefined
      ? JSON.stringify({
          limit,
          why: council.ask.why,
          patchId: "",
          headSha: "",
          atMs: nowMs,
        } satisfies NeedsYouState)
      : null;
  db.query(
    `INSERT INTO review_councils (change_id, first_size, budget, last_size, extra_rounds, round, needs_you, snapshot, updated_ms)
       VALUES (?1, ?2, ?3, ?4, 0, ?5, ?6, ?7, ?8)
       ON CONFLICT (change_id) DO UPDATE SET
         first_size = COALESCE(review_councils.first_size, excluded.first_size),
         budget = COALESCE(review_councils.budget, excluded.budget),
         last_size = COALESCE(excluded.last_size, review_councils.last_size),
         round = excluded.round,
         needs_you = excluded.needs_you,
         snapshot = excluded.snapshot,
         updated_ms = excluded.updated_ms`,
  ).run(changeId, first, budget, last, council.round, needsYou, JSON.stringify(council), nowMs);
}

/**
 * Records the diff size at a reviewed head. The first call sets `firstSize` and `budget` (`first + max(120, 50%)`),
 * which stay fixed across fix rounds; later calls update `lastSize`. Returns the updated record.
 */
export function recordSize(db: Database, changeId: string, diffSize: number, nowMs: number): CouncilRecord {
  const clean = Math.max(Math.round(diffSize), 0);
  const existing = getCouncil(db, changeId);
  const first = existing?.firstSize ?? clean;
  const budget = existing?.budget ?? sizeBudget(first);
  db.query(
    `INSERT INTO review_councils (change_id, first_size, budget, last_size, extra_rounds, round, updated_ms)
       VALUES (?1, ?2, ?3, ?4, 0, 0, ?5)
       ON CONFLICT (change_id) DO UPDATE SET
         first_size = COALESCE(review_councils.first_size, excluded.first_size),
         budget = COALESCE(review_councils.budget, excluded.budget),
         last_size = excluded.last_size,
         updated_ms = excluded.updated_ms`,
  ).run(changeId, first, budget, clean, nowMs);
  return getCouncil(db, changeId)!;
}

/** Sets or clears the `needs_you` state on a Change's council record. */
export function setNeedsYou(db: Database, changeId: string, state: NeedsYouState | undefined, nowMs: number): void {
  db.query(
    `INSERT INTO review_councils (change_id, extra_rounds, round, needs_you, updated_ms)
       VALUES (?1, 0, 1, ?2, ?3)
       ON CONFLICT (change_id) DO UPDATE SET
         needs_you = excluded.needs_you,
         updated_ms = excluded.updated_ms`,
  ).run(changeId, state === undefined ? null : JSON.stringify(state), nowMs);
}

/** Records a `review_choose` choice and clears `needs_you` (incrementing `extra_rounds` on `"round"`). */
export function recordChoice(db: Database, changeId: string, choice: RecordedChoice): void {
  const addRound = choice.choice === "round" ? 1 : 0;
  db.query(
    `INSERT INTO review_councils (change_id, extra_rounds, round, needs_you, choice, updated_ms)
       VALUES (?1, ?2, 1, NULL, ?3, ?4)
       ON CONFLICT (change_id) DO UPDATE SET
         extra_rounds = review_councils.extra_rounds + ?2,
         needs_you = NULL,
         choice = excluded.choice,
         updated_ms = excluded.updated_ms`,
  ).run(changeId, addRound, JSON.stringify(choice), choice.atMs);
}

/** Advances the current round number on `review_councils` (never moves backward). */
export function setRound(db: Database, changeId: string, round: number, nowMs: number): void {
  db.query(
    `INSERT INTO review_councils (change_id, extra_rounds, round, updated_ms)
       VALUES (?1, 0, ?2, ?3)
       ON CONFLICT (change_id) DO UPDATE SET
         round = MAX(review_councils.round, excluded.round),
         updated_ms = excluded.updated_ms`,
  ).run(changeId, round, nowMs);
}

/** Records a settled review round (idempotent per `(change_id, patch_id)`: updates the same round if already stored). */
export function putRound(
  db: Database,
  changeId: string,
  patchId: string,
  headSha: string,
  diffSize: number | undefined,
  findings: StoredFinding[],
  nowMs: number,
): StoredRound {
  const rounds = listRounds(db, changeId);
  const existing = rounds.find((r) => r.patchId === patchId);
  const round = existing ? existing.round : rounds.length + 1;
  const prior = rounds.filter((r) => r.round < round);
  const withIds = assignMustFixIds(findings, prior);
  db.query(
    `INSERT OR REPLACE INTO review_rounds (change_id, round, patch_id, head_sha, diff_size, findings, at_ms)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
  ).run(changeId, round, patchId, headSha, diffSize ?? null, JSON.stringify(withIds), nowMs);
  setRound(db, changeId, round, nowMs);
  return { round, patchId, headSha, ...(diffSize !== undefined ? { diffSize } : {}), findings: withIds, atMs: nowMs };
}

/** Lists all recorded review rounds for a Change, oldest first. */
export function listRounds(db: Database, changeId: string): StoredRound[] {
  try {
    return db
      .query<
        { round: number; patch_id: string; head_sha: string; diff_size: number | null; findings: string; at_ms: number },
        [string]
      >("SELECT round, patch_id, head_sha, diff_size, findings, at_ms FROM review_rounds WHERE change_id = ?1 ORDER BY round ASC")
      .all(changeId)
      .map((r) => ({
        round: r.round,
        patchId: r.patch_id,
        headSha: r.head_sha,
        ...(r.diff_size !== null ? { diffSize: r.diff_size } : {}),
        findings: parseJson<StoredFinding[]>(r.findings) ?? [],
        atMs: r.at_ms,
      }));
  } catch {
    return [];
  }
}

/** Records a follow-up finding once per `(changeId, fingerprint)`. Returns true if newly recorded (caller should notify lead). */
export function recordFollowup(
  db: Database,
  changeId: string,
  fingerprint: string,
  title: string,
  nowMs: number,
  taskId?: TaskId,
): boolean {
  const res = db
    .query(
      "INSERT OR IGNORE INTO review_followups (change_id, fingerprint, title, task_id, at_ms) VALUES (?1, ?2, ?3, ?4, ?5)",
    )
    .run(changeId, fingerprint, title, taskId ?? null, nowMs);
  return res.changes === 1;
}

/** Lists all recorded follow-ups for a Change, oldest first. */
export function listFollowups(db: Database, changeId: string): StoredFollowup[] {
  try {
    return db
      .query<{ fingerprint: string; title: string; task_id: string | null }, [string]>(
        "SELECT fingerprint, title, task_id FROM review_followups WHERE change_id = ?1 ORDER BY at_ms ASC, rowid ASC",
      )
      .all(changeId)
      .map((r) => ({
        fingerprint: r.fingerprint,
        title: r.title,
        ...(r.task_id !== null ? { taskId: r.task_id as TaskId } : {}),
      }));
  } catch {
    return [];
  }
}

/** Reads the PR's GitHub review comment URL if fleetd posted one. */
export function reviewCommentUrl(db: Database, repo: string, prNumber: number, prKeyStr: string): string | undefined {
  try {
    const row = db
      .query<{ comment_id: number }, [string]>("SELECT comment_id FROM review_posts WHERE pr_key = ?1")
      .get(prKeyStr);
    return row ? `https://github.com/${repo}/pull/${prNumber}#issuecomment-${row.comment_id}` : undefined;
  } catch {
    return undefined;
  }
}
