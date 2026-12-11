// What really happened to a past PR in review, read from its finished review agents (freeze.ts): how many rounds it
// took and which blocked it. The train's review of one head is one round, however many agents it took: since review
// panels and councils, a head's reviewers (several models), its breaker and its checkers each run as a review task.

const PASSED = /\b(?:no blocking|nothing blocking|0 blocking|zero blocking|no findings|refuted|not blocking|approve[sd]?\b(?! with changes)|lgtm)/iu;
const BLOCKED =
  /^\W*blocking\b|\b(?:upheld,? blocking|changes? (?:requested|needed|required)|request(?:ing)? changes|(?:[1-9]\d*|one|two|three|four|five) blocking|blocking findings?:|do not merge|not ready to merge)/iu;

/** A finished review's verdict, read from the words it ended with (the hub keeps no other): pass, block, or undefined
 * when they say neither (a review cut off by an error). */
export const verdictOf = (tail: string): "pass" | "block" | undefined => {
  const words = tail.trim().replace(/^checking:[^\n]*\n+/iu, "").slice(0, 600);
  const blocked = BLOCKED.exec(words);
  const passed = PASSED.exec(words);
  if (blocked && (!passed || blocked.index < passed.index)) return "block";
  return passed ? "pass" : undefined;
};

/** A review task of a PR's workstream, as the freeze reads it. */
export interface ReviewTask {
  readonly taskId: string;
  readonly title: string;
  readonly prompt?: string;
  readonly tail: string;
}

/** A checker's or breaker's title: it rules on findings a reviewer of the same head made (fleetd/src/hub/reviews). */
const CHECKER = /^(?:Checking|Proving) (?:a|\d+) findings?\b/u;

/**
 * A PR's review rounds, from its finished reviews: one per head they reviewed (each review prompt names its head), in
 * the order the reviews come. A round blocked when its checkers upheld a blocking finding, or, with no checker's
 * verdict, when one of its reviewers blocked. A conflict resolution's review isn't a round: the train asks it after a
 * rebase, not of a writer's fix. A review that names no head is a round of its own.
 */
export const roundsOf = (reviews: ReadonlyArray<ReviewTask>): Array<"pass" | "block"> => {
  const rounds = new Map<string, { checks: Array<"pass" | "block">; reviews: Array<"pass" | "block"> }>();
  for (const r of reviews) {
    const prompt = r.prompt ?? "";
    if (/^Review the conflict resolution\b/u.test(prompt)) continue;
    const verdict = verdictOf(r.tail);
    if (verdict === undefined) continue;
    const head = /\bat head ([0-9a-f]{40})\b/u.exec(prompt)?.[1] ?? /\b[0-9a-f]{40}\b/u.exec(prompt)?.[0] ?? r.taskId;
    const round = rounds.get(head) ?? { checks: [], reviews: [] };
    (CHECKER.test(r.title) ? round.checks : round.reviews).push(verdict);
    rounds.set(head, round);
  }
  return [...rounds.values()].map(({ checks, reviews }) => ((checks.length > 0 ? checks : reviews).includes("block") ? "block" : "pass"));
};
