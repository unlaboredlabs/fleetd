// A PR's review as the phone draws it: the workspace's one verdict (the PR record's `council`) in the desktop's words
// (councilWords.ts, through desktop.ts), and what only the phone needs on top: a finding's quiet line, the page's title
// and the chat card's line. Kept free of React so it is tested as it is.
import {
  checksWord,
  councilOf,
  placeOf,
  primaryChoice,
  prUrl,
  PROVEN_BY_TEST,
  reviewsShort,
  stateLine,
  type PrCouncil,
  type PrCouncilChoice,
  type PrCouncilFinding,
  type PrRow,
} from "../../desktop";

/** Its title: GitHub's, else the chat's card's while the workspace only knows it as "PR #232" (GitHub not answering). */
export const titleOf = (read: string | undefined, card: string | undefined, number: number): string =>
  read !== undefined && read !== "" && read !== `PR #${String(number)}` ? read : (card ?? read ?? `PR #${String(number)}`);

/**
 * A finding's quiet line, as the desktop's: where (file:line) · who found it, or how it was proven · what became of it.
 * `proof` is the failing test's link, when it has one: its words are drawn as a link and the row opens it.
 */
export const findingMeta = (f: PrCouncilFinding): { readonly parts: readonly { readonly text: string; readonly link?: true }[]; readonly proof?: string } => {
  const parts: { text: string; link?: true }[] = [];
  const place = placeOf(f);
  if (place !== undefined) parts.push({ text: place.short });
  const proof = f.proof?.kind === "test" && f.proof.url !== undefined && f.proof.url !== "" ? f.proof.url : undefined;
  if (proof !== undefined) parts.push({ text: f.by === "" ? PROVEN_BY_TEST : f.by, link: true });
  else if (f.by !== "") parts.push({ text: f.by });
  if (f.after !== undefined && f.after !== "") parts.push({ text: f.bucket === "followup" ? `Task: ${f.after}` : f.after });
  return proof === undefined ? { parts } : { parts, proof };
};

/** Where it opens on GitHub: the record's link, else made from its repo and number while the workspace can't read it. */
export const githubOf = (pr: Pick<PrRow, "url"> | undefined, repo: string, number: number): string =>
  pr?.url !== undefined && pr.url !== "" ? pr.url : prUrl(repo, number);

/** "Round 2 of 3". */
export const roundWords = (c: PrCouncil): string => `Round ${String(c.round)} of ${String(c.rounds)}`;

export type Fact = { readonly text: string; readonly tone?: "warning" | "danger" };

/** Whether it waits only for the person holding the phone to merge it, and so has Merge. */
export const canMerge = (pr: PrRow | undefined): boolean => pr?.state === "open" && pr.queue?.canMerge === true && councilOf(pr)?.verdict !== "needs-you";

/**
 * A chat card's line: where it is, its checks, its review, a dot between each. A review stopped for a person says
 * so in amber in place of where it is, with the recommended choice for the card's button (never Merge as is); one
 * with a must-fix open, or a failed check, is red.
 */
export const cardFacts = (pr: PrRow): { readonly parts: readonly Fact[]; readonly choice?: PrCouncilChoice; readonly merge?: true } => {
  const council = councilOf(pr);
  const summary = reviewsShort(pr);
  const tone = summary?.tone;
  const where = tone === "needs-you" ? undefined : stateLine(pr).word;
  const checks = pr.checks === undefined ? undefined : checksWord(pr.checks, pr);
  const review = summary?.text;
  const parts: Fact[] = [];
  if (where !== undefined) parts.push({ text: where });
  if (checks !== undefined) parts.push(checks.tone === "failed" ? { text: checks.text, tone: "danger" } : { text: checks.text });
  if (review !== undefined && review !== "") parts.push(tone === "needs-you" ? { text: review, tone: "warning" } : tone === "failed" ? { text: review, tone: "danger" } : { text: review });
  const choice = council !== undefined && tone === "needs-you" ? primaryChoice(council) : undefined;
  if (choice !== undefined) return { parts, choice };
  return canMerge(pr) ? { parts, merge: true } : { parts };
};
