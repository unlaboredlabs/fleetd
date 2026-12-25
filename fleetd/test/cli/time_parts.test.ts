// `fleetd time` splits time the way the app does: review and CI apart, on the critical path and in the totals.
import { expect, test } from "bun:test";
import { render } from "../../src/cli/time.ts";

test("prints the app's parts under their headings", () => {
  const cats = [
    { cat: "model", ms: 3_600_000, n: 1, kinds: [{ kind: "model.output", ms: 3_600_000, n: 1 }] },
    {
      cat: "pipeline",
      ms: 7_200_000,
      n: 3,
      kinds: [
        { kind: "change.review", ms: 5_400_000, n: 1 },
        { kind: "change.ci", ms: 1_200_000, n: 1 },
        { kind: "change.queue", ms: 600_000, n: 1 },
      ],
    },
    { cat: "idle", ms: 60_000, n: 1, kinds: [{ kind: "gap", ms: 60_000, n: 1 }] },
  ];
  const b = { wallMs: 10_860_000, agentMs: 10_800_000, byCategory: cats.slice(0, 2), criticalPath: { startMs: 0, endMs: 10_860_000, totals: cats }, coverage: { complete: true } };
  const text = render(undefined, { target: "", since: "2026-12-16T00:00:00.000Z", json: false }, b, { insights: [] }, "UTC");
  const parts = `  Working                 1h00m  33%
    Thinking and writing  1h00m  33%
  Checking                2h00m  67%
    Review                1h30m  50%
    CI                      20m  11%
    Waiting to merge        10m   6%`;
  expect(text).toContain(`agent time                3h00m\n${parts}\n`);
  expect(text).toContain("critical path             3h01m\n  Working");
  expect(text).toContain("  Nothing running            1m   1%");
});

test("a review's two halves are apart, and an older one beside them says it is older", () => {
  const print = (kinds: Record<string, number>) => {
    const list = Object.entries(kinds).map(([kind, ms]) => ({ kind, ms, n: 1 }));
    const ms = list.reduce((n, k) => n + k.ms, 0);
    const b = { wallMs: ms, agentMs: ms, byCategory: [{ cat: "pipeline", ms, n: list.length, kinds: list }], coverage: { complete: true } };
    return render(undefined, { target: "", since: "2026-12-16T00:00:00.000Z", json: false }, b, { insights: [] }, "UTC");
  };
  const split = print({ "change.reviewing": 600_000, "change.fixing": 1_800_000 });
  expect(split).toMatch(/Checking +40m +100%\n +Fixing what it found +30m +75%\n +Being reviewed +10m +25%/);
  expect(split).not.toContain("Review ");
  expect(print({ "change.review": 600_000, "change.reviewing": 600_000 })).toMatch(/Review \(older\) +10m +50%/);
  expect(print({ "change.review": 600_000 })).toMatch(/Review +10m +100%/);
});

test("two commands at once aren't called reading and editing", () => {
  const cats = [{ cat: "tools", ms: 60_000, n: 3, kinds: [{ kind: "tool.bash", ms: 0, n: 2 }, { kind: "tools.parallel", ms: 60_000, n: 1 }] }];
  const b = { wallMs: 60_000, agentMs: 60_000, byCategory: cats, coverage: { complete: true } };
  const text = render(undefined, { target: "", since: "2026-12-16T00:00:00.000Z", json: false }, b, { insights: [] }, "UTC");
  expect(text).toMatch(/Other and parallel tools +1m +100%/);
  expect(text).not.toContain("Reading");
});

test("held changes print as their own row under Waiting, apart from Waiting to merge", () => {
  const cats = [
    {
      cat: "pipeline",
      ms: 7_200_000,
      n: 2,
      kinds: [
        { kind: "change.held", ms: 5_400_000, n: 1 },
        { kind: "change.queue", ms: 1_800_000, n: 1 },
      ],
    },
  ];
  const b = { wallMs: 7_200_000, agentMs: 7_200_000, byCategory: cats, coverage: { complete: true } };
  const text = render(undefined, { target: "", since: "2026-12-16T00:00:00.000Z", json: false }, b, { insights: [] }, "UTC");
  expect(text).toMatch(/Checking +30m +25%\n +Waiting to merge +30m +25%/);
  expect(text).toMatch(/Waiting +1h30m +75%\n +Held changes +1h30m +75%/);
});

test("a run recorded only from start to end isn't called retries and overhead", () => {
  const cats = [{ cat: "machine", ms: 7_200_000, n: 2, kinds: [{ kind: "run.unsplit", ms: 5_400_000, n: 1 }, { kind: "runner.other", ms: 1_800_000, n: 1 }] }];
  const b = { wallMs: 7_200_000, agentMs: 7_200_000, byCategory: cats, coverage: { complete: true } };
  const text = render(undefined, { target: "", since: "2026-12-16T00:00:00.000Z", json: false }, b, { insights: [] }, "UTC");
  expect(text).toMatch(/Not broken down +1h30m +75%\n +Retries and overhead +30m +25%/);
});
