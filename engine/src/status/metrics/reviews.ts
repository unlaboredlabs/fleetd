// How review does (the hub's hub/metrics/escapes_store.ts): bugs that slip past review and what became of each
// reviewer's findings, folded once per merged PR into the review-metrics tables, and
// read by `metrics_get` as its `reviews`. The rules are the hub's (fleetd/hub/metrics/escapes), and so is the GitHub
// reader (fleetd/hub/metrics/escapes_github), its `gh api` calls answered as the team's App (./hosts.ts). A PR on GitCafe
// or Origin is read through that host's client (src/hosts).
//
// What differs from the hub: the hub folds in a loop every two minutes over every merge it hasn't folded; here each
// merge folds itself. Recording a merge (./store.ts `upsertMerge`) adds a job for it, `status.review_fold`, due once its
// reviews' last spans are in (`SETTLE_MS`): it reads the PR's text and files and its findings' files from GitHub with
// no transaction open, writes its rows, then finds the escapes its repo's rows show now (as the culprit, or as the fix
// of another), so the work grows with merges, never with the number of teams. A team's merges of the last 45 days
// are folded once by the backfill job its migration added (`status.review_backfill`), a batch at a time.
import { prUrl, repoOfKey } from "fleetd/shared/git_host";
import type { MetricsReviews } from "fleetd/contracts";
import {
  type ChangeRow,
  ESCAPE_WINDOW_MS,
  type EscapeRow,
  type Finding,
  findingsOf,
  type FindingRow,
  type How,
  type Lane,
  laneOf,
  type Level,
  levelOf,
  type Outcome,
  outcomeOf,
  type Ref,
  refsOf,
  type ReviewRow,
  reviews,
} from "fleetd/hub/metrics/escapes";
import { type BlobKey, blobKey, GitHubReviews, MAX_FILES, type PrText, type ReviewsGitHub } from "fleetd/hub/metrics/escapes_github";
import { DAY_MS, trainRepo } from "fleetd/hub/metrics/rows";
import { prKey } from "fleetd/hub/reviews/verdict_input";
import { addJob, type Job, type Run, type Service, type Tx } from "../../area.ts";
import { connected, type HostClient, hostClient, onGithub } from "../../hosts/index.ts";
import { sweeps } from "./sweep.ts";

export const FOLD_KIND = "status.review_fold";
export const BACKFILL_KIND = "status.review_backfill";
/** How far back merges are folded and escapes looked for (the hub's `LOOKBACK_MS`). */
export const LOOKBACK_MS = 45 * DAY_MS;
/** A merge is folded this long after it lands, once its reviews' last spans are in (the hub's). */
export const SETTLE_MS = 5 * 60_000;
/** Tries of a merge's GitHub reads before it is folded without them (the hub's `TRIES`), and the waits between. */
const TRIES = 3;
const RETRY_SECONDS = [120, 600];
/** Merges the backfill adds fold jobs for per run, and the seconds between their jobs. */
const BACKFILL_BATCH = 50;
const BACKFILL_SPREAD_SECONDS = 6;
const KIND_RUN = 1;
const KIND_MESSAGE = 2;

type Merge = {
  repo: string;
  unit_key: string;
  change_id: string | null;
  pr_number: string | null;
  merged_ms: string;
  merged_sha: string | null;
  route: string;
  machine_id: string | null;
  project_id: string | null;
  workstream_id: string | null;
};

const json = <T>(text: string | null | undefined, fallback: T): T => {
  try {
    return text == null ? fallback : (JSON.parse(text) as T);
  } catch {
    return fallback;
  }
};

/**
 * A merge just recorded, or newly known as the train's: its fold is due once it settled, `SETTLE_MS` after it merged
 * (by the database's clock: the projector that records it has none of its own). The fold itself skips one past the
 * lookback.
 */
export async function scheduleFold(tx: Tx, repo: string, unitKey: string, mergedMs: number): Promise<void> {
  await tx`insert into jobs (kind, data, due_at) values (${FOLD_KIND}, ${{ repo, unitKey }}::jsonb, greatest(now(), to_timestamp(${(mergedMs + SETTLE_MS) / 1000})))`;
}

/** `status.review_backfill`: a batch of the team's merges of the last 45 days gets its fold job, newest first. */
export async function backfill({ tx, clock }: Run, job: Job): Promise<void> {
  const now = clock.now();
  const before = typeof (job.data as { before?: unknown }).before === "number" ? ((job.data as { before: number }).before) : now + 1;
  const rows = await tx<{ repo: string; unit_key: string; merged_ms: string }[]>`
    select repo, unit_key, merged_ms from metric_merges where merged_ms >= ${now - LOOKBACK_MS} and merged_ms < ${before} and route <> 'skipped'
    order by merged_ms desc limit ${BACKFILL_BATCH}`;
  for (const [i, r] of rows.entries()) await addJob(tx, FOLD_KIND, { repo: r.repo, unitKey: r.unit_key }, i * BACKFILL_SPREAD_SECONDS);
  if (rows.length === BACKFILL_BATCH) await addJob(tx, BACKFILL_KIND, { before: Number(rows.at(-1)!.merged_ms) }, BACKFILL_BATCH * BACKFILL_SPREAD_SECONDS);
}

// ---- One merge's fold. ----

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

/** What the team keeps about one merged PR's review tasks (the hub's `tasksOf`): one query per table. */
async function tasksOf(tx: Tx, changeId: string, pr: string): Promise<TaskFold[]> {
  const rows = await tx<{ task_id: string; role: string; lane: string | null }[]>`select task_id, role, lane from review_tasks where change_id = ${changeId}`;
  const ids = rows.map((r) => r.task_id).filter((t) => /^T\d+$/.test(t));
  if (ids.length === 0) return [];
  const numbers = ids.map((t) => Number(t.slice(1)));
  const [profiles, verdicts, spans, refuted] = await Promise.all([
    tx<{ n: string; profile: string | null }[]>`select n, data ->> 'profile' as profile from tasks where n = any(${tx.array(numbers, "int8")})`,
    tx<{ task_id: string; sha: string; data: Record<string, unknown> }[]>`
      select task_id, sha, data from review_verdicts where pr_key = ${prKey(pr)} and task_id = any(${tx.array(ids, "text")}) order by n`,
    tx<{ task_id: string; kind: string; extra: string }[]>`
      select task_id, kind, extra from time_spans where task_id = any(${tx.array(ids, "text")}) and kind in (${KIND_RUN}, ${KIND_MESSAGE}) and extra is not null`,
    tx<{ task_id: string; n: string }[]>`select task_id, n from review_checks where task_id = any(${tx.array(ids, "text")}) and outcome = 'refuted'`,
  ]);
  const sorted = rows.filter((r) => ids.includes(r.task_id)).sort((x, y) => Number(x.task_id.slice(1)) - Number(y.task_id.slice(1)));
  return sorted.map((r) => {
    const mine = verdicts.filter((v) => v.task_id === r.task_id);
    const last = mine.at(-1);
    let blocking = 0;
    let nonBlocking = 0;
    for (const v of mine) {
      blocking += typeof v.data.blocking === "number" ? v.data.blocking : 0;
      nonBlocking += typeof v.data.nonBlocking === "number" ? v.data.nonBlocking : 0;
    }
    let outputTokens = 0;
    let tokens: number | undefined;
    for (const s of spans.filter((x) => x.task_id === r.task_id)) {
      const e = json<Record<string, unknown>>(s.extra, {});
      const n = (k: string) => (typeof e[k] === "number" ? (e[k] as number) : 0);
      if (Number(s.kind) === KIND_MESSAGE) outputTokens += n("outputTokens");
      else if (typeof e.inputTokens === "number" || typeof e.cacheReadTokens === "number") {
        tokens = (tokens ?? 0) + n("inputTokens") + n("cacheReadTokens") + n("cacheWriteTokens") + n("runOutputTokens");
      }
    }
    const profile = profiles.find((p) => Number(p.n) === Number(r.task_id.slice(1)))?.profile;
    return {
      taskId: r.task_id,
      lane: laneOf(r.lane),
      ...(profile ? { profile } : {}),
      resolved: r.role === "resolved",
      verdicts: mine.length,
      blocking,
      nonBlocking,
      outputTokens,
      ...(tokens === undefined ? {} : { tokens }),
      ...(last && /^[0-9a-f]{40}$/.test(last.sha) ? { sha: last.sha } : {}),
      // The newest verdict's findings: a review task reviews one head, and its last report is what the writer got.
      findings: last ? findingsOf(last.data) : [],
      refuted: new Set(refuted.filter((c) => c.task_id === r.task_id).map((c) => Number(c.n))),
    };
  });
}

/** What a merge's fold needs from its git host, read before any call to it. */
type Wanted = { merge: Merge; text: boolean; fold?: { tasks: TaskFold[]; blobs: BlobKey[]; level: Level } };

async function wanted(tx: Tx, repo: string, unitKey: string, now: number): Promise<Wanted | "later" | undefined> {
  const [merge] = await tx<Merge[]>`
    select repo, unit_key, change_id, pr_number, merged_ms, merged_sha, route, machine_id, project_id, workstream_id from metric_merges
    where repo = ${repo} and unit_key = ${unitKey}`;
  if (!merge || merge.route === "skipped" || merge.pr_number === null) return undefined;
  const mergedMs = Number(merge.merged_ms);
  if (now - mergedMs > LOOKBACK_MS) return undefined;
  if (now - mergedMs < SETTLE_MS) return "later";
  const pr = Number(merge.pr_number);
  const text = repoOfKey(repo) !== undefined && (await tx`select 1 from metric_pr_texts where repo = ${repo} and pr_number = ${pr}`).length === 0;
  if (merge.route !== "train" || merge.change_id === null || (await tx`select 1 from metric_review_changes where change_id = ${merge.change_id}`).length > 0) {
    return { merge, text };
  }
  const name = repoOfKey(repo);
  const tasks = await tasksOf(tx, merge.change_id, name ? prUrl(name, pr) : `https://${repo}/pull/${pr}`);
  const blobs = new Map<string, BlobKey>();
  if (merge.merged_sha !== null) {
    for (const t of tasks) {
      if (t.sha === undefined) continue;
      for (const f of t.findings) {
        if (f.path === undefined) continue;
        for (const b of [{ sha: t.sha, path: f.path }, { sha: merge.merged_sha, path: f.path }]) blobs.set(blobKey(b), b);
      }
    }
  }
  let level: Level = levelOf(undefined, false);
  if (merge.machine_id !== null && merge.project_id !== null) {
    const [row] = await tx<{ v: string | null }[]>`select review_level as v from project_settings where machine_id = ${merge.machine_id} and project_id = ${merge.project_id}`;
    level = levelOf(row?.v, true);
  }
  return { merge, text, fold: { tasks, blobs: [...blobs.values()], level } };
}

/** The same reads through a host's client: one PR's text and its first files, and each file at its commit. */
const hostReviews = (client: HostClient): ReviewsGitHub => ({
  async pulls(repo, numbers) {
    const out = new Map<number, PrText | null>();
    for (const n of numbers) {
      const [pull, files] = await Promise.all([client.pull(repo, n), client.pullFiles(repo, n)]);
      out.set(n, { title: pull.title ?? "", body: pull.body ?? "", files: (files ?? []).slice(0, MAX_FILES).map((f) => f.path) });
    }
    return out;
  },
  async blobs(repo, wants) {
    const out = new Map<string, string | null>();
    for (const want of wants) {
      const text = await client.reviewFile(repo, want.path, want.sha);
      // Null is a commit the host doesn't have: nothing is known of its files.
      if (text !== null) out.set(blobKey(want), text ?? null);
    }
    return out;
  },
});

/** What reads `path`'s merged PRs; undefined when the team has no GitHub App on it. */
async function readerOf(service: Service, team: string, path: string): Promise<ReviewsGitHub | undefined> {
  if (!onGithub(path)) return hostReviews(await hostClient(service, team, path));
  const runner = await sweeps(service).hosts.github(service, team, path);
  return runner && new GitHubReviews(runner);
}

/**
 * `status.review_fold`: one merged PR's text and files, its reviews and what became of their findings, then the
 * escapes its repo's rows show now. Its host is read with no transaction open; a read that fails is tried again later, up
 * to `TRIES`, and the merge then folds without it.
 */
export async function fold({ team, service }: Omit<Run, "tx">, job: Job): Promise<void> {
  const { repo, unitKey, tries = 0 } = job.data as { repo: string; unitKey: string; tries?: number };
  const { db, clock } = service;
  const now = clock.now();
  const w = await db.transaction(team, (tx) => wanted(tx, repo, unitKey, now));
  if (w === undefined) return;
  if (w === "later") {
    await db.transaction(team, (tx) => addJob(tx, FOLD_KIND, { repo, unitKey, tries }, Math.ceil(SETTLE_MS / 1000)));
    return;
  }
  const path = repoOfKey(repo);
  const pr = Number(w.merge.pr_number);
  let text: PrText | null | undefined;
  let blobs = new Map<string, string | null>();
  let failed: string | undefined;
  const wantsBlobs = (w.fold?.blobs.length ?? 0) > 0;
  let unread = false;
  if (path !== undefined && (w.text || wantsBlobs)) {
    try {
      // A repo on a host the team hasn't connected folds without its text and files, and nothing is tried again.
      const reader = (unread = !(await connected(service, team, path))) ? undefined : await readerOf(service, team, path);
      if (reader) {
        if (w.text) text = (await reader.pulls(path, [pr])).get(pr);
        if (wantsBlobs) blobs = await reader.blobs(path, w.fold!.blobs);
      } else if (!unread) failed = "the workspace's GitHub App isn't installed on this repository";
    } catch (error) {
      failed = (error as Error).message;
    }
  }
  if (failed !== undefined && tries + 1 < TRIES) {
    console.warn(`metrics: ${path ?? repo}#${pr} not read for review figures (try ${tries + 1}): ${failed}`);
    await db.transaction(team, (tx) => addJob(tx, FOLD_KIND, { repo, unitKey, tries: tries + 1 }, RETRY_SECONDS[tries] ?? 600));
    return;
  }
  const checked = failed === undefined && !unread && wantsBlobs;
  await db.transaction(team, async (tx) => {
    // One repo's folds write one at a time: two committing side by side would each miss the other's rows (a fix PR's
    // text, the merge it names), and the escape between them would wait for the repo's next merge.
    await tx`select pg_advisory_xact_lock(hashtextextended(${`${FOLD_KIND} ${repo} `} || current_setting('fleetd.team'), 0))`;
    if (w.text && text !== undefined) {
      const refs: Ref[] = text === null ? [] : refsOf(text.title, text.body);
      await tx`insert into metric_pr_texts (repo, pr_number, merged_ms, refs, files) values (${repo}, ${pr}, ${Number(w.merge.merged_ms)}, ${JSON.stringify(refs)}, ${text === null ? null : JSON.stringify(text.files)})
        on conflict do nothing`;
    }
    if (w.fold) await writeChange(tx, w.merge, w.fold.tasks, w.fold.level, blobs, checked);
    await foldEscapes(tx, repo, now);
  });
}

async function writeChange(tx: Tx, m: Merge, tasks: TaskFold[], level: Level, blobs: Map<string, string | null>, checked: boolean): Promise<void> {
  const panel = tasks.some((t) => t.lane === "breaker" || t.lane === "second");
  const done = await tx`insert into metric_review_changes (change_id, repo, pr_number, merged_ms, level, panel, reviews, checked)
    values (${m.change_id}, ${m.repo}, ${Number(m.pr_number)}, ${Number(m.merged_ms)}, ${level}, ${panel ? 1 : 0}, ${tasks.length}, ${checked ? 1 : 0})
    on conflict do nothing returning change_id`;
  if (done.length === 0) return;
  for (const t of tasks) {
    await tx`insert into metric_reviews (task_id, change_id, lane, profile, verdicts, blocking, non_blocking, output_tokens, tokens)
      values (${t.taskId}, ${m.change_id}, ${t.lane}, ${t.profile ?? null}, ${t.verdicts}, ${t.blocking}, ${t.nonBlocking}, ${t.outputTokens}, ${t.tokens ?? null})
      on conflict do nothing`;
    for (const [i, f] of t.findings.entries()) {
      const n = i + 1;
      let outcome: Outcome | undefined;
      if (checked && t.sha !== undefined && m.merged_sha !== null && f.path !== undefined) {
        const before = blobs.get(blobKey({ sha: t.sha, path: f.path }));
        const afterKey = blobKey({ sha: m.merged_sha, path: f.path });
        const after = blobs.has(afterKey) ? blobs.get(afterKey) : undefined;
        outcome = outcomeOf(f, before ?? undefined, after, t.resolved || t.refuted.has(n));
      }
      await tx`insert into metric_findings (task_id, n, change_id, lane, profile, blocking, path, line, source, outcome)
        values (${t.taskId}, ${n}, ${m.change_id}, ${t.lane}, ${t.profile ?? null}, ${f.blocking ? 1 : 0}, ${f.path ?? null}, ${f.line ?? null}, ${f.source}, ${outcome ?? null})
        on conflict do nothing`;
    }
  }
}

// ---- Escapes: merged PRs of one repo found buggy later (the hub's `foldEscapes`, scoped to the repo). ----

type Culprit = { change_id: string | null; repo: string; pr_number: string | null; merged_ms: string; title: string | null };
type Found = { how: How; by: string; foundMs: number; area?: string[]; fixer?: number };

/**
 * Records each escape the repo's rows show now that isn't recorded yet, in a few statements however many rows the
 * repo has: its merges a culprit or a fix can be (merged in the lookback and the escape window before it), the
 * escapes already recorded and the reviewed merges' levels are read once and looked up in memory; then the files of
 * the PRs the new escapes need, then their reviewers and findings, then the escapes, one statement each, so no query is
 * asked per reference.
 */
export async function foldEscapes(tx: Tx, repo: string, now: number): Promise<void> {
  const since = now - LOOKBACK_MS;
  const path = (trainRepo(repo) ?? repo).toLowerCase();
  // A merge before the window can't be an escape found in the lookback: `wanted` turns it away.
  const merges = await tx<(Culprit & { merged_sha: string | null; workstream_id: string | null })[]>`
    select change_id, repo, pr_number, merged_ms, title, merged_sha, workstream_id from metric_merges
    where repo = ${repo} and route <> 'skipped' and merged_ms >= ${since - ESCAPE_WINDOW_MS} order by merged_ms desc`;
  const ids = merges.flatMap((m) => (m.change_id === null ? [] : [m.change_id]));
  if (ids.length === 0) return;
  const [recorded, reviewed, reverts, texts, fixOrders] = await Promise.all([
    tx<{ pr_number: string; how: string; by_ref: string }[]>`select pr_number, how, by_ref from metric_escapes where repo = ${repo}`,
    tx<{ change_id: string; level: string }[]>`select change_id, level from metric_review_changes where change_id = any(${tx.array(ids, "text")})`,
    tx<{ culprit_sha: string; revert_pr: string; at_ms: string }[]>`select culprit_sha, revert_pr, at_ms from train_reverts where repo = ${path} and at_ms >= ${since}`,
    tx<{ pr_number: string; merged_ms: string; refs: string; files: string | null }[]>`
      select pr_number, merged_ms, refs, files from metric_pr_texts where repo = ${repo} and merged_ms >= ${since} and refs <> '[]'`,
    tx<{ check_name: string; sha: string; workstream_id: string; at_ms: string }[]>`
      select check_name, sha, workstream_id, at_ms from train_fix_orders where repo = ${path} and at_ms >= ${since}`,
  ]);
  const keyOf = (culprit: Culprit, f: { how: string; by: string }) => `${Number(culprit.pr_number)} ${f.how} ${f.by}`;
  const done = new Set(recorded.map((e) => `${Number(e.pr_number)} ${e.how} ${e.by_ref}`));
  const levels = new Map(reviewed.map((r) => [r.change_id, r.level]));
  const byPr = (pr: number) => merges.filter((m) => m.pr_number !== null && Number(m.pr_number) === pr).slice(0, 1);
  const bySha = (sha: string) => merges.filter((m) => m.merged_sha !== null && m.merged_sha.startsWith(sha.toLowerCase()));
  const byOrder = (ws: string) => merges.filter((m) => m.workstream_id === ws);
  type Wanted = Culprit & { change_id: string; pr_number: string };
  /** Whether `culprit` would be recorded as found `f` now: a merge the train reviewed, in the window, not recorded yet. */
  const wanted = (culprit: Culprit, f: Omit<Found, "area">): culprit is Wanted => {
    if (culprit.change_id === null || culprit.pr_number === null) return false;
    if (f.fixer === Number(culprit.pr_number)) return false;
    const merged = Number(culprit.merged_ms);
    if (merged > f.foundMs || f.foundMs - merged > ESCAPE_WINDOW_MS) return false;
    if (f.how !== "revert" && /^\s*revert\b/i.test(culprit.title ?? "")) return false;
    // Not reviewed by the train, or not folded yet: its own fold records it.
    if (!levels.has(culprit.change_id)) return false;
    return !done.has(keyOf(culprit, f));
  };

  // Each escape the rows show, in the order the hub finds them, with what its area is once the PRs' files are read
  // (`null`: none, and no escape).
  type FilesOf = (pr: string | number | null) => string[] | undefined;
  const found: { culprit: Wanted; f: Omit<Found, "area">; area: (files: FilesOf) => string[] | undefined | null; files: (string | null)[] }[] = [];
  // The train's reverts: a red main bisected to its culprit, reverted.
  for (const r of reverts) {
    const f = { how: "revert" as const, by: `#${r.revert_pr}`, foundMs: Number(r.at_ms), fixer: Number(r.revert_pr) };
    for (const culprit of bySha(r.culprit_sha)) if (wanted(culprit, f)) found.push({ culprit, f, area: (files) => files(culprit.pr_number), files: [culprit.pr_number] });
  }
  // What merged PRs' texts name: reverts, `Fixes a bug from:` lines, and PRs named in a fix's sentence about a bug.
  for (const t of texts) {
    const fixFiles = t.files == null ? undefined : json<string[]>(t.files, []);
    for (const ref of json<Ref[]>(t.refs, [])) {
      const culprits = ref.pr !== undefined ? byPr(ref.pr) : ref.sha !== undefined ? bySha(ref.sha) : ref.order !== undefined ? byOrder(ref.order) : [];
      const f = { how: ref.how, by: `#${t.pr_number}`, foundMs: Number(t.merged_ms), fixer: Number(t.pr_number) };
      for (const culprit of culprits) {
        if (!wanted(culprit, f)) continue;
        if (ref.how === "revert") found.push({ culprit, f, area: (files) => files(culprit.pr_number) ?? fixFiles, files: [culprit.pr_number] });
        else found.push({ culprit, f, area: () => fixFiles, files: [] });
      }
    }
  }
  // Fix orders for a red check: the merge it went red on, when the fix changed a file that merge changed.
  for (const o of fixOrders) {
    const culprits = bySha(o.sha);
    if (culprits.length === 0) continue;
    for (const fix of byOrder(o.workstream_id)) {
      if (fix.pr_number === null || Number(fix.merged_ms) < Number(o.at_ms)) continue;
      const f = { how: "fix_order" as const, by: `${o.check_name.slice(0, 200)} · #${fix.pr_number}`, foundMs: Number(fix.merged_ms), fixer: Number(fix.pr_number) };
      for (const culprit of culprits) {
        if (!wanted(culprit, f)) continue;
        const area = (files: FilesOf) => {
          const fixFiles = files(fix.pr_number);
          const both = fixFiles === undefined ? [] : (files(culprit.pr_number)?.filter((file) => fixFiles.includes(file)) ?? []);
          return both.length === 0 ? null : both;
        };
        found.push({ culprit, f, area, files: [fix.pr_number, culprit.pr_number] });
      }
    }
  }
  if (found.length === 0) return;

  const prs = [...new Set(found.flatMap((x) => x.files).flatMap((pr) => (pr === null ? [] : [Number(pr)])))];
  const fileRows =
    prs.length === 0 ? [] : await tx<{ pr_number: string; files: string | null }[]>`select pr_number, files from metric_pr_texts where repo = ${repo} and pr_number = any(${tx.array(prs, "int8")})`;
  const filesByPr = new Map(fileRows.map((r) => [Number(r.pr_number), r.files == null ? undefined : json<string[]>(r.files, [])]));
  const files: FilesOf = (pr) => (pr === null ? undefined : filesByPr.get(Number(pr)));
  const escapes: { culprit: Wanted; f: Found }[] = [];
  for (const { culprit, f, area } of found) {
    const got = area(files);
    if (got === null || done.has(keyOf(culprit, f))) continue;
    done.add(keyOf(culprit, f));
    escapes.push({ culprit, f: { ...f, ...(got ? { area: got } : {}) } });
  }
  await write(tx, escapes, levels);
}

/** The escapes, each with its culprit's level, reviewers, and whether a finding of its review was in the area. */
async function write(tx: Tx, escapes: { culprit: Culprit & { change_id: string }; f: Found }[], levels: Map<string, string>): Promise<void> {
  if (escapes.length === 0) return;
  const changes = tx.array([...new Set(escapes.map((e) => e.culprit.change_id))], "text");
  const [lanes, paths] = await Promise.all([
    tx<{ change_id: string; lane: string; profile: string | null }[]>`
      select distinct change_id, lane, profile from metric_reviews where change_id = any(${changes}) order by change_id, lane, profile`,
    tx<{ change_id: string; path: string }[]>`select distinct change_id, path from metric_findings where change_id = any(${changes}) and path is not null`,
  ]);
  const reviewers = new Map<string, ({ lane: string } | { lane: string; profile: string })[]>();
  for (const r of lanes) reviewers.set(r.change_id, [...(reviewers.get(r.change_id) ?? []), r.profile === null ? { lane: r.lane } : { lane: r.lane, profile: r.profile }]);
  const flaggedPaths = new Map<string, string[]>();
  for (const r of paths) flaggedPaths.set(r.change_id, [...(flaggedPaths.get(r.change_id) ?? []), r.path]);
  const rows = escapes.map(({ culprit, f }) => ({
    repo: culprit.repo,
    pr_number: Number(culprit.pr_number),
    how: f.how,
    by_ref: f.by,
    change_id: culprit.change_id,
    merged_ms: Number(culprit.merged_ms),
    found_ms: f.foundMs,
    level: levels.get(culprit.change_id) as string,
    reviewers: JSON.stringify(reviewers.get(culprit.change_id) ?? []),
    flagged: f.area === undefined ? null : (flaggedPaths.get(culprit.change_id) ?? []).some((p) => f.area!.includes(p)) ? 1 : 0,
  }));
  await tx`insert into metric_escapes (repo, pr_number, how, by_ref, change_id, merged_ms, found_ms, level, reviewers, flagged)
    select repo, pr_number, how, by_ref, change_id, merged_ms, found_ms, level, reviewers, flagged
    from jsonb_to_recordset(${rows}::jsonb) as r(repo text, pr_number bigint, how text, by_ref text, change_id text, merged_ms bigint, found_ms bigint, level text, reviewers text, flagged bigint)
    on conflict do nothing`;
}

/** Deletes the folded rows of merges older than `cutoffMs` (./store.ts `prune`), a batch at a time; true when more is left. */
export async function prune(tx: Tx, cutoffMs: number, batch: number): Promise<boolean> {
  const old = (await tx<{ change_id: string }[]>`select change_id from metric_review_changes where merged_ms < ${cutoffMs} limit ${batch}`).map((r) => r.change_id);
  if (old.length > 0) {
    await tx`delete from metric_findings where change_id = any(${tx.array(old, "text")})`;
    await tx`delete from metric_reviews where change_id = any(${tx.array(old, "text")})`;
    await tx`delete from metric_review_changes where change_id = any(${tx.array(old, "text")})`;
  }
  await tx`delete from metric_pr_texts where merged_ms < ${cutoffMs}`;
  await tx`delete from metric_escapes where merged_ms < ${cutoffMs}`;
  return old.length === batch;
}

// ---- The read. ----

/**
 * The reviews figures for merges in `[sinceMs, untilMs)` on `repos` (the hub's `read`); undefined when none were folded.
 * Only what the asker sees: the review figures are of the bots of whoever looks.
 */
export async function read(tx: Tx, sinceMs: number, untilMs: number, repos: string[]): Promise<MetricsReviews | undefined> {
  if (repos.length === 0) return undefined;
  const changes: ChangeRow[] = (
    await tx<{ change_id: string; repo: string; pr_number: string; merged_ms: string; level: string; panel: string }[]>`
      select change_id, repo, pr_number, merged_ms, level, panel from metric_review_changes
      where merged_ms >= ${sinceMs} and merged_ms < ${untilMs} and repo = any(${tx.array(repos, "text")})`
  ).map((r) => ({ changeId: r.change_id, repo: r.repo, prNumber: Number(r.pr_number), mergedMs: Number(r.merged_ms), level: levelOf(r.level, true), panel: Number(r.panel) !== 0 }));
  if (changes.length === 0) return undefined;
  const ids = tx.array(changes.map((c) => c.changeId), "text");
  const [reviewRows, findingRows, escapeRows, mergeRows] = await Promise.all([
    tx<{ task_id: string; change_id: string; lane: string; profile: string | null; output_tokens: string; tokens: string | null }[]>`
      select task_id, change_id, lane, profile, output_tokens, tokens from metric_reviews where change_id = any(${ids})`,
    tx<{ task_id: string; change_id: string; lane: string; profile: string | null; blocking: string; outcome: string | null }[]>`
      select task_id, change_id, lane, profile, blocking, outcome from metric_findings where change_id = any(${ids})`,
    tx<{ change_id: string; how: string; by_ref: string; found_ms: string; flagged: string | null }[]>`
      select change_id, how, by_ref, found_ms, flagged from metric_escapes where change_id = any(${ids})`,
    tx<{ change_id: string; url: string | null; title: string | null }[]>`
      select distinct on (change_id) change_id, url, title from metric_merges where change_id = any(${ids}) and route = 'train'`,
  ]);
  const rows: ReviewRow[] = reviewRows.map((r) => ({
    taskId: r.task_id,
    changeId: r.change_id,
    lane: laneOf(r.lane),
    ...(r.profile === null ? {} : { profile: r.profile }),
    outputTokens: Number(r.output_tokens),
    ...(r.tokens === null ? {} : { tokens: Number(r.tokens) }),
  }));
  const findings: FindingRow[] = findingRows.map((f) => ({
    taskId: f.task_id,
    changeId: f.change_id,
    lane: laneOf(f.lane),
    ...(f.profile === null ? {} : { profile: f.profile }),
    blocking: Number(f.blocking) !== 0,
    ...(f.outcome === "fixed" || f.outcome === "disputed" || f.outcome === "ignored" ? { outcome: f.outcome } : {}),
  }));
  const byId = new Map(changes.map((c) => [c.changeId, c]));
  const mergeById = new Map(mergeRows.map((x) => [x.change_id, x]));
  const escapes: EscapeRow[] = escapeRows.flatMap((e) => {
    const ch = byId.get(e.change_id);
    if (!ch) return [];
    const m = mergeById.get(e.change_id);
    const name = repoOfKey(ch.repo);
    return [
      {
        repo: ch.repo,
        prNumber: ch.prNumber,
        changeId: ch.changeId,
        how: e.how as How,
        by: e.by_ref,
        foundMs: Number(e.found_ms),
        ...(e.flagged === null ? {} : { flagged: Number(e.flagged) !== 0 }),
        url: m?.url ?? (name ? prUrl(name, ch.prNumber) : `https://${ch.repo}/pull/${ch.prNumber}`),
        ...(m?.title ? { title: m.title.slice(0, 300) } : {}),
      },
    ];
  });
  return reviews(changes, rows, findings, escapes);
}
