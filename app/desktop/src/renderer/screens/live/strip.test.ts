// The agents pill and card's data: every agent still in play, grouped and worded (strip.ts, waits.ts), and the cells of
// each row's live mark (PixelStrip.tsx).
import { describe, expect, it } from "vitest";
import type { AgentLane, PrRef } from "./contracts";
import { tickFor } from "./AgentRows";
import { heightsOf, levelOf } from "./PixelStrip";
import { doingWords, sparkAt, stripHeadline, stripOf } from "./strip";
import { checksProgress, mergeWords } from "./waits";

const lane = (over: Partial<AgentLane> & Pick<AgentLane, "laneId" | "status">): AgentLane => ({ role: "implementer", title: over.laneId, ...over });
const line = (words: string, machine?: string) => ({ words, ...(machine === undefined ? {} : { machine }), tone: "quiet", thinking: false }) as never;

describe("stripOf", () => {
  it("counts the working and the waiting, and groups them: what wants you first, then working, then waiting", () => {
    const s = stripOf([
      lane({ laneId: "w1", status: "idle", statusReason: "waiting on its lead's answer" }),
      lane({ laneId: "r1", status: "working" }),
      lane({ laneId: "q1", status: "queued" }),
      lane({ laneId: "n1", status: "waiting" }),
    ]);
    expect(s.lanes.map((a) => [a.laneId, a.group])).toEqual([
      ["n1", "attention"],
      ["r1", "working"],
      ["w1", "waiting"],
      ["q1", "waiting"],
    ]);
    expect(stripHeadline(s)).toBe("1 needs you, 1 working, 2 waiting");
  });

  it("words a wait and carries its checks' progress from the hub's reason", () => {
    const s = stripOf([lane({ laneId: "c", status: "idle", statusReason: "waiting on wait_ci for https://github.com/a/b/pull/3028; 9 of 14 checks done" })]);
    const a = s.lanes[0];
    expect(a?.doing).toBe("#3028 checks 9/14");
    expect(a?.progress).toEqual({ done: 9, total: 14 });
  });

  it("puts a merge wait where the train has its PR", () => {
    const pr = { number: 3031, state: "queued", position: 1, reviewsDone: 0, reviewsNeeded: 0 } as unknown as PrRef;
    const s = stripOf([lane({ laneId: "m", status: "idle", statusReason: "waiting on wait_ci for https://github.com/a/b/pull/3031 until it merges" })], [pr]);
    expect(s.lanes[0]?.doing).toBe("#3031 2nd in line");
  });

  it("keeps a working agent's sparkline with its end, and none for one waiting", () => {
    const spark = { endAt: "2026-12-16T12:00:00.000Z", samples: [0, 16, 40] };
    const s = stripOf([
      lane({ laneId: "r", status: "working", live: { laneId: "r", status: "working", spark } }),
      lane({ laneId: "i", status: "idle", statusReason: "waiting on its lead's answer", live: { laneId: "i", status: "idle", spark } }),
    ]);
    expect(s.lanes[0]?.spark).toEqual({ endAt: Date.parse(spark.endAt), samples: [0, 16, 40] });
    expect(s.lanes[1]?.spark).toBeUndefined();
  });
});

describe("sparkAt", () => {
  const spark = { endAt: 10_000, samples: [1, 2, 3, 4] };
  it("is the last buckets as the hub sent them", () => expect(sparkAt(spark, 10_500, 3)).toEqual([2, 3, 4]));
  it("slides on by the buckets gone since, quiet ones empty", () => expect(sparkAt(spark, 14_100, 3)).toEqual([2, 0, 0]));
  it("runs down to flat long after", () => expect(sparkAt(spark, 99_000, 3)).toEqual([0, 0, 0]));
});

describe("doingWords", () => {
  it("names a reviewer's PR", () => expect(doingWords({ role: "reviewer", pr: { number: 3035 } as PrRef }, line("checking the PR"))).toBe("reviewing #3035"));
  it("shortens a known step", () => expect(doingWords({ role: "implementer" }, line("running the tests"))).toBe("running tests"));
  it("never shows a file or a program", () => {
    expect(doingWords({ role: "implementer" }, line("reading", "strip.ts"))).toBe("reading code");
    expect(doingWords({ role: "implementer" }, line("searching for", "spark"))).toBe("searching the code");
    expect(doingWords({ role: "implementer" }, line("running", "review.sh"))).toBe("running a script");
  });
});

describe("waits", () => {
  it("reads checks progress", () => {
    expect(checksProgress("waiting on wait_ci for x; 8 of 15 checks done")).toEqual({ done: 8, total: 15 });
    expect(checksProgress("waiting on wait_ci for x")).toBeUndefined();
  });
  it("words a PR on the train", () => {
    const pr = (state: string, more: object = {}) => ({ state, reviewsDone: 1, reviewsNeeded: 2, ...more });
    expect(mergeWords(7, undefined)).toEqual({ words: "#7 to merge" });
    expect(mergeWords(7, pr("queued", { position: 0 })).words).toBe("#7 next to merge");
    expect(mergeWords(7, pr("reviewing"))).toEqual({ words: "#7 in review 1/2", progress: { done: 1, total: 2 } });
    expect(mergeWords(7, pr("merging")).words).toBe("#7 merging");
  });
});

describe("marks", () => {
  it("lights a cell per share of work", () => expect([0, 4, 16, 40].map(levelOf)).toEqual([0, 1, 2, 3]));
  it("pads a short sparkline on the left", () => expect(heightsOf({ kind: "work", samples: [16], cols: 3 })).toEqual([0, 0, 2]));
  it("fills a progress bar by its share", () => expect(heightsOf({ kind: "progress", done: 9, total: 14, cols: 8 })).toEqual([1, 1, 1, 1, 1, 0, 0, 0]));
});

describe("tickFor", () => {
  it("ticks seconds for ten minutes, then minutes", () => {
    expect([0, 42_000, 252_000, 2_460_000, 4_320_000].map(tickFor)).toEqual(["now", "42s", "4m 12s", "41m", "1h 12m"]);
  });
});
