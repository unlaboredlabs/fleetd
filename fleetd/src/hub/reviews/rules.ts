// The text reviewers and authors get.
import { hostOf } from "../../shared/git_host.ts";
import { gitReviewPrompt } from "./candidate.ts";
import type { Change, Decision } from "../../shared/contracts.ts";
import { fixYourPr, type PromptSetLike } from "../train/prompts.ts";

/** What a revert the merge train opened reverts (`ChangeRecords.revertIn`): its reviewers judge it by that. */
export type RevertOf = { culpritSha: string; check: string; redSha: string };

/**
 * The bar a train revert's reviewers judge it by, in place of its order's brief, which is the reverted PR's: it applies
 * cleanly, restores the check to green, and breaks nothing else. Empty for any other PR.
 */
export const revertBar = (set: PromptSetLike, revert: RevertOf | undefined): string[] =>
  revert === undefined ? [] : [set.render("review.revert", { culprit: revert.culpritSha.slice(0, 9), check: revert.check, redSha: revert.redSha.slice(0, 9) })];

/** The brief's visible user steps, for a reviewer to judge the diff against like the goal; none without any. */
export function stepsPart(steps: readonly string[] | undefined): string[] {
  if (steps === undefined || steps.length === 0) return [];
  return [`A user will try these steps on the PR's build before it merges (judge the diff against them like the goal):\n${steps.map((t, i) => `${i + 1}. ${t.trim()}`).join("\n")}`];
}

const CI_NOT_BLOCKING =
  "Anything CI already checks (type errors, lint, formatting, builds, existing tests) is CI's job and is never a blocking finding.";
const CI_GATES_MERGE =
  "CI runs the full suite on this head and gates the merge: don't run the whole workspace, don't rerun or wait for CI, keep each command under 4 minutes, and never sleep to wait on a command.";
const NO_CI_BLOCKING =
  "No CI runs on this pull request: nothing else runs this repo's tests, and the train merges on this review alone. Any existing test the change breaks (passes on the base, fails on this head) is a blocking finding — even in another module — named with its command and failing output (check on the base if unsure; a test that already failed on the base never blocks).";
const NO_CI_RUN_TESTS =
  "Because no CI runs on this pull request, find and run the existing tests that depend on the changed code (not the whole suite): search the repo for who imports, calls, or references the changed files and names (including removed or renamed ones, not only the test file beside the change), and when changing an internal helper or shared behavior, trace its callers to the public method or feature it implements and search the test tree for tests covering that method or sibling implementations. Run the matching tests (not only the closest file), keep each command under 4 minutes, never sleep to wait on a command, and if those tests can't run, say why in your summary.";
const DELTA_CI =
  "never block on what CI checks (types, lint, tests, build), and run only the tests nearest what changed since.";
const DELTA_NO_CI =
  "no CI runs on this pull request, so also search for and run existing tests that depend on what changed since (not only the closest file) and block on any existing test the change breaks (passes on the base, fails on this head).";

/** Replaces the CI sentences in a reviewer prompt when no CI runs on the PR; appends them if an override removed them. */
function withoutCiReview(intro: string): string {
  const hasBlocking = intro.includes(CI_NOT_BLOCKING);
  const hasRun = intro.includes(CI_GATES_MERGE);
  let out = intro.replace(CI_NOT_BLOCKING, NO_CI_BLOCKING).replace(CI_GATES_MERGE, NO_CI_RUN_TESTS);
  const extra = [!hasBlocking ? NO_CI_BLOCKING : "", !hasRun ? NO_CI_RUN_TESTS : ""].filter(Boolean);
  if (extra.length) out = `${out}\n${extra.join(" ")}`;
  return out;
}

/** Replaces the CI clause in `review.delta` on round 2+ when no CI runs on the PR; appends it if an override removed it. */
function withoutCiDelta(delta: string): string {
  if (delta.includes(DELTA_CI)) return delta.replace(DELTA_CI, DELTA_NO_CI);
  return `${delta}\n${DELTA_NO_CI[0]!.toUpperCase()}${DELTA_NO_CI.slice(1)}`;
}

/**
 * A reviewer's prompt: the PR diff ref, the revert bar (for a train revert) or brief's goal (when passed),
 * the author's `Unsure:` line from the PR's `body` (never the rest of the PR description), and for rounds 2+
 * the earlier reviewed head + open must-fixes. The body and the revert are required so a caller can't drop either.
 */
export function reviewPrompt(
  set: PromptSetLike,
  change: Change,
  reviewed: string | undefined,
  body: string | null | undefined,
  revert: RevertOf | undefined,
  opts?: { baseSha?: string; goal?: string; steps?: readonly string[]; decisions?: readonly Decision[]; earlierMustFixes?: string; noCi?: boolean },
): string {
  const raw = set.render("review.reviewer", { prUrl: change.prUrl, repo: change.repo, prNumber: change.prNumber, headSha: change.headSha });
  const intro = opts?.noCi ? withoutCiReview(raw) : raw;
  const parts = [hostOf(change.repo).id === "github" ? intro : gitReviewPrompt(intro, change.headSha, opts?.baseSha)];
  parts.push(...revertBar(set, revert));
  if (revert === undefined && opts?.goal !== undefined && opts.goal.trim() !== "") {
    parts.push(`The brief's goal (judge scope against this; real bugs outside it are notes with outOfScope: true, not blockers):\n${opts.goal.trim()}`);
  }
  if (revert === undefined) parts.push(...stepsPart(opts?.steps));
  if (revert === undefined && opts?.decisions?.length) {
    parts.push([
      "Active decisions for this order (newest first) override earlier brief constraints. If a must-fix no longer applies under the current scope, answer `fixed` and explain why. Never waive a defect.",
      ...opts.decisions.map(decision => `- ${decision.key} = ${decision.value}${decision.why ? ` (why: ${decision.why})` : ""}`),
    ].join("\n"));
  }
  const unsure = unsureLine(body);
  if (unsure !== undefined) parts.push(set.render("review.unsure", { unsure }));
  if (reviewed !== undefined && reviewed !== change.headSha) {
    const rawDelta = set.render("review.delta", { reviewedSha: reviewed, headSha: change.headSha });
    parts.push(opts?.noCi ? withoutCiDelta(rawDelta) : rawDelta);
  }
  if (opts?.earlierMustFixes !== undefined && opts.earlierMustFixes.trim() !== "") {
    const answers = reviewed === change.headSha
      ? "`fixed`, `open` (still blocking), or `note` (unchanged but non-blocking; explain why, without filing it again in findings)"
      : "`fixed` or `open`";
    parts.push(
      `Earlier must-fix findings to confirm fixed — answer each id in \`report\`'s \`resolved\` list as ${answers}:\n${opts.earlierMustFixes.trim()}`,
    );
  }
  return parts.join("\n\n");
}

/** The longest `Unsure:` line a reviewer gets, in characters. */
export const UNSURE_MAX = 400;

const UNSURE = /^[\s>*_-]*unsure[*_]*\s*:[*_]*\s*(.*)$/i;
const NO_DOUBT = /^(nothing|none|n\/a|-)?[.!]?$/i;

/** What a PR description's last `Unsure:` line names, on one line; nothing when it has none, or it names no doubt. */
export function unsureLine(body: string | null | undefined): string | undefined {
  const lines = (typeof body === "string" ? body : "").split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = UNSURE.exec(lines[i]!);
    if (!m) continue;
    const said = oneLine(m[1]!.replace(/[*_]+$/, "").replaceAll('"', "'"), UNSURE_MAX);
    return NO_DOUBT.test(said) ? undefined : said;
  }
  return undefined;
}

export type FindingsVerdict = { taskId: string; prHeadSha: string; blocking: number; nonBlocking: number; summary: string };

/** The message that sends must-fix findings back to the task that wrote the code (never notes or follow-ups). */
export function findingsMessage(set: PromptSetLike, change: Change, v: FindingsVerdict): string {
  const problem = `review at ${v.prHeadSha.slice(0, 12)} found ${v.blocking} must-fix finding${v.blocking === 1 ? "" : "s"}`;
  return fixYourPr(set, change, problem, v.summary);
}

/** fleetd's own ids in a PR title, such as "(W41)" or "[D128, T7]": the human never needs them. */
const INTERNAL_IDS = /\s*[([]\s*[WTXDSQ]\d+(?:\s*[,/;]?\s*[WTXDSQ]\d+)*\s*[)\]]/g;

/** A review task's title in plain words: what it checks, by the PR's title, or by its number. */
export function reviewTitle(prTitle: string | undefined, prNumber: number): string {
  const plain = prTitle?.replace(INTERNAL_IDS, "").trim();
  return plain ? oneLine(`Checking: ${plain}`, 80) : `Checking PR #${prNumber}`;
}

/** One line, at most `max` characters. */
export function oneLine(text: string, max: number): string {
  const flat = text.split(/\s+/).filter(Boolean).join(" ");
  const chars = [...flat];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : flat;
}
