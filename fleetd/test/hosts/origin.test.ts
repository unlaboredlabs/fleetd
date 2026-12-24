import { describe, expect, test } from "bun:test";
import type { HostCall } from "../../src/hosts/call.ts";
import { origin, originGrant } from "../../src/hosts/origin.ts";
import { originApi } from "../../src/hosts/origin_api.ts";
import { connected } from "../../src/hub/train/connect.ts";
import { UNSUPPORTED } from "../../src/hub/train/host_api.ts";
import type { Train } from "../../src/hub/train/service.ts";
import { checks, requiredChecks } from "../../src/hub/train/rules.ts";
import { TRAIN_MARK } from "../../src/hub/train/text.ts";
import { prUrl } from "../../src/shared/git_host.ts";
import { HostKit } from "../host_kit.ts";
import { PROJECT } from "../train_kit.ts";

// Trimmed examples from Cursor Origin v1alpha1 (OpenAPI 3.1, changelog through 2026-12-17).
const repo = "origin.cursor.com/acme/rocket", ref = { remote: repo, path: "acme/rocket" };
const root = "/v1/origin/repos/acme/rocket";
const head = "9a41f0c3d2b8e7f6a5c4d3e2f1b0a9c8d7e6f5a4", base = "3b1f9c2d8a7e6f5049c8b7a6d5e4f3a2b1c0d9e8";
const landed = "5c4d3e2f1a0b9c8d7e6f5a4b3c2d1e0f9a8b7c6d", at = "2026-08-02T14:44:30Z";
const appId = "app_fleetd", app = { app: { id: appId } }, human = { user: { id: "user_abc", handle: "jane" } };
const label = { name: "hold", color: "d73a4a" };
const meta = { fullName: ref.path, defaultBranch: "main", allowMergeCommit: true, allowSquashMerge: true, webUrl: "https://cursor.com/codebase/acme/rocket" };
const version = { number: "3", headSha: head, baseSha: base };
const p = {
  number: "17", title: "Add telemetry", body: "New events", draft: false, state: "open", merged: false, version,
  author: app, head: { ref: "add-telemetry", sha: head }, base: { ref: "main", sha: base },
  createdAt: at, updatedAt: at, webUrl: meta.webUrl + "/pull/17", labels: [], additions: 6, deletions: 0, changedFiles: 1,
};
const merged = { ...p, state: "closed", merged: true, mergedAt: at, mergeCommitSha: landed };
const result = { mergedPullNumbers: ["17"], mergeCommitSha: landed, pullRequest: merged };
const review = { id: "rev_a", author: human, verdict: "request_changes", submittedAt: at, pullRequestVersion: version, body: "Test this" };
const comment = { id: "cmt_a", author: app, createdAt: at, body: "Review", thread: { id: "cth_a" } };
const suite = { id: "crg_ci", key: "ci", sha: head, actor: { app: { id: "app_ci" } } };
const run = { id: "cr_test", key: "unit", name: "Tests", actor: suite.actor, checkSuite: { id: suite.id }, sha: head,
  status: "completed", conclusion: "success", externalUpdatedAt: at, isRerequestable: true };
const required = { actorKind: "app", actorId: "app_ci", groupKey: "ci", runKey: "unit", name: "Tests" };
const need = (check: object) => ({ ruleType: "require_status_checks", parameters: { requiredChecks: [check] } });
const rules = (...rules: object[]) => ({ rulesets: [{ kind: "merge_branch", name: "release", enforcement: "active", includedRefNames: ["~DEFAULT_BRANCH"], rules }] });
const name = "app/app_ci/ci/unit";
const file = { filename: "src/telemetry.ts", status: "added", additions: 6, deletions: 0, patch: "@@ -0,0 +1 @@\n+ok\n" };
const commit = { sha: head, parents: [{ sha: base }], commit: { committer: { date: at, name: "Jane" }, message: "Add telemetry", tree: { sha: base } } };
const compare = `/compare/${base}...${head}`;
const id = Date.parse(at);
const checkPath = "/commits/" + head + "/check-runs";
const suitePath = "/commits/" + head + "/check-suites";
const branch = { ref: "refs/heads/main", object: { type: "commit", sha: base } };
const answers: Record<string, unknown> = {
  "": meta, "/v1/origin/installation/repos": { repositories: [meta] },
  "/pulls/17": p, "/pulls/17/files": { files: [file] }, "/pulls/17/reviews": { reviews: [review] },
  "/pulls/17/comments": { comments: [comment] }, "/rulesets": rules(need(required)),
  [checkPath]: { checkRuns: [run] }, [suitePath]: { checkSuites: [suite] },
  "/check-runs/cr_test": run, "/check-suites/crg_ci": suite, "/git/ref/heads/main": branch,
  ["/git/commits/" + landed]: { sha: landed, parents: [{ sha: base }], tree: commit.commit.tree },
  ["/git/commits/" + head]: { sha: head, parents: commit.parents, tree: commit.commit.tree, message: commit.commit.message },
  ["/commits/" + head]: commit, ["/commits/" + base]: { ...commit, sha: base },
  ["/commits/" + head + "/files"]: { files: [file] }, "/commits": { commits: [commit] }, "/branches": { branches: [{ name: "main" }] },
  [compare]: { baseCommit: { sha: base }, headCommit: { sha: head }, mergeBaseCommit: { ...commit, sha: base }, aheadBy: 1 },
  [compare + "/files"]: { files: [file] },
  ["/git/trees/" + head]: { sha: base, tree: [{ path: "src", type: "tree", sha: landed }], truncated: false },
  ["/git/trees/" + landed]: { sha: landed, tree: [{ path: "telemetry.ts", type: "blob", sha: head }], truncated: false },
};

type Client = ReturnType<typeof origin>;
type Invocation = { method: string; path: string; body: any };
type Answer = { status: number; body: unknown };
const ok = (body: unknown) => ({ status: 200, body });
const denied = { status: 403, body: {} }, unknown = ok({ unexpected: true });
// The train supplies durable times. Clone on read so a client cannot advance them by mutating its copy.
function requestTimes() {
  const values = new Map<string, number>();
  return {
    async read(r: string, h: string) {
      return r === repo && h === head ? new Map(values) : new Map<string, number>();
    },
    async record(r: string, h: string, key: string, at: number) {
      expect([r, h]).toEqual([repo, head]);
      values.set(key, Math.max(at, values.get(key) ?? 0));
    },
  };
}

function fixture(override?: (q: Invocation) => Answer | undefined, rerequests: ReturnType<typeof requestTimes> | null = requestTimes()) {
  const calls: Invocation[] = [];
  const call: HostCall = async (method, url, body) => {
    const path = url.startsWith(root) ? url.slice(root.length) : url;
    const q: Invocation = { method, path, body };
    calls.push(q);
    const answer = override?.(q);
    if (answer) return answer;
    const [route, query] = path.split("?") as [string, string?];
    const params = new URLSearchParams(query);
    if (method === "GET") {
      if (route === "/pulls") return ok({ pullRequests: [params.get("state") === "merged" ? merged : { ...p, labels: [label] }] });
      if (calls.some(c => c.path === "/pulls/17/merge")) {
        if (route === "/pulls/17") return ok(merged);
        if (route === "/git/ref/heads/main") return ok({ ...branch, object: { type: "commit", sha: landed } });
      }
      if (route === "/contents") {
        const path = params.get("path");
        return ok(path === "src" ? { type: "dir", path, entries: [{ type: "file", name: "telemetry.ts" }] } :
          { type: "file", path, content: "b2s=", size: "2", encoding: "base64", sha: head });
      }
      if (route in answers) return ok(answers[route]);
    }
    const input = q.body;
    if (method === "PATCH" && route === "/pulls/17") return ok({ ...p, ...input });
    if (method === "PATCH" && route === "/pulls/comments/cmt_a") return ok({ ...comment, ...input });
    if (method === "DELETE" && route === "/git/refs/heads/main") return { status: 204, body: null };
    if (method === "DELETE" && route === "/pulls/17/labels/hold") return ok({ labels: [] });
    if (method === "POST") {
      if (route === "/pulls") return ok(p);
      if (route === "/pulls/17/comments") return ok({ ...comment, ...input });
      if (route === "/pulls/17/merge") return ok(result);
      if (route === "/pulls/17/labels") return ok({ labels: [label] });
      if (route === "/labels") return ok(label);
      if (route === "/git/refs") return ok(branch);
      if (route === "/check-runs/cr_test/rerequest") return ok({ ...run, status: "rerequested", rerequestedAt: new Date().toISOString() });
      if (route === "/check-runs") return ok({ outcome: "created", checkSuite: { ...suite, ...input.checkSuite, actor: app },
        checkRun: { ...run, ...input.checkRun, actor: app } });
    }
    throw new Error(`Unexpected call ${method} ${path}`);
  };
  return { calls, client: origin(Object.assign(call, { appId, rerequests: rerequests ?? undefined })) };
}

type Case = [string, (c: Client) => Promise<unknown>, unknown];
const cases: Case[] = [
  ["pull", async c => (await c.pull(repo, 17)).head.sha, head],
  ["openPullFor", c => c.openPullFor(repo, p.head.ref), 17],
  ["openPull", c => c.openPull(repo, p.head.ref, "main", p.title, p.body, false), 17],
  ["pullsFor", async c => (await c.pullsFor(repo, p.head.ref, "all")).length, 1],
  ["openPulls", async c => (await c.openPulls(repo))[0]?.labels, ["hold"]],
  ["editPull", c => c.editPull(repo, 17, [["title", "Renamed"]]), undefined],
  ["close", c => c.close(repo, 17, "done"), undefined],
  ["reopen", c => c.reopen(repo, 17, "again"), undefined],
  ["commentOnce", c => c.commentOnce(repo, 17, "done"), undefined],
  ["createLabel", c => c.createLabel(repo, "hold", label.color, ""), undefined],
  ["addLabel", c => c.addLabel(repo, 17, "hold"), undefined],
  ["removeLabel", c => c.removeLabel(repo, 17, "hold"), undefined],
  ["labelledPulls", c => c.labelledPulls(repo, "hold"), [17]],
  ["addedFiles", c => c.addedFiles(repo, 17), [file.filename]],
  ["pullFiles", async c => (await c.pullFiles(repo, 17))?.[0]?.patch, file.patch],
  ["reviewDecision", c => c.reviewDecision(repo, 17), "CHANGES_REQUESTED"],
  ["people", async c => (await c.people(repo, [17])).get(17)?.[0]?.keys, ["review:rev_a"]],
  ["postReviewComment", c => c.postReviewComment(repo, 17, "text"), "cmt_a"],
  ["editReviewComment", c => c.editReviewComment(repo, "cmt_a", "edit", 17), true],
  ["checkRuns", async c => (await c.checkRuns(repo, head))[0]?.name, name],
  ["allCheckRuns", async c => (await c.allCheckRuns(repo, head))[0]?.app?.slug, "app_ci"],
  ["postTrainStatus", c => c.postTrainStatus(repo, head, "passed"), undefined],
  ["ciConfig", async c => (await c.ciConfig(repo, "main")).requiredChecks, [name]],
  ["branchSha", c => c.branchSha(repo, "main"), base],
  ["branchTip", c => c.branchTip(repo, "main"), base],
  ["matchingBranches", c => c.matchingBranches(repo, "m"), ["main"]],
  ["defaultBranch", c => c.defaultBranch(repo), "main"],
  ["baseState", async c => (await c.baseState(repo)).head?.sha, base],
  ["commit", c => c.commit(repo, head), { tree: base, parents: [base] }],
  ["contains", c => c.contains(repo, base, head), true],
  ["recentCommits", c => c.recentCommits(repo, "main", 1), [head]],
  ["commitsSince", c => c.commitsSince(repo, base, head), { total: 1, commits: [[head.slice(0, 12), "Add telemetry"]] }],
  ["range", c => c.range(repo, base, head), { base, commits: [head] }],
  ["compare", async c => (await c.compare(repo, "main", head)).files[0]?.blob, head],
  ["commitFiles", async c => (await c.commitFiles(repo, head))[0]?.path, file.filename],
  ["history", async c => (await c.history(repo, head, [file.filename]))[0]?.[0]?.blob, head],
  ["pushedFiles", c => c.pushedFiles(repo, base, head), [file.filename]],
  ["file", c => c.file(repo, file.filename, "main"), "ok"],
  ["reviewFile", c => c.reviewFile(repo, file.filename, head), "ok"],
  ["fileNames", c => c.fileNames(repo, "src", head), ["telemetry.ts"]],
  ["workflowFiles", c => c.workflowFiles(repo, "main"), [["origin.ci.ts", "ok"]]],
  ["merge", c => c.merge(repo, 17, head), { kind: "merged", sha: landed }],
  ["createBranch", c => c.createBranch(repo, "main", base), undefined],
  ["deleteBranch", c => c.deleteBranch(repo, "main"), undefined],
  ["mergedPulls", async c => (await c.mergedPulls(repo, 0))[0]?.mergeSha, landed],
  ["mergedPullsOf", async c => (await c.mergedPullsOf(repo, landed))[0]?.number, 17],
  ["repoExists", c => c.repoExists(repo), true],
  ["repoInfo", c => c.repoInfo(ref), { defaultBranch: "main" }],
  ["mergedSince", async c => (await c.mergedSince(ref, 0)).pulls[0]?.mergedBy, "unknown"],
  ["defaultCommits", async c => (await c.defaultCommits(ref, "main", 0))[0]?.title, "Add telemetry"],
  ["prsOfCommit", c => c.prsOfCommit(ref, landed), [17]],
  ["actsSince", async c => (await c.acts().actsSince(repo, 0)).map(a => a.kind), ["review", "comment"]],
  ["replyToReview", c => c.replyToReview(repo, 17, "cth_a", "reply"), undefined],
];

describe("Origin REST contract", () => {
  for (const [method, read, value] of cases) {
    test(method + " decodes its result and rejects access errors and unknown shapes", async () => {
      const good = fixture(q => q.path === "/commits/" + base + "/check-runs" ? ok({ checkRuns: [] }) : undefined);
      expect(await read(good.client)).toEqual(value);
      for (const bad of [denied, unknown]) await expect(read(fixture(() => bad).client)).rejects.toThrow("Origin");
    });
  }
});

test("the installation must explicitly narrow both grants before calling Origin", async () => {
  let sent = 0;
  const api = originApi(async () => { sent++; return ok({}); });
  const ids = ["repo_a"], scopes = ["repository:contents:read"];
  for (const body of [undefined, {}, { repositoryIds: ids, scopes: [] }, { repositoryIds: [], scopes }, { scopes }, { repositoryIds: [" "], scopes }]) {
    await expect(api.request("POST", "/app/installations/i/access_tokens", body)).rejects.toThrow("Origin");
  }
  expect(sent).toBe(0);
  expect(originGrant(ids, scopes)).toEqual({ repositoryIds: ids, scopes });
});

test("installation discovery omits known mirrors, errors never look like an accessible empty repo", async () => {
  const { client } = fixture();
  expect((await client.repoList()).repos[0]?.nameWithOwner).toBe(repo);
  expect(await client.inspectRepo(repo, undefined)).toMatchObject({ defaultBranch: "main", ci: { requiredChecks: [name] } });
  for (const e of [denied, unknown]) expect((await fixture(() => e).client.repoList()).problem).toBeTruthy();
  expect(await fixture(() => denied).client.inspectRepo(repo, undefined)).toEqual({ kind: "no_access" });
  await expect(fixture(() => unknown).client.inspectRepo(repo, undefined)).rejects.toThrow("Origin");
  const mirror = { ...meta, mirror: { sourceId: "R_abc" } };
  expect((await fixture(() => ok({ repositories: [mirror] })).client.repoList()).repos).toEqual([]);
  await expect(fixture(() => ok(mirror)).client.inspectRepo(repo, undefined)).rejects.toThrow("GitHub");
});

test("missing resources are distinct from an access error", async () => {
  const { client } = fixture(() => ({ status: 404, body: {} }));
  expect(await client.repoExists(repo)).toBeFalse();
  expect(await client.branchTip(repo, "gone")).toBeUndefined();
  expect(await client.file(repo, "gone", head)).toBeUndefined();
  expect(await client.reviewFile(repo, "gone", head)).toBeNull();
  await expect(client.pull(repo, 17)).rejects.toThrow("404");
});

test("creates a fresh PR, marks train comments once and preserves a draft on reopen", async () => {
  const { calls, client } = fixture(q => {
    if (q.path.startsWith("/pulls?")) return ok({ pullRequests: [] });
    if (q.path.endsWith("/comments")) return ok({ comments: [{ ...comment, body: "again\n\n" + TRAIN_MARK }] });
    if (q.path === "/pulls/17" && q.method === "GET") return ok({ ...p, state: "closed", draft: true });
  });
  await client.openPull(repo, p.head.ref, "main", p.title, p.body, false);
  await client.reopen(repo, 17, "again");
  expect(calls.filter(q => q.method !== "GET")).toEqual([
    { method: "POST", path: "/pulls", body: { head: p.head.ref, base: "main", title: p.title, body: p.body, draft: false } },
    { method: "PATCH", path: "/pulls/17", body: { state: "open", draft: true } },
  ]);
});

test("review findings include unresolved human threads across pages, never a dismissed review", async () => {
  const thread = { id: "cth_b", path: "a.ts", startLine: 3, endLine: 5 };
  const c = { ...comment, author: human, thread };
  const { client } = fixture(q => {
    if (q.path.endsWith("/reviews")) return ok({ reviews: [{ ...review, dismissal: { dismissedAt: at } }] });
    if (q.path.endsWith("/comments")) return ok({ comments: [c], nextPageToken: "a?b" });
    if (q.path.endsWith("pageToken=a%3Fb")) return ok({ comments: [
      { ...c, id: "cmt_b" }, { ...c, thread: { ...thread, id: "cth_c", resolvedAt: at } },
    ] });
  });
  expect((await client.people(repo, [17])).get(17)).toMatchObject([
    { kind: "thread", threadId: "cth_b", by: "jane", path: "a.ts", line: 5, keys: ["comment:cmt_a", "comment:cmt_b"] },
  ]);
  expect(await client.reviewDecision(repo, 17)).toBeUndefined();
});

test("required approval waits for evidence the reviewer did not order the work", async () => {
  const { client } = fixture(q => {
    if (q.path.endsWith("/reviews")) return ok({ reviews: [{ ...review, verdict: "approve" }] });
    if (q.path === "/rulesets") return ok(rules({ ruleType: "pull_request", parameters: { requiredApprovingReviewCount: 1 } }));
  });
  expect(await client.reviewDecision(repo, 17)).toBe("REVIEW_REQUIRED");
  expect((await client.merge(repo, 17, head)).kind).toBe("refused");
  const future = fixture(q => q.path.endsWith("/reviews") ? ok({ reviews: [{ ...review, verdict: "future" }] }) : undefined);
  await expect(future.client.people(repo, [17])).rejects.toThrow("Origin");
  await expect(future.client.reviewDecision(repo, 17)).rejects.toThrow("Origin");
});

for (const key of ["requireLastPushApproval", "dismissStaleReviewsOnPush", "requiredReviewThreadResolution"]) {
  test("identifies the unsupported rule " + key, async () => {
    const { client, calls } = fixture(q => q.path === "/rulesets" ? ok(rules({ ruleType: "pull_request", parameters: { [key]: true } })) : undefined);
    await expect(client.ciConfig(repo, "main")).rejects.toThrow(key);
    await expect(client.merge(repo, 17, head)).rejects.toThrow(key);
    expect(calls.every(q => q.method === "GET")).toBeTrue();
  });
}

test("a missing run or a namesake from the wrong actor or key leaves the required check pending", async () => {
  for (const values of [[], [{ ...run, key: "another" }], [{ ...run, actor: app }]]) {
    const { client } = fixture(q => {
      if (q.path === checkPath) return ok({ checkRuns: values });
      if (q.path === suitePath) return ok({ checkSuites: [{ ...suite, actor: values[0]?.actor }] });
    });
    const statuses = await client.statuses(repo, head);
    const runs = await client.checkRuns(repo, head, "main");
    expect(statuses).toEqual([]);
    expect(requiredChecks(runs, statuses, (await client.ciConfig(repo, "main")).requiredChecks).kind).toBe("pending");
    expect((await client.merge(repo, 17, head)).kind).toBe("refused");
  }
});

test("a suite requirement waits for all its runs and cannot pass against a different base", async () => {
  const { client } = fixture(q => {
    if (q.path === "/rulesets") return ok(rules(need({ ...required, runKey: undefined })));
    if (q.path === checkPath) return ok({ checkRuns: [run, { ...run, id: "cr_two", key: "lint", status: "failing", conclusion: undefined }] });
  });
  const runs = await client.checkRuns(repo, head, "main");
  expect(checks(runs.filter(r => r.name === "app/app_ci/ci")).kind).toBe("pending");
  const stale = fixture(q => {
    if (q.path === checkPath) return ok({ checkRuns: [{ ...run, baseSha: landed }] });
    if (q.path === suitePath) return ok({ checkSuites: [{ ...suite, baseSha: landed }] });
  });
  expect(checks(await stale.client.checkRuns(repo, head, "main")).kind).toBe("pending");
});

test("malformed check data, a stale write, a mismatched suite and unknown rule types cannot go green", async () => {
  for (const bad of [{ conclusion: "passed" }, { status: "OK" }, { actor: app }, { sha: base }, { checkSuite: {} }, { rerequestedAt: at }]) {
    const { client } = fixture(q => q.path === checkPath ? ok({ checkRuns: [{ ...run, ...bad }] }) : undefined);
    await expect(client.checkRuns(repo, head)).rejects.toThrow("Origin");
  }
  await expect(fixture(() => ok({ outcome: "ignored_stale" })).client.postTrainStatus(repo, head, "OK")).rejects.toThrow("Origin");
  const future = fixture(q => q.path === "/rulesets" ? ok(rules({ ruleType: "future" })) : undefined);
  await expect(future.client.merge(repo, 17, head)).rejects.toThrow("Origin");
});

test("a cancelled retry exposing the old pass stays pending until a strictly newer result", async () => {
  const time = Date.now() + 10_000;
  let externalUpdatedAt = at;
  const { client } = fixture(q => {
    if (q.path === checkPath) return ok({ checkRuns: [{ ...run, externalUpdatedAt }] });
    if (q.path.endsWith("/rerequest")) return ok({ ...run, status: "rerequested", rerequestedAt: new Date(time).toISOString() });
  });
  const read = async () => checks(await client.checkRuns(repo, head)).kind;
  expect(await read()).toBe("green");
  await client.rerunJob(repo, id);
  expect(await read()).toBe("pending");
  externalUpdatedAt = new Date(time).toISOString();
  expect(await read()).toBe("pending");
  externalUpdatedAt = new Date(time + 1).toISOString();
  expect(await read()).toBe("green");
  externalUpdatedAt = at;
  expect(await read()).toBe("pending");
});

test("rerequest errors keep stale passes pending, and non-rerequestable runs are unsupported", async () => {
  for (const bad of [denied, unknown]) {
    const { client } = fixture(q => q.path.endsWith("/rerequest") ? bad : undefined);
    await client.checkRuns(repo, head);
    await expect(client.rerunJob(repo, id)).rejects.toThrow("Origin");
    expect(checks(await client.checkRuns(repo, head)).kind).toBe("pending");
  }
  const { client } = fixture(q => q.path === checkPath ? ok({ checkRuns: [{ ...run, isRerequestable: false }] }) : undefined);
  await client.checkRuns(repo, head);
  expect(await client.rerunJob(repo, id)).toEqual(UNSUPPORTED);
});

test("merge pins the head, carries no bypass or trailers and ignores a preview", async () => {
  const { calls, client } = fixture();
  const outcome = await client.merge(repo, 17, head, ["Title", "Trailer"], "squash", { ref: "main", sha: base });
  expect(outcome).toEqual({ kind: "merged", sha: landed });
  expect(calls.filter(q => q.method !== "GET")).toEqual([
    { method: "POST", path: "/pulls/17/merge", body: { expectedHeadSha: head, mergeMethod: "squash" } },
  ]);
  expect(calls.some(q => q.path.includes("mergeability") || q.path.includes("merge_ref"))).toBeFalse();
});

test("parent, moved head, base, disallowed method or app bypass prevents the request", async () => {
  const stacked = fixture(q => q.path === "/pulls/17" ? ok({ ...p, stack: { id: "s", parentPullRequest: { number: "12" } } }) : undefined);
  expect(await stacked.client.merge(repo, 17, head)).toMatchObject({ kind: "refused", message: expect.stringContaining("#12") });
  const ordinary = fixture();
  expect((await ordinary.client.merge(repo, 17, base)).kind).toBe("refused");
  expect((await ordinary.client.merge(repo, 17, head, undefined, "squash", { ref: "main", sha: landed })).kind).toBe("refused");
  expect((await ordinary.client.merge(repo, 17, head, undefined, "rebase")).kind).toBe("refused");
  const bypass = fixture(q => q.path === "/rulesets" ? ok({ rulesets: [{ ...rules(need(required)).rulesets[0], bypassActors: [app] }] }) : undefined);
  await expect(bypass.client.merge(repo, 17, head)).rejects.toThrow("bypass");
  expect([...stacked.calls, ...ordinary.calls, ...bypass.calls].every(q => q.method === "GET")).toBeTrue();
});

test("races, timeouts, idempotent successes and unclear merges get a fresh read, never a second write", async () => {
  for (const reply of [undefined, unknown, { status: 409, body: {} }, { status: 202, body: {} }, ok({ ...result, mergedPullNumbers: [] })]) {
    for (const after of [p, merged, { ...merged, head: { ...p.head, sha: base }, version: { ...version, headSha: base } }]) {
      let posted = false;
      const { calls, client } = fixture(q => {
        if (q.path.endsWith("/merge")) {
          posted = true;
          if (!reply) throw new Error("timeout");
          return reply;
        }
        if (posted && q.path === "/pulls/17") return ok(after);
      });
      expect((await client.merge(repo, 17, head)).kind).toBe(after === merged ? "merged" : "refused");
      expect(calls[calls.findIndex(q => q.method === "POST") + 1]?.path).toBe("/pulls/17");
      expect(calls.filter(q => q.method !== "GET")).toHaveLength(1);
    }
  }
});

test("local answers, unsupported methods and incomplete evidence never issue requests", async () => {
  const { calls, client: c } = fixture();
  for (const value of await Promise.all([
    c.createRepo({ name: "test", private: true }, "acme"), c.updateBranch(repo, 17), c.mergeInto(repo, "main", head, "message"),
    c.revertPull(repo, 17, "undo"), c.scheduledRuns(repo, "main"), c.runJobs(repo, 1), c.workflowRun(repo, 1),
    c.jobLog(repo, 1), c.rerunJob(repo, 1), c.rerunRun(repo, 1), c.cancelRun(repo, 1), c.rerunFailedJobs(repo, 1),
    c.turnOffStrict(repo, "main", { classic: true, rulesets: [], orgRulesets: [] }),
  ])) expect(value).toEqual(UNSUPPORTED);
  for (const f of [() => c.diff(repo, base, head), () => c.patchId(repo, "main", head), () => c.patchIdFrom(repo, base, head),
    () => c.commitPatchId(repo, head), () => c.checkAttempts(repo, head, name)]) await expect(f()).rejects.toThrow("Origin");
  expect(await c.closedBy(repo, 17)).toBeUndefined();
  expect(await c.pullEvents(repo, 17, 0)).toBeUndefined();
  expect(await c.recentPulls(repo)).toEqual({ pulls: [], more: false });
  expect(await c.pushes(repo, "main")).toEqual({ pushes: [], more: false });
  expect(await c.headPush(repo, "main", head)).toBeUndefined();
  expect(await c.shaRuns(repo, head)).toEqual([]);
  expect(await c.shaRunEvents(repo, head)).toEqual([]);
  expect(await c.hasDeployments(repo)).toBeFalse();
  expect(await c.deployments(repo)).toEqual([]);
  expect(await c.login()).toHaveProperty("why");
  expect(await c.signedIn()).toBeUndefined();
  expect(c.limitedUntil(repo)).toBeUndefined();
  expect(c.spread(10)).toBe(10);
  expect(calls).toHaveLength(0);
  expect(await c.squashMessage(repo, await c.pull(repo, 17))).toEqual(["Add telemetry (#17)", p.body]);
});

test("PR pages, details and files return read errors without fabricating data", async () => {
  const { client } = fixture();
  expect((await client.page(repo, false)).value?.pulls[0]?.state).toBe("OPEN");
  expect((await client.detail(repo, 17)).value?.reviews[0]?.state).toBe("CHANGES_REQUESTED");
  expect((await client.files(repo, 17, head, 0)).value?.[0]?.filename).toBe(file.filename);
  expect((await client.files(repo, 17, base, 0)).error).toContain("moved");
  for (const bad of [denied, unknown]) {
    const c = fixture(() => bad).client;
    for (const answer of [await c.page(repo, false), await c.detail(repo, 17), await c.files(repo, 17, head, 0)]) {
      expect(answer.error).toContain("Origin");
      expect(answer.value).toBeUndefined();
    }
  }
});

test("draft edits use booleans and replies use thread ids", async () => {
  const { client, calls } = fixture();
  await client.editPull(repo, 17, [["draft", "true"]]);
  await client.editPull(repo, 17, [["draft", "false"]]);
  await client.replyToReview(repo, 17, "cth_a", "reply");
  expect(calls.map(q => q.body)).toEqual([{ draft: true }, { draft: false }, { threadId: "cth_a", body: "reply" }]);
});

test("a PR stacked during the checks is refused and an unexpected stack result is never credited", async () => {
  let reads = 0;
  const before = fixture(q => {
    if (q.path === "/pulls/17" && ++reads === 2) return ok({ ...p, stack: { id: "s", parentPullRequest: { number: "12" } } });
  });
  expect((await before.client.merge(repo, 17, head)).kind).toBe("refused");
  expect(before.calls.every(q => q.method === "GET")).toBeTrue();
  let posted = false;
  const after = fixture(q => {
    if (q.path.endsWith("/merge")) {
      posted = true;
      return ok({ ...result, mergedPullNumbers: ["12", "17"] });
    }
    if (posted && q.path === "/pulls/17") return ok(merged);
  });
  expect(await after.client.merge(repo, 17, head)).toMatchObject({
    kind: "refused", status: 412, message: expect.stringContaining("#12"),
  });
  expect(after.calls.filter(q => q.method === "POST")).toHaveLength(1);
});

test("a same-head retarget or new parent during the write reports what actually landed", async () => {
  for (const [actual, detail] of [
    [{ ...merged, base: { ...p.base, ref: "release" } }, "release"],
    [{ ...merged, stack: { id: "s", parentPullRequest: { number: "12" } } }, "#12"],
  ] as const) {
    let posted = false;
    const { client, calls } = fixture(q => {
      if (q.path.endsWith("/merge")) {
        posted = true;
        return ok(result);
      }
      if (posted && q.path === "/pulls/17") return ok(actual);
    });
    const answer = await client.merge(repo, 17, head, undefined, "squash", { ref: "main", sha: base });
    expect(answer).toMatchObject({ kind: "refused", status: 412 });
    if (answer.kind === "refused") {
      for (const value of [head, detail, landed]) expect(answer.message).toContain(value);
    }
    expect(calls.filter(q => q.method === "POST")).toHaveLength(1);
  }
});

test("an absent re-requested check cannot be treated as no CI", async () => {
  let missing = false;
  const { client } = fixture(q => missing && q.path === checkPath ? ok({ checkRuns: [] }) : undefined);
  await client.checkRuns(repo, head);
  await client.rerunJob(repo, id);
  missing = true;
  await expect(client.checkRuns(repo, head)).rejects.toThrow("fresh result");
});

test("host transport owns rate limits", () => {
  const c = origin(Object.assign(async () => denied, { limitedUntil: () => 123, spread: (ms: number) => ms * 2 }));
  expect(c.limitedUntil(repo)).toBe(123);
  expect(c.spread(10, repo)).toBe(20);
});

for (const checked of [false, true]) {
  test(`merge uses the live base when the PR version lags, checkedBase ${checked ? "supplied" : "absent"}`, async () => {
    const tip = "a".repeat(40);
    const { client, calls } = fixture(q => {
      if (q.path === "/git/ref/heads/main") return ok({ ...branch, object: { type: "commit", sha: tip } });
      if (q.path === "/git/commits/" + landed) return ok({ sha: landed, parents: [{ sha: tip }], tree: commit.commit.tree });
    });
    const answer = await client.merge(repo, 17, head, undefined, "squash", checked ? { ref: "main", sha: tip } : undefined);
    expect(answer).toEqual({ kind: "merged", sha: landed });
    expect(calls.filter(q => q.method === "POST")).toHaveLength(1);
  });
}

test("a base-specific pass cannot follow a base advance between validation and merge", async () => {
  const tip = "a".repeat(40);
  let reads = 0;
  const { client, calls } = fixture(q => {
    if (q.path === checkPath) return ok({ checkRuns: [{ ...run, baseSha: base }] });
    if (q.path === suitePath) return ok({ checkSuites: [{ ...suite, baseSha: base }] });
    if (q.path === "/git/ref/heads/main") return ok(++reads === 1 ? branch : { ...branch, object: { type: "commit", sha: tip } });
    if (q.path === "/git/commits/" + landed) return ok({ sha: landed, parents: [{ sha: tip }], tree: commit.commit.tree });
  });
  expect(await client.merge(repo, 17, head)).toMatchObject({ kind: "refused", message: "Base branch moved" });
  expect(calls.some(q => q.method === "POST")).toBeFalse();
});

test("the last pull read honors a newly added hold and refuses a retarget or moved head", async () => {
  for (const change of [{ labels: [label] }, { base: { ...p.base, ref: "other" } },
    { head: { ...p.head, sha: landed }, version: { ...version, headSha: landed } }]) {
    let reads = 0;
    const { client, calls } = fixture(q => q.path === "/pulls/17" && ++reads === 2 ? ok({ ...p, ...change }) : undefined);
    expect((await client.merge(repo, 17, head)).kind).toBe("refused");
    expect(calls.every(q => q.method === "GET")).toBeTrue();
  }
});

test("repository-wide push rules govern all branches, including bypasses and linear history", async () => {
  const all = { name: "all", kind: "push_repository", enforcement: "active", includedRefNames: [] };
  const { client, calls } = fixture(q => q.path === "/rulesets" ? ok({ rulesets: [
    { ...all, rules: [{ ruleType: "block_merges" }], bypassActors: [{ ...app, bypassMode: "always" }] },
  ] }) : undefined);
  await expect(client.merge(repo, 17, head)).rejects.toThrow("bypass");
  expect(calls.every(q => q.method === "GET")).toBeTrue();
  const linear = fixture(q => {
    if (q.path === "/rulesets") return ok({ rulesets: [{ ...all, rules: [{ ruleType: "required_linear_history" }] }] });
    if (q.path === "") return ok({ ...meta, allowSquashMerge: false });
  });
  await expect(linear.client.ciConfig(repo, "main")).rejects.toThrow("no common merge method");
});

test("empty requiredChecks contributes nothing and leaves other checks in force", async () => {
  const empty = { ruleType: "require_status_checks", parameters: { requiredChecks: [] } };
  const { client } = fixture(q => q.path === "/rulesets" ? ok(rules(empty)) : undefined);
  expect((await client.ciConfig(repo, "main")).requiredChecks).toEqual([]);
  expect(await client.inspectRepo(repo, undefined)).toMatchObject({ ci: { requiredChecks: [] } });
  expect((await client.merge(repo, 17, head)).kind).toBe("merged");
  const mixed = fixture(q => q.path === "/rulesets" ? ok(rules(empty, need(required))) : undefined);
  expect((await mixed.client.ciConfig(repo, "main")).requiredChecks).toEqual([name]);
  const invalid = fixture(q => q.path === "/rulesets" ? ok(rules({ ...empty, parameters: {} })) : undefined);
  await expect(invalid.client.ciConfig(repo, "main")).rejects.toThrow("Origin");
});

test("deleted authors on a PR, review and comment cannot hide a live change request", async () => {
  const { client } = fixture(q => {
    if (q.path === "/pulls/17") return ok({ ...p, author: undefined });
    if (q.path.endsWith("/reviews")) return ok({ reviews: [review, { ...review, id: "rev_deleted", author: undefined, verdict: "approve" }] });
    if (q.path.endsWith("/comments")) return ok({ comments: [{ ...comment, author: undefined }] });
  });
  expect((await client.people(repo, [17])).get(17)?.[0]?.keys).toEqual(["review:rev_a"]);
  expect(await client.reviewDecision(repo, 17)).toBe("CHANGES_REQUESTED");
  expect((await client.detail(repo, 17)).value?.pull.author).toBeUndefined();
});

test("large assets cannot hide a source restore from compare or history", async () => {
  const { client, calls } = fixture(q => {
    if (q.path.startsWith("/contents?")) return { status: 400, body: { message: "File larger than 1 MiB" } };
    if (q.path.startsWith(compare + "/files")) return ok({ files: [{ ...file, filename: "large.bin" }, file] });
    if (q.path === "/git/trees/" + head) return ok({ sha: base, truncated: false, tree: [
      { path: "large.bin", type: "blob", sha: base, size: 2 ** 21 }, { path: "src", type: "tree", sha: landed },
    ] });
  });
  expect((await client.compare(repo, "main", head)).files.map(f => f.blob)).toEqual([base, head]);
  expect((await client.history(repo, head, ["large.bin", file.filename])).map(v => v[0]?.blob)).toEqual([base, head]);
  expect(calls.some(q => q.path.startsWith("/contents?"))).toBeFalse();
});

test("recreating the reader keeps a cancelled retry pending until a newer provider result", async () => {
  const times = requestTimes();
  const floor = Date.now() + 10_000;
  const first = fixture(q => q.path.endsWith("/rerequest")
    ? ok({ ...run, status: "rerequested", rerequestedAt: new Date(floor).toISOString() }) : undefined, times);
  await first.client.checkRuns(repo, head);
  await first.client.rerunJob(repo, id);
  expect(checks(await fixture(undefined, times).client.checkRuns(repo, head)).kind).toBe("pending");
  const fresh = fixture(q => q.path === checkPath ? ok({ checkRuns: [{ ...run, externalUpdatedAt: new Date(floor + 1).toISOString() }] }) : undefined, times);
  expect(checks(await fresh.client.checkRuns(repo, head)).kind).toBe("green");
});

test("reruns need durable storage and a failed write cannot lose its request time", async () => {
  const absent = fixture(undefined, null);
  await absent.client.checkRuns(repo, head);
  expect(await absent.client.rerunJob(repo, id)).toEqual(UNSUPPORTED);
  expect(absent.calls.every(q => q.method === "GET")).toBeTrue();
  const times = requestTimes();
  const first = fixture(q => { if (q.path.endsWith("/rerequest")) throw new Error("timeout"); }, times);
  await first.client.checkRuns(repo, head);
  await expect(first.client.rerunJob(repo, id)).rejects.toThrow("timeout");
  expect(checks(await fixture(undefined, times).client.checkRuns(repo, head)).kind).toBe("pending");
});

test("a suite's passing rollup advances when a later member finishes again", async () => {
  const { client } = fixture(q => {
    if (q.path === "/rulesets") return ok(rules(need({ ...required, runKey: undefined })));
    if (q.path === checkPath) return ok({ checkRuns: [run, { ...run, id: "cr_two", key: "lint", externalUpdatedAt: new Date(id + 10).toISOString() }] });
  });
  const runs = await client.checkRuns(repo, head, "main");
  expect(runs.find(r => r.name === "app/app_ci/ci")?.id).toBe(id + 10);
});

test("an unexpected first parent stops the line but a raw HTTP 412 does not signal a landing", async () => {
  const moved = fixture(q => q.path === "/git/commits/" + landed ? ok({
    sha: landed, parents: [{ sha: head }], tree: commit.commit.tree,
  }) : undefined);
  expect(await moved.client.merge(repo, 17, head)).toMatchObject({ kind: "refused", status: 412 });
  const precondition = fixture(q => {
    if (q.path.endsWith("/merge")) return { status: 412, body: {} };
    if (q.path === "/pulls/17") return ok(p);
  });
  expect(await precondition.client.merge(repo, 17, head)).toMatchObject({ kind: "refused", status: 409 });
});

test("a failed readback cannot erase a confirmed stack landing", async () => {
  let posted = false;
  const { client } = fixture(q => {
    if (q.path.endsWith("/merge")) {
      posted = true;
      return ok({ ...result, mergedPullNumbers: ["12", "17"] });
    }
    if (posted && q.path === "/pulls/17") return denied;
  });
  const answer = await client.merge(repo, 17, head);
  expect(answer).toMatchObject({ kind: "refused", status: 412, message: expect.stringContaining("Origin unexpected landing:") });
});

test("a PR's head is in its own repo, on its own and in a list, and one that names another repo is a fork's", async () => {
  const { client } = fixture();
  expect((await client.pull(repo, 17)).head.repo).toEqual({ full_name: repo });
  expect((await client.pullsFor(repo, p.head.ref, "all"))[0]?.head.repo).toEqual({ full_name: repo });
  const fork = fixture(q => q.path === "/pulls/17" ? ok({ ...p, head: { ...p.head, repository: { fullName: "mallory/rocket" } } }) : undefined);
  expect((await fork.client.pull(repo, 17)).head.repo).toBeNull();
});

test("the train takes a PR as Origin's own client reads it, and refuses a fork's", async () => {
  for (const [from, why] of [[{}, undefined], [{ repository: { fullName: "mallory/rocket" } }, "Its branch lives in another repository"]] as const) {
    const k = new HostKit("origin");
    try {
      k.pr(1, "add-telemetry", { "a.md": "a\n" });
      k.host.githubRepos = () => [[repo, PROJECT]];
      const { client } = fixture(q => q.path === "/pulls/17" ? ok({ ...p, head: { ...p.head, ...from } }) : undefined);
      k.train.connect("origin", client);
      let refused: string | undefined;
      await k.train.enqueue(PROJECT, { taskId: "T1", prUrl: prUrl(repo, 17) }).catch((e: Error) => (refused = e.message));
      if (why) expect(refused).toContain(why);
      else expect([refused, k.train.records.openFor(repo, 17)?.headSha]).toEqual([undefined, head]);
    } finally {
      k.done();
    }
  }
});

test("a merge the train couldn't confirm counts only with no parent and on the checked commit of its base", async () => {
  const stacked = { ...merged, stack: { id: "s", parentPullRequest: { number: "12" } } };
  for (const [after, parent, want] of [
    [merged, base, { kind: "merged", sha: landed }],
    [stacked, base, { kind: "refused", status: 412, message: expect.stringContaining("#12") }],
    [merged, head, { kind: "refused", status: 412 }],
  ] as const) {
    let posted = false, reads = 0;
    const { client, calls } = fixture(q => {
      if (q.path.endsWith("/merge")) { posted = true; return { status: 504, body: {} }; }
      if (posted && q.path === "/pulls/17") return ++reads === 1 ? { status: 503, body: {} } : ok(after);
      if (q.path === "/git/commits/" + landed) return ok({ sha: landed, parents: [{ sha: parent }], tree: commit.commit.tree });
    });
    const out = await connected({} as Train, client).merge(repo, 17, head, undefined, "squash", { ref: "main", sha: base });
    expect(out).toMatchObject(want);
    expect(calls.filter(q => q.path.endsWith("/merge"))).toHaveLength(1);
  }
  const unread = fixture(q => q.path.endsWith("/merge") ? { status: 504, body: {} } : q.path === "/pulls/17" ? ok(p) : undefined);
  expect(await unread.client.merge(repo, 17, head)).toMatchObject({ kind: "refused", unclear: true });
  expect(await unread.client.landed!(repo, 17, head, { ref: "main", sha: base })).toBeUndefined();
});
