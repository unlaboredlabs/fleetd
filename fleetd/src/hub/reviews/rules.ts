// The text reviewers and authors get.
import { changeLabel, hostOf, isOwn } from "../../shared/git_host.ts";
import type { Change, Decision } from "../../shared/contracts.ts";
import { fixYourPr, type PromptSetLike } from "../train/prompts.ts";
import { charLine as oneLine } from "../../shared/text.ts";
export { oneLine };

/** Use the actual PR base, including for a stack. Never put untrusted ref text in a shell command. */
function gitReviewPrompt(prompt: string, head: string, base?: string): string {
  const diff = base && /^[a-f0-9]{40,64}$/i.test(base)
    ? `fetch the base with \`git fetch origin ${base}\` if needed, then \`git diff ${base}...${head}\``
    : `get the base with change view, fetch that branch, then \`git diff FETCH_HEAD...${head}\``;
  return prompt.replace(/`gh pr diff [^`]+`/g, () => diff);
}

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

/** What `review.reviewer` says of tests on any repo; a repo known to run no CI gets the two rules below in its place. */
const CI_OR_NOT =
  "Where CI runs on this pull request, types, lint, builds and the existing tests are its job and never a finding of yours. Where none runs, nothing else runs the tests: find the existing ones that use what changed and run those; one that passes on the base and fails here is blocking.";
const NO_CI_BLOCKING =
  "No CI runs on this pull request: nothing else runs this repo's tests, and the train merges on this review alone. Any existing test the change breaks (passes on the base, fails on this head) is a blocking finding — even in another module — named with its command and failing output (check on the base if unsure; a test that already failed on the base never blocks).";
const NO_CI_RUN_TESTS =
  "Because no CI runs on this pull request, find and run the existing tests that depend on the changed code (not the whole suite): search the repo for who imports, calls, or references the changed files and names (including removed or renamed ones, not only the test file beside the change), and when changing an internal helper or shared behavior, trace its callers to the public method or feature it implements and search the test tree for tests covering that method or sibling implementations. Run the matching tests (not only the closest file), keep each command under 4 minutes, never sleep to wait on a command, and if those tests can't run, say why in your summary.";
const DELTA_NO_CI =
  "No CI runs on this pull request, so also search for and run existing tests that depend on what changed since (not only the closest file) and block on any existing test the change breaks (passes on the base, fails on this head).";

/** Puts the no-CI rules where a reviewer prompt speaks of CI; at its end if an override removed that. */
function withoutCiReview(intro: string): string {
  const rules = `${NO_CI_BLOCKING} ${NO_CI_RUN_TESTS}`;
  return intro.includes(CI_OR_NOT) ? intro.replace(CI_OR_NOT, rules) : `${intro}\n${rules}`;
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
  const local = isOwn(change.prNumber);
  const label = changeLabel(change.prNumber);
  const raw = set.render("review.reviewer", { prUrl: local ? `${change.repo} ${label}` : change.prUrl, repo: change.repo, prNumber: local ? label : change.prNumber, headSha: change.headSha });
  const intro = opts?.noCi ? withoutCiReview(raw) : raw;
  const parts = [!local && hostOf(change.repo).id === "github" ? intro : gitReviewPrompt(intro, change.headSha, opts?.baseSha)];
  if (local) parts[0] = parts[0]!.replaceAll("pull request", "change").replaceAll("PR description", "change description");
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
    parts.push(opts?.noCi ? `${rawDelta}\n${DELTA_NO_CI}` : rawDelta);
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
  return plain ? oneLine(`Checking: ${plain}`, 80) : isOwn(prNumber) ? `Checking ${changeLabel(prNumber)}` : `Checking PR #${prNumber}`;
}

