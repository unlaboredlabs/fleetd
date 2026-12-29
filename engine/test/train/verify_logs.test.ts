import { expect, spyOn, test } from "bun:test";
import { bisect, type Seen, WALK } from "../../src/train/verify.ts";
import { setup, MINUTE, REPO, fixOrders, hubOf, job, mergedInTurn, ownTest, settle, sha } from "./verify_kit.ts";

setup();

/** A shard's attempt: red on the test it names, as Bun logs it; red with the log `log`, naming none; or green. */
type Attempt = string | { log: string } | undefined;

/**
 * Gated CI on commit `c`, in workflow run `run` (`CI`): a test shard `unit`, and `check`, a
 * gate that needs it and fails when it did (`check: needs: part`). Attempt `k`'s shard is
 * `failing[k]`. With `lint`, a `lint` job beside the shard, red every time on a type error. `answer`
 * is GitHub's answer to the train's re-run: a job runs again, the next attempt, when its run's failed jobs or its own
 * job re-ran; the gate re-run alone fails again on the shard's old result, which GitHub carries into the new attempt
 * under a new id with its log.
 */
function gated(t: string, c: string, run: number, failing: Attempt[], lint = false) {
  const h = hubOf(t);
  let k = 0;
  let ids = run * 100;
  let shard = { id: ++ids, at: failing[0] };
  let lintId = ++ids;
  const put = () => {
    const unit = job(shard.id, run, "unit", shard.at === undefined ? "success" : "failure");
    const gate = job(++ids, run, "check", unit.conclusion!);
    h.logs.set(unit.id, shard.at === undefined ? "" : typeof shard.at === "string" ? `2031-05-06T07:08:09.1234567Z (fail) ${shard.at} [5132.64ms]\n` : shard.at.log);
    const beside = lint ? [job(lintId, run, "lint", "failure")] : [];
    h.logs.set(lintId, "src/x.ts(3,1): error TS2322: Type 'string' is not assignable to type 'number'.\n");
    // List the gate job first, as GitHub can return it ahead of its upstream shards.
    h.base.set(c, [gate, unit, ...beside]);
  };
  put();
  let seen = h.reruns.length;
  return {
    answer: () => {
      const asked = h.reruns.slice(seen);
      seen = h.reruns.length;
      if (asked.length === 0) return;
      const [gate, unit] = h.base.get(c)!;
      const again = asked.includes(run) || asked.includes(unit!.id);
      const lintAgain = lint && (asked.includes(run) || asked.includes(lintId));
      if (!again && !lintAgain && !asked.includes(gate!.id)) return;
      k++;
      shard = again ? { id: ++ids, at: failing[k] } : { ...shard, id: ++ids };
      if (lintAgain) lintId = ++ids;
      put();
    },
  };
}
/** `gated`'s workflow, as ci.yml has it: the shards are a matrix job's (the test's `unit`), the gate needs them. */
const CI = `name: CI
on: push
jobs:
  part:
    name: unit
    runs-on: ubuntu-latest
    steps: [{ run: bun test }]
  lint:
    runs-on: ubuntu-latest
    steps: [{ run: bun run lint }]
  check:
    needs: [part, missing]
    runs-on: ubuntu-latest
    steps: [{ run: "true" }]
`;

/**
 * PRs 1 and 2 merged; CI green on the first, on the second as `gated` says; the train's passes and GitHub's answers.
 * `workflow` is the file GitHub gives for the workflow run; null, it can't be read.
 */
async function gatedRed(t: string, failing: Attempt[], time: { ms: number }, lint = false, workflow: string | null = CI) {
  hubOf(t).workflow = workflow ?? undefined;
  await mergedInTurn(t, [1, 2]);
  hubOf(t).base.set(sha("c", 1), [job(1101, 11, "check", "success"), job(1100, 11, "unit", "success"), ...(lint ? [job(1102, 11, "lint", "success")] : [])]);
  const ci = gated(t, sha("c", 2), 12, failing, lint);
  // GitHub answers each re-run before the watch's next pass: a gate's alone takes seconds.
  for (let i = 0; i < 10; i++) {
    time.ms += MINUTE;
    await settle(t, 1);
    ci.answer();
  }
}

ownTest("a different test failing on the re-run is a flake: logged in one line naming the tests, nothing reverted or opened", async ({ a, time }) => {
  // First run fails on one test, then the shard re-run fails on a different test.
  const info = spyOn(console, "info");
  try {
    await gatedRed(a, ["breaker > three agents dying on a machine", "cap pause > two limits on a machine's login pause it"], time);
    expect(hubOf(a).reverts).toEqual([]);
    expect(hubOf(a).reruns).toEqual([12]);
    expect(await fixOrders(a)).toHaveLength(0);
    const flaky = info.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("is flaky, not reverted"));
    expect(flaky[0]).toBe(
      `train: check on ${REPO}@${sha("c", 2).slice(0, 12)} is flaky, not reverted: breaker > three agents dying on a machine failed, ` +
        "then cap pause > two limits on a machine's login pause it on its re-run",
    );
    // Nothing more on later passes: no re-run, no revert, no order.
    const reruns = hubOf(a).reruns.length;
    time.ms += 2 * MINUTE;
    await settle(a);
    expect(hubOf(a).reruns).toHaveLength(reruns);
    expect(hubOf(a).reverts).toEqual([]);
    expect(await fixOrders(a)).toHaveLength(0);
  } finally {
    info.mockRestore();
  }
});

ownTest("the same test failing on the re-run is a failure: its merge is reverted", async ({ a, time }) => {
  await gatedRed(a, ["parser > reads a header", "parser > reads a header"], time);
  expect(hubOf(a).reverts.map((r) => r.split(":")[0])).toEqual(["#2"]);
});

ownTest("two different tests failing are a flake, though both logs hold the same line with a cross a program printed", async ({ a, time }) => {
  const log = (failed: string) => ({ log: `✗  Installing Claude Code curl: (6) Could not resolve host: claude.ai. Fix: run it again\n(fail) ${failed} [5205.46ms]\n` });
  await gatedRed(a, [log("a sign-in comes back to the workspace's own address"), log("an https address runs on a free port")], time);
  expect(hubOf(a).reverts).toEqual([]);
  expect(await fixOrders(a)).toHaveLength(0);
});

ownTest("the same Playwright test failing on the re-run is a failure, whatever its number and time", async ({ a, time }) => {
  const log = (n: number, took: string) => ({ log: `  ✘  ${n} [screens] › qa/screens.spec.ts:36:3 › artifact · found-club (${took})\n` });
  await gatedRed(a, [log(15, "13.8s"), log(8, "9.7s")], time);
  expect(hubOf(a).reverts.map((r) => r.split(":")[0])).toEqual(["#2"]);
});

ownTest("two reds whose logs can't be read blame no merge until they are read, said in the log without the logs' address", async ({ a, time }) => {
  const warn = spyOn(console, "warn");
  try {
    hubOf(a).unread = () => true;
    await gatedRed(a, ["parser > reads a header", "parser > reads a header"], time);
    expect(hubOf(a).reverts).toEqual([]);
    const said = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("job log not read"));
    expect(said[0]).toMatch(/^train: job log not read \(acme\/web job \d+\), so \w+ red twice on \w+ is not confirmed yet: Error: the log's host answered 403$/);
    hubOf(a).unread = undefined;
    time.ms += MINUTE;
    await settle(a);
    expect(hubOf(a).reverts.map((r) => r.split(":")[0])).toEqual(["#2"]);
  } finally {
    warn.mockRestore();
  }
});

test("the bisect blames the first red commit after the last green, re-runs cancelled ones middle first, and grows as log2", () => {
  expect(bisect(["green", "red"])).toEqual({ kind: "culprit", at: 1 });
  // A commit with no run counts as its parent.
  expect(bisect(["green", "none", "none", "red"])).toEqual({ kind: "culprit", at: 3 });
  expect(bisect(["green", "cancelled", "pending", "red"])).toEqual({ kind: "wait" });
  expect(bisect(["green", "cancelled", "cancelled", "cancelled", "red"])).toEqual({ kind: "probe", at: 2 });
  expect(bisect(["red", "red"])).toEqual({ kind: "unknown" });
  expect(bisect(["green", "green"])).toEqual({ kind: "unknown" });
  // Probes to find a culprit among n cancelled commits, the culprit at each place: about log2(n) at most.
  const probes = (n: number) => {
    let most = 0;
    for (let culprit = 1; culprit <= n; culprit++) {
      const truth = (i: number): Seen => (i === 0 ? "green" : i >= culprit ? "red" : "green");
      const seen: Seen[] = ["green", ...Array<Seen>(n - 1).fill("cancelled"), "red"];
      let count = 0;
      for (;;) {
        const step = bisect(seen);
        if (step.kind !== "probe") break;
        seen[step.at] = truth(step.at);
        count++;
      }
      most = Math.max(most, count);
    }
    return most;
  };
  // 8 times the commits, about 3 more probes: a ratio far under the 8 a walk one by one would take.
  expect(probes(WALK) / probes(4)).toBeLessThan(3);
});
