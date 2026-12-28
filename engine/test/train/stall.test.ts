// When CI on a head has run out of time (src/train/stall.ts): the rule alone, on made-up checks. What the train does
// about it is in merge.test.ts.
import { expect, test } from "bun:test";
import type { CheckRun } from "fleetd/hub/train/checks";
import { notRun, stalled, stallWhy, stillNeeds } from "../../src/train/stall.ts";

const T0 = Date.UTC(2031, 4, 6, 7, 8, 9);
const MIN = 60_000;
const at = (min: number) => new Date(T0 + min * MIN).toISOString();
/** A check from `start` to `end`, in minutes since CI began: still running with no end, and queued as GitHub stamps it, with when it was made. */
const done = (name: string, start: number, end: number): CheckRun => ({ id: 1, name, status: "completed", conclusion: "success", started_at: at(start), completed_at: at(end) });
const runs = (name: string, start: number): CheckRun => ({ id: 1, name, status: "in_progress", conclusion: null, started_at: at(start), completed_at: null });
const queued = (name: string, made = 1): CheckRun => ({ id: 1, name, status: "queued", conclusion: null, started_at: at(made), completed_at: null });
/** What ran out `min` minutes in; the checks waited for are the unfinished ones unless `waiting` names them. */
const after = (min: number, own: CheckRun[], { waiting, unreported = [], since = 0 }: { waiting?: string[]; unreported?: string[]; since?: number } = {}) => {
  const open = own.filter((r) => r.status !== "completed" && (waiting === undefined || waiting.includes(r.name)));
  const stall = stalled({ own, waiting: open, unreported }, T0 + since * MIN, T0 + min * MIN);
  return stall && stallWhy(stall);
};

test("a job has its limit from its own start, however long it waited for a runner and whatever else is queued", () => {
  const checks = [done("linux", 0, 9), runs("mac 1", 70), queued("mac 2")];
  expect(after(114, checks)).toBeUndefined();
  expect(after(115, checks)).toBe("mac 1 ran for 45 min without finishing");
  // Without GitHub's stamp (a commit status), or started before the head entered CI: from when it entered.
  expect(after(44, [{ ...runs("other", 0), started_at: null }])).toBeUndefined();
  expect(after(45, [{ ...runs("other", 0), started_at: null }])).toBe("other ran for 45 min without finishing");
  expect(after(60, [runs("early", 0)], { since: 30 })).toBeUndefined();
});

test("queued checks run out of time only once none started or finished for as long as the queue may take", () => {
  expect(after(119, [queued("mac 1"), queued("mac 2")])).toBeUndefined();
  expect(after(120, [queued("mac 1"), queued("mac 2")])).toBe("mac 1, mac 2 waited for a runner, and no check started or finished for 120 min");
  // Each one that finishes starts that time again; when a queued one was made does not.
  expect(after(209, [done("mac 1", 76, 90), queued("mac 2", 100)])).toBeUndefined();
  expect(after(210, [done("mac 1", 76, 90), queued("mac 2", 100)])).toBe("mac 2 waited for a runner, and no check started or finished for 120 min");
});

test("a required check that appears once the jobs it needs are done waits with them", () => {
  // `e2e` needs both Mac jobs, which aren't required themselves, so no unfinished check is one waited for.
  const behind = { waiting: [], unreported: ["e2e"] };
  expect(after(100, [done("linux", 0, 9), queued("mac 1"), queued("mac 2")], behind)).toBeUndefined();
  expect(after(100, [done("mac 1", 60, 74), done("mac 2", 80, 94)], behind)).toBeUndefined();
  expect(after(139, [done("mac 1", 60, 74), done("mac 2", 80, 94)], behind)).toBe("the required check e2e never reported within 45 min of the last one to finish; every other check passed");
  expect(after(110, [runs("mac 1", 60)], behind)).toBe("mac 1 ran for 45 min without finishing");
});

test("a job the train doesn't wait for never ends the wait for one it does", () => {
  expect(after(100, [runs("soak", 1), queued("mac 1")], { waiting: ["mac 1"] })).toBeUndefined();
});

test("no check at all, or every one finished and still not green, ends the wait after 45 minutes", () => {
  expect(after(44, [])).toBeUndefined();
  expect(after(45, [])).toBe("no check reported within 45 min");
  expect(after(53, [done("linux", 0, 9)])).toBeUndefined();
  expect(after(54, [done("linux", 0, 9)])).toBe("every check finished, but it still wasn't green 45 min later");
});

test("a PR alone out of time still needs what the batch skips, what it waits for, what never reported and what only the label runs, until a run proves it", () => {
  const ended = (name: string, conclusion: string): CheckRun => ({ id: 1, name, status: "completed", conclusion });
  const mac = queued("mac 1/3");
  const lone = { label: { kind: "failed" as const }, gate: { kind: "checks" as const, names: ["heavy"] } };
  const skips = [{ name: "e2e", needs: [] }, { name: "smoke", needs: [] }];
  const needs = stillNeeds({ own: [ended("unit", "success"), ended("heavy", "skipped"), ended("smoke", "success"), mac], waiting: [mac], absent: ["required/e2e"] }, skips, lone);
  expect(needs).toEqual(["e2e", "mac 1/3", "heavy", "required/e2e"]);
  const batch = [ended("unit", "success"), ended("e2e", "skipped"), ended("heavy", "success"), ended("required/e2e", "skipped")];
  expect(notRun(batch, needs, false)).toEqual(["e2e", "required/e2e"]);
  expect(notRun(batch, needs, true)).toEqual(["e2e", "mac 1/3", "required/e2e"]);
  expect(notRun([ended("e2e", "success"), ended("mac 1/3", "success"), ended("heavy", "success"), ended("required/e2e", "success")], needs, true)).toEqual([]);
});
