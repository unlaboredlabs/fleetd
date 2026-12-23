// The review measurement's tables (migration 202612011300_review_metrics), folded a pass at a time (loops.ts) from
// what the hub already keeps: the train's merges (metric_merges), its review tasks and verdicts, the spans with each
// review's tokens, the train's reverts and fix orders; plus, read once per merged PR from GitHub, its text and files,
// and the files a finding names at its head and at the merge. The rules are escapes.ts's.
//
// The first passes are the backfill: every merge still in metric_merges without a row, newest texts first, a few per
// pass so the reads stay small next to the train's own. A merge whose findings' files can't be read three passes in a
// row is folded without outcomes.
import { HOSTS, prUrl, repoKeyOf, repoOfKey } from "../../shared/git_host.ts";
import type { Database } from "bun:sqlite";
import { companyOf } from "../../shared/ai_models.ts";
import type { MetricsReviews } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { numberOf } from "../train/seams.ts";
import {
  type ChangeRow,
  ESCAPE_WINDOW_MS,
  type EscapeRow,
  type Finding,
  findingsOf,
  type FindingRow,
  type How,
  laneOf,
  type Lane,
  type Level,
  levelOf,
  type Outcome,
  outcomeOf,
  type Ref,
  refsOf,
  type ReviewRow,
  reviews,
} from "./escapes.ts";
import { type BlobKey, blobKey, type ReviewsGitHub } from "./escapes_github.ts";
import { DAY_MS, trainRepo } from "./rows.ts";

/** How far back a pass looks for merges to fold: past the retention nothing is left to fold from. */
export const LOOKBACK_MS = 45 * DAY_MS;
/** Merges whose text is read per pass, and merged PRs whose reviews are folded per pass. */
export const TEXTS_PER_PASS = 50;
export const CHANGES_PER_PASS = 10;
/** A merge is folded this long after it lands, once its reviews' last spans are in. */
export const SETTLE_MS = 5 * 60_000;
/** Passes a merge's files may fail to read before it is folded without outcomes. */
const TRIES = 3;
const KIND_RUN = 1;
const KIND_MESSAGE = 2;

const columns = (c: Database, table: string): Set<string> =>
  new Set(c.query<{ name: string }, []>(`SELECT name FROM pragma_table_info('${table}')`).all().map((r) => r.name));

const json = <T>(text: string | null | undefined, fallback: T): T => {
  try {
    return text == null ? fallback : (JSON.parse(text) as T);
  } catch {
    return fallback;
  }
};

/** The failed reads of each merge's files, by change, as this hub saw them since it started. */
const failures = new Map<string, number>();

/** One pass: read new merges' texts, fold the settled merges' reviews, then find escapes in what is known. */
export async function pass(hub: Hub, gh: ReviewsGitHub | undefined): Promise<void> {
  const now = hub.clock.now();
  if (gh) await readTexts(hub, gh, now);
  await foldChanges(hub, gh, now);
  hub.db.transaction((c) => foldEscapes(c, now));
}

// ---- Texts: each merged PR's title, the PRs its text names as buggy, and its files. ----

type Pending = { repo: string; pr_number: number; merged_ms: number };

export async function readTexts(hub: Hub, gh: ReviewsGitHub, now: number): Promise<void> {
  const pending = hub.db.conn
    .query<Pending, [number, number]>(
      `SELECT m.repo, m.pr_number, MAX(m.merged_ms) AS merged_ms FROM metric_merges m
       WHERE m.pr_number IS NOT NULL AND m.merged_ms >= ?1 AND m.repo LIKE '${HOSTS.github.key}/%' AND m.route <> 'skipped'
         AND NOT EXISTS (SELECT 1 FROM metric_pr_texts t WHERE t.repo = m.repo AND t.pr_number = m.pr_number)
       GROUP BY m.repo, m.pr_number ORDER BY merged_ms DESC LIMIT ?2`,
    )
    .all(now - LOOKBACK_MS, TEXTS_PER_PASS);
  const byRepo = new Map<string, Pending[]>();
  for (const p of pending) {
    let list = byRepo.get(p.repo);
    if (!list) byRepo.set(p.repo, (list = []));
    list.push(p);
  }
  for (const [repo, list] of byRepo) {
    const path = trainRepo(repo);
    if (path === undefined) continue;
    let got;
    try {
      got = await gh.pulls(path, list.map((p) => p.pr_number));
    } catch (error) {
      console.warn(`metrics: merged PRs of ${path} not read for review figures:`, (error as Error).message);
      continue;
    }
    hub.db.transaction((c) => {
      for (const p of list) {
        const text = got.get(p.pr_number);
        if (text === undefined) continue;
        const refs: Ref[] = text === null ? [] : refsOf(text.title, text.body);
        c.query(
          `INSERT INTO metric_pr_texts (repo, pr_number, merged_ms, refs, files) VALUES (?1, ?2, ?3, ?4, ?5)
           ON CONFLICT(repo, pr_number) DO NOTHING`,
        ).run(repo, p.pr_number, p.merged_ms, JSON.stringify(refs), text === null ? null : JSON.stringify(text.files));
      }
    });
  }
}

// ---- Reviews: each review task of a merged PR, its tokens, its findings and what became of them. ----

type MergeSql = {
  change_id: string;
  repo: string;
  pr_number: number;
  merged_ms: number;
  merged_sha: string | null;
  machine_id: string | null;
  project_id: string | null;
};

type TaskFold = {
  taskId: string;
  lane: Lane;
  profile?: string;
  resolved: boolean;
  verdicts: number;
  blocking: number;
  nonBlocking: number;
  outputTokens: number;
  tokens?: number;
  sha?: string;
  findings: Finding[];
  refuted: Set<number>;
};

/** What the hub keeps about one merged PR's review tasks, read before any GitHub call. */
function tasksOf(c: Database, changeId: string): TaskFold[] {
  const hasLane = columns(c, "review_tasks").has("lane");
  const hasChecks = columns(c, "review_checks").size > 0;
  const rows = c
    .query<{ task_id: string; role: string; lane: string | null }, [string]>(
      `SELECT task_id, role, ${hasLane ? "lane" : "NULL AS lane"} FROM review_tasks WHERE change_id = ?1 ORDER BY rowid`,
    )
    .all(changeId);
  return rows.map((r) => {
    const data = json<{ profile?: unknown }>(
      c.query<{ data: string }, [number]>("SELECT data FROM tasks WHERE n = ?1").get(numberOf(r.task_id))?.data,
      {},
    );
    const verdicts = c
      .query<{ sha: string; data: string }, [string]>("SELECT sha, data FROM review_verdicts WHERE task_id = ?1 ORDER BY n")
      .all(r.task_id);
    const last = verdicts.at(-1);
    const lastData = json<Record<string, unknown>>(last?.data, {});
    let blocking = 0;
    let nonBlocking = 0;
    for (const v of verdicts) {
      const d = json<{ blocking?: unknown; nonBlocking?: unknown }>(v.data, {});
      blocking += typeof d.blocking === "number" ? d.blocking : 0;
      nonBlocking += typeof d.nonBlocking === "number" ? d.nonBlocking : 0;
    }
    let outputTokens = 0;
    let tokens: number | undefined;
    for (const s of c
      .query<{ kind: number; extra: string | null }, [string, number, number]>(
        "SELECT kind, extra FROM time_spans WHERE task_id = ?1 AND kind IN (?2, ?3) AND extra IS NOT NULL",
      )
      .all(r.task_id, KIND_RUN, KIND_MESSAGE)) {
      const e = json<Record<string, unknown>>(s.extra, {});
      const n = (k: string) => (typeof e[k] === "number" ? (e[k] as number) : 0);
      if (s.kind === KIND_MESSAGE) outputTokens += n("outputTokens");
      else if (typeof e.inputTokens === "number" || typeof e.cacheReadTokens === "number") {
        // OpenAI reports the cached prefix inside inputTokens, not alongside it.
        const cached = n("cacheReadTokens") + n("cacheWriteTokens");
        const inclusive = typeof e.model === "string" && ["openai", "xai"].includes(companyOf(e.model));
        tokens = (tokens ?? 0) + n("inputTokens") + (inclusive ? 0 : cached) + n("runOutputTokens");
      }
    }
    const refuted = new Set(
      hasChecks
        ? c
            .query<{ n: number }, [string]>("SELECT n FROM review_checks WHERE task_id = ?1 AND outcome = 'refuted'")
            .all(r.task_id)
            .map((x) => x.n)
        : [],
    );
    return {
      taskId: r.task_id,
      lane: laneOf(r.lane),
      ...(typeof data.profile === "string" && data.profile !== "" ? { profile: data.profile } : {}),
      resolved: r.role === "resolved",
      verdicts: verdicts.length,
      blocking,
      nonBlocking,
      outputTokens,
      ...(tokens === undefined ? {} : { tokens }),
      ...(last && /^[0-9a-f]{40}$/.test(last.sha) ? { sha: last.sha } : {}),
      // The newest verdict's findings: a review task reviews one head, and its last report is what the writer got.
      findings: last ? findingsOf(lastData) : [],
      refuted,
    };
  });
}

function levelAt(c: Database, m: MergeSql): Level {
  const known = columns(c, "project_settings").has("review_level");
  if (!known || m.machine_id === null || m.project_id === null) return levelOf(undefined, false);
  const row = c
    .query<{ v: string | null }, [string, string]>("SELECT review_level AS v FROM project_settings WHERE machine_id = ?1 AND project_id = ?2")
    .get(m.machine_id, m.project_id);
  return levelOf(row?.v, true);
}

export async function foldChanges(hub: Hub, gh: ReviewsGitHub | undefined, now: number): Promise<void> {
  const c = hub.db.conn;
  const pending = c
    .query<MergeSql, [number, number, number]>(
      `SELECT change_id, repo, pr_number, MAX(merged_ms) AS merged_ms, merged_sha, machine_id, project_id FROM metric_merges m
       WHERE route = 'train' AND change_id IS NOT NULL AND pr_number IS NOT NULL AND merged_ms >= ?1 AND merged_ms < ?2
         AND NOT EXISTS (SELECT 1 FROM metric_review_changes r WHERE r.change_id = m.change_id)
       GROUP BY change_id ORDER BY merged_ms DESC LIMIT ?3`,
    )
    .all(now - LOOKBACK_MS, now - SETTLE_MS, CHANGES_PER_PASS);
  for (const m of pending) {
    const tasks = tasksOf(c, m.change_id);
    const path = trainRepo(m.repo);
    // Each finding's file at the head it was made on and at the merge.
    const wants = new Map<string, BlobKey>();
    if (m.merged_sha !== null) {
      for (const t of tasks) {
        if (t.sha === undefined) continue;
        for (const f of t.findings) {
          if (f.path === undefined) continue;
          for (const b of [{ sha: t.sha, path: f.path }, { sha: m.merged_sha, path: f.path }]) wants.set(blobKey(b), b);
        }
      }
    }
    let blobs = new Map<string, string | null>();
    let checked = wants.size > 0 && gh !== undefined && path !== undefined;
    if (checked) {
      try {
        blobs = await gh!.blobs(path!, [...wants.values()]);
        failures.delete(m.change_id);
      } catch (error) {
        const n = (failures.get(m.change_id) ?? 0) + 1;
        failures.set(m.change_id, n);
        console.warn(`metrics: files of ${path}#${m.pr_number} not read for review figures:`, (error as Error).message);
        if (n < TRIES) continue;
        failures.delete(m.change_id);
        checked = false;
      }
    }
    hub.db.transaction((tx) => writeChange(tx, m, tasks, blobs, checked));
  }
}

function writeChange(c: Database, m: MergeSql, tasks: TaskFold[], blobs: Map<string, string | null>, checked: boolean): void {
  const level = levelAt(c, m);
  const panel = tasks.some((t) => t.lane === "breaker" || t.lane === "second");
  const done = c
    .query(
      `INSERT INTO metric_review_changes (change_id, repo, pr_number, merged_ms, level, panel, reviews, checked)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) ON CONFLICT(change_id) DO NOTHING`,
    )
    .run(m.change_id, m.repo, m.pr_number, m.merged_ms, level, panel ? 1 : 0, tasks.length, checked ? 1 : 0).changes;
  if (done === 0) return;
  for (const t of tasks) {
    c.query(
      `INSERT OR IGNORE INTO metric_reviews (task_id, change_id, lane, profile, verdicts, blocking, non_blocking, output_tokens, tokens)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
    ).run(t.taskId, m.change_id, t.lane, t.profile ?? null, t.verdicts, t.blocking, t.nonBlocking, t.outputTokens, t.tokens ?? null);
    t.findings.forEach((f, i) => {
      const n = i + 1;
      let outcome: Outcome | undefined;
      if (checked && t.sha !== undefined && m.merged_sha !== null && f.path !== undefined) {
        const before = blobs.get(blobKey({ sha: t.sha, path: f.path }));
        const afterKey = blobKey({ sha: m.merged_sha, path: f.path });
        const after = blobs.has(afterKey) ? blobs.get(afterKey) : undefined;
        outcome = outcomeOf(f, before ?? undefined, after, t.resolved || t.refuted.has(n));
      }
      c.query(
        `INSERT OR IGNORE INTO metric_findings (task_id, n, change_id, lane, profile, blocking, path, line, source, outcome)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
      ).run(t.taskId, n, m.change_id, t.lane, t.profile ?? null, f.blocking ? 1 : 0, f.path ?? null, f.line ?? null, f.source, outcome ?? null);
    });
  }
}

// ---- Escapes: merged PRs found buggy later. ----

type Culprit = { change_id: string | null; repo: string; pr_number: number | null; merged_ms: number; title: string | null };

type Found = { how: How; by: string; foundMs: number; area?: string[]; fixer?: number };

const filesOf = (c: Database, repo: string, pr: number | null): string[] | undefined => {
  if (pr === null) return undefined;
  const row = c.query<{ files: string | null }, [string, number]>("SELECT files FROM metric_pr_texts WHERE repo = ?1 AND pr_number = ?2").get(repo, pr);
  return row?.files == null ? undefined : json<string[]>(row.files, []);
};

/** Records each escape the hub's rows show now that isn't recorded yet. */
export function foldEscapes(c: Database, now: number): void {
  const since = now - LOOKBACK_MS;
  const byPr = c.query<Culprit, [string, number]>(
    "SELECT change_id, repo, pr_number, merged_ms, title FROM metric_merges WHERE repo = ?1 AND pr_number = ?2 AND route <> 'skipped' ORDER BY merged_ms DESC LIMIT 1",
  );
  const bySha = c.query<Culprit, [string, string, string]>(
    `SELECT change_id, repo, pr_number, merged_ms, title FROM metric_merges
     WHERE repo = ?1 AND merged_sha >= ?2 AND merged_sha < ?3 AND route <> 'skipped'`,
  );
  const byOrder = c.query<Culprit, [string]>(
    "SELECT change_id, repo, pr_number, merged_ms, title FROM metric_merges WHERE workstream_id = ?1 AND route <> 'skipped'",
  );
  const shaRange = (sha: string): [string, string] => [sha.toLowerCase(), `${sha.toLowerCase()}g`];
  const record = (culprit: Culprit, f: Found) => {
    if (culprit.change_id === null || culprit.pr_number === null) return;
    if (f.fixer === culprit.pr_number) return;
    if (culprit.merged_ms > f.foundMs || f.foundMs - culprit.merged_ms > ESCAPE_WINDOW_MS) return;
    if (f.how !== "revert" && /^\s*revert\b/i.test(culprit.title ?? "")) return;
    write(c, culprit, f);
  };

  // The train's reverts: a red main bisected to its culprit, reverted.
  for (const r of c
    .query<{ repo: string; culprit_sha: string; revert_pr: number; at_ms: number }, [number]>(
      "SELECT repo, culprit_sha, revert_pr, at_ms FROM train_reverts WHERE at_ms >= ?1",
    )
    .all(since)) {
    const repo = repoKeyOf(r.repo.toLowerCase());
    for (const culprit of bySha.all(repo, ...shaRange(r.culprit_sha))) {
      record(culprit, { how: "revert", by: `#${r.revert_pr}`, foundMs: r.at_ms, area: filesOf(c, repo, culprit.pr_number), fixer: r.revert_pr });
    }
  }

  // What merged PRs' texts name: reverts, `Fixes a bug from:` lines, and PRs named in a fix's sentence about a bug.
  for (const t of c
    .query<{ repo: string; pr_number: number; merged_ms: number; refs: string; files: string | null }, [number]>(
      "SELECT repo, pr_number, merged_ms, refs, files FROM metric_pr_texts WHERE merged_ms >= ?1 AND refs <> '[]'",
    )
    .all(since)) {
    const files = t.files == null ? undefined : json<string[]>(t.files, []);
    for (const ref of json<Ref[]>(t.refs, [])) {
      const culprits =
        ref.pr !== undefined
          ? byPr.all(t.repo, ref.pr)
          : ref.sha !== undefined
            ? bySha.all(t.repo, ...shaRange(ref.sha))
            : ref.order !== undefined
              ? byOrder.all(ref.order).filter((m) => m.repo === t.repo)
              : [];
      for (const culprit of culprits) {
        const area = ref.how === "revert" ? (filesOf(c, t.repo, culprit.pr_number) ?? files) : files;
        record(culprit, { how: ref.how, by: `#${t.pr_number}`, foundMs: t.merged_ms, ...(area ? { area } : {}), fixer: t.pr_number });
      }
    }
  }

  // Fix orders for a red check: the merge it went red on, when the fix changed a file that merge changed.
  for (const o of c
    .query<{ repo: string; check_name: string; sha: string; workstream_id: string; at_ms: number }, [number]>(
      "SELECT repo, check_name, sha, workstream_id, at_ms FROM train_fix_orders WHERE at_ms >= ?1",
    )
    .all(since)) {
    const repo = repoKeyOf(o.repo.toLowerCase());
    const culprits = bySha.all(repo, ...shaRange(o.sha));
    if (culprits.length === 0) continue;
    for (const fix of byOrder.all(o.workstream_id)) {
      if (fix.repo !== repo || fix.pr_number === null || fix.merged_ms < o.at_ms) continue;
      const fixFiles = filesOf(c, repo, fix.pr_number);
      if (fixFiles === undefined) continue;
      for (const culprit of culprits) {
        const theirs = filesOf(c, repo, culprit.pr_number);
        const area = theirs?.filter((f) => fixFiles.includes(f)) ?? [];
        if (area.length === 0) continue;
        record(culprit, { how: "fix_order", by: `${o.check_name.slice(0, 200)} · #${fix.pr_number}`, foundMs: fix.merged_ms, area, fixer: fix.pr_number });
      }
    }
  }
}

function write(c: Database, culprit: Culprit, f: Found): void {
  const change = c
    .query<{ level: string }, [string]>("SELECT level FROM metric_review_changes WHERE change_id = ?1")
    .get(culprit.change_id!);
  // Not reviewed by the train, or not folded yet: a later pass records it.
  if (!change) return;
  const reviewers = c
    .query<{ lane: string; profile: string | null }, [string]>(
      "SELECT DISTINCT lane, profile FROM metric_reviews WHERE change_id = ?1 ORDER BY lane, profile",
    )
    .all(culprit.change_id!)
    .map((r) => (r.profile === null ? { lane: r.lane } : { lane: r.lane, profile: r.profile }));
  let flagged: number | null = null;
  if (f.area !== undefined) {
    const paths = c
      .query<{ path: string }, [string]>("SELECT DISTINCT path FROM metric_findings WHERE change_id = ?1 AND path IS NOT NULL")
      .all(culprit.change_id!)
      .map((r) => r.path);
    flagged = paths.some((p) => f.area!.includes(p)) ? 1 : 0;
  }
  c.query(
    `INSERT INTO metric_escapes (repo, pr_number, how, by_ref, change_id, merged_ms, found_ms, level, reviewers, flagged)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10) ON CONFLICT(repo, pr_number, how, by_ref) DO NOTHING`,
  ).run(culprit.repo, culprit.pr_number!, f.how, f.by, culprit.change_id!, culprit.merged_ms, f.foundMs, change.level, JSON.stringify(reviewers), flagged);
}

/** Deletes the folded rows of merges older than `cutoff` (store.ts prune). */
export function prune(c: Database, cutoff: number): void {
  c.query("DELETE FROM metric_findings WHERE change_id IN (SELECT change_id FROM metric_review_changes WHERE merged_ms < ?1)").run(cutoff);
  c.query("DELETE FROM metric_reviews WHERE change_id IN (SELECT change_id FROM metric_review_changes WHERE merged_ms < ?1)").run(cutoff);
  c.query("DELETE FROM metric_review_changes WHERE merged_ms < ?1").run(cutoff);
  c.query("DELETE FROM metric_pr_texts WHERE merged_ms < ?1").run(cutoff);
  c.query("DELETE FROM metric_escapes WHERE merged_ms < ?1").run(cutoff);
}

// ---- The read. ----

/** The reviews figures for merges in `[since, until)` on `repos`; undefined when none of them were folded. */
export function read(c: Database, sinceMs: number, untilMs: number, repos: string[]): MetricsReviews | undefined {
  const keep = new Set(repos);
  const changes: ChangeRow[] = c
    .query<{ change_id: string; repo: string; pr_number: number; merged_ms: number; level: string; panel: number }, [number, number]>(
      "SELECT change_id, repo, pr_number, merged_ms, level, panel FROM metric_review_changes WHERE merged_ms >= ?1 AND merged_ms < ?2",
    )
    .all(sinceMs, untilMs)
    .filter((r) => keep.has(r.repo))
    .map((r) => ({ changeId: r.change_id, repo: r.repo, prNumber: r.pr_number, mergedMs: r.merged_ms, level: levelOf(r.level, true), panel: r.panel !== 0 }));
  if (changes.length === 0) return undefined;
  const rows: ReviewRow[] = [];
  const findings: FindingRow[] = [];
  const escapes: EscapeRow[] = [];
  // Each table's rows for the range's changes at once, by change: three reads however many changes landed.
  const range = `JOIN metric_review_changes c ON c.change_id = t.change_id WHERE c.merged_ms >= ?1 AND c.merged_ms < ?2`;
  const byChange = <T extends { change_id: string }>(sql: string): Map<string, T[]> => {
    const out = new Map<string, T[]>();
    for (const r of c.query<T, [number, number]>(sql).all(sinceMs, untilMs)) {
      let list = out.get(r.change_id);
      if (!list) out.set(r.change_id, (list = []));
      list.push(r);
    }
    return out;
  };
  const reviewRows = byChange<{ change_id: string; task_id: string; lane: string; profile: string | null; output_tokens: number; tokens: number | null }>(
    `SELECT t.change_id, t.task_id, t.lane, t.profile, t.output_tokens, t.tokens FROM metric_reviews t ${range}`,
  );
  const findingRows = byChange<{ change_id: string; task_id: string; lane: string; profile: string | null; blocking: number; outcome: string | null }>(
    `SELECT t.change_id, t.task_id, t.lane, t.profile, t.blocking, t.outcome FROM metric_findings t ${range}`,
  );
  const escapeRows = byChange<{ change_id: string; how: string; by_ref: string; found_ms: number; flagged: number | null }>(
    `SELECT t.change_id, t.how, t.by_ref, t.found_ms, t.flagged FROM metric_escapes t ${range}`,
  );
  // The escaped PRs' links and titles, the first merge row of each.
  const merged = new Map<string, { url: string | null; title: string | null }>();
  if (escapeRows.size > 0) {
    const sql = "SELECT change_id, url, title FROM metric_merges WHERE change_id IN (SELECT value FROM json_each(?1))";
    for (const m of c.query<{ change_id: string; url: string | null; title: string | null }, [string]>(sql).all(JSON.stringify([...escapeRows.keys()]))) {
      if (!merged.has(m.change_id)) merged.set(m.change_id, m);
    }
  }
  for (const ch of changes) {
    for (const r of reviewRows.get(ch.changeId) ?? []) {
      rows.push({
        taskId: r.task_id,
        changeId: ch.changeId,
        lane: laneOf(r.lane),
        ...(r.profile === null ? {} : { profile: r.profile }),
        outputTokens: r.output_tokens,
        ...(r.tokens === null ? {} : { tokens: r.tokens }),
      });
    }
    for (const f of findingRows.get(ch.changeId) ?? []) {
      findings.push({
        taskId: f.task_id,
        changeId: ch.changeId,
        lane: laneOf(f.lane),
        ...(f.profile === null ? {} : { profile: f.profile }),
        blocking: f.blocking !== 0,
        ...(f.outcome === "fixed" || f.outcome === "disputed" || f.outcome === "ignored" ? { outcome: f.outcome } : {}),
      });
    }
    const esc = escapeRows.get(ch.changeId) ?? [];
    if (esc.length === 0) continue;
    const m = merged.get(ch.changeId);
    const repo = repoOfKey(ch.repo);
    for (const e of esc) {
      escapes.push({
        repo: ch.repo,
        prNumber: ch.prNumber,
        changeId: ch.changeId,
        how: e.how as How,
        by: e.by_ref,
        foundMs: e.found_ms,
        ...(e.flagged === null ? {} : { flagged: e.flagged !== 0 }),
        url: m?.url ?? (repo ? prUrl(repo, ch.prNumber) : `https://${ch.repo}/pull/${ch.prNumber}`),
        ...(m?.title ? { title: m.title.slice(0, 300) } : {}),
      });
    }
  }
  return reviews(changes, rows, findings, escapes);
}
