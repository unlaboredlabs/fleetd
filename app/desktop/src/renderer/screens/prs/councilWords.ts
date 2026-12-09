// A PR's review as one verdict (the workspace's `council` on its record), in words: what the PR page, the chat card and
// the list row say about it, and which of a stopped review's choices a card offers. Pure, so the phone app takes the
// same words (app/mobile/src/desktop.ts).
import type { PrCouncil, PrCouncilChoice, PrCouncilFinding, PrCouncilLane, PrCouncilSize } from "../../../shared/contracts";

/** The groups a finding lands in, by what happens to it, in the order the page shows them. */
export const GROUPS = [
  { bucket: "must", title: "Must fix" },
  { bucket: "followup", title: "Follow-up" },
  { bucket: "note", title: "Notes" },
] as const;

export type Group = {
  readonly bucket: (typeof GROUPS)[number]["bucket"];
  readonly title: string;
  readonly findings: readonly PrCouncilFinding[];
};

const known = (bucket: string): boolean => GROUPS.some((g) => g.bucket === bucket);

/** The findings by group, empty ones left out; a bucket from a newer workspace that this build doesn't know goes with the notes. */
export const groupsOf = (findings: readonly PrCouncilFinding[]): Group[] =>
  GROUPS.map((g) => ({
    ...g,
    findings: findings.filter((f) => (known(f.bucket) ? f.bucket === g.bucket : g.bucket === "note")),
  })).filter((g) => g.findings.length > 0);

/** A choice's button: the workspace's own label, else these words. */
const CHOICE_WORDS: Readonly<Partial<Record<string, string>>> = {
  split: "Split off the extra",
  round: "One more round",
  merge: "Merge as is",
};
export const choiceWords = (choice: Pick<PrCouncilChoice, "id" | "label">): string =>
  choice.label !== "" ? choice.label : (CHOICE_WORDS[choice.id] ?? choice.id);

/**
 * The one choice a chat card puts beside Open: the workspace's first, never one only a person may make (Merge as is),
 * which they make on the PR's page with the finding in front of them.
 */
export const primaryChoice = (council: Pick<PrCouncil, "ask">): PrCouncilChoice | undefined =>
  council.ask?.choices.find((c) => c.personOnly !== true && c.id !== "merge");

/** A model's chip's hover: its company and what it said. */
const LANE_WORDS: Readonly<Partial<Record<string, string>>> = {
  approved: "approved",
  blocked: "must fix",
  reviewing: "reviewing",
};
export const laneWords = (lane: PrCouncilLane): string => `${lane.company} · ${LANE_WORDS[lane.verdict] ?? lane.verdict}`;

/** A PR whose review stopped for a person: its state word. */
export const NEEDS_YOU = "needs you";

/** How a failing-test proof reads in a finding's `by`; the page makes it the link to the test. */
export const PROVEN_BY_TEST = "Proven by a failing test";

/** "434 lines · 352 at first review", amber once fixes added more than the budget allows. */
export const sizeWords = (size: PrCouncilSize): { readonly text: string; readonly over: boolean } => ({
  text: size.now === size.first ? `${String(size.now)} lines` : `${String(size.now)} lines · ${String(size.first)} at first review`,
  over: size.now > size.budget,
});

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

/** The PR record's review, from a workspace that sends one; an older one sends only its reviews' texts. */
export const councilOf = (pr: { readonly council?: PrCouncil | undefined } | undefined): PrCouncil | undefined => pr?.council;

/**
 * Why a stopped review stopped, in plain words: the limit it hit. The PR page's top line says this, so the Review
 * section's verdict line isn't said twice. A limit from a newer workspace reads as the workspace's own why.
 */
export const stoppedWords = (council: Pick<PrCouncil, "ask" | "line" | "rounds">): string => {
  const limit = council.ask?.limit;
  if (limit === "repeat") return "Stopped: the same must-fix came back after two fixes.";
  if (limit === "size") return "Stopped: fixes grew it past its size budget.";
  if (limit === "rounds") return `Stopped after ${String(council.rounds)} rounds of review.`;
  return council.ask?.why ?? council.line;
};

/** A PR whose review stopped for a person says so where its state shows, before where it is in the queue. */
export const councilState = (council: PrCouncil | undefined): { readonly word: string; readonly sentence: string; readonly tone: "needs-you" } | undefined =>
  council?.verdict === "needs-you" ? { word: NEEDS_YOU, sentence: stoppedWords(council), tone: "needs-you" } : undefined;
