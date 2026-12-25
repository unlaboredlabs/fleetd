// The one interface to a git host (hub/train/host_api.ts): no raw GitHub call outside GitHub's file, one place that
// makes a reader, and a host that can't do something never gets a PR merged or passed by its answer.
import { Database } from "bun:sqlite";
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { postVerdict } from "../src/hub/reviews/post.ts";
import type { Change } from "../src/shared/contracts.ts";
import { GhError } from "../src/hub/train/github.ts";
import { type CommentId, type HostApi, supported, UNSUPPORTED } from "../src/hub/train/host_api.ts";
import { APPROVAL } from "../src/hub/train/notes.ts";
import { Kit } from "./train_kit.ts";

const HUB = join(import.meta.dir, "../src/hub");
const GITHUB = "train/github.ts";
const SEAM = "train/host_api.ts";
const INTERFACE = "train/host_types.ts";

/** Each `pattern` match in the hub's files but `except`, as `file:line`. A comment is no call. */
function found(pattern: RegExp, except: string[]): string[] {
  const out: string[] = [];
  for (const f of new Bun.Glob("**/*.ts").scanSync(HUB)) {
    if (except.includes(f)) continue;
    for (const [i, line] of readFileSync(join(HUB, f), "utf8").split("\n").entries()) {
      if (!/^\s*(\/\/|\/?\*)/.test(line) && pattern.test(line)) out.push(`${f}:${i + 1}`);
    }
  }
  return out;
}

// `this.graphql(` outside is a class's own method (metrics/github.ts), not a host reader's.
const RAW = /(?<!\bthis)\.(graphql|putJson|exchange)\(|(\b(github|gh|host)(\(\))?|\bhostApi\([^()]*\))\.(get|json)\(/;

test("no file but GitHub's own asks a git host a raw question", () => {
  for (const leak of [
    "await t.github.get(`repos/${repo}/pulls`)",
    "await this.train.github.graphql(query, [])",
    "await train.github.exchange(\"POST\", path, ACCEPT)",
    "await hostApi(t, repo).get(path)",
    "await host.putJson(path, file)",
    "await this.gh.get(path)",
  ])
    expect(RAW.test(leak)).toBe(true);
  expect(found(RAW, [GITHUB])).toEqual([]);
});

test("a git host's reader is made in one place, and what is asked of it goes through hostApi", () => {
  expect(found(/new TrainGitHub\(/, [SEAM])).toEqual([]);
  // Its pace, which is no repo's, is the one thing asked of the train's reader itself.
  expect(found(/\b(t|train|this|this\.train)\.github\.(?!spread\()\w+\(/, [GITHUB, "issues/index.ts"])).toEqual([]);
});

test("the repos to add are listed through the host, the node's own call aside", () => {
  expect(found(/\bghRepoList\(/, [GITHUB])).toEqual([]);
  expect(found(/addingGh\(hub\)\.github\(\)\.repoList\(/, [])).toHaveLength(1);
});

/** The methods of `HostApi` whose type lets a host answer that it can't. */
const MAY_NOT = readFileSync(join(HUB, INTERFACE), "utf8")
  .split("\n")
  .flatMap((l) => /^ {2}(\w+)\(.*\bUnsupported>;$/.exec(l)?.[1] ?? []);

test("what a host may not be able to do is asked through `supported`, so its answer is never taken for done", () => {
  expect(MAY_NOT).toEqual([
    "reviewDecision", "scheduledRuns", "workflowRun", "runJobs", "jobLog", "rerunJob", "rerunFailedJobs", "rerunRun", "cancelRun",
    "turnOffStrict",
    "updateBranch", "createBranch", "mergeInto", "revertPull", "createRepo",
  ]);
  // train/person.ts holds the PR on an unknown decision. The agent's view reports it as unknown.
  const calls = MAY_NOT.filter((m) => m !== "reviewDecision").join("|");
  const bare = new RegExp(`^(?!.*supported\\(await [^;]*\\.(${calls})\\().*\\.(${calls})\\(`);
  expect(bare.test("  await hostApi(t, repo).rerunJob(repo, job);")).toBe(true);
  expect(bare.test('  supported(await hostApi(t, repo).rerunJob(repo, job), "run one check again");')).toBe(false);
  expect(found(bare, [GITHUB, INTERFACE])).toEqual([]);
  expect(found(/\.reviewDecision\(/, [GITHUB, INTERFACE]).map(line => line.split(":")[0]).sort())
    .toEqual(["tasks/pull_request.ts", "train/person.ts"]);
});

test("`supported` gives an answer back as it is, and fails as a refused call does without one", () => {
  expect(supported("current" as const, "x")).toBe("current");
  expect(supported(undefined, "x")).toBeUndefined();
  let error: unknown;
  try {
    supported(UNSUPPORTED, "merge a commit into a branch");
  } catch (e) {
    error = e;
  }
  expect(error).toBeInstanceOf(GhError);
  expect(error).toMatchObject({ kind: "failed", message: "the repo's git host can't merge a commit into a branch" });
});

let kits: Kit[] = [];
afterEach(() => {
  for (const k of kits) k.done();
  kits = [];
});
// A real git origin, a git process each: a loaded machine takes longer than bun's 5 s default.
setDefaultTimeout(30_000);

/** A train on a host like the kit's GitHub that can't do `methods`. */
function without(...methods: (keyof HostApi)[]): Kit {
  const k = new Kit();
  kits.push(k);
  for (const m of methods) Object.assign(k.train.github, { [m]: async () => UNSUPPORTED });
  return k;
}

const merges = (k: Kit) => k.gh.log.filter((l) => l.startsWith("merge #"));

test.each([["createBranch"], ["mergeInto"]] as const)("a host without %s lands no batch, and its PRs stay in line", async (method) => {
  const k = without(method);
  k.pr(11, "fleetd/T11-one", { "one.md": "1\n" });
  k.pr(12, "fleetd/T12-two", { "two.md": "2\n" });
  await k.enqueue(11);
  await k.enqueue(12);
  await k.settle(4);
  expect(merges(k)).toEqual([]);
  for (const n of [11, 12]) {
    expect(k.change(n).state).toBe("ready");
    expect(k.change(n).lastError).toContain("the repo's git host can't");
  }
});

test("a host without updateBranch merges no PR that needs its base's changes", async () => {
  const k = without("updateBranch");
  k.pr(13, "fleetd/T13-x", { "x.md": "x\n" });
  k.commitMain({ "other.md": "other\n" });
  await k.enqueue(13);
  await k.settle(4);
  expect(merges(k)).toEqual([]);
  expect(k.change(13)).toMatchObject({ state: "ready", lastError: expect.stringContaining("the repo's git host can't bring a PR's branch up to date") });
});

test("where the base requires an approval, a host that can't say whether there is one holds even an approved PR", async () => {
  const k = without("reviewDecision");
  k.gh.approvals = { classic: true };
  k.pr(14, "fleetd/T14-x", { "x.md": "x\n" });
  k.approve(14);
  await k.enqueue(14);
  await k.settle(4);
  expect(merges(k)).toEqual([]);
  expect(k.change(14)).toMatchObject({ state: "ready", lastError: APPROVAL });
});

test("a merge is told the base it was tested on, and the CI read before it whose rules count, alone and in a batch", async () => {
  const k = new Kit();
  kits.push(k);
  const host = k.train.github;
  const [merge, allCheckRuns] = [host.merge.bind(host), host.allCheckRuns.bind(host)];
  const [mergedOn, readFor]: [unknown[], unknown[]] = [[], []];
  let main = "";
  Object.assign(host, {
    merge: async (...a: Parameters<HostApi["merge"]>) => {
      main = await host.branchSha(a[0], "main");
      mergedOn.push(a[5]);
      expect(a[5]).toEqual({ ref: "main", sha: main });
      return merge(a[0], a[1], a[2], a[3], a[4]);
    },
    allCheckRuns: (...a: Parameters<HostApi["allCheckRuns"]>) => {
      readFor.push(a[2]);
      return allCheckRuns(a[0], a[1]);
    },
  });
  k.pr(15, "fleetd/T15-x", { "x.md": "x\n" });
  await k.enqueue(15);
  await k.settle(4);
  expect(merges(k)).toHaveLength(1);
  k.pr(16, "fleetd/T16-y", { "y.md": "y\n" });
  k.pr(17, "fleetd/T17-z", { "z.md": "z\n" });
  await k.enqueue(16);
  await k.enqueue(17);
  await k.settle(4);
  expect(merges(k)).toHaveLength(2);
  expect(mergedOn).toHaveLength(2);
  expect(readFor).toContain("main");
});

test("a review comment's id may be a text: it is kept, and the next verdict edits that comment on its PR", async () => {
  const db = new Database(":memory:");
  db.run("CREATE TABLE review_posts (pr_key TEXT PRIMARY KEY, comment_id INTEGER NOT NULL, rounds TEXT NOT NULL)");
  const asked: unknown[] = [];
  const host = {
    postReviewComment: async (_repo: string, n: number) => (asked.push(["post", n]), "cmt_01HX"),
    editReviewComment: async (_repo: string, id: CommentId, _body: string, n: number) => (asked.push(["edit", id, n]), true),
  } as unknown as HostApi;
  const change = { repo: "acme/storefront", prNumber: 18, prUrl: "https://github.com/acme/storefront/pull/18" } as Change;
  for (const sha of ["a".repeat(40), "b".repeat(40)]) await postVerdict(host, db, change, { sha, blocking: 0, nonBlocking: 0, summary: "Fine." });
  expect(asked).toEqual([["post", 18], ["edit", "cmt_01HX", 18]]);
});
