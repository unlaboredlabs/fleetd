// Rollout's concurrency (rollout.yml): a merge never cancels the ticker that is moving builds, and never drops a flag.
// On Dec 9 every merge's Rollout run showed as cancelled, 39 in a row, while one ticker ran on from 18:28: those were
// starts waiting behind it, each giving its waiting place to the next (GitHub keeps one waiting run per group). The
// running ticker ticks with main's newest rollout code, so the waiting one adds nothing until it ends.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const TEXT = readFileSync(join(import.meta.dir, "../../.github/workflows/rollout.yml"), "utf8");
type Job = { if: string; needs?: string; concurrency?: unknown; "timeout-minutes": number; steps: { run?: string }[] };
const WORKFLOW = Bun.YAML.parse(TEXT) as { concurrency?: unknown; jobs: Record<string, Job> };
const { flag, ticker } = WORKFLOW.jobs as { flag: Job; ticker: Job };

test("a newer start waits for the running ticker, never cancels it", () => {
  // One group on the whole workflow would hold flags behind a ticker that runs for hours, and a newer run would drop
  // a waiting one's halt.
  expect(WORKFLOW.concurrency).toBeUndefined();
  expect(ticker.concurrency).toEqual({ group: "rollout-ticker", "cancel-in-progress": false });
});

// A flag is the first ring's pass (a build that fails its self-check never gets one, so never leaves the gate) or a
// person's halt, pull or urgent: none waits behind the ticker, and none is dropped by a newer start.
test("a flag runs at once, outside the ticker's group", () => {
  expect(flag.concurrency).toBeUndefined();
  expect(flag.if).toContain("github.event_name == 'workflow_dispatch'");
  expect(flag.if).toContain("inputs.action != 'tick'");
  // The ticker still runs after a flag (or with none), only not after a failed one or a drill.
  expect(ticker.needs).toBe("flag");
  expect(ticker.if).toContain("always()");
  expect(ticker.if).toContain("needs.flag.result != 'failure'");
});

test("the running ticker moves the newest builds: each tick runs main's newest code, until nothing is moving", () => {
  const run = ticker.steps.at(-1)!.run!;
  const fetch = run.indexOf("git fetch -q origin main && git checkout -q --detach FETCH_HEAD");
  expect(fetch).toBeGreaterThan(-1);
  expect(run.indexOf("bun .github/release/rollout.ts tick")).toBeGreaterThan(fetch);
  expect(run).toContain("bun .github/release/rollout.ts moving ||");
  // It ends before its timeout, so the start waiting behind it picks up and nothing is cut off mid-tick.
  const minutes = Number(/end=\$\(\( \$\(date \+%s\) \+ (\d+) \* 60 \)\)/.exec(run)?.[1]);
  expect(minutes + 10).toBeLessThanOrEqual(ticker["timeout-minutes"]);
});
