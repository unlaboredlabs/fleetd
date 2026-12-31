// The PR screens' words: a PR's state and where it is on its way to main, its checks and reviews, and who wrote it.
// Plain and state first. fleetd's merge queue shows only as where the PR is ("3rd in line to merge"), never by name,
// and never as the hub's raw states.
import { hostOf, HOSTS } from "../../../shared/gitHost";
import type { ChangeCheck, ChangeState } from "../../../shared/contracts";
import type { ChecksSummary, PrAuthor, PrCouncil, PrCheck, PrReviewEntry, PrRow } from "../../../shared/contracts";
import { githubReview } from "../../../shared/contracts/githubReview";
import { ranName } from "../../../shared/modelLabel";
import { clockFormat } from "../../../shared/clock";
import { councilOf, councilState, councilTone, isMerged } from "./councilWords";

/** A state word's colour: the ui kit's status tones. */
export type Tone = "needs-you" | "failed" | "working" | "quiet" | "idle" | "done";

export interface StateLine {
  /** A word or two, for a list row. */
  readonly word: string;
  /** One sentence, for the PR's header. */
  readonly sentence: string;
  readonly tone: Tone;
}

const ordinal = (n: number): string => {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  return `${n}${["th", "st", "nd", "rd"][n % 10] ?? "th"}`;
};

/** What each merge-queue state is, as a word and as the move it was (the PR's history). */
interface QueueWords {
  readonly word: string;
  readonly moved: string;
  readonly tone: Tone;
}

// Keyed by any string: a newer hub can send a state this build doesn't know.
const QUEUE: Readonly<Partial<Record<string, QueueWords>>> = {
  queued: { word: "waiting to merge", moved: "Lined up to merge", tone: "working" },
  reviewing: { word: "in review", moved: "Went to review", tone: "working" },
  ready: { word: "ready to merge", moved: "Ready to merge", tone: "working" },
  rebasing: { word: "updating", moved: "Updating to the latest main", tone: "working" },
  ci: { word: "final checks", moved: "Final checks started", tone: "working" },
  merging: { word: "merging", moved: "Merging", tone: "working" },
  merged: { word: "merged", moved: "Merged", tone: "done" },
  needs_rebase: { word: "conflict being fixed", moved: "Conflicted with main", tone: "working" },
  ci_failed: { word: "checks being fixed", moved: "Checks failed", tone: "working" },
  refused: { word: "not in line", moved: "Turned away", tone: "quiet" },
  abandoned: { word: "dropped", moved: "Dropped", tone: "idle" },
} satisfies Record<ChangeState, QueueWords>;

// The states a PR waits in line in: the list row and the PR's sentence both give its place only in these.
const IN_LINE: ReadonlySet<string> = new Set<ChangeState>(["queued", "reviewing", "ready"]);

/** Its 0-based place in line, when it is waiting in one. */
const lineAt = (q: PrRow["queue"]): number | undefined => (q?.position === undefined || !IN_LINE.has(q.state) ? undefined : q.position);

/**
 * Who a ready PR the train leaves alone waits for, by the hub's `heldFor`: you, where people merge its bot's PRs by its
 * Who merges and rules, or someone to let it go, for its `hold` label, an approval its base requires, or a reason from
 * a newer hub. Such a PR isn't in the merge line. Undefined for any other.
 */
export const waitsOn = (q: PrRow["queue"]): "you" | "held" | undefined => {
  if (q?.heldFor === "rules") return "held";
  if (q?.heldFor === undefined || q.state !== "ready") return undefined;
  return q.heldFor === "person" ? "you" : "held";
};

/** Nobody is left to fix what holds it: the hub's words for it start so, and are written for its lead. */
const stuck = (q: PrRow["queue"]): boolean => q?.reason?.startsWith("Recovery needed:") === true;

/** Whether where it stands says its whole wait, so the hub's reason would only say it again in the train's terms. */
export const saysItsWait = (q: PrRow["queue"]): boolean => stuck(q) || q?.heldFor === "rules" || (waitsOn(q) !== undefined && (q?.heldFor === "person" || q?.heldFor === "hold" || q?.heldFor === "approval"));

const WITH_FLEETD: ReadonlySet<string> = new Set<ChangeState>(["queued", "reviewing", "ready", "rebasing", "ci", "merging", "needs_rebase", "ci_failed"]);

/** Whether fleetd has it on its way to main: what fails there goes back to its writer, and nobody else need look. */
export const withFleetd = (pr: Partial<Pick<PrRow, "queue">>): boolean => pr.queue !== undefined && WITH_FLEETD.has(pr.queue.state) && !stuck(pr.queue);

/** Red is for what needs a person: a failure fleetd has in hand is said plainly, without the colour. */
const calm = <T extends { readonly tone: Tone }>(pr: Partial<Pick<PrRow, "queue">>, hint: T | undefined): T | undefined =>
  hint?.tone === "failed" && withFleetd(pr) ? { ...hint, tone: "quiet" } : hint;

/** Where a PR that waits for a person stands, and what ends the wait. Merge is said only where the button is beside it. */
const waitLine = (pr: Pick<PrRow, "queue"> & Partial<Pick<PrRow, "repo" | "checks">>): StateLine => {
  const q = pr.queue;
  const host = hostOf(pr.repo ?? "").name;
  if (q?.heldFor === "rules") return { word: "on hold", sentence: q.reason ?? `On hold because of the repository’s rules on ${host}.`, tone: "needs-you" };
  if (q?.heldFor === "hold") return { word: "on hold", sentence: `On hold until someone takes its hold label off on ${host}.`, tone: "needs-you" };
  if (q?.heldFor === "approval") {
    const from = q.reason?.includes("other than who ordered") === true ? " from someone other than who asked for the work" : "";
    return { word: "needs approval", sentence: `Waiting for an approval on ${host}${from}. It merges after that.`, tone: "needs-you" };
  }
  if (q?.heldFor !== "person") return { word: "held", sentence: "Held until someone lets it merge.", tone: "needs-you" };
  if (q.canMerge === true) return { word: "yours to merge", sentence: "Ready for you to merge.", tone: "needs-you" };
  if (pr.checks?.state === "failing") return { word: "checks being fixed", sentence: "Reviewed. Waiting for its failed checks to be fixed.", tone: "working" };
  if (pr.checks?.state === "pending") return { word: "waiting for checks", sentence: "Reviewed. Waiting for its checks to finish.", tone: "working" };
  return { word: "ready to merge", sentence: "Ready, waiting for someone to merge it.", tone: "needs-you" };
};

const placeWords = (q: NonNullable<PrRow["queue"]>): string => {
  const at = lineAt(q);
  return at === undefined ? "" : q.length > 1 ? `, ${ordinal(at + 1)} of ${q.length} in line` : ", next in line";
};

/** Who fixes what is found in it: an agent's PR has its writer, anyone else's its author. */
const fixer = (pr: Partial<Pick<PrRow, "author">>): string => (pr.author?.role === undefined && pr.author?.login !== undefined ? "its author" : "its writer");

/** One in review: what it waits for now, its reviewers or fixes to what they found. */
const reviewLine = (pr: ReviewOf & Partial<Pick<PrRow, "author">>): StateLine => {
  const c = councilOf(pr);
  if (c?.verdict !== "reviewing") {
    const held = heldHint(pr);
    if (held !== undefined || c?.verdict === "fixing" || pr.review.state === "changes_requested") {
      return { word: "being fixed", sentence: `Waiting for ${fixer(pr)} to fix ${held?.toFix ?? "what its review found"}.`, tone: "working" };
    }
    if (pr.queue?.reason !== undefined && pr.queue.heldFor === undefined) return { word: "being fixed", sentence: `Waiting for ${fixer(pr)} to fix a problem.`, tone: "working" };
  }
  const done = c === undefined ? 0 : lanesDone(c);
  return { word: "in review", sentence: done === 0 || c === undefined ? "Waiting for its review." : `Waiting for its review: ${done} of ${c.lanes.length} reviewers done.`, tone: "working" };
};

const queueSentence = (pr: Partial<Pick<PrRow, "author">>, q: NonNullable<PrRow["queue"]>): string => {
  const place = placeWords(q);
  switch (q.state) {
    case "queued":
      return `Waiting to merge${place}.`;
    case "reviewing":
      return `In review${place}.`;
    case "ready":
      return `Ready to merge${place}.`;
    case "rebasing":
      return "Updating to the latest main before it merges.";
    case "ci":
      return "Running its checks on the latest main before it merges.";
    case "merging":
      return "Merging now.";
    case "merged":
      return "Merged.";
    case "needs_rebase":
      return `Waiting for ${fixer(pr)} to fix a conflict with main.`;
    case "ci_failed":
      return `Waiting for ${fixer(pr)} to fix its failed checks.`;
    case "refused":
      return "Not in line to merge. Its bot was told why.";
    case "abandoned":
      return "Dropped. It won't merge.";
  }
};

/** Where the PR is on its way to main: GitHub's state, then fleetd's queue for an open PR. */
export const stateLine = (pr: Pick<PrRow, "state" | "queue"> & Partial<Pick<PrRow, "repo" | "review" | "author" | "council" | "checks" | "hold">>): StateLine => {
  if (isMerged(pr)) return { word: "merged", sentence: "Merged.", tone: "done" };
  if (pr.state === "closed") return { word: "closed", sentence: "Closed without merging.", tone: "idle" };
  if (pr.queue?.state === "merged") return { word: "open", sentence: "Open.", tone: "quiet" };
  if (pr.state === "draft") return { word: "draft", sentence: "A draft, not ready for review yet.", tone: "quiet" };
  // An explicit hold on the change record: plain, road-agnostic wording. The hold's author and reason show in the Hold fact row.
  if (pr.hold !== undefined) {
    return { word: "on hold", sentence: "On hold until someone releases it.", tone: "needs-you" };
  }
  // Its review stopped at a limit and waits for a person's choice: that is where it stands, whatever the queue says.
  const stopped = councilState(councilOf(pr));
  if (stopped !== undefined) return stopped;
  const q = pr.queue;
  const known = q === undefined ? undefined : QUEUE[q.state];
  if (q === undefined || known === undefined) return { word: "open", sentence: "Open.", tone: "quiet" };
  if (q.state === "ci" && pr.checks?.state === "none") return { word: "preparing to merge", sentence: "Preparing to merge.", tone: known.tone };
  // Left for a person, it is out of the line, and so says no place in it.
  if (waitsOn(q) !== undefined) return waitLine(pr);
  // Someone pressed Merge: from here it is merging, whatever is still checked first.
  if (q.state === "ready" && q.askedBy !== undefined) return { word: "merging", sentence: `Merging${placeWords(q)}.`, tone: known.tone };
  if (stuck(q)) return { word: "stuck", sentence: "Stuck: nobody is working on it. Ask the bot to pick it up.", tone: "failed" };
  if (q.state === "reviewing" && pr.review !== undefined) return reviewLine({ ...pr, review: pr.review });
  // Its checks ran past their time, and nobody has anything to fix: they count once they finish.
  if (q.state === "ci_failed" && q.reason?.startsWith("CI timed out") === true) return { word: "waiting for checks", sentence: "Waiting for its checks, which are taking long.", tone: "working" };
  return { word: known.word, sentence: queueSentence(pr, q), tone: known.tone };
};

/**
 * Why a PR merges itself or always waits for a person, from the workspace's words for its rule. Undefined for the
 * ordinary case, people merging this bot's PRs: where it stands says that already. Also reads an older workspace's
 * words, which named the rules' own patterns.
 */
export const mergeRuleWords = (rule: string | undefined): string | undefined => {
  if (rule === undefined || rule === "") return undefined;
  const itself = /^merges itself: (.+)$/su.exec(rule)?.[1];
  if (itself !== undefined) return `Merges itself: ${itself.replace(/^every file matches the merges-itself rules? /u, "all it changes is ")}.`;
  const always = /^waits for a person: (.+?)(?: matches the always-a-person rule.*| always waits for a person)$/su.exec(rule)?.[1];
  return always === undefined ? undefined : `Always a person: it changes ${always}.`;
};

export const isOpen = (r: Pick<PrRow, "state" | "queue">): boolean => !isMerged(r) && (r.state === "open" || r.state === "draft");

// A person's priority (`pr_priority`, PrRow.urgent): it moves the PR ahead of other work and nothing else, so its words
// never say it skips a review, a check or an approval.
export const URGENT_HINT = "A person moved it ahead of other work. Its reviews and checks still have to pass before it merges.";
export const MARK_URGENT_HINT = "Move it ahead of other work. Its reviews and checks still have to pass.";
export const UNMARK_URGENT_HINT = "Back to its normal place in line.";

// fleetd's queue states a PR can still be moved ahead in: not on its way in now, nor done with.
const MOVABLE: ReadonlySet<string> = new Set<ChangeState>(["queued", "reviewing", "ready", "rebasing", "ci", "needs_rebase", "ci_failed"]);

/**
 * Whether a person can mark this PR urgent, or remove its priority: an open PR fleetd is merging, in a state it can
 * still be moved ahead from. Removing it is offered while it is marked and open, whatever its queue state.
 */
export const canPrioritize = (pr: Pick<PrRow, "state" | "queue" | "urgent">): boolean =>
  pr.urgent === true ? isOpen(pr) : pr.state === "open" && pr.queue !== undefined && MOVABLE.has(pr.queue.state);

export const openCount = (rows: readonly Pick<PrRow, "state">[]): number => rows.filter(isOpen).length;

/**
 * What a list GitHub didn't answer is missing. Checks come only from GitHub, so a row with them means the hub kept
 * an earlier answer (a rate limit, a blip): the list is GitHub's, maybe out of date. Without any, it is fleetd's own.
 */
export const githubLine = (rows: readonly Pick<PrRow, "checks">[], host: string = HOSTS.github.name): string =>
  rows.some((r) => r.checks !== undefined)
    ? `${host} didn’t answer just now, so checks and reviews may be out of date.`
    : `${host} couldn’t be reached, so these are only the PRs fleetd made, without checks.`;

/** A history step, "Checks failed"; undefined for a state this build doesn't know. */
export const movedWords = (to: string): string | undefined => QUEUE[to]?.moved;

/** Checks summary extended with optional skipped/notRun counts from newer servers. */
export type ChecksSummaryLike = ChecksSummary & { readonly skipped?: number | undefined; readonly notRun?: number | undefined };

export interface CheckCounts {
  readonly failed: number;
  readonly pending: number;
  readonly didntRun: number;
  readonly passed: number;
}

const isDidntRunConclusion = (conclusion: string | undefined): boolean => conclusion === "skipped" || conclusion === "not_started";

/** Strict classification of a `ChangeRecord.checks` result: ONLY "success" counts as passed. */
const classifyRecordResult = (result: string): "passed" | "failed" | "pending" | "didntRun" => {
  switch (result) {
    case "success":
      return "passed";
    case "failure":
    case "timed_out":
    case "cancelled":
    case "action_required":
      return "failed";
    case "pending":
    case "queued":
    case "in_progress":
    case "running":
      return "pending";
    default:
      return "didntRun";
  }
};

/**
 * Counts failed, running, didn't-run (skipped / not_started) and passed checks. When individual check rows are
 * available (`liveChecks` or `recordChecks`), reclassifies skipped/not_started rows as `didntRun` while preserving
 * unseen counts beyond the server's per-PR check cap from `summary`.
 */
export const countChecks = (
  summary: ChecksSummaryLike | undefined,
  liveChecks?: readonly PrCheck[],
  recordChecks?: readonly ChangeCheck[],
): CheckCounts | undefined => {
  if (liveChecks !== undefined && liveChecks.length > 0) {
    let failed = 0;
    let pending = 0;
    let didntRun = 0;
    let passed = 0;
    let rawFailed = 0;
    let rawPending = 0;
    let rawPassed = 0;
    for (const c of liveChecks) {
      if (c.state === "failing") rawFailed++;
      else if (c.state === "pending") rawPending++;
      else if (c.state === "passing") rawPassed++;
      if (isDidntRunConclusion(c.conclusion) || c.state === "none") didntRun++;
      else if (c.state === "failing") failed++;
      else if (c.state === "pending") pending++;
      else if (c.state === "passing") passed++;
      else didntRun++;
    }
    if (summary !== undefined) {
      const hasSummaryNotRun = summary.notRun !== undefined || summary.skipped !== undefined;
      const summaryNotRun = summary.notRun ?? summary.skipped ?? 0;
      failed += Math.max(0, summary.failed - (hasSummaryNotRun ? failed : rawFailed));
      pending += Math.max(0, summary.pending - (hasSummaryNotRun ? pending : rawPending));
      didntRun += Math.max(0, summaryNotRun - didntRun);
      passed += Math.max(0, summary.passed - (hasSummaryNotRun ? passed : rawPassed));
    }
    return { failed, pending, didntRun, passed };
  }
  if (recordChecks !== undefined && recordChecks.length > 0) {
    let failed = 0;
    let pending = 0;
    let didntRun = 0;
    let passed = 0;
    for (const c of recordChecks) {
      const kind = classifyRecordResult(c.result);
      if (kind === "failed") failed++;
      else if (kind === "pending") pending++;
      else if (kind === "passed") passed++;
      else didntRun++;
    }
    if (summary !== undefined) {
      const summaryNotRun = summary.notRun ?? summary.skipped ?? 0;
      const summaryTotal = summary.failed + summary.pending + summary.passed + summaryNotRun;
      if (summaryTotal > recordChecks.length) {
        const hasSummaryNotRun = summary.notRun !== undefined || summary.skipped !== undefined;
        failed += Math.max(0, summary.failed - (hasSummaryNotRun ? failed : failed + didntRun));
        pending += Math.max(0, summary.pending - pending);
        didntRun += Math.max(0, summaryNotRun - didntRun);
        passed += Math.max(0, summary.passed - (hasSummaryNotRun ? passed : passed + didntRun));
      }
    }
    return { failed, pending, didntRun, passed };
  }
  if (summary === undefined) return undefined;
  return {
    failed: summary.failed,
    pending: summary.pending,
    didntRun: summary.notRun ?? summary.skipped ?? 0,
    passed: summary.passed,
  };
};

/** "All 9 checks passed", "2 checks failed", "3 checks running", "1 check didn’t run"; undefined when none ran. */
export const checksWord = (
  c: ChecksSummaryLike | undefined,
  pr: Partial<Pick<PrRow, "queue">> = {},
  liveChecks?: readonly PrCheck[],
  recordChecks?: readonly ChangeCheck[],
): { readonly text: string; readonly tone: Tone } | undefined => {
  const counts = countChecks(c, liveChecks, recordChecks);
  if (counts === undefined) return undefined;
  if (counts.failed > 0) return calm(pr, { text: `${counts.failed} ${counts.failed === 1 ? "check" : "checks"} failed`, tone: "failed" });
  if (counts.pending > 0) return { text: `${counts.pending} ${counts.pending === 1 ? "check" : "checks"} running`, tone: "working" };
  if (counts.didntRun > 0) return { text: `${counts.didntRun} ${counts.didntRun === 1 ? "check" : "checks"} didn’t run`, tone: "working" };
  if (counts.passed > 0) return { text: counts.passed === 1 ? "1 check passed" : `All ${counts.passed} checks passed`, tone: "done" };
  return undefined;
};

/** A list row's checks, short beside their icon: "2 failed", "1 running", "1 didn’t run", "6 passed"; undefined when none ran. */
export const checksShort = (
  c: ChecksSummaryLike,
  pr: Partial<Pick<PrRow, "queue">> = {},
): { readonly text: string; readonly tone: Tone } | undefined => {
  const counts = countChecks(c);
  if (counts === undefined) return undefined;
  if (counts.failed > 0) return calm(pr, { text: `${counts.failed} failed`, tone: "failed" });
  if (counts.pending > 0) return { text: `${counts.pending} running`, tone: "working" };
  if (counts.didntRun > 0) return { text: `${counts.didntRun} didn’t run`, tone: "working" };
  if (counts.passed > 0) return { text: `${counts.passed} passed`, tone: "done" };
  return undefined;
};

/** "7 passed · 2 failed · 1 running · 1 didn’t run". */
export const checksDetail = (
  c: ChecksSummaryLike | undefined,
  liveChecks?: readonly PrCheck[],
  recordChecks?: readonly ChangeCheck[],
): string => {
  const counts = countChecks(c, liveChecks, recordChecks);
  if (counts === undefined) return "";
  return [
    counts.passed > 0 ? `${counts.passed} passed` : "",
    counts.failed > 0 ? `${counts.failed} failed` : "",
    counts.pending > 0 ? `${counts.pending} running` : "",
    counts.didntRun > 0 ? `${counts.didntRun} didn’t run` : "",
  ]
    .filter(Boolean)
    .join(" · ");
};

/** A check's word: skipped/not_started is always "didn’t run" in waiting tone, never failed or green. */
export const checkWord = (c: PrCheck): { readonly text: string; readonly tone: Tone } => {
  if (isDidntRunConclusion(c.conclusion) || c.state === "none") return { text: "didn’t run", tone: "working" };
  const conclusion = c.conclusion?.replaceAll("_", " ");
  if (c.state === "failing") return { text: conclusion !== undefined && conclusion !== "failure" ? conclusion : "failed", tone: "failed" };
  if (c.state === "pending") return { text: "running", tone: "working" };
  if (c.state === "passing") return { text: conclusion !== undefined && conclusion !== "success" ? conclusion : "passed", tone: "done" };
  return { text: conclusion ?? "didn’t run", tone: "working" };
};

const checkRank = (c: PrCheck): number => {
  if (isDidntRunConclusion(c.conclusion) || c.state === "none") return 2;
  if (c.state === "failing") return 0;
  if (c.state === "pending") return 1;
  if (c.state === "passing") return 3;
  return 4;
};

/** Failed first, then running, then didn't run, then passed; in GitHub's order within each. */
export const sortChecks = (checks: readonly PrCheck[]): PrCheck[] =>
  checks
    .map((c, i) => ({ c, i }))
    .sort((a, b) => checkRank(a.c) - checkRank(b.c) || a.i - b.i)
    .map(({ c }) => c);

/** How long a check took, when it finished. */
export const checkTook = (c: PrCheck): string | undefined => {
  const start = c.startedAt === undefined ? Number.NaN : Date.parse(c.startedAt);
  const end = c.completedAt === undefined ? Number.NaN : Date.parse(c.completedAt);
  return Number.isNaN(start) || Number.isNaN(end) || end < start ? undefined : duration(end - start);
};

type ReviewOf = Pick<PrRow, "review"> & Partial<Pick<PrRow, "repo" | "state" | "queue" | "council">>;

const lanesDone = (c: PrCouncil): number => c.lanes.filter((l) => l.verdict === "approved" || l.verdict === "blocked" || l.verdict === "reported").length;

/** What reviews and people found that is still open; `toFix` ends "waiting for its writer to fix …". */
const heldHint = ({ review, council, repo }: ReviewOf): { readonly text: string; readonly tone: Tone; readonly toFix: string } | undefined => {
  const open = council?.findings.filter((f) => f.bucket === "must" && f.state !== "fixed").length ?? 0;
  const n = Math.max(open, review.blocking ?? 0);
  const people = review.people ?? 0;
  const parts = [n > 0 && `${n} open finding${n === 1 ? "" : "s"}`, people > 0 && `${people} ${hostOf(repo ?? "").name} review hold${people === 1 ? "" : "s"}`];
  const text = parts.filter(Boolean).join(" · ");
  const host = hostOf(repo ?? "").name;
  return text ? { text, tone: "failed", toFix: n === 0 ? `what was asked on ${host}` : `${n} finding${n === 1 ? "" : "s"}${people > 0 ? ` and what was asked on ${host}` : ""}` } : undefined;
};

const githubWord = (pr: ReviewOf, entries?: readonly PrReviewEntry[]): { text: string; tone: Tone } | undefined => {
  const decision = pr.review.github ?? (!pr.queue && pr.review.state === "pending" ? "pending" : undefined);
  const github = decision ?? (entries && githubReview(entries.filter((entry) => !entry.agent && entry.blocking === undefined)));
  if (github === "pending") return { text: `Review required on ${hostOf(pr.repo ?? "").name}`, tone: "working" };
  if (github === "approved") return { text: `Approved on ${hostOf(pr.repo ?? "").name}`, tone: "done" };
  if (github === "changes_requested") return { text: "Changes requested", tone: "failed" };
  if (github === "dismissed") return { text: "Review dismissed", tone: "quiet" };
  return undefined;
};

/** Reports, including those asking for changes, are progress. Only the aggregate can approve. Red only when it's nobody's to fix. */
export const reviewsWord = (pr: ReviewOf, entries?: readonly PrReviewEntry[]): { readonly text: string; readonly tone: Tone } | undefined => calm(pr, reviewsSaid(pr, entries));

const reviewsSaid = (pr: ReviewOf, entries?: readonly PrReviewEntry[]): { readonly text: string; readonly tone: Tone } | undefined => {
  const c = councilOf(pr);
  const r = pr.review;
  const held = heldHint(pr);
  if (c?.verdict === "needs-you") return { text: c.short, tone: "needs-you" };
  if (c?.verdict === "reviewing") {
    const done = lanesDone(c);
    const progress = done === 0 ? "" : `${done} of ${c.lanes.length} reviewers done`;
    // Keep a more specific waiting reason from the hub (a lead decision, a failed reviewer).
    const text = progress === "" ? c.short : c.short === "Reviewing" ? progress : `${c.short} · ${progress}`;
    const github = githubWord(pr, entries);
    return { text: github ? `${text} · ${github.text}` : text, tone: held || github?.tone === "failed" ? "failed" : "working" };
  }
  if (held) return { text: held.text, tone: held.tone };
  if (r.state === "changes_requested") return { text: "Changes requested", tone: "failed" };
  if (c?.verdict === "approved" && r.state === "pending") return { text: `Review required on ${hostOf(pr.repo ?? "").name}`, tone: "working" };
  if (c) return { text: c.short, tone: councilTone(c) };
  if (r.state === "approved" && !pr.queue && !r.needed && !r.done) return { text: `Approved on ${hostOf(pr.repo ?? "").name}`, tone: "done" };
  const github = githubWord(pr, entries);
  if (github) return github;
  if (pr.queue && (isMerged(pr) || pr.state === "closed")) return { text: entries?.length ? "Review not confirmed" : "Not recorded", tone: "quiet" };
  if (r.state === "approved") return { text: "Review not confirmed", tone: "quiet" };
  if (r.state === "pending") return { text: "Review pending", tone: "working" };
  return undefined;
};

/** What a review that has said nothing yet reads as: beside "in review" it is that again. */
const SAID_NOTHING: ReadonlySet<string> = new Set(["Reviewing", "Review pending"]);

/** Beside a PR's state, on a card or a row. A finished PR's card should not ask for action on an earlier review. */
export const reviewsShort = (pr: ReviewOf): { readonly text: string; readonly tone: Tone } | undefined => {
  if (pr.state === "closed" || isMerged(pr)) return undefined;
  const word = reviewsWord(pr);
  return pr.queue?.state === "reviewing" && word !== undefined && SAID_NOTHING.has(word.text) ? undefined : word;
};

/** Agent author fields, including optional name/model from newer servers. */
export type AuthorLike = PrAuthor & {
  readonly name?: string | undefined;
  readonly model?: string | undefined;
  readonly modelName?: string | undefined;
};

export interface AuthorWordsOptions {
  readonly model?: string | undefined;
  readonly models?: ReadonlyMap<string, string> | undefined;
}

const agentWords = (a: AuthorLike, opts?: AuthorWordsOptions): string | undefined => {
  if (a.name !== undefined && a.name.trim() !== "") return a.name.trim();
  const explicit = opts?.model?.trim();
  if (explicit !== undefined && explicit !== "") return explicit;
  const ownModel = ranName(a.modelName, a.model).trim();
  if (ownModel !== "") return ownModel;
  const lookedUp = (a.taskId !== undefined ? opts?.models?.get(a.taskId) : undefined) ?? (a.laneId !== undefined ? opts?.models?.get(a.laneId) : undefined);
  if (lookedUp !== undefined && lookedUp.trim() !== "") return lookedUp.trim();
  if (a.title !== undefined && a.title.trim() !== "") return a.title.trim();
  if (a.role !== undefined) return "Agent";
  return undefined;
};

/** Agent name, else its model's name (e.g. "Opus 5.5"), else a host login; never "A writer" or "A reviewer". */
export const authorWords = (a: AuthorLike, repo = "", opts?: AuthorWordsOptions): string | undefined =>
  agentWords(a, opts) ?? (a.login === undefined || a.login.trim() === "" ? undefined : `${a.login} on ${hostOf(repo).name}`);

/** Raw reports can outlive the agent row. Their counts identify them, not a GitHub login. */
export const reviewerWords = (r: PrReviewEntry, repo = ""): string =>
  r.agent || r.blocking !== undefined ? "Reviewer" : `${r.login ?? "Someone"} on ${hostOf(repo).name}`;

export const VERDICT_WORD: Readonly<Record<string, { readonly text: string; readonly tone: Tone }>> = {
  approved: { text: "approved", tone: "done" },
  changes_requested: { text: "asked for changes", tone: "failed" },
  commented: { text: "commented", tone: "quiet" },
  dismissed: { text: "dismissed", tone: "idle" },
};

export const verdictWord = (r: PrReviewEntry): { readonly text: string; readonly tone: Tone } =>
  (r.agent || r.blocking !== undefined) && (r.verdict === "approved" || r.verdict === "commented")
    ? { text: "reported", tone: "quiet" }
    : VERDICT_WORD[r.verdict] ?? { text: "reviewed", tone: "quiet" };

/** "2 blocking, 1 suggestion"; empty for a person's review and a clean one. */
export const findingsWord = (r: PrReviewEntry): string => {
  const blocking = r.blocking ?? 0;
  const other = r.nonBlocking ?? 0;
  return [blocking > 0 ? `${blocking} blocking` : "", other > 0 ? `${other} ${other === 1 ? "suggestion" : "suggestions"}` : ""].filter(Boolean).join(", ");
};

/** "1h 05m", "14m", "40s". */
export const duration = (ms: number): string => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
};

/** "+1.2k": a diff stat's figure. */
export const stat = (n: number): string => {
  if (n < 1000) return String(n);
  if (n < 10_000) return `${(Math.floor(n / 100) / 10).toFixed(1).replace(/\.0$/u, "")}k`;
  return `${Math.round(n / 1000)}k`;
};

const formats = new Map<string, Intl.DateTimeFormat>();
const format = (opts: Intl.DateTimeFormatOptions, timeZone: string | undefined): Intl.DateTimeFormat => {
  const key = `${JSON.stringify(opts)}${timeZone ?? ""}`;
  let f = formats.get(key);
  if (f === undefined) {
    // The person's own date order ("Oct 12", "12 Oct"), as their clock (shared/clock.ts).
    f = new Intl.DateTimeFormat(undefined, { ...opts, ...(timeZone === undefined ? {} : { timeZone }) });
    formats.set(key, f);
  }
  return f;
};

/** "09:46" today, "Sat 09:46" this week, "12 Oct" before, "12 Oct 2025" in another year; in local time. */
export const when = (iso: string, nowMs: number, timeZone?: string): string => {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "";
  const day = (t: number) => format({ year: "numeric", month: "2-digit", day: "2-digit" }, timeZone).format(t);
  if (day(ms) === day(nowMs)) return clockFormat(timeZone).format(ms);
  if (ms <= nowMs && nowMs - ms < 6 * 86_400_000) return clockFormat(timeZone, { weekday: "short" }).format(ms);
  const year = (t: number) => format({ year: "numeric" }, timeZone).format(t);
  return format({ day: "numeric", month: "short", ...(year(ms) === year(nowMs) ? {} : { year: "numeric" }) }, timeZone).format(ms);
};
