import { expect, it } from "vitest";
import type { Category, CategoryTotal, SpanKind } from "./contracts";
import { byHeading, KIND_PART, legendParts, partKinds, partNote, partOf, partTotals, TIME_PART_IDS, TIME_PARTS } from "./timeParts";
import schema from "./contracts/schema/McpTools.json";

const sum = (rows: readonly { readonly ms: number }[]) => rows.reduce((n, r) => n + r.ms, 0);
const cat = (c: Category, ms: number, ...kinds: [SpanKind, number][]): CategoryTotal => ({ cat: c, ms, n: kinds.length, kinds: kinds.map(([kind, k]) => ({ kind, ms: k, n: 1 })) });
const ms = (cats: Parameters<typeof partTotals>[0]) => Object.fromEntries(partTotals(cats).map((p) => [p.part, p.ms]));

/** Every kind in the wire's schema: one added there without a part here fails. */
const wireKinds = (schema.$defs.SpanKind.oneOf as { enum?: string[]; const?: string }[]).flatMap((x) => x.enum ?? x.const ?? []);

it("gives every recorded kind a part, but the two where nothing ran", () => {
  expect([...wireKinds].sort()).toEqual(Object.keys(KIND_PART).sort());
  expect(Object.entries(KIND_PART).filter(([, p]) => p === null).map(([k]) => k)).toEqual(["idle", "gap"]);
  for (const part of TIME_PART_IDS) expect(partKinds(part), part).not.toEqual([]);
});

it("keeps review, CI, conflicts, held changes and waiting to merge apart", () => {
  const got = ms([cat("pipeline", 120, ["change.review", 40], ["change.ci", 30], ["change.rebase", 5], ["change.blocked", 5], ["change.queue", 12], ["change.held", 20], ["change.merge", 8])]);
  expect(got).toEqual({ review: 40, ci: 30, conflicts: 5, held: 20, merge: 25 });
  // Bringing a PR up to date is routine: every PR passes through it, conflict or not.
  expect(ms([cat("pipeline", 36, ["change.rebase", 36])])).toEqual({ merge: 36 });
  expect(partKinds("review")).toEqual(["change.review"]);
  expect(partKinds("reviewing")).toEqual(["change.reviewing"]);
  expect(partKinds("fixing")).toEqual(["change.fixing"]);
  expect(partKinds("held")).toEqual(["change.held"]);
  expect(TIME_PARTS.held).toEqual({ heading: "Waiting", label: "Held changes" });
  expect(partKinds("ci")).toEqual(["change.ci", "ci.check", "ci.queue"]);
});

it("keeps being reviewed and fixing what it found apart, and older reviews whole", () => {
  const split = partTotals([cat("pipeline", 90, ["change.reviewing", 30], ["change.fixing", 60])]);
  expect(split.map((p) => [TIME_PARTS[p.part].label, p.ms])).toEqual([["Being reviewed", 30], ["Fixing what it found", 60]]);
  const old = partTotals([cat("pipeline", 90, ["change.review", 90])]);
  expect(old.map((p) => [TIME_PARTS[p.part].label, p.ms])).toEqual([["Review", 90]]);
  const both = partTotals([cat("pipeline", 180, ["change.review", 90], ["change.reviewing", 30], ["change.fixing", 60])]);
  expect(sum(both)).toBe(180);
  // Only where a period holds both does the row say its time is older.
  expect(partNote("review", old)).toBe("includes fixing what it found");
  expect(partNote("review", both)).toBe("older time, includes fixing what it found");
  expect([...split, ...both].filter((p) => p.part !== "review").map((p) => partNote(p.part, both))).toEqual([undefined, undefined, undefined, undefined]);
});

it("names a review in the legend as the time shown records it", () => {
  const named = (...has: string[]) => legendParts((p) => has.includes(p)).filter((p) => ["review", "reviewing", "fixing"].includes(p));
  expect(named()).toEqual(["reviewing", "fixing"]);
  expect(named("reviewing")).toEqual(["reviewing", "fixing"]);
  expect(named("review")).toEqual(["review"]);
  expect(named("review", "reviewing", "fixing")).toEqual(["reviewing", "fixing", "review"]);
  expect(legendParts(() => false)).toEqual(TIME_PART_IDS.filter((p) => p !== "review" && p !== "unsplit"));
});

it("keeps runs recorded only from start to end apart from retries and overhead, and says why", () => {
  const parts = partTotals([cat("machine", 90, ["run.unsplit", 60], ["runner.other", 20], ["compaction", 10])]);
  expect(parts.map((p) => [TIME_PARTS[p.part].label, p.ms])).toEqual([["Retries and overhead", 30], ["Not broken down", 60]]);
  expect(partNote("unsplit", parts)).toBe("older runs, recorded only from start to end");
  expect(partKinds("unsplit")).toEqual(["run.unsplit"]);
  expect(legendParts((p) => p === "unsplit")).toContain("unsplit");
});

// Both hubs round each category and each of its kinds on its own, so the kinds can be a few ms over or under.
it.each<[string, CategoryTotal[]]>([
  [
    "a self-hosted answer whose kinds round over their category",
    [
      cat("model", 9_000_001, ["model.first_token", 1_000_001], ["model.thinking", 3_000_001], ["model.output", 5_000_001]),
      cat("tools", 700_002, ["tool.bash", 600_001], ["tool.read", 60_001], ["git", 40_001]),
      cat("machine", 90_000, ["run.startup", 50_000], ["compaction", 20_001], ["runner.other", 20_001]),
      cat("idle", 77, ["idle", 77]),
    ],
  ],
  [
    "a cloud answer whose kinds round under it, kinds at zero",
    [
      cat("pipeline", 8_400_002, ["change.review", 5_000_000], ["change.ci", 2_400_001], ["ci.check", 0], ["change.merge", 1_000_000]),
      cat("queue", 1, ["queue.slot", 0], ["park.usage", 0]),
      cat("human", 60_000, ["wait.request", 60_000]),
    ],
  ],
  ["a tiny category under its kinds", [cat("queue", 1, ["queue.slot", 1], ["queue.lease", 1], ["queue.usage", 1])]],
])("adds up to exactly the categories' time: %s", (_, cats) => {
  const shown = cats.filter((c) => c.cat !== "idle");
  const parts = partTotals(cats);
  expect(sum(parts)).toBe(sum(shown));
  expect(sum(byHeading(parts))).toBe(sum(shown));
  expect(parts.every((p) => p.ms >= 0)).toBe(true);
});

it("counts a kind it doesn't know, and a category that came without its kinds", () => {
  const unknown = "change.new" as SpanKind;
  expect(partOf(unknown, "pipeline")).toBeDefined();
  expect(sum(partTotals([cat("pipeline", 50, ["change.ci", 20], [unknown, 30])]))).toBe(50);
  expect(sum(partTotals([{ cat: "tools", ms: 9 }]))).toBe(9);
});

it("lists parts longest first under their headings, each heading with its own total", () => {
  const got = byHeading(partTotals([cat("pipeline", 9, ["change.review", 2], ["change.ci", 7]), cat("model", 4, ["model.output", 4]), cat("human", 3, ["wait.permission", 3])]));
  expect(got.map((h) => [h.heading, h.ms, h.parts.map((p) => TIME_PARTS[p.part].label)])).toEqual([
    ["Working", 4, ["Thinking and writing"]],
    ["Checking", 9, ["CI", "Review"]],
    ["Waiting", 3, ["Waiting on you"]],
  ]);
});
