// A PR's review as one verdict (the workspace's `council` on its record), in words: what the PR page, the chat card and
// the list row say about it, and which of a stopped review's choices a card offers. Pure, so the phone app takes the
// same words (app/mobile/src/desktop.ts).
import type { PrCouncil, PrCouncilChoice, PrCouncilFinding, PrCouncilLane, PrRow } from "../../../shared/contracts";

/** The groups a finding lands in, by what happens to it, in the order the page shows them. */
export const GROUPS = [
  { bucket: "must", title: "Must fix" },
  { bucket: "followup", title: "Follow-up" },
  { bucket: "other", title: "Other findings" },
  { bucket: "note", title: "Notes" },
] as const;

export type Group = {
  readonly bucket: (typeof GROUPS)[number]["bucket"];
  readonly title: string;
  readonly findings: readonly PrCouncilFinding[];
};

const known = (bucket: string): boolean => GROUPS.some((g) => g.bucket === bucket);

/** The findings by group, empty ones left out; a bucket from a newer workspace that this build doesn't know stays visible. */
export const groupsOf = (findings: readonly PrCouncilFinding[]): Group[] =>
  GROUPS.map((g) => ({
    ...g,
    findings: findings.filter((f) => (known(f.bucket) ? f.bucket === g.bucket : g.bucket === "other")),
  })).filter((g) => g.findings.length > 0);

/** A choice's button: the workspace's own label, else these words. */
const CHOICE_WORDS: Readonly<Partial<Record<string, string>>> = {
  round: "One more round",
  merge: "Merge as is",
};
export const choiceWords = (choice: Pick<PrCouncilChoice, "id" | "label">): string =>
  choice.label !== "" ? choice.label : (CHOICE_WORDS[choice.id] ?? choice.id);

/**
 * Reviews never prompt the person with choice buttons on chat PR cards: the round limit goes to the lead,
 * and Merge as is stays a person-only action on the PR page.
 */
export const primaryChoice = (_council: Pick<PrCouncil, "ask">): PrCouncilChoice | undefined => undefined;

/** A model's chip's hover: its company and what it said. */
const LANE_WORDS: Readonly<Partial<Record<string, string>>> = {
  approved: "approved",
  blocked: "must fix",
  reviewing: "reviewing",
};
export const laneName = (lane: PrCouncilLane): string =>
  [lane.model || "Model not recorded", lane.effort, (lane.verdict === "unavailable" || lane.verdict === "reported") && lane.verdict].filter(Boolean).join(" · ");
export const laneWords = (lane: PrCouncilLane): string => [lane.company, LANE_WORDS[lane.verdict] ?? lane.verdict].filter(Boolean).join(" · ");

/** A PR whose review stopped at the round limit: its state word. */
export const NEEDS_YOU = "round limit";

/** How a failing-test proof reads in a finding's `by`; the page makes it the link to the test. */
export const PROVEN_BY_TEST = "Proven by a failing test";

/** A finding's place: "apply.ts:57" to read, "src/tax/apply.ts:57" for its hover. Undefined when it has none. */
export const placeOf = (f: Pick<PrCouncilFinding, "path" | "line" | "at">): { readonly short: string; readonly full: string } | undefined => {
  const at = f.at === undefined || f.at === "" ? undefined : /^(.*?)(?::(\d+)(?:-\d+)?)?$/.exec(f.at);
  const path = f.path ?? at?.[1];
  if (path === undefined || path === "") return undefined;
  const line = f.line ?? at?.[2];
  const suffix = line === undefined ? "" : `:${String(line)}`;
  const file = path.slice(path.lastIndexOf("/") + 1) || path;
  return { short: `${file}${suffix}`, full: `${path}${suffix}` };
};

/** The review's tone for its short words: amber when it waits for a person, red while a must-fix is open. */
export const councilTone = (council: Pick<PrCouncil, "verdict">): "needs-you" | "failed" | "working" | "done" =>
  council.verdict === "needs-you" ? "needs-you" : council.verdict === "fixing" ? "failed" : council.verdict === "approved" ? "done" : "working";

type ReviewRow = Partial<Pick<PrRow, "state" | "queue" | "review" | "council">>;

/** GitHub closes a PR that landed as part of a batch. Older hubs can send both states. */
export const isMerged = (pr: ReviewRow): boolean => pr.state === "merged" || (pr.state === "closed" && pr.queue?.state === "merged");

/** A stopped review on a finished PR is history, not a choice to make now. Old hubs can also send
 * a synthesized approval based on just one report. Keep the underlying findings. */
export const councilOf = (pr: ReviewRow | undefined): PrCouncil | undefined => {
  const c = pr?.council;
  if (!pr || !c) return undefined;
  if ((pr.state === "closed" || isMerged(pr)) && c.verdict === "needs-you") {
    const { ask: _ask, ...rest } = c;
    return { ...rest, verdict: "stopped", short: "Review stopped", line: "Review stopped." };
  }
  // A legacy hub can invent both the lane names and its votes from profiles and new-finding counts.
  if ((c.verdict === "approved" || c.verdict === "fixing") && !c.current && !c.lanes.some((l) => l.taskId)) {
    const findings = c.findings.map((finding) => ({ ...finding, by: "" }));
    return { ...c, findings, lanes: [], verdict: "unknown", short: "Review not confirmed", line: "Review outcome not confirmed." };
  }
  if (c.verdict === "approved" && (!c.current || !c.lanes.length || c.lanes.some((l) => l.verdict !== "approved") ||
    pr.review?.blocking || c.findings.some((f) => f.bucket === "must" && f.state !== "fixed"))) {
    return { ...c, verdict: "unknown", short: "Review not confirmed", line: "Review outcome not confirmed." };
  }
  if (c.verdict === "fixing") return { ...c, line: "Changes requested." };
  return c;
};

/**
 * Why a stopped review stopped, in plain words: the limit it hit. The PR page's top line says this, so the Review
 * section's verdict line isn't said twice. A limit from a newer workspace reads as the workspace's own why.
 */
export const stoppedWords = (council: Pick<PrCouncil, "ask" | "line" | "rounds">): string => {
  const limit = council.ask?.limit;
  if (limit === "rounds") return `Stopped after ${String(council.rounds)} rounds of review.`;
  return council.ask?.why ?? council.line;
};

/** A PR whose review stopped for a person says so where its state shows, before where it is in the queue. */
export const councilState = (council: PrCouncil | undefined): { readonly word: string; readonly sentence: string; readonly tone: "needs-you" } | undefined =>
  council?.verdict === "needs-you" ? { word: NEEDS_YOU, sentence: stoppedWords(council), tone: "needs-you" } : undefined;
