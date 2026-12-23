// #3226: GitHub skipped CI on a conflicting push. Retargeting didn't start it, and green manual runs didn't satisfy the PR rule.
import { afterEach, expect, test } from "bun:test";
import { httpError, Kit, REPO } from "./train_kit.ts";

let k: Kit;
afterEach(() => k.done());

const minute = 60_000;
const green = { id: 1, name: "check", status: "completed", conclusion: "success" };

async function waiting() {
  k = new Kit({ pollIntervalMs: minute });
  k.pr(7, "feature", { "a.md": "a" });
  const sha = k.gh.headOf("feature")!;
  k.gh.runs = head => head === sha ? [] : [green];
  const change = await k.enqueue(7);
  k.host.waits.set("T7", `wait_ci on ${change.prUrl} (merge)`);
  return sha;
}

async function sentBack(reason: string) {
  const start = k.clock.ms;
  await k.train.step(REPO);
  expect(k.clock.ms - start).toBeGreaterThanOrEqual(15 * minute);
  expect(k.clock.ms - start).toBeLessThan(20 * minute);
  expect(k.change(7).state).toBe("ci_failed");
  await k.restarted().step(REPO);
  expect(k.gh.log).not.toContain("merge #7");
  expect(k.host.sends).toHaveLength(1);
  const [writer, message] = k.host.sends[0]!;
  expect(writer).toBe("T7");
  for (const step of [reason, "main", "conflict", "git commit --amend --no-edit", "git push --force-with-lease"]) expect(message).toContain(step);
}

test("a reviewed head with no checks in a repo that runs CI wakes its writer once", async () => {
  await waiting();
  await sentBack("no check");
  // Late green checks can put it back in line. A refusal on that same head mustn't send a second message.
  k.gh.runs = () => [green];
  k.gh.mergeReplies = Array.from({ length: 30 }, () => httpError(405, 'Required status check "check" is expected.'));
  const train = k.restarted();
  await train.step(REPO);
  expect(k.change(7).state).toBe("ready");
  await train.step(REPO);
  expect(k.gh.log).toContain("refused #7");
  expect(k.change(7).state).toBe("ci_failed");
  expect(k.host.sends).toHaveLength(1);
});

test("a writer that cannot resume sends the same instruction to the lead", async () => {
  await waiting();
  k.host.messageTask = async () => { throw new Error("writer unavailable"); };
  await k.train.step(REPO);
  expect(k.host.wakes.filter(text => text.includes("git push --force-with-lease"))).toHaveLength(1);
});

test("green manual runs can't satisfy a missing PR check, so repeated refusals wake the writer once", async () => {
  await waiting();
  k.gh.required = ["check"];
  k.gh.runs = () => [{ ...green, html_url: `https://github.com/${REPO}/actions/runs/4/job/1` }];
  k.gh.runEvents.push([4, "workflow_dispatch", 7]);
  k.gh.mergeReplies = Array.from({ length: 30 }, () => httpError(405, 'Required status check "check" is expected.'));
  await sentBack("required check");
  expect(k.gh.statuses).toHaveLength(1);
});

test("a green manual run masks a queued PR workflow while GitHub still expects its check", async () => {
  const sha = await waiting();
  const start = k.clock.ms;
  k.gh.required = ["check"];
  k.gh.runs = () => [{ ...green, html_url: `https://github.com/${REPO}/actions/runs/4/job/1` }];
  k.gh.runEvents.push([4, "workflow_dispatch", 7]);
  k.gh.shaRuns = head => head === sha ? [{
    id: 5, workflow_id: 7, event: "pull_request", status: k.clock.ms - start < 20 * minute ? "queued" : "completed",
  }] : [];
  k.gh.mergeReplies = Array.from({ length: 8 }, () => httpError(405, 'Required status check "check" is expected.'));
  await k.train.step(REPO);
  expect(k.host.sends).toEqual([]);
  expect(k.host.held).toEqual([]);
  expect(k.clock.ms - start).toBeGreaterThanOrEqual(20 * minute);
  expect(k.change(7).state).toBe("merged");
});

test("a required check GitHub says is queued can finish after 15 minutes without a writer alert", async () => {
  await waiting();
  k.gh.runs = () => [green];
  k.gh.mergeReplies = Array.from({ length: 8 }, () => httpError(405, 'Required status check "check" is queued.'));
  await k.train.step(REPO);
  expect(k.change(7).state).toBe("merged");
  expect(k.host.sends).toEqual([]);
});

test("a clean re-review during CI enables the alert on the new head", async () => {
  await waiting();
  k.pr(7, "feature", { "a.md": "changed" });
  const sha = k.gh.headOf("feature")!;
  const ready = k.gate.review.bind(k.gate);
  const start = k.clock.ms;
  k.gate.rereview = () => k.clock.ms - start < 2 * minute;
  k.gate.review = async change => k.gate.rereview() ? { kind: "pending" } : ready(change);
  k.gh.runs = head => head === sha ? [] : [green];
  await sentBack("no check");
  expect(k.change(7).reviews.some(r => r.prHeadSha === sha)).toBe(true);
});

for (const kind of ["slow", "queued", "workflow", "status", "none"]) {
  test(`no writer alert for checks that are ${kind}`, async () => {
    const sha = await waiting();
    const start = k.clock.ms;
    const early = () => k.clock.ms - start < (kind === "slow" ? 12 : 20) * minute;
    if (kind === "workflow") k.gh.shaRuns = () => early() ? [{ id: 4, status: "queued", event: "pull_request" }] : [];
    if (kind === "status") k.gh.provider = () => [["ci", early() ? "pending" : "success"]];
    k.gh.runs = head => {
      if (kind === "none") return [];
      if (head !== sha || !early()) return [green];
      return kind === "queued" ? [{ ...green, status: "queued", conclusion: null }] : [];
    };
    await k.train.step(REPO);
    expect(k.change(7).state).toBe("merged");
    expect(k.host.sends).toEqual([]);
    expect(k.host.held).toEqual([]);
  });
}
