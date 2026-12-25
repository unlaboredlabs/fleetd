// The agents pill and card's data: every agent still in play, grouped and worded (strip.ts, waits.ts), and the cells of
// each row's live mark (PixelStrip.tsx).
import { describe, expect, it } from "vitest";
import type { AgentLane, PrRef } from "./contracts";
import { tickFor } from "./AgentRows";
import { heightsOf, levelOf } from "./PixelStrip";
import { doingWords, selectStrip, sparkAt, stripHeadline, stripOf } from "./strip";
import { nowLine } from "../agents/model";
import { atTime, describe as describeLane } from "./words";
import { checksProgress, idleWords, mergeWords, queuedWords } from "./waits";
import { withoutOldChecks } from "./words";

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
    expect(stripHeadline(s)).toBe("4 agents");
  });

  it("says one agent even when the only agent needs you", () => {
    expect(stripHeadline(stripOf([lane({ laneId: "n1", status: "waiting" })]))).toBe("1 agent");
  });

  it("words a wait and carries its checks' progress from the hub's reason", () => {
    const s = stripOf([lane({ laneId: "c", status: "idle", statusReason: "waiting on wait_ci for https://github.com/a/b/pull/3028 (9 of 14 checks done)" })]);
    const a = s.lanes[0];
    expect(a?.doing).toBe("#3028 checks 9/14");
    expect(a?.progress).toEqual({ done: 9, total: 14 });
  });

  it("puts a merge wait where the train has that very PR, not another repo's of the same number", () => {
    const pr = (repo: string, position: number) => ({ number: 3031, url: `https://github.com/${repo}/pull/3031`, state: "queued", position }) as unknown as PrRef;
    const reason = "waiting on wait_ci for https://github.com/a/b/pull/3031 (until it merges)";
    expect(stripOf([lane({ laneId: "m", status: "idle", statusReason: reason })], [pr("a/other", 0), pr("a/b", 1)]).lanes[0]?.doing).toBe("#3031 2nd in line");
    expect(stripOf([lane({ laneId: "m", status: "idle", statusReason: reason })], [pr("a/other", 0)]).lanes[0]?.doing).toBe("#3031 to merge");
  });

  it("never gives one wait's state or progress to another PR", () => {
    const mixed = stripOf([lane({ laneId: "x", status: "idle", statusReason: "waiting on wait_ci for https://github.com/o/r/pull/42 (3 of 10 checks done), https://github.com/o/r/pull/43 (until it merges)" })]).lanes[0];
    expect(mixed?.doing).toBe("2 CI waits");
    expect(mixed?.progress).toBeUndefined();
    const checks = stripOf([lane({ laneId: "y", status: "idle", statusReason: "waiting on wait_ci for https://github.com/o/r/pull/7 (7 of 12 checks done), https://github.com/o/r/pull/8 (1 of 3 checks done)" })]).lanes[0];
    expect(checks?.doing).toBe("checks on 2 PRs");
    expect(checks?.progress).toBeUndefined();
    const run = stripOf([lane({ laneId: "z", status: "idle", pr: { number: 9 } as PrRef, statusReason: "waiting on wait_ci for https://github.com/o/r/actions/runs/123" })]).lanes[0];
    expect(run?.doing).toBe("CI run");
  });

  it("words the waits the hub only counted (too many to list) by their kinds, inventing none", () => {
    const merges = stripOf([lane({ laneId: "m", status: "idle", statusReason: "waiting on wait_ci for 4 waits (4 merges)" })]).lanes[0];
    expect(merges?.doing).toBe("4 PRs to merge");
    expect(merges?.line.words).toBe("waiting for 4 PRs to merge");
    const mixed = stripOf([lane({ laneId: "x", status: "idle", statusReason: "waiting on wait_ci for 5 waits (3 merges, 1 on checks, 1 run)" })]).lanes[0];
    expect(mixed?.doing).toBe("5 CI waits");
    expect(mixed?.line.words).toBe("waiting for 3 PRs to merge, checks on 1 PR and 1 CI run");
    const runs = stripOf([lane({ laneId: "r", status: "idle", statusReason: "waiting on wait_ci for https://github.com/o/r/actions/runs/1, https://github.com/o/r/actions/runs/2" })]).lanes[0];
    expect(runs?.doing).toBe("2 CI runs");
    expect(runs?.line.words).toBe("waiting for 2 CI runs");
  });

  it("times an agent parked at its usage limit from when the pause began", () => {
    const a = stripOf([lane({ laneId: "p", status: "parked", live: { laneId: "p", status: "parked", activity: { since: "2026-12-16T10:00:00Z", activity: { kind: "retrying" } } } as never })]).lanes[0];
    expect(a?.doing).toBe("usage limit");
    expect(a?.since).toBe(Date.parse("2026-12-16T10:00:00Z"));
  });

  it("includes the agents a card leaves off in the total", () => {
    const project = { machineId: "m", projectId: "p" };
    const lanes = Array.from({ length: 12 }, (_, i) => lane({ laneId: `T${i + 1}`, status: "queued" }));
    const order = { workstreamId: "W1", projectRef: project, total: 14, settled: 1, lanes, prs: [] };
    const strip = selectStrip(project)({ fresh: true, orders: { W1: order }, live: { lanes: {}, ended: {} }, machines: {}, details: {} } as never);
    expect(strip?.agents).toBe(13);
    expect(strip?.more).toBe(1);
    expect(strip === undefined ? "" : stripHeadline(strip)).toBe("13 agents");
  });

  it("gives a row to each agent a trimmed board leaves off, from the agents list, live-merged", () => {
    const project = { machineId: "m", projectId: "trimmed" };
    const other = { machineId: "m", projectId: "other" };
    const row = (laneId: string, over: Partial<AgentLane> = {}, ref = project) => ({ ...lane({ laneId, status: "queued", ...over }), projectRef: ref, projectTitle: "" });
    // A card trimmed to four of its six lanes, and a second card the board dropped whole.
    const shown = ["T1", "T2", "T3", "T4"].map((id) => lane({ laneId: id, status: "queued" }));
    const order = { workstreamId: "W1", projectRef: project, total: 6, settled: 0, lanes: shown, prs: [] };
    const agents = [
      ...["T1", "T2", "T3", "T4", "T5", "T6", "T7"].map((id) => row(id)),
      row("T8", { status: "idle", statusReason: "waiting on wait_ci for https://github.com/o/r/pull/8 (until it merges)" }),
      row("lead", { role: "lead", status: "working" }),
      row("T9", { status: "done" }),
      row("T10", {}, other),
    ];
    const live = { lanes: { T7: { laneId: "T7", status: "working" } }, ended: {} };
    const strip = selectStrip(project)({ fresh: true, orders: { W1: order }, agents, live, machines: {}, details: {} } as never);
    expect(strip?.lanes.map((a) => a.laneId)).toEqual(["T7", "T1", "T2", "T3", "T4", "T5", "T6", "T8"]);
    expect(strip?.lanes.find((a) => a.laneId === "T8")?.doing).toBe("#8 to merge");
    expect(strip?.more).toBe(0);
    expect(strip === undefined ? "" : stripHeadline(strip)).toBe("8 agents");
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

describe("a reviewer's row", () => {
  const pr = { number: 4, url: "https://github.com/acme/orders/pull/4", state: "reviewing" } as unknown as PrRef;
  const review = (laneId: string, status: AgentLane["status"], startedAt: string, over: Partial<AgentLane> = {}) =>
    lane({ laneId, status, startedAt, role: "reviewer", title: "review #4", model: "claude-opus-5-6", pr, ...over });

  it("lists one review once: an older one of the same kind that ended its turn goes", () => {
    const old = review("T1", "idle", "2026-12-24T18:01:00Z", { statusReason: "waiting for its background command" });
    const now = review("T2", "working", "2026-12-24T18:07:00Z");
    const other = review("T3", "idle", "2026-12-24T18:02:00Z", { model: "gpt-6.3-astra" });
    expect(withoutOldChecks([old, now, other], (l) => l).map((l) => l.laneId)).toEqual(["T2", "T3"]);
    // On its own it is the review there is.
    expect(withoutOldChecks([old], (l) => l)).toHaveLength(1);
    const writer = lane({ laneId: "T4", status: "idle", startedAt: "2026-12-24T17:00:00Z", pr });
    expect(withoutOldChecks([writer, now], (l) => l)).toHaveLength(2);
  });

  it("says it reviews only once it does: before that, what it waits for", () => {
    const text = "fleetd's computers are at capacity; next try at 18:41";
    const live = { laneId: "T2", status: "starting", activity: { since: "2026-12-24T18:07:00Z", activity: { kind: "starting", text } } } as never;
    expect(stripOf([review("T2", "starting", "2026-12-24T18:07:00Z", { live })]).lanes[0]).toMatchObject({ doing: text, group: "waiting", state: "queued" });
    expect(stripOf([review("T2", "starting", "2026-12-24T18:07:00Z")]).lanes[0]).toMatchObject({ doing: "starting", group: "working" });
    expect(stripOf([review("T2", "working", "2026-12-24T18:07:00Z")]).lanes[0]?.doing).toBe("reviewing #4");
  });
});

describe("sparkAt", () => {
  const spark = { endAt: 10_000, samples: [1, 2, 3, 4] };
  it("is the last buckets as the hub sent them", () => expect(sparkAt(spark, 10_500, 3)).toEqual([2, 3, 4]));
  it("slides on by the buckets gone since: the oldest go out, quiet ones come in", () => {
    expect(sparkAt(spark, 14_100, 3)).toEqual([4, 0, 0]);
    expect(sparkAt({ endAt: 10_000, samples: [0, 0, 0, 16] }, 12_000, 3)).toEqual([0, 16, 0]);
  });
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

describe("an agent whose computer starts", () => {
  const AT = "2026-10-28T10:00:00.000Z";
  const starting = (over: object = {}): AgentLane =>
    lane({ laneId: "s", status: "starting", live: { activity: { since: AT, activity: { kind: "starting", text: "Starting its computer", startedAt: AT, usualMs: 42_000, ...over } } } } as never);
  const after = (l: AgentLane, seconds: number) => atTime(describeLane(l), Date.parse(AT) + seconds * 1000).words;

  it("says the usual time, as measured, then that it takes longer than usual", () => {
    expect(after(starting(), 10)).toBe("starting its computer · usually about 40 seconds");
    expect(after(starting(), 55)).toBe("starting its computer · usually about 40 seconds");
    expect(after(starting(), 150)).toBe("starting its computer · longer than usual, 2 min so far");
    expect(after(starting({ usualMs: 170_000 }), 150)).toBe("starting its computer · usually about 3 minutes");
  });

  it("promises no time without a measured one, and none for a try that failed", () => {
    expect(after(starting({ usualMs: undefined }), 10)).toBe("starting its computer");
    expect(after(starting({ usualMs: undefined }), 150)).toBe("starting its computer · 2 min so far");
    expect(after(starting({ failed: { reason: "At capacity" }, text: "Waiting for a free computer" }), 150)).toBe("waiting for a free computer");
  });

  it("says its newest step where the lane only knows that it starts", () => {
    const step = { kind: "action", id: "a", at: AT, action: { id: "a", kind: "other", status: "running", summary: "Starting its computer" } } as never;
    expect(nowLine(describeLane(lane({ laneId: "s", status: "starting" })), [step]).words).toBe("Starting its computer");
  });
});

describe("waits", () => {
  it("reads checks progress", () => {
    expect(checksProgress("waiting on wait_ci for https://github.com/o/r/pull/1 (8 of 15 checks done)")).toEqual({ done: 8, total: 15 });
    expect(checksProgress("waiting on wait_ci for https://github.com/o/r/pull/1")).toBeUndefined();
    expect(checksProgress("waiting on wait_ci for https://github.com/o/r/pull/1 (8 of 15 checks done), https://github.com/o/r/pull/2")).toBeUndefined();
  });
  it("words the waits in full", () => {
    expect(idleWords('waiting on its Monitor "Background process 19049"').words).toBe("waiting for a job of its own to finish");
    expect(idleWords('waiting on its Monitor "Background process 19049", "the seed data"').words).toBe("waiting for “the seed data”");
    expect(idleWords("waiting on wait_ci for https://github.com/o/r/pull/1 (8 of 15 checks done)").words).toBe("waiting for its PR's checks, 8 of 15 done");
    expect(idleWords("waiting on wait_ci for https://github.com/o/r/pull/1 (until it merges)").words).toBe("waiting for its PR to merge");
    expect(idleWords("waiting on wait_ci for https://github.com/o/r/pull/1, https://github.com/o/r/pull/2 (until it merges)").words).toBe("waiting for 1 PR to merge and checks on 1 PR");
    // Two Actions runs are no PR's checks.
    expect(idleWords("waiting on wait_ci for https://github.com/o/r/actions/runs/5, https://github.com/o/r/actions/runs/6").words).toBe("waiting for 2 CI runs");
    expect(idleWords("waiting on wait_ci for https://github.com/o/r/actions/runs/5").words).toBe("waiting for a CI run");
  });
  it("words a PR on the train", () => {
    const pr = (state: string, more: object = {}) => ({ state, ...more });
    expect(mergeWords(7, undefined)).toEqual({ words: "#7 to merge" });
    expect(mergeWords(7, pr("queued", { position: 0 })).words).toBe("#7 next to merge");
    // No count of reviews: the board's isn't the round's reviewers.
    expect(mergeWords(7, pr("reviewing"))).toEqual({ words: "#7 in review" });
    expect(mergeWords(7, pr("merging")).words).toBe("#7 merging");
  });
  it("names fleetd's computers instead of the internal hosted runner id", () => {
    expect(queuedWords("machine hosted is offline")).toEqual({
      words: "waiting for fleetd's computers to come back online",
      stuck: true,
    });
    expect(queuedWords("machine devbox is offline")).toEqual({
      words: "waiting for devbox to come back online",
      stuck: true,
    });
    expect(stripOf([lane({ laneId: "h", status: "queued", statusReason: "machine hosted is offline" })]).lanes[0]?.doing).toBe("fleetd's computers offline");
    expect(stripOf([lane({ laneId: "d", status: "queued", statusReason: "machine devbox is offline" })]).lanes[0]?.doing).toBe("devbox offline");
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
