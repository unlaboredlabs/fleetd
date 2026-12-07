import { describe, expect, it } from "vitest";
import type { Change } from "../../../shared/contracts";
import { trainFixture, TRAIN_REPO } from "./fixture";
import { changesOf, LINE_STATES, lineReads, movingNow, stageLine, stageWord } from "./model";

const NOW = "2026-10-19T10:30:00.000Z";
const PROJECT = { machineId: "devbox", projectId: "storefront" };

const change = (n: number, state: Change["state"], extra: Partial<Change> = {}): Change => ({
  changeId: `X${n}`,
  projectRef: PROJECT,
  repo: TRAIN_REPO,
  prNumber: n,
  prUrl: `https://github.com/${TRAIN_REPO}/pull/${n}`,
  branch: `fleetd/b${n}`,
  headSha: "a".repeat(40),
  state,
  reviews: [],
  workstreamId: "W1",
  createdAt: `2026-10-19T09:${String(n).padStart(2, "0")}:00.000Z`,
  updatedAt: `2026-10-19T10:${String(n).padStart(2, "0")}:00.000Z`,
  ...extra,
});

describe("what merges now", () => {
  it("shows PRs in flight together as one batch at the stage of the one furthest behind", () => {
    const { changes, prs } = trainFixture(PROJECT, NOW, true);
    const moving = movingNow(changes, prs)[0]?.moving;
    expect(moving?.prs.map((p) => p.number)).toEqual([25, 26, 27]);
    expect(moving?.stage).toBe("ci");
    expect(moving === undefined ? undefined : stageLine(moving)).toBe("One CI run for all 3; green, they land together.");
    const mixed = movingNow([change(1, "merging"), change(2, "ci")], undefined)[0]?.moving;
    expect(mixed?.stage).toBe("ci");
    expect(mixed?.since).toBe("2026-10-19T10:02:00.000Z");
  });

  it("says a batch that passed and waits for the one behind it is waiting, not running CI", () => {
    const note = "passed, waiting up to 10 min for batch #9 behind it";
    const moving = movingNow([change(1, "ci", { lastError: note }), change(2, "ci", { lastError: note }), change(3, "ci")], undefined)[0]?.moving;
    expect(moving?.waiting).toBe(note);
    expect(moving === undefined ? undefined : [stageWord(moving), stageLine(moving)]).toEqual([
      "CI passed",
      "CI passed; waiting up to 10 min for batch #9 behind it, so they land together.",
    ]);
    const running = movingNow([change(1, "ci", { lastError: "waiting for CI runners (2 queued)" })], undefined)[0]?.moving;
    expect(running === undefined ? undefined : [running.waiting, stageWord(running)]).toEqual([undefined, "Running CI"]);
  });

  it("keeps each repo's train apart, the biggest batch first", () => {
    const now = movingNow([change(1, "ci"), change(2, "ci", { repo: "acme/admin", position: 0 }), change(3, "ci", { repo: "ACME/admin", position: 1 })], undefined);
    expect(now.map((m) => [m.repo, m.moving.prs.map((p) => p.number)])).toEqual([
      ["acme/admin", [2, 3]],
      [TRAIN_REPO, [1]],
    ]);
  });

  it("reads the line, each state whole", () => {
    expect(lineReads(PROJECT)).toEqual(LINE_STATES.map((state) => ({ projectRef: PROJECT, state, limit: 100 })));
  });

  it("joins the reads' answers, a change that moved between two reads once and as it is now", () => {
    const before = change(7, "ci");
    const after = change(7, "merging", { updatedAt: "2026-10-19T10:30:00.000Z" });
    expect(changesOf([{ changes: [before] }, { changes: [after, change(8, "ready")] }]).map((c) => [c.prNumber, c.state])).toEqual([
      [7, "merging"],
      [8, "ready"],
    ]);
  });
});
