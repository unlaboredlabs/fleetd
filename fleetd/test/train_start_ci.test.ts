// A force-push conflicted with the old base, then the PR moved to main. GitHub never ran CI on that head (#3226).
import { afterEach, expect, test } from "bun:test";
import { Hub } from "../src/hub/api/hub.ts";
import { hubReads } from "../src/hub/tasks/ci_wait.ts";
import { upstream } from "../src/hub/train/next.ts";
import { httpError, Kit, PROJECT, REPO } from "./train_kit.ts";

let k: Kit;
afterEach(() => k.done());

const minute = 60_000;
const green = { id: 1, name: "check", status: "completed", conclusion: "success" };
const target = { kind: "pr", repo: REPO, number: 7 } as const;

async function waiting(failure?: "close" | "reopen" | "both", workflows?: Record<string, string>) {
  const calls: string[] = [];
  const during: string[] = [];
  k = new Kit({ pollIntervalMs: minute }, (gh) => ({
    async run(args) {
      if (args.some(a => a.includes("closePullRequest"))) {
        calls.push("close");
        if (failure === "close") return httpError(403, "close denied");
        if (!args.includes("id=PR_7") || !args.some(a => a.includes("reopenPullRequest"))) return httpError(400, "bad mutation");
        const p = gh.pulls.get(7)!;
        p.state = "closed";
        // Look in the middle of GitHub's mutation, while the two wait_ci readers could see a close.
        const reads = hubReads(new Hub({ home: k.dir, listen: { host: "localhost", port: 0 } }, k.db, k.clock), k.train.github, { upstream: url => upstream(k.train, url) });
        during.push(k.change(7).state, (await reads.merge(PROJECT, target)).kind, (await reads.read(target)).kind);
        calls.push("reopen");
        if (failure) return httpError(422, "reopen denied");
        p.state = "open";
        return { exitCode: 0, stdout: JSON.stringify({ data: { reopenPullRequest: { pullRequest: { state: "OPEN" } } } }), stderr: "" };
      }
      if (args.includes("state=open")) {
        calls.push("retry");
        if (failure === "both") return httpError(403, "retry denied");
      }
      return gh.run(args);
    },
  }));
  if (workflows) k.commitMain(workflows);
  k.pr(7, "feature", { "a.md": "a" }, { labels: ["keep"] });
  const sha = k.gh.headOf("feature")!;
  // Only other heads report CI so far.
  k.gh.runs = head => head === sha ? [] : [green];
  const change = await k.enqueue(7);
  return { calls, during, sha, change };
}

for (const failure of [undefined, "reopen"] as const) {
  test(`CI missing on a reviewed head starts once, keeping the PR and both waits intact (${failure ?? "no"} failure)`, async () => {
    const { calls, during, sha, change } = await waiting(failure);
    const start = k.clock.ms;
    let began: number | undefined;
    k.gh.runs = head => {
      if (head !== sha) return [green];
      if (!calls.length || k.gh.pulls.get(7)!.state === "closed") return [];
      began ??= k.clock.ms;
      return k.clock.ms - began < 3 * minute ? [] : [green];
    };
    await k.train.step(REPO);
    expect(calls).toEqual(failure ? ["close", "reopen", "retry"] : ["close", "reopen"]);
    expect(began! - start).toBeGreaterThanOrEqual(15 * minute);
    expect(during).toEqual(["ci", "pending", "running"]);
    expect(k.change(7)).toMatchObject({ changeId: change.changeId, headSha: sha, state: "merged" });
    expect(k.gate.reviewed).toEqual([change.changeId]);
    expect(k.gh.pulls.get(7)!.labels).toContain("keep");
    expect(k.host.sends).toEqual([]);
    expect(k.host.wakes.join(" ")).not.toContain("closed");
  });
}

for (const failure of ["close", "both", undefined] as const) {
  test(`the writer hears why CI could not start (${failure ?? "still no checks"})`, async () => {
    const { calls, change } = await waiting(failure);
    k.host.waits.set("T7", `wait_ci on ${change.prUrl} (merge)`);
    await k.train.step(REPO);
    expect(calls).toEqual(failure === "close" ? ["close"] : failure === "both" ? ["close", "reopen", "retry"] : ["close", "reopen"]);
    expect(k.gh.log.some(l => l.startsWith("merge #"))).toBe(false);
    expect(k.host.sends).toHaveLength(1);
    const [writer, message] = k.host.sends[0]!;
    expect(writer).toBe("T7");
    expect(message).toContain(failure === "close" ? "close denied" : failure === "both" ? "retry denied" : "after reopening");
    expect(message).toContain(failure === "both" ? "gh pr reopen" : "empty commit");
  });
}

test("a hub restart after the reopen keeps its attempt and wakes the writer if nothing appears", async () => {
  const { calls } = await waiting();
  const sleep = k.train.options.sleep;
  k.train.options.sleep = async ms => {
    if (calls.length > 0) {
      k.train.stop();
      throw new Error("shutdown");
    }
    await sleep(ms);
  };
  await expect(k.train.step(REPO)).rejects.toThrow("shutdown");
  expect(k.change(7).state).toBe("ci");
  await k.restarted().step(REPO);
  expect(calls).toEqual(["close", "reopen"]);
  expect(k.host.sends).toHaveLength(1);
  expect(k.host.sends[0]![1]).toContain("after reopening");
});

for (const kind of ["slow", "queued", "workflow", "status", "none"]) {
  test(`no restart for checks that are ${kind}`, async () => {
    const { calls, sha } = await waiting();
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
    expect(calls).toEqual([]);
    expect(k.change(7).state).toBe("merged");
    expect(k.host.sends).toEqual([]);
  });
}

const flow = (types: string, job: string) => `on:
  pull_request:
    types: [${types}]
jobs:
  ${job}:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`;

for (const [tests, other] of [["opened, synchronize", "closed"], ["opened, synchronize, reopened", "closed"], ["opened, synchronize", "opened, synchronize, reopened"]] as const) {
  test(`an unrelated green job cannot replace tests on ${tests} when another workflow listens to ${other}`, async () => {
    const { calls, sha } = await waiting(undefined, {
      ".github/workflows/ci.yml": flow(tests, "tests"),
      ".github/workflows/cleanup.yml": flow(other, "cleanup"),
    });
    k.gh.runs = head => head !== sha ? [green] : calls.length ? [{ ...green, name: "cleanup" }] : [];
    await k.train.step(REPO);
    expect(k.change(7).state).toBe("ci_failed");
    expect(calls).toEqual([]);
    expect(k.gh.statuses).toEqual([]);
    expect(k.host.sends[0]?.[1]).toContain("empty commit");
    expect(k.host.sends[0]?.[1]).toContain(".yml");
  });
}

test("a re-review that finishes during CI can start missing checks on the new head", async () => {
  const { calls } = await waiting(undefined, {
    ".github/workflows/ci.yml": flow("opened, synchronize, reopened, ready_for_review", "check"),
  });
  k.pr(7, "feature", { "a.md": "changed" });
  const sha = k.gh.headOf("feature")!;
  const ready = k.gate.review.bind(k.gate);
  const start = k.clock.ms;
  const approved = () => k.clock.ms - start >= 2 * minute;
  k.gate.rereview = () => !approved();
  k.gate.review = async change => approved() ? ready(change) : { kind: "pending" };
  k.gh.runs = head => head === sha && !calls.length ? [] : [green];
  await k.train.step(REPO);
  expect(calls).toEqual(["close", "reopen"]);
  expect(k.change(7).reviews.some(r => r.prHeadSha === sha)).toBe(true);
  expect(k.change(7).state).toBe("merged");
  expect(k.host.sends).toEqual([]);
});

for (const condition of ["github.event.action != 'reopened'", "github['event']['action'] == 'synchronize'"]) {
  test(`reopening cannot skip tests guarded by ${condition} and merge on lint alone`, async () => {
    const { calls, sha } = await waiting(undefined, {
      ".github/workflows/ci.yml": `on: pull_request
jobs:
  tests:
    if: ${condition}
    runs-on: ubuntu-latest
    steps: [{run: make test}]
  lint:
    runs-on: ubuntu-latest
    steps: [{run: make lint}]
`,
    });
    k.gh.runs = head => head === sha && !calls.length ? [] : [
      { ...green, name: "tests", conclusion: head === sha ? "skipped" : "success" },
      { ...green, id: 2, name: "lint" },
    ];
    await k.train.step(REPO);
    expect(k.change(7).state).toBe("ci_failed");
    expect(calls).toEqual([]);
    expect(k.gh.statuses).toEqual([]);
    expect(k.host.sends[0]?.[1]).toContain("ci.yml");
    expect(k.host.sends[0]?.[1]).toContain("empty commit");
  });
}
