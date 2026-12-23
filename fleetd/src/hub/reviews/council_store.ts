// SQLite storage for review council state (`review_councils`, `review_rounds`, `review_followups`).
// Keeps round history, round-limit holds, review_choose decisions, follow-up task records,
// and the latest `PrCouncil` snapshot so `pr_list`/`pr_get` serve one verdict fast and offline lab hubs can seed it.
import { prUrl } from "../../shared/git_host.ts";
import type { Database } from "bun:sqlite";
import type { PrCouncil, ReviewChoice, TaskId } from "../../shared/contracts.ts";
import type { Run } from "./plan.ts";
import { assignMustFixIds, type NeedsYouState, type StoredFinding, type StoredFollowup, type StoredRound } from "./council_view.ts";

/** Recorded `review_choose` decision on a Change. */
export type RecordedChoice = {
  choice: ReviewChoice;
  by: string;
  isPerson: boolean;
  headSha?: string;
  patchId: string;
  atMs: number;
};

/** One Change's persisted council record (`review_councils`). */
export type CouncilRecord = {
  changeId: string;
  extraRounds: number;
  round: number;
  needsYou?: NeedsYouState;
  choice?: RecordedChoice;
  snapshot?: PrCouncil;
  updatedMs: number;
};

type CouncilSqlRow = {
  change_id: string;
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

function stripSize(snap: PrCouncil | undefined): PrCouncil | undefined {
  if (snap === undefined) return undefined;
  const copy = { ...snap } as PrCouncil & { size?: unknown };
  delete copy.size;
  return copy;
}

function toRecord(row: CouncilSqlRow): CouncilRecord {
  const needsYou = parseJson<NeedsYouState>(row.needs_you);
  const choice = parseJson<RecordedChoice>(row.choice);
  const snapshot = stripSize(parseJson<PrCouncil>(row.snapshot));
  return {
    changeId: row.change_id,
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

type ReviewSnapshot = { snapshot: PrCouncil; plan: Run | undefined };

/** Read the decision and its ordered assignments together for the entire PR page. */
export function readCouncilSnapshots(db: Database, changeIds: readonly string[]): Map<string, ReviewSnapshot> {
  const out = new Map<string, ReviewSnapshot>();
  const uniq = [...new Set(changeIds)];
  if (uniq.length === 0) return out;
  try {
    for (let i = 0; i < uniq.length; i += 500) {
      const chunk = uniq.slice(i, i + 500);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = db
        .query<{ change_id: string; snapshot: string | null; plan: string | null }, string[]>(
          `SELECT change_id, snapshot, plan FROM review_councils WHERE change_id IN (${placeholders}) AND snapshot IS NOT NULL`,
        )
        .all(...chunk);
      for (const r of rows) {
        const snap = stripSize(parseJson<PrCouncil>(r.snapshot));
        if (snap !== undefined) out.set(r.change_id, { snapshot: snap, plan: parseJson<Run>(r.plan) });
      }
    }
  } catch {
    // Table missing on a very old test DB: fall back cleanly.
  }
  return out;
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
  const clean = stripSize(council)!;
  const needsYou =
    clean.verdict === "needs-you" && clean.ask !== undefined
      ? JSON.stringify({
          limit: "rounds",
          why: clean.ask.why,
          patchId: "",
          headSha: "",
          atMs: nowMs,
        } satisfies NeedsYouState)
      : null;
  db.query(
    `INSERT INTO review_councils (change_id, extra_rounds, round, needs_you, snapshot, updated_ms)
       VALUES (?1, 0, ?2, ?3, ?4, ?5)
       ON CONFLICT (change_id) DO UPDATE SET
         round = excluded.round,
         needs_you = excluded.needs_you,
         snapshot = excluded.snapshot,
         updated_ms = excluded.updated_ms`,
  ).run(changeId, clean.round, needsYou, JSON.stringify(clean), nowMs);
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

/** Append once in the transaction settling the run. A requested recheck is another round, even on the same head. */
export function putRound(
  db: Database,
  changeId: string,
  patchId: string,
  headSha: string,
  diffSize: number | undefined,
  findings: StoredFinding[],
  nowMs: number,
  retained?: readonly StoredFinding[],
): StoredRound {
  const rounds = listRounds(db, changeId);
  const round = (rounds.at(-1)?.round ?? 0) + 1;
  const withIds = assignMustFixIds(findings, rounds, retained);
  db.query(
    `INSERT INTO review_rounds (change_id, round, patch_id, head_sha, diff_size, findings, at_ms)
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
    return row ? `${prUrl(repo, prNumber)}#issuecomment-${row.comment_id}` : undefined;
  } catch {
    return undefined;
  }
}
