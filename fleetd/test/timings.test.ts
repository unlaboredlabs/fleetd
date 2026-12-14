// The workspace's timings (shared/timing.ts, hub/timings): a slow call's breakdown counts overlapping waits once; only
// calls and sections over the budget are kept, the rest counted, and the kept ones stay bounded; an app's report keeps
// names and times only; people read them as admins, agents with a key that is admin on every machine.
import { expect, spyOn, test } from "bun:test";
import { inTrace, Ledger, SLOW_MS, step, Trace } from "../src/shared/timing.ts";
import { timedCall, timings } from "../src/hub/timings/index.ts";
import type { Grant, TimingsGetOutput } from "../src/shared/contracts.ts";
import { refusal, testHub } from "./people-kit.ts";

/** A trace on a clock the test moves. */
function traced() {
  let now = 1000;
  const trace = new Trace("r1", "project_settings_get", () => now);
  return { trace, at: (ms: number) => void (now = 1000 + ms) };
}

test("overlapping waits count once: a computer's round trip owns what it shares with a database read", () => {
  const { trace } = traced();
  // node 0–400 twice in parallel, a db read 300–500 under it, GitHub 600–700; the call ends at 800.
  trace.add("node", "read project_worktrees", 1000, 1400);
  trace.add("node", "read project_image", 1000, 1350);
  trace.add("db", "transaction", 1300, 1500);
  trace.add("github", "gh api", 1600, 1700);
  const b = trace.breakdown(1800);
  expect(b.ms).toBe(800);
  expect(b.waits).toEqual({ node: 400, db: 100, github: 100, other: 200 });
  // Parts add up to the call, and the slowest step is named first.
  expect(Object.values(b.waits).reduce((a, c) => a + (c ?? 0), 0)).toBe(800);
  expect(b.steps[0]).toMatchObject({ kind: "node", what: "read project_worktrees" });
});

test("a step is the timed call's, awaited or thrown, and outside one it only runs", async () => {
  expect(step("db", "transaction", () => 7)).toBe(7);
  const { trace, at } = traced();
  await inTrace(trace, async () => {
    await step("node", "read project_worktrees", async () => {
      at(250);
    });
    await expect(
      step("github", "gh api", async () => {
        at(400);
        throw new Error("refused");
      }),
    ).rejects.toThrow("refused");
  });
  expect(trace.steps.map((s) => [s.kind, s.start, s.end])).toEqual([
    ["node", 1000, 1250],
    ["github", 1250, 1400],
  ]);
});

test("a call just under the budget, kept as 300 ms, answers its result and is kept with its breakdown", async () => {
  const info = spyOn(console, "info").mockImplementation(() => undefined);
  const kit = testHub();
  let now = 1000;
  const clock = spyOn(performance, "now").mockImplementation(() => now);
  try {
    const out = await timedCall(kit.hub, "r1", "project_settings_get", async () => {
      now += 299.6;
      return "answered";
    });
    expect(out).toBe("answered");
    expect(timings(kit.hub).slowest()).toEqual([{ what: "call", name: "project_settings_get", at: expect.any(String), rid: "r1", ms: 300, waits: { other: 300 }, steps: [] }]);
  } finally {
    clock.mockRestore();
    info.mockRestore();
    kit.hub.db.close();
  }
});

test("under the budget is only counted; at it or over is kept, and the kept stay bounded", () => {
  const ledger = new Ledger("2026-12-11T00:00:00.000Z", 3);
  const at = "2026-12-11T00:00:01.000Z";
  expect(ledger.add({ what: "call", name: "ai_picks_get", at, ms: SLOW_MS - 1 })).toBe(false);
  for (const ms of [SLOW_MS, 900, 400, 2000]) expect(ledger.add({ what: "call", name: "project_settings_get", at, ms })).toBe(true);
  expect(ledger.slowest().map((t) => t.ms)).toEqual([2000, 900, 400]);
  expect(ledger.counts()).toEqual([
    { what: "call", name: "project_settings_get", count: 4, slow: 4, worstMs: 2000 },
    { what: "call", name: "ai_picks_get", count: 1, slow: 0, worstMs: SLOW_MS - 1 },
  ]);
});

test("an app's sections: a slow one is kept with the calls it waited for, names only; people read them as admins, agents with admin on every machine", async () => {
  const logged: string[] = [];
  const info = spyOn(console, "info").mockImplementation((line: unknown) => void logged.push(String(line)));
  const kit = testHub();
  const laptop = kit.device();
  const out = await kit.call<{ kept: number }>(laptop, "timings_report", {
    sections: [
      { name: "settings.bot.setup", ms: 2400, calls: [{ tool: "project_settings_get", ms: 2390, rid: "k3j2" }, { tool: "no_such_tool", ms: 5000 }] },
      { name: "settings.bot.ai", ms: 120 },
    ],
  });
  expect(out.kept).toBe(1);
  expect(logged).toEqual([`slow section {"section":"settings.bot.setup","ms":2400,"waited":"project_settings_get 2390 ms (k3j2)"}`]);
  // A section's name is a name, never what a person typed.
  await expect(kit.call(laptop, "timings_report", { sections: [{ name: "Fix the login page", ms: 400 }] })).rejects.toThrow();

  const read = await kit.call<TimingsGetOutput>(kit.agent(), "timings_get", { what: "section" });
  expect(read.slowest).toEqual([
    { what: "section", name: "settings.bot.setup", at: expect.any(String), ms: 2400, calls: [{ tool: "project_settings_get", ms: 2390, rid: "k3j2" }] },
  ]);
  expect(read.counts.map((c) => [c.name, c.count, c.slow])).toEqual([
    ["settings.bot.setup", 1, 1],
    ["settings.bot.ai", 1, 0],
  ]);
  expect((await kit.call<TimingsGetOutput>(laptop, "timings_get", {})).slowest).toHaveLength(1);
  const member = kit.device([{ role: "operate", machines: "*" }], undefined, "member's laptop");
  expect((await refusal(kit.call(member, "timings_get", {}))).code).toBe("forbidden");
  // An agent's key reads them on the same terms: admin on every machine, never on one, never less.
  for (const grants of [[{ role: "admin", machines: ["devbox"] }], [{ role: "operate", machines: "*" }], [{ role: "read", machines: "*" }]] as Grant[][]) {
    const refused = await refusal(kit.call(kit.agent(grants), "timings_get", {}));
    expect([refused.code, refused.message]).toEqual(["forbidden", "The slowest sections and calls are workspace-wide: an agent's key needs Admin on every machine."]);
  }
  info.mockRestore();
  kit.hub.db.close();
});
