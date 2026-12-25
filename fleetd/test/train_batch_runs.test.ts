// The CI runs of a batch the train gives up are cancelled, so the next batch gets the CI machines, and no other run is:
// not another pull request's, main's, the live batch's, nor one of a batch that merged (src/hub/train/batch_runs.ts).
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { batchMade, stopRuns } from "../src/hub/train/batch_runs.ts";
import type { GhRunner } from "../src/hub/train/gh.ts";
import type { Train, TrainOptions } from "../src/hub/train/service.ts";
import { httpError, Kit, REPO } from "./train_kit.ts";

let kits: Kit[] = [];
afterEach(() => {
  for (const k of kits) k.done();
  kits = [];
});
// A real git origin, a git process each: a loaded machine takes longer than bun's 5 s default.
setDefaultTimeout(30_000);

type Verdict = "success" | "failure" | undefined;
type Run = { id: number; event: string; head_sha: string; head_branch: string; status: string; conclusion?: string; created_at: string };

const BATCH = "fleetd/train/batch";
const FOLLOWER = "fleetd/train/1/train/batch";

/**
 * GitHub Actions over a kit: each PR's head has a queued run (`<pr>1`), a running one (`<pr>2`) and a finished one
 * (`<pr>3`), and beside them a queued run of someone's branch (`<pr>4`) and of main (`<pr>5`) on the same commit.
 * `verdict`: the required check on a PR's head, by its number and branch; undefined while it runs.
 */
class Ci {
  readonly runs: Run[] = [];
  /** A PR's number, by its head. */
  readonly heads = new Map<string, number>();
  readonly cancelled: number[] = [];
  verdict: (pr: number, branch: string) => Verdict = () => "success";
  /** Called once a batch PR's checks are first read. */
  inCi?: (pr: number, branch: string) => void;
  constructor(readonly k: Kit) {
    k.gh.runs = (sha) => {
      const [pr, branch] = this.see(sha);
      const conclusion = pr === undefined ? "success" : this.verdict(pr, branch);
      return [{ id: 1, name: "ci", status: conclusion ? "completed" : "in_progress", conclusion: conclusion ?? null, html_url: `https://github.com/${REPO}/actions/runs/1/job/2` }];
    };
    k.gh.shaRuns = (sha) => {
      this.see(sha);
      return this.runs.filter((r) => r.head_sha === sha);
    };
    k.gh.cancelReply = (id) => {
      this.cancelled.push(id);
      const run = this.runs.find((r) => r.id === id);
      if (run?.status === "completed") return httpError(409, "Cannot cancel a workflow run that is completed.");
      Object.assign(run!, { status: "completed", conclusion: "cancelled" });
      return undefined;
    };
  }

  private see(sha: string): [number | undefined, string] {
    let n = this.heads.get(sha);
    if (n === undefined) {
      n = [...this.k.gh.pulls].find(([, p]) => p.state === "open" && this.k.gh.headOf(p.branch) === sha)?.[0];
      if (n === undefined) return [undefined, ""];
      this.heads.set(sha, n);
      const run = (at: number, status: string, head_branch: string): Run => ({ id: n! * 10 + at, event: "push", head_sha: sha, head_branch, status, created_at: new Date(this.k.clock.ms - 1000).toISOString() });
      const { branch } = this.k.gh.pulls.get(n)!;
      this.runs.push(run(1, "queued", branch), run(2, "in_progress", branch), run(3, "completed", branch), run(4, "queued", "someone/branch"), run(5, "in_progress", "main"));
      if (branch.endsWith("train/batch")) this.inCi?.(n, branch);
    }
    return [n, this.k.gh.pulls.get(n)!.branch];
  }

  /** The batch PRs made on `branch`, oldest first. */
  batches(branch = BATCH): number[] {
    return [...this.k.gh.pulls].filter(([, p]) => p.branch === branch).map(([n]) => n);
  }
}

const kit = (options: Partial<TrainOptions> = {}, wrap?: ConstructorParameters<typeof Kit>[1]): [Kit, Ci] => {
  const k = new Kit(options, wrap);
  kits.push(k);
  return [k, new Ci(k)];
};
const unfinished = (...prs: number[]) => prs.flatMap((n) => [n * 10 + 1, n * 10 + 2]);
const sorted = (ids: number[]) => [...ids].sort((a, b) => a - b);
const rows = (k: Kit) => k.train.records.repoWaits(REPO, "batch_runs").map((r) => Number(r.head.split("@")[0]));
const isBatch = (branch: string) => branch.endsWith("train/batch");

async function two(k: Kit): Promise<void> {
  k.pr(11, "fleetd/T11-one", { "one.md": "1\n" });
  k.pr(12, "fleetd/T12-two", { "two.md": "2\n" });
  await k.enqueue(11);
  await k.enqueue(12);
  k.clock.ms += 61_000;
}

/** PR 13, ready and green on its own head, for a batch to form with it behind the one in CI. */
function third(k: Kit): void {
  k.pr(13, "fleetd/T13-three", { "three.md": "3\n" });
  k.train.records.create({ ...k.change(11), prNumber: 13, prUrl: `https://github.com/${REPO}/pull/13`, headSha: k.gh.headOf("fleetd/T13-three")!, state: "ready" });
}

test("a red batch's queued and running runs are cancelled before its PRs go into CI alone, and no other run is", async () => {
  const [k, ci] = kit();
  ci.verdict = (_, branch) => (isBatch(branch) ? "failure" : "success");
  await two(k);
  await k.train.step(REPO);
  const [batch] = ci.batches();
  expect(sorted(ci.cancelled)).toEqual(unfinished(batch!));
  expect(k.gh.log.filter((l) => /^(cancel|rebase|merge)/.test(l)).slice(0, 3)).toEqual([...unfinished(batch!).map((id) => `cancel run ${id}`), "merge #11"]);
  await k.settle();
  expect([k.change(11).state, k.change(12).state]).toEqual(["merged", "merged"]);
  expect(sorted(ci.cancelled)).toEqual(unfinished(batch!));
  expect(rows(k)).toEqual([]);
});

const ENDS: [string, (k: Kit, ci: Ci) => void][] = [
  ["CI that timed out", (_, ci) => (ci.verdict = (_n, branch) => (isBatch(branch) ? undefined : "success"))],
  ["a new base", (k, ci) => {
    k.gh.upToDate = false;
    ci.inCi = () => ((ci.inCi = undefined), k.commitMain({ "other.md": "a person's merge\n" }));
  }],
  ["a member with the hold label", (k, ci) => {
    ci.verdict = (_n, branch) => (isBatch(branch) ? undefined : "success");
    ci.inCi = () => k.gh.pulls.get(12)!.labels.push("hold");
  }],
  ["a member pushed to", (k, ci) => (ci.inCi = () => ((ci.inCi = undefined), void k.pr(12, "fleetd/T12-two", { "two.md": "2, again\n" })))],
  ["a member turned back into a draft", (k, ci) => (ci.inCi = () => (k.gh.pulls.get(12)!.draft = true))],
  ["a member a person closed", (k, ci) => (ci.inCi = () => (k.gh.pulls.get(12)!.state = "closed"))],
  ["a member a person merged", (k, ci) => (ci.inCi = () => Object.assign(k.gh.pulls.get(12)!, { state: "closed", merged: true, mergedAt: new Date(k.clock.ms).toISOString(), mergeSha: "a".repeat(40) }))],
  ["a merge GitHub refused", (k) => k.gh.mergeReplies.push(httpError(405, "Pull Request is not mergeable"))],
];
for (const [why, during] of ENDS)
  test(`a batch given up for ${why} has its queued and running runs cancelled in the same pass`, async () => {
    const [k, ci] = kit({ ciTimeoutMs: 60_000 });
    during(k, ci);
    await two(k);
    await k.train.step(REPO);
    const [batch] = ci.batches();
    expect(batch).toBeDefined();
    expect(k.gh.log).not.toContain(`merge #${batch}`);
    expect(sorted(ci.cancelled)).toEqual(unfinished(batch!));
  });

test("a batch that merges keeps its runs", async () => {
  const [k, ci] = kit();
  await two(k);
  await k.settle();
  expect([k.change(11).state, k.change(12).state]).toEqual(["merged", "merged"]);
  expect(ci.batches()).toHaveLength(1);
  expect(ci.cancelled).toEqual([]);
  expect(rows(k)).toEqual([]);
});

test("a batch GitHub merged without answering keeps its runs", async () => {
  let lost = false;
  const [k, ci] = kit({}, (gh): GhRunner => ({
    async run(args) {
      const out = await gh.run(args);
      if (lost || !args.some((a) => a.endsWith("/merge"))) return out;
      lost = true;
      return httpError(502, "Bad Gateway");
    },
  }));
  await two(k);
  await k.settle();
  expect(lost).toBe(true);
  expect([k.change(11).state, k.change(12).state]).toEqual(["merged", "merged"]);
  expect(ci.cancelled).toEqual([]);
  expect(rows(k)).toEqual([]);
});

test("a batch built on another and still in CI when that one lands: its runs are cancelled, the landed one's kept", async () => {
  const [k, ci] = kit({ pipelineDepth: 2, followerWaitMs: 5_000 });
  const follower = () => ci.batches(FOLLOWER).length > 0;
  ci.verdict = (_n, branch) => (branch === FOLLOWER || (branch === BATCH && !follower()) ? undefined : "success");
  ci.inCi = (_n, branch) => {
    if (branch === BATCH) third(k);
  };
  await two(k);
  await k.train.step(REPO);
  const cancels = unfinished(ci.batches(FOLLOWER)[0]!);
  expect(sorted(ci.cancelled)).toEqual(cancels);
  // Before the landing, which may wait for a re-review.
  expect(k.gh.log.filter((l) => /^(cancel|merge)/.test(l))).toEqual([...cancels.map((id) => `cancel run ${id}`), `merge #${ci.batches()[0]}`]);
});

test("a batch built on another lands both: the one it replaced loses its runs, and it keeps its own", async () => {
  const [k, ci] = kit({ pipelineDepth: 2, followerWaitMs: 60_000 });
  const follower = () => ci.batches(FOLLOWER).length > 0;
  ci.verdict = (_n, branch) => (branch === BATCH && !follower() ? undefined : "success");
  ci.inCi = (_n, branch) => {
    if (branch === BATCH) third(k);
  };
  await two(k);
  await k.train.step(REPO);
  const [lead] = ci.batches();
  const [behind] = ci.batches(FOLLOWER);
  expect(k.gh.log).toContain(`merge #${behind}`);
  expect(sorted(ci.cancelled)).toEqual(unfinished(lead!));
  await k.settle();
  expect(sorted(ci.cancelled)).toEqual(unfinished(lead!));
  expect(rows(k)).toEqual([]);
});

test("a red batch takes the runs of the batch built on it with it", async () => {
  const [k, ci] = kit({ pipelineDepth: 2 });
  const follower = () => ci.batches(FOLLOWER).length > 0;
  ci.verdict = (_n, branch) => (branch === BATCH && follower() ? "failure" : isBatch(branch) ? undefined : "success");
  ci.inCi = (_n, branch) => {
    if (branch === BATCH) third(k);
  };
  await two(k);
  await k.train.step(REPO);
  expect(sorted(ci.cancelled)).toEqual(sorted(unfinished(ci.batches()[0]!, ci.batches(FOLLOWER)[0]!)));
});

test("a PR alone whose CI fails: the batch built on it loses its runs, and the PR keeps its own", async () => {
  const [k, ci] = kit({ pipelineDepth: 2 });
  const behind = () => ci.batches(FOLLOWER).length > 0;
  ci.verdict = (n, branch) => (n === 11 && k.change(11).state === "ci" ? (behind() ? "failure" : undefined) : isBatch(branch) ? undefined : "success");
  k.pr(11, "fleetd/T11-one", { "one.md": "1\n" });
  await k.enqueue(11);
  third(k);
  k.clock.ms += 61_000;
  await k.train.take(k.change(11));
  expect(k.change(11).state).toBe("ci_failed");
  const [batch] = ci.batches(FOLLOWER);
  expect(batch).toBeDefined();
  expect(sorted(ci.cancelled)).toEqual(unfinished(batch!));
});

test("two batches on one commit: the live one keeps the runs they share", async () => {
  const [k, ci] = kit();
  k.pr(20, BATCH, { "one.md": "1\n" }, { state: "closed" });
  const sha = k.gh.headOf(BATCH)!;
  k.gh.pulls.set(21, { ...k.gh.pulls.get(20)!, state: "open" });
  batchMade(k.train, REPO, 20, sha);
  batchMade(k.train, REPO, 21, sha);
  await stopRuns(k.train, REPO, [{ pr: 21, sha }]);
  expect(ci.cancelled).toEqual([]);
  expect(rows(k)).toEqual([21]);
  await stopRuns(k.train, REPO);
  expect(sorted(ci.cancelled)).toEqual(unfinished(21));
});

/** A batch given up for its red CI, its PRs green alone; `answer` is GitHub's to each cancel. */
async function redBatch(answer: () => ReturnType<typeof httpError> | undefined): Promise<{ k: Kit; ci: Ci; batch: number }> {
  const [k, ci] = kit();
  const take = k.gh.cancelReply;
  k.gh.cancelReply = (id) => {
    const out = answer();
    return out ? (ci.cancelled.push(id), out) : take(id);
  };
  ci.verdict = (_, branch) => (isBatch(branch) ? "failure" : "success");
  await two(k);
  await k.train.step(REPO);
  return { k, ci, batch: ci.batches()[0]! };
}

test.each([[403, "Resource not accessible by integration"], [409, "Cannot cancel a workflow run that is completed."]])("a cancel GitHub answers with %d doesn't hold up the train, and is dropped", async (status, message) => {
  const { k, ci, batch } = await redBatch(() => httpError(status, message));
  await k.settle();
  expect([k.change(11).state, k.change(12).state]).toEqual(["merged", "merged"]);
  expect([...new Set(sorted(ci.cancelled))]).toEqual(unfinished(batch));
  expect(rows(k)).toEqual([]);
});

test("a cancel GitHub doesn't answer is asked again on later passes, a restart between them, and not for good", async () => {
  let down = true;
  const { k, ci, batch } = await redBatch(() => (down ? httpError(502, "Bad Gateway") : undefined));
  expect([k.change(11).state, k.change(12).state]).toEqual(["merged", "merged"]);
  expect(rows(k)).toEqual([batch]);
  down = false;
  ci.cancelled.length = 0;
  const train: Train = k.restarted();
  await train.step(REPO);
  expect(sorted(ci.cancelled)).toEqual(unfinished(batch));
  expect(rows(k)).toEqual([]);

  const other = await redBatch(() => httpError(502, "Bad Gateway"));
  other.k.clock.ms += 11 * 60_000;
  await other.k.train.step(REPO);
  expect(rows(other.k)).toEqual([]);
});

test("a cancel GitHub didn't answer is asked again while the next batch is in CI", async () => {
  const [k, ci] = kit();
  k.pr(20, "fleetd/T20-old", { "old.md": "0\n" });
  batchMade(k.train, REPO, 20, k.gh.headOf("fleetd/T20-old")!);
  const take = k.gh.cancelReply;
  k.gh.cancelReply = (id) => (ci.batches().length === 0 ? httpError(502, "Bad Gateway") : take(id));
  ci.verdict = (_n, branch) => (isBatch(branch) && ci.cancelled.length === 0 ? undefined : "success");
  await two(k);
  await k.train.step(REPO);
  expect(sorted(ci.cancelled)).toEqual(unfinished(20));
  expect(k.gh.log).toContain(`merge #${ci.batches()[0]}`);
});

test("a batch given up at once: its runs GitHub lists a moment later are cancelled too, not one its closing started", async () => {
  const [k, ci] = kit();
  const listed = k.gh.shaRuns;
  k.gh.shaRuns = () => [];
  ci.verdict = (_, branch) => (isBatch(branch) ? "failure" : "success");
  await two(k);
  await k.train.step(REPO);
  const [batch] = ci.batches();
  expect(ci.cancelled).toEqual([]);
  expect(rows(k)).toEqual([batch!]);
  await k.train.step(REPO);
  expect(k.gh.pulls.get(batch!)!.state).toBe("closed");
  k.gh.shaRuns = listed;
  const first = ci.runs.find((r) => r.id === batch! * 10 + 1)!;
  ci.runs.push({ ...first, id: batch! * 10 + 6, created_at: new Date(k.clock.ms + 1000).toISOString() });
  await k.train.step(REPO);
  expect(sorted(ci.cancelled)).toEqual(unfinished(batch!));
});
