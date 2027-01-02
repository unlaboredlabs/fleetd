// The base's CI of each train repo (the hub's hub/train/main_ci.ts, and service.ts `mainCiPass`, `mainCiNote`): read
// once a minute by the repo's watch pass (./watch.ts), a `ci.main` event when its state changes, and, while it is
// red, the note the status area shows (src/status/rows.ts `mainCiNote`): which checks, and whether a fix is under
// way (a fix order, or a PR on the train that fixes it: ./red_fix.ts) or the watch re-runs them once. The train never holds merges for it.
//
// What the hub keeps in memory (`GithubSync`: the default branch, the last read and its time), and where it is
// here: the repo's `train_main_ci` row, so any instance's pass goes on
// from the last one's read. As on the hub, the first read of a repo emits its state, and a base read red then opens
// nothing: fix orders come only from a merged commit's watch and a scheduled run that failed since. The row also
// keeps when merged PRs were last read for merges outside the train (./outside.ts, `watch_since_ms`).
import type { ProjectRef } from "fleetd/contracts";
import { isoMs } from "fleetd/hub/store/time";
import type { CheckRun } from "fleetd/hub/train/checks";
import { checkOutcomes, ciState, mergePassed, type PassedMap } from "fleetd/hub/train/main_ci";
import type { Clock } from "fleetd/shared/clock";
import { append, together, type Tx } from "../area.ts";
import type { TrainHost } from "./host.ts";
import { redFixes } from "./red_fix.ts";

/** The base's CI as last read (the hub's `MainCi`). */
export type MainCi = { sha: string; state: CiState; failing: string[]; sinceMs: number; asOfMs: number };
type CiState = ReturnType<typeof ciState>[0];
export type PendingChecks = { sha: string; atMs: number; names: string[] };
export type NewerCheckStatus = { kind: "passed"; sha: string } | { kind: "pending"; sha: string } | undefined;

/** What the watch did about a check's run on a merged commit (the hub's watch.ts RERAN, RECOVERED, MANUAL). */
export const RERAN = "reran";
export const RECOVERED = "recovered";
/** A job cut off at its time limit, which the watch re-ran once (the hub's verify.ts CUT; ./watch.ts `cutOff`). */
export const CUT = "cut_off";
export const MANUAL = "manual";
/** In "Merge, then verify": failed again on its re-run, but not on the same test, so nothing reverted (./verify.ts). */
export const FLAKY = "flaky";
/** On another open PR's branch: its writer was told of the failure (the hub's watch.ts TOLD). */
export const TOLD = "told";
/** On a non-default branch with no open PR or no writer task: no order opened (the hub's watch.ts SKIPPED). */
export const SKIPPED = "skipped";

type Row = {
  base: string | null;
  sha: string | null;
  state: CiState | null;
  failing: string[];
  passed: PassedMap;
  pending: PendingChecks | null;
  since_ms: string | null;
  as_of_ms: string | null;
  read_ms: string | null;
  scheduled_ms: string | null;
  scheduled_from_ms: string | null;
};

/** The repo's row, made when it has none, locked until the transaction ends. */
export async function row(tx: Tx, repo: string): Promise<Row> {
  await tx`insert into train_main_ci (repo) values (${repo}) on conflict do nothing`;
  const [r] = await tx<Row[]>`select base, sha, state, failing, passed, pending, since_ms, as_of_ms, read_ms, scheduled_ms, scheduled_from_ms from train_main_ci where repo = ${repo} for update`;
  if (!r) throw new Error(`the base of ${repo} has no row`);
  return r;
}

/** The repo's default branch as last read, if it was. */
export async function baseOf(tx: Tx, repo: string): Promise<string | undefined> {
  const [r] = await tx<{ base: string | null }[]>`select base from train_main_ci where repo = ${repo}`;
  return r?.base ?? undefined;
}

export async function setBase(tx: Tx, repo: string, base: string): Promise<void> {
  await row(tx, repo);
  await tx`update train_main_ci set base = ${base} where repo = ${repo}`;
}

/** Whether this pass reads main CI (the hub's `takeDue`); marks the try when it does. */
export async function takeDue(tx: Tx, repo: string, nowMs: number, everyMs: number): Promise<boolean> {
  const r = await row(tx, repo);
  const due = r.read_ms === null || nowMs - Number(r.read_ms) >= everyMs;
  if (due) await tx`update train_main_ci set read_ms = ${nowMs} where repo = ${repo}`;
  return due;
}

/** Keeps a read and emits `ci.main` when its state changed (the hub's `record` and its event). */
export async function record(tx: Tx, clock: Clock, repo: string, projectRef: ProjectRef, runs: CheckRun[], observedMs?: number): Promise<void> {
  const [state, failing] = ciState(runs);
  const sha = (runs.find((r) => r.head_sha)?.head_sha ?? "").toLowerCase();
  const now = clock.now();
  const observed = observedMs === undefined ? now : Math.min(observedMs, now);
  const [watched] = sha !== "" ? await tx<{ since_ms: string }[]>`select since_ms from train_watches where repo = ${repo} and sha = ${sha}` : [];
  const commitAt = watched ? Math.min(observed, Number(watched.since_ms)) : observed;
  const r = await row(tx, repo);
  const changed = r.state === null || r.state !== state;
  const since = !changed && r.since_ms !== null ? Number(r.since_ms) : now;
  const { passed: passedNow, pending: pendingNow } = checkOutcomes(runs);
  const passed = sha !== "" ? mergePassed(r.passed ?? {}, sha, commitAt, passedNow).next : (r.passed ?? {});
  const pending: PendingChecks | null =
    sha !== "" && pendingNow.length > 0 ? { sha, atMs: r.pending?.sha === sha ? r.pending.atMs : commitAt, names: pendingNow } : null;
  await tx`update train_main_ci set sha = ${sha}, state = ${state}, failing = ${JSON.stringify(failing)}::text::jsonb,
    passed = ${JSON.stringify(passed)}::text::jsonb, pending = ${pending === null ? null : JSON.stringify(pending)}::text::jsonb,
    since_ms = ${since}, as_of_ms = ${now} where repo = ${repo}`;
  if (!changed) return;
  const failingText = failing.length === 0 ? "" : `: ${failing.join(", ")}`;
  await append(tx, clock, {
    at: isoMs(now),
    type: "ci.main",
    machineId: projectRef.machineId,
    projectId: projectRef.projectId,
    summary: `main CI ${state} on ${repo}${failingText}`,
    data: { repo, sha, state, failing: failing.map((f) => [...f].slice(0, 120).join("")).filter((f) => f !== "") },
  });
}

/** Records checks that passed on a default-branch commit (using its commit/merge time `atMs` so older commits never outrank newer ones). */
export async function recordPassed(tx: Tx, repo: string, rawSha: string, atMs: number, passedNames: string[]): Promise<boolean> {
  const sha = rawSha.toLowerCase();
  if (sha === "" || passedNames.length === 0) return false;
  const r = await row(tx, repo);
  const { next, changed } = mergePassed(r.passed ?? {}, sha, atMs, passedNames);
  if (!changed) return false;
  await tx`update train_main_ci set passed = ${JSON.stringify(next)}::text::jsonb where repo = ${repo}`;
  return true;
}

/** The per-check passed map last recorded for `repo`'s default branch. */
export async function passedChecks(tx: Tx, repo: string): Promise<PassedMap> {
  const [r] = await tx<Pick<Row, "passed">[]>`select passed from train_main_ci where repo = ${repo.toLowerCase()}`;
  return r?.passed ?? {};
}

/** Whether a newer commit on the default branch already passed `check`, or currently has `check` queued/running. */
export async function newerCheckStatus(tx: Tx, repo: string, check: string, rawSha: string, sinceMs: number): Promise<NewerCheckStatus> {
  const sha = rawSha.toLowerCase();
  const [r] = await tx<Pick<Row, "passed" | "pending">[]>`select passed, pending from train_main_ci where repo = ${repo.toLowerCase()}`;
  if (!r) return undefined;
  const hit = r.passed?.[check];
  if (hit && hit.sha !== sha && hit.atMs > sinceMs) return { kind: "passed", sha: hit.sha };
  if (r.pending && r.pending.sha !== sha && r.pending.atMs > sinceMs && r.pending.names.includes(check)) {
    return { kind: "pending", sha: r.pending.sha };
  }
  return undefined;
}

/** Main-branch CI as last read. */
export async function mainCi(tx: Tx, repo: string): Promise<MainCi | undefined> {
  const [r] = await tx<Row[]>`select sha, state, failing, since_ms, as_of_ms from train_main_ci where repo = ${repo.toLowerCase()}`;
  if (!r || r.state === null) return undefined;
  return { sha: r.sha ?? "", state: r.state, failing: r.failing, sinceMs: Number(r.since_ms), asOfMs: Number(r.as_of_ms) };
}

/** The newest fix order opened for `check` failing on the repo's base, and the commit it failed on. */
export async function fixOrder(tx: Tx, repo: string, check: string): Promise<{ sha: string; order: string; atMs: number; commitMs: number } | undefined> {
  const [r] = await tx<{ sha: string; workstream_id: string; at_ms: string; commit_ms: string | null }[]>`
    select sha, workstream_id, at_ms, commit_ms from train_fix_orders where repo = ${repo} and check_name = ${check} order by at_ms desc, sha desc limit 1`;
  return r ? { sha: r.sha, order: r.workstream_id, atMs: Number(r.at_ms), commitMs: Number(r.commit_ms ?? r.at_ms) } : undefined;
}

/** Each of `checks` whose newest fix order (`fixOrder`) is open, with that order: read together, however many there are. */
export async function openFixOrders(tx: Tx, host: Pick<TrainHost, "workstream">, repo: string, checks: string[]): Promise<Map<string, string>> {
  if (checks.length === 0) return new Map();
  const rows = await tx<{ check_name: string; workstream_id: string }[]>`
    select distinct on (check_name) check_name, workstream_id from train_fix_orders
    where repo = ${repo} and check_name in (select jsonb_array_elements_text(${checks}::jsonb)) order by check_name, at_ms desc, sha desc`;
  const orders = [...new Set(rows.map((r) => r.workstream_id))];
  const found = await together(...orders.map((order) => host.workstream(tx, order)));
  const open = new Set(orders.filter((_, i) => found[i]?.open === true));
  return new Map(rows.filter((r) => open.has(r.workstream_id)).map((r) => [r.check_name, r.workstream_id]));
}

/** The fix order `check` failing at `sha` itself is for, when it has one. */
export async function fixOrderAt(tx: Tx, repo: string, check: string, sha: string): Promise<string | undefined> {
  const [r] = await tx<{ workstream_id: string }[]>`select workstream_id from train_fix_orders where repo = ${repo} and check_name = ${check} and sha = ${sha}`;
  return r?.workstream_id;
}

/** The checks with a fix order for their failure at `sha`. */
export async function orderedAt(tx: Tx, repo: string, sha: string): Promise<Set<string>> {
  const rows = await tx<{ check_name: string }[]>`select check_name from train_fix_orders where repo = ${repo} and sha = ${sha}`;
  return new Set(rows.map((r) => r.check_name));
}

/** Records that `check` failing at `sha` is `order`'s to fix. */
export async function putFixOrder(tx: Tx, repo: string, check: string, sha: string, order: string, atMs: number, commitMs = atMs): Promise<void> {
  await tx`insert into train_fix_orders (repo, check_name, sha, workstream_id, at_ms, commit_ms) values (${repo}, ${check}, ${sha}, ${order}, ${atMs}, ${commitMs}) on conflict do nothing`;
}

export type WatchCheck = { name: string; runId: number; did: string; atMs: number };

/** What the watch did about the checks of merged commit `sha`, oldest first. */
export async function watchChecks(tx: Tx, repo: string, sha: string): Promise<WatchCheck[]> {
  const rows = await tx<{ check_name: string; run_id: string; did: string; at_ms: string }[]>`
    select check_name, run_id, did, at_ms from train_watch_checks where repo = ${repo} and sha = ${sha} order by at_ms, check_name, run_id`;
  return rows.map((r) => ({ name: r.check_name, runId: Number(r.run_id), did: r.did, atMs: Number(r.at_ms) }));
}

/** The checks the watch re-ran on merged commit `sha` that haven't passed or got a fix order since (the hub's `rerunning`). */
export async function rerunning(tx: Tx, repo: string, rawSha: string): Promise<string[]> {
  const sha = rawSha.toLowerCase();
  const seen = await watchChecks(tx, repo, sha);
  const settled = new Set(seen.filter((s) => s.did === RECOVERED || s.did === FLAKY || s.did === TOLD || s.did === SKIPPED).map((s) => s.name));
  const names = [...new Set(seen.filter((s) => (s.did === RERAN || s.did === CUT) && !settled.has(s.name)).map((s) => s.name))];
  if (names.length === 0) return [];
  const ordered = await tx<{ check_name: string }[]>`
    select check_name from train_fix_orders where repo = ${repo} and sha = ${sha} and check_name in (select jsonb_array_elements_text(${names}::jsonb))`;
  return names.filter((name) => !ordered.some((r) => r.check_name === name));
}

/**
 * Its reads leave together, so a red base with many failing checks and a full train takes the same round trips as one
 * with none, avoiding serial per-check status latency while the base is red.
 */
async function noteFor(tx: Tx, host: Pick<TrainHost, "workstream">, repo: string, base: string, ci: MainCi): Promise<string | undefined> {
  if (ci.state === "green") return undefined;
  if (ci.state !== "red") {
    const again = await rerunning(tx, repo, ci.sha);
    return ci.state === "pending" && again.length > 0 ? `${again.map((n) => `\`${n}\``).join(", ")} failed on ${base} after the merge, re-running once` : undefined;
  }
  const orders = openFixOrders(tx, host, repo, ci.failing);
  const [again, open, fixes] = await together(rerunning(tx, repo, ci.sha), orders, redFixes(tx, repo, ci, orders));
  const fixing = ci.failing.filter((name) => open.has(name));
  const onTrain = fixes.map((c) => `#${c.prNumber}`);
  const quoted = (names: string[]) => names.map((n) => `\`${n}\``).join(", ");
  const what = ci.failing.length === 0 ? `CI is red on ${base}` : ci.failing.length === 1 ? `${quoted(ci.failing)} is red on ${base}` : `${quoted(ci.failing)} are red on ${base}`;
  const fix =
    onTrain.length > 0
      ? `fix in progress: ${onTrain.join(", ")}`
      : fixing.length === 0 && ci.failing.some((n) => again.includes(n))
        ? "re-running once"
        : fixing.length === 0
          ? "no fix under way"
          : fixing.length === ci.failing.length
            ? "fix in progress"
            : `fix in progress for ${quoted(fixing)}`;
  return `${what}, ${fix}`;
}

/**
 * While the base's CI is red, the status view's note (the hub's `mainCiNote`, its words): which checks, and whether
 * a fix is under way (a PR on the train that fixes the red, ./red_fix.ts, or an open fix order for the check) or the
 * watch re-runs them once. Undefined once it is green.
 */
export async function mainCiNote(tx: Tx, host: Pick<TrainHost, "workstream">, rawRepo: string): Promise<string | undefined> {
  const repo = rawRepo.toLowerCase();
  const [r] = await tx<Pick<Row, "base" | "sha" | "state" | "failing" | "since_ms" | "as_of_ms">[]>`
    select base, sha, state, failing, since_ms, as_of_ms from train_main_ci where repo = ${repo}`;
  if (!r || r.state === null || r.state === "green") return undefined;
  const ci: MainCi = { sha: r.sha ?? "", state: r.state, failing: r.failing, sinceMs: Number(r.since_ms), asOfMs: Number(r.as_of_ms) };
  return await noteFor(tx, host, repo, r.base ?? "main", ci);
}

/**
 * Bulk `mainCiNote` for the team's repos: one query reads every red or pending `train_main_ci` row (green repos need
 * none of the follow-up watch/fix queries), returning a map of lowercase repo -> note.
 * Only what the asker sees: a red main branch is said of the repositories of whoever asks.
 */
export async function mainCiNotes(tx: Tx, host: Pick<TrainHost, "workstream">): Promise<Map<string, string>> {
  const rows = await tx<(Pick<Row, "base" | "sha" | "state" | "failing" | "since_ms" | "as_of_ms"> & { repo: string })[]>`
    select repo, base, sha, state, failing, since_ms, as_of_ms from train_main_ci where state in ('red', 'pending')`;
  const out = new Map<string, string>();
  await together(
    ...rows.map(async (r) => {
      if (r.state === null) return;
      const ci: MainCi = { sha: r.sha ?? "", state: r.state, failing: r.failing, sinceMs: Number(r.since_ms), asOfMs: Number(r.as_of_ms) };
      const note = await noteFor(tx, host, r.repo.toLowerCase(), r.base ?? "main", ci);
      if (note !== undefined) out.set(r.repo.toLowerCase(), note);
    }),
  );
  return out;
}
