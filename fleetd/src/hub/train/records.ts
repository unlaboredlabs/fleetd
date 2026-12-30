// Changes and trains in the hub database (contract.rs). Repos are keyed
// lowercased.
import type { Change, ChangeId, ChangeState, ProjectRef, TrainState, WorkstreamId } from "../../shared/contracts.ts";
import type { HubDb } from "../store/db.ts";
import type { ReadRequirements } from "./github.ts";
import type { PassedMap } from "./main_ci.ts";
import { heldFor, waitsForPerson } from "./notes.ts";
import type { TrainSettings } from "./settings.ts";
import { encode, HEAD_STATES, isDraft, type ListFilter, parseState, QUEUED_STATES, READY_TO_MERGE, TERMINAL_STATES, type TrainRow, type Wait, WAIT_OWN_RED, WAIT_PERSON, type Watch, type WatchCheck } from "./states.ts";

type SavedRequirements = { config?: ReadRequirements; settings?: TrainSettings };

export {
  ALL_STATES,
  DRAFT,
  encode,
  errorText,
  HEAD_STATES,
  isDraft,
  type ListFilter,
  parsePrUrl,
  parseState,
  QUEUED_STATES,
  READY_TO_MERGE,
  TERMINAL_STATES,
  type TrainRow,
  type Wait,
  WAIT_BACK,
  WAIT_BASE_IN,
  WAIT_BLOCKED,
  WAIT_CI,
  WAIT_FIXING,
  WAIT_HOLD,
  WAIT_OWN_RED,
  WAIT_LANDING,
  WAIT_MERGE,
  WAIT_PERSON,
  WAIT_REBASE,
  WAIT_REGEN,
  WAIT_RULES,
  WAIT_SCREENS,
  WAIT_UNSTARTED,
  WAITING,
  type Watch,
  type WatchCheck,
} from "./states.ts";

const numberOf = (changeId: ChangeId) => Number.parseInt(changeId.slice(1), 10) || 0;
const decode = (data: string) => JSON.parse(data) as Change;


type TrainSql = { repo: string; machine_id: string; project_id: string; watch_since_ms: number };
const toTrain = (r: TrainSql): TrainRow => ({
  repo: r.repo,
  projectRef: { machineId: r.machine_id, projectId: r.project_id },
  watchSinceMs: r.watch_since_ms,
});

/**
 * Who asked for a check again, as `train_watch_checks.did` keeps it (`putAsked`): the train, or a host's client by its
 * own names. `refused`: the host won't run that result's check again (rerun.ts `wontRerun`), by its id.
 */
export type AskedBy = "asked" | "rerequested" | "refused";
const ASKED_KEPT_MS = 30 * 24 * 60 * 60_000;
export class ChangeRecords {
  constructor(readonly db: HubDb) {}

  /** Numbers it (`X<n>`) and stores it at the back of its repo's train. `change.changeId` is ignored. */
  create(change: Change): Change {
    return this.db.transaction((tx) => {
      const repo = change.repo.toLowerCase();
      const row = tx
        .query<{ n: number }, [string, number, string, string, string]>(
          `INSERT INTO changes (repo, pr_number, state, machine_id, project_id, train_order, data)
             VALUES (?1, ?2, ?3, ?4, ?5, (SELECT COALESCE(MAX(train_order), 0) + 1 FROM changes WHERE repo = ?1), '') RETURNING n`,
        )
        .get(repo, change.prNumber, change.state, change.projectRef.machineId, change.projectRef.projectId)!;
      const made: Change = { ...change, repo, changeId: `X${row.n}` };
      tx.query("UPDATE changes SET state = ?1, data = ?2 WHERE n = ?3").run(made.state, encode(made), row.n);
      return made;
    });
  }

  put(change: Change): void {
    this.db.conn.query("UPDATE changes SET state = ?1, data = ?2 WHERE n = ?3").run(change.state, encode(change), numberOf(change.changeId));
  }

  get(changeId: ChangeId): Change | undefined {
    const row = this.db.conn.query<{ data: string }, [number]>("SELECT data FROM changes WHERE n = ?1").get(numberOf(changeId));
    return row ? decode(row.data) : undefined;
  }

  /** Sets the Change's `lastError` and nothing else, in one statement. */
  note(changeId: ChangeId, text: string): void {
    this.db.conn
      .query("UPDATE changes SET data = json_set(data, '$.lastError', ?1) WHERE n = ?2")
      .run([...text].slice(0, 2000).join(""), numberOf(changeId));
  }

  private latest(repo: string, prNumber: number, open: boolean): Change | undefined {
    const rows = this.db.conn
      .query<{ data: string; state: string }, [string, number]>(
        "SELECT data, state FROM changes WHERE repo = ?1 AND pr_number = ?2 ORDER BY n DESC",
      )
      .all(repo.toLowerCase(), prNumber);
    for (const row of rows) {
      const state = parseState(row.state);
      const terminal = state !== undefined && TERMINAL_STATES.includes(state);
      if (!open || !terminal) return decode(row.data);
    }
    return undefined;
  }

  /** The newest Change of the PR that is not merged, refused or abandoned. */
  openFor(repo: string, prNumber: number): Change | undefined {
    return this.latest(repo, prNumber, true);
  }

  /** The newest Change of the PR in any state. */
  latestFor(repo: string, prNumber: number): Change | undefined {
    return this.latest(repo, prNumber, false);
  }

  /** All Changes of one PR, newest first (uses `changes_by_pr`). */
  forPr(repo: string, prNumber: number, limit: number): Change[] {
    return this.db.conn
      .query<{ data: string }, [string, number, number]>(
        "SELECT data FROM changes WHERE repo = ?1 AND pr_number = ?2 ORDER BY n DESC LIMIT ?3",
      )
      .all(repo.toLowerCase(), prNumber, limit)
      .map((row) => decode(row.data));
  }

  /** A bot's active reviews, or a named PR including its history, independent of list pagination. */
  forReview(r: ProjectRef, number?: number, repo?: string): Change[] {
    const selector = number === undefined ? "state NOT IN ('merged','refused','abandoned')" : "pr_number = ?";
    return this.db.conn.query<{ data: string }, (string | number)[]>(
      `SELECT data FROM changes WHERE machine_id = ? AND project_id = ? AND ${selector}${repo ? " AND repo = ?" : ""} ORDER BY n DESC`,
    ).all(r.machineId, r.projectId, ...(number === undefined ? [] : [number]), ...(repo ? [repo.toLowerCase()] : [])).map(row => decode(row.data));
  }

  /** The PR's merged Change at `headSha`: that head already landed (alone, or in a batch). */
  landedAt(repo: string, prNumber: number, headSha: string): Change | undefined {
    return this.db.conn
      .query<{ data: string }, [string, number, string]>("SELECT data FROM changes WHERE repo = ?1 AND pr_number = ?2 AND state = ?3 ORDER BY n DESC")
      .all(repo.toLowerCase(), prNumber, "merged")
      .map((row) => decode(row.data))
      .find((c) => c.headSha === headSha.toLowerCase());
  }

  /** Whether any merged Change in `repo` still has a `lastError` starting with `prefix` (e.g. an unclosed PR). */
  hasUnclosedMerged(repo: string, prefix: string): boolean {
    return (
      this.db.conn
        .query(
          "SELECT 1 FROM changes WHERE repo = ?1 AND state = 'merged' AND json_extract(data, '$.lastError') LIKE ?2 LIMIT 1",
        )
        .get(repo.toLowerCase(), `${prefix}%`) !== null
    );
  }

  /** Whether a Change of the workstream merged. */
  anyMerged(r: ProjectRef, workstreamId: string): boolean {
    return (
      this.db.conn
        .query(
          `SELECT 1 FROM changes WHERE +machine_id = ?1 AND +project_id = ?2
             AND (CASE WHEN json_valid(data) THEN json_extract(data, '$.workstreamId') END) = ?3 AND state = ?4 LIMIT 1`,
        )
        .get(r.machineId, r.projectId, workstreamId, "merged") !== null
    );
  }

  /** The workstream's Changes, oldest first. */
  ofWorkstream(r: ProjectRef, workstreamId: string): Change[] {
    return this.db.conn
      .query<{ data: string }, [string, string, string]>(
        `SELECT data FROM changes WHERE +machine_id = ?1 AND +project_id = ?2
           AND (CASE WHEN json_valid(data) THEN json_extract(data, '$.workstreamId') END) = ?3 ORDER BY n`,
      )
      .all(r.machineId, r.projectId, workstreamId)
      .map((row) => decode(row.data));
  }

  /** The workstream's Changes that are not merged, refused or abandoned, oldest first. */
  unlanded(r: ProjectRef, workstreamId: string): Change[] {
    return this.db.conn
      .query<{ data: string; state: string }, [string, string, string]>(
        `SELECT data, state FROM changes WHERE +machine_id = ?1 AND +project_id = ?2
           AND (CASE WHEN json_valid(data) THEN json_extract(data, '$.workstreamId') END) = ?3 ORDER BY n`,
      )
      .all(r.machineId, r.projectId, workstreamId)
      .filter((row) => {
        const s = parseState(row.state);
        return s !== undefined && !TERMINAL_STATES.includes(s);
      })
      .map((row) => decode(row.data));
  }

  /** Every Change not merged, refused or abandoned, oldest first. */
  unlandedAll(): Change[] {
    return this.db.conn
      .query<{ data: string }, []>("SELECT data FROM changes WHERE state NOT IN ('merged', 'refused', 'abandoned') ORDER BY n")
      .all()
      .map((row) => decode(row.data));
  }

  /** The repos of the Changes not merged, refused or abandoned that wait on `prUrl` (their `after`). */
  afterRepos(prUrl: string): string[] {
    // Walk only unlanded Changes: without ANALYZE SQLite picks changes_by_repo for ORDER BY repo and scans merged rows.
    return this.db.conn
      .query<{ repo: string }, [string]>(
        `SELECT DISTINCT repo FROM changes INDEXED BY changes_unlanded, json_each(changes.data, '$.after') AS a
           WHERE a.value = ?1 AND state NOT IN ('merged', 'refused', 'abandoned') ORDER BY repo`,
      )
      .all(prUrl)
      .map((r) => r.repo);
  }

  /** The repo's Changes in these states, in train order. */
  inTrain(repo: string, states: ChangeState[]): Change[] {
    // A repo's merged Changes run to thousands: changes_in_train reads only these states' few. Named, as SQLite
    // otherwise picks changes_by_repo for its train order and walks every merged one.
    return this.db.conn
      .query<{ data: string }, [string, string]>(
        `SELECT data FROM changes INDEXED BY changes_in_train
           WHERE repo = ?1 AND state IN (SELECT value FROM json_each(?2)) ORDER BY train_order, n`,
      )
      .all(repo.toLowerCase(), JSON.stringify(states.filter((s) => parseState(s) !== undefined)))
      .map((row) => decode(row.data));
  }

  /** First unlanded Change in `states` per repo (by train order), in one query over `changes_unlanded`. */
  firstInTrains(states: ChangeState[]): Map<string, Change> {
    const valid = states.filter((s) => parseState(s) !== undefined && !TERMINAL_STATES.includes(s));
    const out = new Map<string, Change>();
    if (valid.length === 0) return out;
    const rows = this.db.conn
      .query<{ repo: string; data: string }, [string]>(
        `SELECT repo, data FROM changes INDEXED BY changes_unlanded
           WHERE state NOT IN ('merged', 'refused', 'abandoned')
             AND state IN (SELECT value FROM json_each(?1))
           ORDER BY train_order, n`,
      )
      .all(JSON.stringify(valid));
    for (const row of rows) {
      const k = row.repo.toLowerCase();
      if (!out.has(k)) out.set(k, decode(row.data));
    }
    return out;
  }

  /**
   * Newest first. Only the given filters are in the query, so a bot's are read through `changes_by_project`; an
   * `?1 IS NULL OR` term for an absent one kept SQLite off every index, walking every Change from the newest.
   */
  list(filter: ListFilter): Change[] {
    const where: string[] = [];
    const params: Record<string, string | number> = { limit: filter.limit };
    if (filter.projectRef) {
      where.push("machine_id = $machine AND project_id = $project");
      params.machine = filter.projectRef.machineId;
      params.project = filter.projectRef.projectId;
    }
    if (filter.repo !== undefined) {
      where.push("repo = $repo");
      params.repo = filter.repo.toLowerCase();
    }
    if (filter.state !== undefined) {
      where.push("state = $state");
      if (!TERMINAL_STATES.includes(filter.state)) where.push("state NOT IN ('merged', 'refused', 'abandoned')");
      params.state = filter.state;
    }
    return this.db.conn
      .query<{ data: string }, Record<string, string | number>>(
        `SELECT data FROM changes${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY n DESC LIMIT $limit`,
      )
      .all(params)
      .map((r) => decode(r.data));
  }

  /** Creates the repo's train for `r` if it has none; returns the train either way. */
  ensureTrain(repo: string, r: ProjectRef, nowMs: number): TrainRow {
    const key = repo.toLowerCase();
    this.db.conn
      .query("INSERT OR IGNORE INTO trains (repo, machine_id, project_id, watch_since_ms) VALUES (?1, ?2, ?3, ?4)")
      .run(key, r.machineId, r.projectId, nowMs);
    return this.train(key)!;
  }

  /** Moves the repo's train to another project, keeping its watch window. */
  rebindTrain(repo: string, r: ProjectRef): void {
    this.db.conn.query("UPDATE trains SET machine_id = ?1, project_id = ?2 WHERE repo = ?3").run(r.machineId, r.projectId, repo.toLowerCase());
  }

  /** Forgets the repo's train while it is still `r`'s; its Changes stay, as history. */
  dropTrain(repo: string, r: ProjectRef): void {
    this.db.conn
      .query("DELETE FROM trains WHERE repo = ?1 AND machine_id = ?2 AND project_id = ?3")
      .run(repo.toLowerCase(), r.machineId, r.projectId);
  }

  train(repo: string): TrainRow | undefined {
    const row = this.db.conn.query<TrainSql, [string]>("SELECT * FROM trains WHERE repo = ?1").get(repo.toLowerCase());
    return row ? toTrain(row) : undefined;
  }

  trains(): TrainRow[] {
    return this.db.conn.query<TrainSql, []>("SELECT * FROM trains ORDER BY repo").all().map(toTrain);
  }

  /** Each source as last read, even across a hub restart. */
  baseConfig(repo: string, base: string): SavedRequirements {
    const row = this.db.conn.query<{ config: string | null; settings: string | null }, [string, string]>("SELECT config, settings FROM train_base_configs WHERE repo = ?1 AND base = ?2").get(repo.toLowerCase(), base);
    return { config: row?.config ? JSON.parse(row.config) : undefined, settings: row?.settings ? JSON.parse(row.settings) : undefined };
  }

  /** Keeps what was read; a part of `config` left out stays as it was. */
  keepBaseConfig(repo: string, base: string, { config: read, settings }: SavedRequirements): void {
    const config = read && { ...this.baseConfig(repo, base).config, ...read };
    this.db.conn.query(`INSERT INTO train_base_configs (repo, base, config, settings) VALUES (?1, ?2, ?3, ?4)
      ON CONFLICT(repo, base) DO UPDATE SET config = coalesce(excluded.config, config), settings = coalesce(excluded.settings, settings)`)
      .run(repo.toLowerCase(), base, config ? JSON.stringify(config) : null, settings ? JSON.stringify(settings) : null);
  }

  /** Moves the repo's watch past a merge outside the train, so it is reported once. */
  watchPast(repo: string, mergedMs: number): void {
    this.db.conn.query("UPDATE trains SET watch_since_ms = max(watch_since_ms, ?1) WHERE repo = ?2").run(mergedMs, repo.toLowerCase());
  }

  /** Starts watching the commit a merge put on `base`; a second merge of the same commit changes nothing. */
  watchMerge(w: Watch): void {
    this.db.conn
      .query(
        `INSERT OR IGNORE INTO train_watches (repo, sha, base, machine_id, project_id, pr_url, since_ms, untested)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
      )
      .run(w.repo.toLowerCase(), w.sha.toLowerCase(), w.base, w.projectRef.machineId, w.projectRef.projectId, w.prUrl, w.sinceMs, w.untested ? 1 : 0);
  }

  /** The repo's merged commits still watched, oldest first. */
  watches(repo: string): Watch[] {
    return this.db.conn
      .query<
        { repo: string; sha: string; base: string; machine_id: string; project_id: string; pr_url: string; since_ms: number; untested: number },
        [string]
      >(
        `SELECT repo, sha, base, machine_id, project_id, pr_url, since_ms, untested FROM train_watches
           WHERE repo = ?1 ORDER BY since_ms`,
      )
      .all(repo.toLowerCase())
      .map((r) => ({
        repo: r.repo,
        sha: r.sha,
        base: r.base,
        projectRef: { machineId: r.machine_id, projectId: r.project_id },
        prUrl: r.pr_url,
        sinceMs: r.since_ms,
        untested: r.untested === 1,
      }));
  }

  endWatch(repo: string, sha: string): void {
    this.db.conn.query("DELETE FROM train_watches WHERE repo = ?1 AND sha = ?2").run(repo.toLowerCase(), sha);
    this.db.conn.query("DELETE FROM train_watch_checks WHERE repo = ?1 AND sha = ?2").run(repo.toLowerCase(), sha);
  }

  /** What the watch did about the checks of merged commit `sha` (`putWatchCheck`), oldest first. */
  watchChecks(repo: string, sha: string): WatchCheck[] {
    return this.db.conn
      .query<{ check_name: string; run_id: number; did: string; at_ms: number }, [string, string]>(
        `SELECT check_name, run_id, did, at_ms FROM train_watch_checks WHERE repo = ?1 AND sha = ?2 AND did NOT IN ('asked', 'rerequested', 'refused') ORDER BY at_ms, rowid`,
      )
      .all(repo.toLowerCase(), sha)
      .map((r) => ({ name: r.check_name, runId: r.run_id, did: r.did, atMs: r.at_ms }));
  }

  /** Records that the watch did `did` about run `runId` of `check` on merged commit `sha`. */
  putWatchCheck(repo: string, sha: string, check: string, runId: number, did: string, atMs: number): void {
    this.db.conn
      .query("INSERT OR IGNORE INTO train_watch_checks (repo, sha, check_name, run_id, did, at_ms) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
      .run(repo.toLowerCase(), sha, check, runId, did, atMs);
  }

  /**
   * Keeps that each check of `floors` on `sha` was asked for again: only a result past its floor (host_rules.ts
   * `rerunFloor`) counts from here, after a restart too. Named by who asked, as the watch keeps its own of that result.
   */
  putAsked(repo: string, sha: string, floors: Iterable<readonly [string, number]>, atMs: number, by: AskedBy = "asked"): void {
    this.db.conn.query("DELETE FROM train_watch_checks WHERE repo = ?1 AND did = ?2 AND at_ms < ?3").run(repo.toLowerCase(), by, atMs - ASKED_KEPT_MS);
    for (const [name, floor] of floors) this.putWatchCheck(repo, sha, `${by}:${name}`, floor, by, atMs);
  }

  /** The checks on `sha` that were asked for again, by anyone or only `by`, each with its newest floor. */
  askedAgain(repo: string, sha: string, by?: AskedBy): Map<string, number> {
    const rows = this.db.conn
      .query<{ name: string; floor: number }, [string, string, string, string]>(
        "SELECT substr(check_name, length(did) + 2) AS name, MAX(run_id) AS floor FROM train_watch_checks WHERE repo = ?1 AND sha = ?2 AND did IN (?3, ?4) GROUP BY name",
      )
      .all(repo.toLowerCase(), sha, by ?? "asked", by ?? "rerequested");
    return new Map(rows.map((r) => [r.name, r.floor]));
  }

  /** When the train last asked for each check on `sha` again. */
  askedAt(repo: string, sha: string): Map<string, number> {
    const rows = this.db.conn
      .query<{ name: string; at: number }, [string, string]>(
        "SELECT substr(check_name, length(did) + 2) AS name, MAX(at_ms) AS at FROM train_watch_checks WHERE repo = ?1 AND sha = ?2 AND did = 'asked' GROUP BY name",
      )
      .all(repo.toLowerCase(), sha);
    return new Map(rows.map((r) => [r.name, r.at]));
  }

  /** Forgets a request the host refused outright: nothing runs again, so the result there stands. */
  dropAsked(repo: string, sha: string, floors: Iterable<readonly [string, number]>): void {
    for (const [name, floor] of floors) this.dropWatchCheck(repo, sha, `asked:${name}`, floor, "asked");
  }

  /** Takes back what `putWatchCheck` recorded. */
  dropWatchCheck(repo: string, sha: string, check: string, runId: number, did: string): void {
    this.db.conn
      .query("DELETE FROM train_watch_checks WHERE repo = ?1 AND sha = ?2 AND check_name = ?3 AND run_id = ?4 AND did = ?5")
      .run(repo.toLowerCase(), sha, check, runId, did);
  }

  /** The fix order `check` failing at `sha` itself is for, when it has one. */
  fixOrderAt(repo: string, check: string, sha: string): WorkstreamId | undefined {
    return (
      this.db.conn
        .query<{ workstream_id: string }, [string, string, string]>(
          "SELECT workstream_id FROM train_fix_orders WHERE repo = ?1 AND check_name = ?2 AND sha = ?3",
        )
        .get(repo.toLowerCase(), check, sha)?.workstream_id ?? undefined
    );
  }

  /** The newest fix order opened for `check` failing on the repo's base, and the commit it failed on. */
  fixOrder(repo: string, check: string): { sha: string; order: WorkstreamId; atMs: number; commitMs: number } | undefined {
    const row = this.db.conn
      .query<{ sha: string; workstream_id: string; at_ms: number; commit_ms: number }, [string, string]>(
        `SELECT sha, workstream_id, at_ms, COALESCE(commit_ms, at_ms) AS commit_ms FROM train_fix_orders WHERE repo = ?1 AND check_name = ?2
           ORDER BY COALESCE(commit_ms, at_ms) DESC, at_ms DESC, rowid DESC LIMIT 1`,
      )
      .get(repo.toLowerCase(), check);
    return row ? { sha: row.sha, order: row.workstream_id, atMs: row.at_ms, commitMs: row.commit_ms } : undefined;
  }

  /** Every fix-order row for `repo`, for closing or waking orders whose checks later passed on a newer commit. */
  fixOrders(repo: string): { workstreamId: WorkstreamId; checkName: string; sha: string; atMs: number; commitMs: number; healedAtMs: number | null }[] {
    return this.db.conn
      .query<{ workstream_id: string; check_name: string; sha: string; at_ms: number; commit_ms: number; healed_at_ms: number | null }, [string]>(
        `SELECT workstream_id, check_name, sha, at_ms, COALESCE(commit_ms, at_ms) AS commit_ms, healed_at_ms FROM train_fix_orders
           WHERE repo = ?1 ORDER BY at_ms, rowid`,
      )
      .all(repo.toLowerCase())
      .map((r) => ({ workstreamId: r.workstream_id, checkName: r.check_name, sha: r.sha, atMs: r.at_ms, commitMs: r.commit_ms, healedAtMs: r.healed_at_ms }));
  }

  /** Records once that `order`'s lead was told its checks passed on a newer commit. */
  markFixOrderHealed(repo: string, order: WorkstreamId, atMs: number): boolean {
    return (
      this.db.conn
        .query("UPDATE train_fix_orders SET healed_at_ms = ?3 WHERE repo = ?1 AND workstream_id = ?2 AND healed_at_ms IS NULL")
        .run(repo.toLowerCase(), order, atMs).changes > 0
    );
  }

  hasFixCommit(repo: string, sha: string, order: WorkstreamId): boolean {
    return this.db.conn.query("SELECT 1 FROM train_fix_orders WHERE repo = ?1 AND sha = ?2 AND workstream_id = ?3 LIMIT 1")
      .get(repo.toLowerCase(), sha, order) !== null;
  }

  /** Records that `check` failing at `sha` is `order`'s to fix. */
  putFixOrder(repo: string, check: string, sha: string, order: WorkstreamId, atMs: number, commitMs = atMs): boolean {
    return this.db.conn
      .query("INSERT OR IGNORE INTO train_fix_orders (repo, check_name, sha, workstream_id, at_ms, commit_ms) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
      .run(repo.toLowerCase(), check, sha, order, atMs, commitMs).changes > 0;
  }

  /** Newest known passing commit per check on the default branch, kept across hub restarts. */
  passedChecks(repo: string): PassedMap {
    const out: PassedMap = {};
    const rows = this.db.conn
      .query<{ check_name: string; sha: string; at_ms: number }, [string]>(
        "SELECT check_name, sha, at_ms FROM train_main_passed WHERE repo = ?1",
      )
      .all(repo.toLowerCase());
    for (const r of rows) out[r.check_name] = { sha: r.sha, atMs: r.at_ms };
    return out;
  }

  /** Records checks that passed on `sha` at `atMs`, advancing only for a different commit at least as new. */
  putPassedChecks(repo: string, sha: string, atMs: number, names: readonly string[]): boolean {
    const norm = sha.toLowerCase();
    if (norm === "" || names.length === 0) return false;
    const key = repo.toLowerCase();
    const stmt = this.db.conn.query(
      `INSERT INTO train_main_passed (repo, check_name, sha, at_ms) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(repo, check_name) DO UPDATE SET sha = excluded.sha, at_ms = excluded.at_ms
         WHERE sha != excluded.sha AND at_ms <= excluded.at_ms`,
    );
    let changed = false;
    for (const name of names) {
      if (stmt.run(key, name, norm, atMs).changes > 0) changed = true;
    }
    return changed;
  }

  /** The revert PR the train opened for culprit commit `sha` (verify.ts), when it opened one. */
  revertOf(repo: string, sha: string): number | undefined {
    return (
      this.db.conn
        .query<{ revert_pr: number }, [string, string]>("SELECT revert_pr FROM train_reverts WHERE repo = ?1 AND culprit_sha = ?2")
        .get(repo.toLowerCase(), sha.toLowerCase())?.revert_pr ?? undefined
    );
  }

  /** Whether PR `prNumber` is a revert the train opened. */
  isRevert(repo: string, prNumber: number): boolean {
    return this.db.conn.query("SELECT 1 FROM train_reverts WHERE repo = ?1 AND revert_pr = ?2").get(repo.toLowerCase(), prNumber) !== null;
  }

  /** What the train's revert PR `prNumber` reverts: the culprit commit, and the check it turned red at `redSha`. */
  revertIn(repo: string, prNumber: number): { culpritSha: string; check: string; redSha: string } | undefined {
    const row = this.db.conn
      .query<{ culprit_sha: string; check_name: string; red_sha: string }, [string, number]>(
        "SELECT culprit_sha, check_name, red_sha FROM train_reverts WHERE repo = ?1 AND revert_pr = ?2",
      )
      .get(repo.toLowerCase(), prNumber);
    return row ? { culpritSha: row.culprit_sha, check: row.check_name, redSha: row.red_sha } : undefined;
  }

  /** Records that the train reverted culprit commit `sha` in PR `revertPr`, for `check` red at `redSha`. */
  putRevert(repo: string, sha: string, check: string, redSha: string, revertPr: number, atMs: number): void {
    this.db.conn
      .query("INSERT OR IGNORE INTO train_reverts (repo, culprit_sha, check_name, red_sha, revert_pr, at_ms) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
      .run(repo.toLowerCase(), sha.toLowerCase(), check, redSha.toLowerCase(), revertPr, atMs);
  }

  /** Moves the Change to the front of its repo's line. */
  toFront(changeId: ChangeId): void {
    this.db.conn
      .query("UPDATE changes SET train_order = (SELECT MIN(train_order) - 1 FROM changes c WHERE c.repo = changes.repo) WHERE n = ?1")
      .run(numberOf(changeId));
  }

  /** The train's `kind` of wait on the Change (`train_waits`). */
  wait(changeId: ChangeId, kind: string): Wait | undefined {
    const row = this.db.conn
      .query<{ head: string; since_ms: number; state: string }, [string, string]>(
        "SELECT head, since_ms, state FROM train_waits WHERE change_id = ?1 AND kind = ?2",
      )
      .get(changeId, kind);
    return row ? { head: row.head, sinceMs: row.since_ms, state: row.state } : undefined;
  }

  /**
   * Starts the `kind` of wait on the Change at `head` from `nowMs` in `state`, unless one is at that head already: true
   * when it started. A wait at another head starts over.
   */
  startWait(change: Change, kind: string, head: string, nowMs: number, state: string): boolean {
    return (
      this.db.conn
        .query(
          `INSERT INTO train_waits (change_id, kind, repo, head, since_ms, state) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT (change_id, kind) DO UPDATE SET head = excluded.head, since_ms = excluded.since_ms,
             state = excluded.state WHERE head != excluded.head`,
        )
        .run(change.changeId, kind, change.repo.toLowerCase(), head, nowMs, state).changes === 1
    );
  }

  /** Moves the `kind` of wait on the Change at `head` to `state`; a wait at another head stays as it is. */
  setWait(changeId: ChangeId, kind: string, head: string, state: string): void {
    this.db.conn.query("UPDATE train_waits SET state = ?4 WHERE change_id = ?1 AND kind = ?2 AND head = ?3").run(changeId, kind, head, state);
  }

  /** Moves the `kind` of wait on the Change at `head` to start at `sinceMs`; a wait at another head stays as it is. */
  restartWait(changeId: ChangeId, kind: string, head: string, sinceMs: number): void {
    this.db.conn.query("UPDATE train_waits SET since_ms = ?4 WHERE change_id = ?1 AND kind = ?2 AND head = ?3").run(changeId, kind, head, sinceMs);
  }

  /** Whether the Change is a person's to merge right now: reviewed, its checks green, and they were told (person.ts `waits`). */
  mergeReady(change: Change): boolean {
    if (heldFor(change) !== "person" || change.patchId === undefined) return false;
    const told = this.wait(change.changeId, WAIT_PERSON);
    return told?.state === READY_TO_MERGE && told.head === change.patchId && this.wait(change.changeId, WAIT_OWN_RED)?.head !== change.headSha;
  }

  /** How many Changes are a person's to merge right now (`mergeReady`), by their project's "machine/project". */
  toMerge(): Map<string, number> {
    const counts = new Map<string, number>();
    const told = this.db.conn.query<{ data: string }, [string, string]>(
      "SELECT c.data FROM train_waits w JOIN changes c ON c.n = CAST(substr(w.change_id, 2) AS INTEGER) WHERE w.kind = ?1 AND w.state = ?2",
    );
    for (const row of told.all(WAIT_PERSON, READY_TO_MERGE)) {
      const change = decode(row.data);
      if (!this.mergeReady(change)) continue;
      const k = `${change.projectRef.machineId}/${change.projectRef.projectId}`;
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    return counts;
  }

  endWait(changeId: ChangeId, kind: string): void {
    this.db.conn.query("DELETE FROM train_waits WHERE change_id = ?1 AND kind = ?2").run(changeId, kind);
  }

  /** Ends `repo`'s waits of these kinds on Changes not in `live`; other repos' stay. */
  keepWaits(repo: string, kinds: string[], live: ChangeId[]): void {
    this.db.conn
      .query(
        `DELETE FROM train_waits WHERE repo = ?1 AND kind IN (SELECT value FROM json_each(?2))
           AND change_id NOT IN (SELECT value FROM json_each(?3))`,
      )
      .run(repo.toLowerCase(), JSON.stringify(kinds), JSON.stringify(live));
  }

  /** Starts a `kind` of wait on something of `repo` that is no Change, named `id`. */
  startRepoWait(id: string, repo: string, kind: string, head: string, nowMs: number): void {
    this.db.conn
      .query("INSERT OR IGNORE INTO train_waits (change_id, kind, repo, head, since_ms, state) VALUES (?1, ?2, ?3, ?4, ?5, 'waiting')")
      .run(id, kind, repo.toLowerCase(), head, nowMs);
  }

  /** `repo`'s waits of `kind`, each with the id it is on. */
  repoWaits(repo: string, kind: string): (Wait & { id: string })[] {
    return this.db.conn
      .query<{ change_id: string; head: string; since_ms: number; state: string }, [string, string]>(
        "SELECT change_id, head, since_ms, state FROM train_waits WHERE repo = ?1 AND kind = ?2 ORDER BY since_ms",
      )
      .all(repo.toLowerCase(), kind)
      .map((r) => ({ id: r.change_id, head: r.head, sinceMs: r.since_ms, state: r.state }));
  }

  /** Ends every `kind` of wait in `state`, of any repo. */
  endWaitsIn(kind: string, state: string): void {
    this.db.conn.query("DELETE FROM train_waits WHERE kind = ?1 AND state = ?2").run(kind, state);
  }

  /** The Changes waiting in a repo's queue, in train order: urgent first, then normal, drafts at the back. */
  line(repo: string): Change[] {
    const queued = this.inTrain(repo, QUEUED_STATES);
    const active = queued.filter((c) => !isDraft(c));
    return [...active.filter((c) => c.urgent === true), ...active.filter((c) => c.urgent !== true), ...queued.filter(isDraft)];
  }

  /** The line as the apps show it: the queue without the Changes left for a person, which the train never takes. */
  inLine(repo: string): Change[] {
    return this.line(repo).filter((c) => !waitsForPerson(c));
  }

  /** Each Change with its `position` in its repo's line (`inLine`; absent when not in it). */
  positioned(changes: Change[]): Change[] {
    const queues = new Map<string, ChangeId[]>();
    for (const c of changes) if (!queues.has(c.repo)) queues.set(c.repo, this.inLine(c.repo).map((x) => x.changeId));
    return changes.map((c) => {
      const at = queues.get(c.repo)?.indexOf(c.changeId) ?? -1;
      const { position: _, ...rest } = c;
      return at < 0 ? rest : { ...rest, position: at };
    });
  }

  /** A repo's train as the API shows it: the Change at its head, and the queue in train order. */
  trainState(rawRepo: string): TrainState {
    const repo = rawRepo.toLowerCase();
    const head = this.inTrain(repo, HEAD_STATES)[0];
    return { repo, ...(head ? { head: head.changeId } : {}), queue: this.line(repo).map((c) => c.changeId) };
  }
}
