import { expect, test } from "bun:test";
import { gitcafe } from "../../src/hosts/gitcafe.ts";
import type { HostCall } from "../../src/hosts/call.ts";
import { connected } from "../../src/hub/train/connect.ts";
import { UNSUPPORTED } from "../../src/hub/train/host_api.ts";
import type { Train } from "../../src/hub/train/service.ts";
import { checks, requiredChecks } from "../../src/hub/train/rules.ts";

// Trimmed Git.cafe API 0.0.0 answers, /api/openapi/json, 2026-12-23.
// Keep the wire names, nulls, opaque IDs and envelopes (including next).
const repo = "git.cafe/acme/web",
  R = "/api/repos/acme/web",
  P = R + "/pulls/7";
const ref = { remote: repo, path: "acme/web" };
const base = "a".repeat(40),
  head = "b".repeat(40),
  result = "c".repeat(40);
const checked = { ref: "main", sha: base };
const at = "2026-12-23T09:00:00Z",
  time = Date.parse(at);
const installation = { appId: "int_fleetd", id: "install_1", actorId: "bot_1" };
const info = {
  owner: "acme",
  name: "web",
  visibility: "private",
  description: null,
  id: "repo_1",
  version: 3,
  defaultBranch: "main",
  parent: null,
};
const author = { kind: "local", actorId: "person", handle: "leo" };
const pull = {
  id: "pr_1",
  repoId: info.id,
  number: 7,
  title: "Title",
  author,
  draft: false,
  state: "open",
  sourceBranch: "topic",
  targetBranch: "main",
  sourceRepo: null,
  isCrossFork: false,
  description: "Body",
  headOid: head,
  observedBaseOid: base,
  mergeRoute: "native",
  version: 5,
  mergeResultOid: null,
  mergedAt: null,
  closedAt: null,
  createdAt: at,
  updatedAt: at,
  additions: 1,
  deletions: 0,
  changedFiles: 1,
};
const landed = { ...pull, state: "merged", mergedAt: at, mergeResultOid: result, mergeSourceOid: head, mergeTargetOidBefore: base };
const label = { id: "l", name: "keep", color: "#008800" };
const listItem = {
  number: 7,
  title: "Title",
  author,
  draft: false,
  state: "open",
  sourceBranch: "topic",
  targetBranch: "main",
  headOid: head,
  mergedAt: null,
  createdAt: at,
  updatedAt: at,
  labels: [label],
};
const comment = {
  id: "012",
  threadId: "thread",
  body: "why",
  version: 1,
  path: "a.ts",
  line: 1,
  author,
  createdAt: at,
  hiddenAt: null,
  deletedAt: null,
  resolvedAt: null,
  authorActorId: "person",
};
const review = {
  id: "rev_1",
  author,
  authorActorId: "person",
  body: "stop",
  verdict: "request_changes",
  createdAt: at,
  dismissedAt: null,
  commitOid: head,
};
const rule = { rulesetId: "rule", rulesetName: "protect", scope: "repo", enforcement: "active", bypassed: false };
const policy = { branch: "main", context: "pull_request", config: 3, bypassed: false, rules: [] };
const rules = R + "/rulesets/evaluate?branch=main";
const required = (title: string, appId?: string) => ({
  ...policy,
  rules: [{ ...rule, ruleType: "require_status_checks", parameters: { checks: [{ context: title, ...(appId && { appId }) }], strict: true } }],
});
const approval = {
  ...policy,
  rules: [
    {
      ...rule,
      ruleType: "require_pull_request",
      parameters: { min_approvals: 1, dismiss_stale_reviews: true, require_code_owner_review: false },
    },
  ],
};
const run = {
  id: "actwfrun_first",
  workflowPath: ".github/workflows/test.yml",
  workflowName: "Tests",
  ref: "refs/heads/topic",
  headOid: head,
  runNumber: 5,
  attempt: 1,
  event: "pull_request",
  status: "completed",
  conclusion: "success",
  createdAt: at,
};
const runs = R + "/actions/runs",
  runPath = runs + "/" + run.id;
const checkPath = R + "/commits/" + head + "/checks";
const green = {
  id: "check_1",
  provider: "external",
  name: "build",
  status: "completed",
  conclusion: "success",
  runId: null,
  detailsUrl: null,
  summary: null,
  publication: null,
  version: 1,
};
const evidence = {
  id: green.id,
  name: green.name,
  status: "completed",
  conclusion: "success",
  headOid: head,
  reporterId: "bot_2",
  installationId: "install_2",
  reportedAt: at,
};
const attestation = R + "/check-runs/check_1";
const completed = { id: "op_1", state: "completed", resultOid: result };
const object = { oid: head, tree: result, parents: [base], parentCount: 1, time: time / 1000, summary: "Title", author: { name: "leo" } };
const parent = { ...object, oid: base, parents: [], parentCount: 0 };
const file = { path: "a.ts", status: "added", additions: 1, deletions: 0 };
const hunks = [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, lines: [{ origin: "+", content: "hello" }] }];
const changes = { id: pull.id, version: 5, headOid: head, baseOid: base, comparisonBaseOid: base };
const page = (...items: unknown[]) => ({ items, next: null });
const combined = (...items: unknown[]) => ({
  commitOid: head,
  ...page(...items),
  unstarted: [],
  summary: {
    state: items.length ? "success" : "none",
    total: items.length,
    pending: 0,
    failing: 0,
    successful: items.length,
    skipped: 0,
  },
});
const allowed = page({ id: "install_2", appId: "int_tests", pausedAt: null, suspendedAt: null, uninstalledAt: null });
const list = R + "/pulls/?states=%5B%22open%22%5D&sort=newest",
  byBranch = list + "&sourceBranches=%5B%22topic%22%5D";
const access = "/api/auth/principal";
const commit = R + "/commit?oid=" + head,
  branch = R + "/commit?ref=refs%2Fheads%2Fmain";
const tree = R + "/tree?oid=" + head + "&path=.github%2Fworkflows";
const commits = R + "/commits?oid=" + head + "&limit=200";
const refs = R + "/refs?kind=branches&search=main";
const comparison = R + `/compare?base=HEAD&head=HEAD&baseOid=${base}&headOid=${head}`;
const blob = R + "/blob?oid=" + head + "&path=a.ts";
const merge = P + "/merge";

type Reply = [string, unknown, number?];
type Client = ReturnType<typeof gitcafe>;
function fake(...answers: Reply[]) {
  const calls: Parameters<HostCall>[] = [];
  const call: HostCall = async (method, path, body) => {
    calls.push([method, path, body]);
    const [expected, value, status = 200] = answers.shift() ?? [];
    expect(method === "GET" ? path : method + " " + path).toBe(expected!);
    if (value instanceof Error) throw value;
    return { status, body: value };
  };
  return { client: gitcafe(Object.assign(call, { installation })), calls, done: () => expect(answers).toHaveLength(0) };
}

const d: Reply = [P, pull],
  labels: Reply = [P + "/labels", page(label)],
  open: Reply = [byBranch, page(listItem)];
const prFiles: Reply[] = [
  d,
  [P + "/changes?expectedVersion=5", { ...changes, ...page(file) }],
  ["POST " + P + "/diff-files", { ...changes, items: [{ ...file, hunks }] }],
];
const repoInfo: Reply = [R + "/", info],
  ruleRead: Reply = [rules, policy],
  all: Reply = [checkPath, combined(green)];
const proof: Reply = [attestation, evidence],
  status: Reply = [P + "/status", { id: pull.id, version: 5, headOid: head, baseOid: base, merge: { reasons: [] } }];
const actions: Reply = [runs + "?commit=" + head, page(run)],
  runList: Reply = [runs, page(run)];
const workflow: Reply = [runPath, { run, jobs: [{ id: "job_44", name: "test", status: "completed", conclusion: "success" }] }];
const comments: Reply = [P + "/comments/", page(comment)],
  reviews: Reply = [P + "/reviews", page(review)];
const post: Reply = ["POST " + P + "/comments/", comment, 201],
  marked: Reply = ["POST " + P + "/comments/", { ...comment, body: "why\n\n<!-- fleetd:train -->" }, 201],
  principal: Reply = [access, { handle: "leo" }];
const c: Reply = [commit, object],
  b: Reply = [branch, object],
  history: Reply = [commits, page(object, parent)];
const compare: Reply = [comparison, { base, head, ...page(file) }],
  contents: Reply = [blob, { path: "a.ts", commit: head, oid: result, binary: false, content: "hello" }];
const ancestry: Reply[] = [[R + "/commit?oid=" + base, parent], history];
const main: Reply = [refs, page({ name: "main", oid: head })];
const config: Reply[] = [ruleRead, b, c, [tree, { oid: head, ...page() }]];
const merged: Reply[] = [
  [R + "/pulls/?states=%5B%22merged%22%5D&sort=newest", page({ ...listItem, state: "merged", mergedAt: at })],
  [P, landed],
];
const submit = (h: Client) => h.merge(repo, 7, head, undefined, "squash", checked);
const gitOnly = Symbol("git only");
const files = [expect.objectContaining({ filename: "a.ts", patch: expect.stringContaining("+hello") })];
const read = expect.objectContaining;
const first = (fields: Record<string, unknown>) => [read(fields)];
const u = UNSUPPORTED;

// Exhaustive over the shared interface. Exercise forbidden and unrecognized replies
// in the same path as each success. Pure and unsupported methods must make no calls.
type Case = [(host: Client) => unknown, unknown, ...Reply[]];
const cases: Record<keyof Client, Case> = {
  pull: [(h) => h.pull(repo, 7), read({ number: 7, merged: false, base: checked, labels: [read({ name: "keep" })] }), d, labels],
  openPull: [
    (h) => h.openPull(repo, "topic", "main", "Title", "Body", false),
    7,
    [byBranch, page()],
    repoInfo,
    ["POST " + R + "/pulls/", pull, 201],
  ],
  openPullFor: [(h) => h.openPullFor(repo, "topic"), 7, open, d],
  pullsFor: [(h) => h.pullsFor(repo, "topic", "open"), first({ number: 7 }), open, d, labels],
  openPulls: [(h) => h.openPulls(repo), first({ number: 7, labels: ["keep"] }), [list, page(listItem)], d, labels],
  editPull: [(h) => h.editPull(repo, 7, [["body", "new"]]), undefined, d, ["PATCH " + P, { ...pull, description: "new" }]],
  close: [(h) => h.close(repo, 7, "why"), undefined, marked, d, ["POST " + P + "/close", { ...pull, state: "closed" }]],
  reopen: [(h) => h.reopen(repo, 7, "why"), undefined, [P, { ...pull, state: "closed" }], ["POST " + P + "/reopen", pull], comments, marked],
  closedBy: [(h) => h.closedBy(repo, 7), undefined],
  commentOnce: [
    (h) => h.commentOnce(repo, 7, "why"),
    undefined,
    comments,
    ["POST " + P + "/comments/", { ...comment, body: "why\n\n<!-- fleetd:train -->" }, 201],
  ],
  createLabel: [(h) => h.createLabel(repo, "keep", "008800", ""), undefined, [R + "/labels", page()], ["POST " + R + "/labels", label, 201]],
  addLabel: [
    (h) => h.addLabel(repo, 7, "keep"),
    undefined,
    d,
    [P + "/labels", page()],
    [R + "/labels", page(label)],
    ["PUT " + P + "/labels", { version: 6, items: [label] }],
  ],
  removeLabel: [(h) => h.removeLabel(repo, 7, "keep"), undefined, d, labels, ["PUT " + P + "/labels", { version: 6, items: [] }]],
  labelledPulls: [(h) => h.labelledPulls(repo, "keep"), [7], [R + "/pulls/?state=open", page({ ...listItem, number: 8, labels: [] }, listItem)]],
  labelActor: [(h) => h.labelActor?.(repo, 7, "keep"), undefined],
  pullComments: [(h) => h.pullComments?.(repo, 7, 0), [{ atMs: time, body: "why" }], comments],
  pullEvents: [(h) => h.pullEvents(repo, 7, 0), undefined],
  recentPulls: [(h) => h.recentPulls(repo), { pulls: [], more: false }],
  addedFiles: [(h) => h.addedFiles(repo, 7), ["a.ts"], ...prFiles],
  pullFiles: [(h) => h.pullFiles(repo, 7), first({ path: "a.ts", status: "added" }), ...prFiles],
  reviewDecision: [(h) => h.reviewDecision(repo, 7), "REVIEW_REQUIRED", d, status, [rules, approval]],
  people: [
    (h) => h.people(repo, [7]),
    new Map([[7, [read({ kind: "changes", by: "leo" }), read({ kind: "thread", line: 1, replyTo: "012" })]]]),
    reviews,
    comments,
  ],
  replyToReview: [(h) => h.replyToReview(repo, 7, "012", "why"), undefined, ["POST " + P + "/comments/012/replies", comment, 201]],
  postReviewComment: [(h) => h.postReviewComment(repo, 7, "why"), "gc-012", post],
  editReviewComment: [
    (h) => h.editReviewComment(repo, "gc-012", "why", 7),
    true,
    [P + "/comments/012/detail", comment],
    ["PATCH " + P + "/comments/012", comment],
  ],
  checkRuns: [(h) => h.checkRuns(repo, head, "main"), first({ name: "build", conclusion: "success" }), ruleRead, all, proof],
  allCheckRuns: [(h) => h.allCheckRuns(repo, head), first({ name: "build" }), all, proof],
  checkSuites: [(h) => h.checkSuites?.(repo, head), undefined],
  checkAttempts: [(h) => h.checkAttempts(repo, head, "build"), first({ name: "build" }), all, proof],
  statuses: [(h) => h.statuses(repo, head), []],
  shaRuns: [(h) => h.shaRuns(repo, head), first({ id: time, event: "pull_request" }), actions],
  shaRunEvents: [(h) => h.shaRunEvents(repo, head), [[time, "pull_request"]], actions],
  scheduledRuns: [(h) => h.scheduledRuns(repo, "main"), u],
  workflowRun: [(h) => h.workflowRun(repo, time), read({ id: time, head_sha: head }), runList, workflow],
  runJobs: [(h) => h.runJobs(repo, time), [{ id: "job_44", name: "test", conclusion: "success" }], runList, workflow],
  hitTimeLimit: [(h) => h.hitTimeLimit?.(repo, 44), undefined],
  jobLog: [
    (h) => h.jobLog(repo, "job_44"),
    "ab",
    [
      R + "/actions/jobs/job_44/logs?after=0",
      { chunks: [{ sequence: 1, text: "a" }], truncation: null, earlier: false, more: true, resumeFrom: 1 },
    ],
    [
      R + "/actions/jobs/job_44/logs?after=1",
      { chunks: [{ sequence: 2, text: "b" }], truncation: null, earlier: false, more: false, resumeFrom: null },
    ],
  ],
  rerunJob: [(h) => h.rerunJob(repo, 4), u],
  rerunFailedJobs: [(h) => h.rerunFailedJobs(repo, time), u],
  rerunRun: [
    (h) => h.rerunRun(repo, time),
    undefined,
    runList,
    ["POST " + runPath + "/rerun", { run: { ...run, id: "actwfrun_again", rerunOf: run.id, createdAt: "2026-12-23T09:05:00Z" }, jobs: [] }],
  ],
  cancelRun: [(h) => h.cancelRun(repo, time), u],
  postTrainStatus: [
    (h) => h.postTrainStatus(repo, head, "ready"),
    undefined,
    [
      "PUT " + R + "/commits/" + head + "/check-runs/fleetd-train",
      { outcome: "created", checkRun: { ...evidence, name: "fleetd/train", key: "fleetd-train", installationId: installation.id } },
      201,
    ],
  ],
  ciConfig: [(h) => h.ciConfig(repo, "main"), read({ workflows: [], requiredComplete: true }), ...config],
  turnOffStrict: [(h) => h.turnOffStrict(repo, "main", { classic: true, rulesets: [], orgRulesets: [] }), u],
  branchSha: [(h) => h.branchSha(repo, "main"), head, main],
  branchTip: [(h) => h.branchTip(repo, "main"), head, main],
  matchingBranches: [(h) => h.matchingBranches(repo, "main"), ["main"], main],
  defaultBranch: [(h) => h.defaultBranch(repo), "main", repoInfo],
  baseState: [
    (h) => h.baseState(repo, "main"),
    read({ head: read({ sha: head }), checks: first({ name: "build" }) }),
    main,
    c,
    ruleRead,
    all,
    proof,
  ],
  commit: [(h) => h.commit(repo, head), { tree: result, parents: [base] }, c],
  contains: [(h) => h.contains(repo, base, head), true, history],
  recentCommits: [(h) => h.recentCommits(repo, "main", 1), [head], b, history],
  commitsSince: [(h) => h.commitsSince(repo, base, head), { commits: [[head.slice(0, 12), "Title"]], total: 1 }, ...ancestry],
  range: [(h) => h.range(repo, base, head), { base, commits: [head] }, ...ancestry],
  diff: [(h) => h.diff(repo, base, head), gitOnly],
  patchId: [(h) => h.patchId(repo, "main", head), gitOnly],
  patchIdFrom: [(h) => h.patchIdFrom(repo, base, head), gitOnly],
  commitPatchId: [(h) => h.commitPatchId(repo, head), gitOnly],
  compare: [(h) => h.compare(repo, "main", head), read({ base, files: first({ blob: result }) }), [branch, parent], history, compare, contents],
  commitFiles: [(h) => h.commitFiles(repo, head), first({ path: "a.ts", blob: result }), c, compare, contents],
  history: [
    (h) => h.history(repo, head, ["a.ts"]),
    [first({ commit: head, blob: result })],
    history,
    compare,
    contents,
    [R + "/blob?oid=" + base + "&path=a.ts", {}, 404],
  ],
  pushes: [(h) => h.pushes(repo, "main"), { pushes: [], more: false }],
  headPush: [(h) => h.headPush(repo, "main", head), undefined],
  pushedFiles: [(h) => h.pushedFiles(repo, "main", head, base), ["a.ts"], compare],
  file: [(h) => h.file(repo, "a.ts", "main"), "hello", b, contents],
  reviewFile: [(h) => h.reviewFile(repo, "a.ts", head), "hello", c, contents],
  fileNames: [
    (h) => h.fileNames(repo, ".github/workflows", "main"),
    ["test.yml"],
    b,
    [tree, { oid: head, ...page({ name: "test.yml", kind: "blob" }) }],
  ],
  workflowFiles: [
    (h) => h.workflowFiles(repo, "main"),
    [[".github/workflows/test.yml", "name: Tests"]],
    b,
    c,
    [tree, { oid: head, ...page({ name: "test.yml", kind: "blob" }) }],
    c,
    [
      R + "/blob?oid=" + head + "&path=.github%2Fworkflows%2Ftest.yml",
      { path: ".github/workflows/test.yml", commit: head, oid: result, binary: false, content: "name: Tests" },
    ],
  ],
  merge: [submit, { kind: "merged", sha: result }, d, ruleRead, ["POST " + merge, completed]],
  landed: [(h) => h.landed!(repo, 7, head, checked), { kind: "merged", sha: result }, [P, landed]],
  squashMessage: [
    (h) =>
      h.squashMessage(repo, {
        number: 7,
        title: "Title",
        body: "Body",
        head: { ref: "topic", sha: head },
        base: checked,
        draft: false,
        state: "open",
        merged: false,
        labels: [],
      }),
    ["Title", "Body"],
  ],
  updateBranch: [(h) => h.updateBranch(repo, 7), u],
  createBranch: [(h) => h.createBranch(repo, "tmp", head), u],
  mergeInto: [(h) => h.mergeInto(repo, "tmp", head, "merge"), u],
  deleteBranch: [
    (h) => h.deleteBranch(repo, "tmp"),
    undefined,
    [R + "/refs?kind=branches&search=tmp", page({ name: "tmp", oid: head })],
    repoInfo,
    [
      "POST " + R + "/refs/deletions/",
      { id: "gpush_" + "1".repeat(64), state: "succeeded", deletion: { ref: "refs/heads/tmp", expectedOid: head } },
      202,
    ],
  ],
  revertPull: [(h) => h.revertPull(repo, 7, "why"), u],
  mergedPulls: [(h) => h.mergedPulls(repo, 0), first({ number: 7, mergeSha: result }), ...merged],
  mergedPullsOf: [(h) => h.mergedPullsOf(repo, result), first({ number: 7, head: "topic" }), ...merged],
  login: [(h) => h.login(), { login: "leo" }, principal],
  repoExists: [(h) => h.repoExists(repo), true, repoInfo],
  repoList: [
    (h) => h.repoList(),
    read({ owners: ["acme"], repos: first({ nameWithOwner: repo }) }),
    ["/api/repos?affiliation=member", page({ owner: "acme", name: "web", visibility: "private", description: null })],
  ],
  createRepo: [(h) => h.createRepo({ name: "web", private: true }, "acme"), u],
  inspectRepo: [
    (h) => h.inspectRepo(repo, undefined),
    read({ repo, defaultBranch: "main" }),
    repoInfo,
    [R + "/github/mode", { mirror: null }],
    ...config,
  ],
  hasDeployments: [(h) => h.hasDeployments(repo), false],
  deployments: [(h) => h.deployments(repo), []],
  limitedUntil: [(h) => h.limitedUntil(repo), undefined],
  spread: [(h) => h.spread(500, repo), 500],
  page: [
    (h) => h.page(repo, false),
    { value: { pulls: first({ number: 7, state: "OPEN" }), next: undefined } },
    [list + "&limit=50", page(listItem)],
    ruleRead,
    all,
    proof,
  ],
  detail: [
    (h) => h.detail(repo, 7),
    { value: read({ body: "Body", reviews: first({ state: "CHANGES_REQUESTED" }) }) },
    d,
    ruleRead,
    all,
    proof,
    reviews,
  ],
  files: [(h) => h.files(repo, 7, head, 0), { value: files }, ...prFiles],
  signedIn: [(h) => h.signedIn(), "leo", principal],
  repoInfo: [(h) => h.repoInfo(ref), read({ defaultBranch: "main" }), repoInfo],
  mergedSince: [(h) => h.mergedSince(ref, 0), { pulls: first({ mergeSha: result, author: "human" }) }, repoInfo, ...merged],
  defaultCommits: [(h) => h.defaultCommits(ref, "main", 0, base), first({ sha: head, firstParent: base }), b, history],
  prsOfCommit: [(h) => h.prsOfCommit(ref, result), [7], ...merged],
  acts: [
    (h) => h.acts().actsSince(repo, 0),
    [read({ kind: "review", id: "rev_1" }), read({ kind: "comment", id: "012" })],
    [R + "/pulls/?states=%5B%22open%22%2C%22closed%22%2C%22merged%22%5D&sort=newest", page(listItem)],
    d,
    reviews,
    comments,
  ],
};

for (const [method, [ask, expected, ...replies]] of Object.entries(cases)) {
  test("GitCafe " + method, async () => {
    const { client, done, calls } = fake(...replies);
    if (expected === gitOnly) await expect(Promise.resolve(ask(client))).rejects.toThrow("checkout");
    else expect(await ask(client)).toEqual(expected);
    done();
    expect(calls.length).toBe(replies.length);
  });
  const firstCall = replies[0];
  if (!firstCall) continue;
  for (const [why, status] of [
    ["forbidden", 403],
    ["unknown shape", 200],
  ] as const) {
    test(method + " rejects " + why, async () => {
      const { client, done, calls } = fake([firstCall[0], { unexpected: true }, status]);
      const answer = Promise.resolve().then(() => ask(client));
      if (["page", "detail", "files"].includes(method)) expect(await answer).toEqual({ error: expect.any(String) });
      else if (method === "repoList") expect(await answer).toEqual({ owners: [], repos: [], problem: expect.any(String) });
      else if (method === "inspectRepo" && status === 403) expect(await answer).toEqual({ kind: "no_access" });
      else await expect(answer).rejects.toThrow("GitCafe");
      done();
      expect(calls).toHaveLength(1);
    });
  }
}

test("queued merge submits one versioned request, then follows that operation", async () => {
  const { client, calls, done } = fake(d, ruleRead, ["POST " + merge, { id: "op_1", state: "accepted" }, 202], [merge + "/op_1", completed]);
  expect(await submit(client)).toEqual({ kind: "merged", sha: result });
  expect(calls[2]?.[2]).toEqual({
    requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    strategy: "squash",
    headOid: head,
    baseOid: base,
    expectedVersion: 5,
  });
  done();
});

for (const [why, answer] of Object.entries({
  timeout: new Error("timeout"),
  conflict: { message: "moved" },
  unclear: { merged: true, sha: result },
  malformed: { ...completed, resultOid: "" },
  failed: { id: "op_1", state: "failed", reason: "merge-precondition-changed" },
})) {
  test("merge reads back after " + why + " without a second write", async () => {
    const { client, calls, done } = fake(d, ruleRead, ["POST " + merge, answer, why === "conflict" ? 409 : 200], d);
    expect(await submit(client)).toMatchObject({ kind: "refused" });
    expect(calls.filter(([m]) => m !== "GET")).toHaveLength(1);
    done();
  });
}

test("a timeout resolves only to the exact source, former target, branch and resulting commit", async () => {
  for (const change of [{}, { mergeSourceOid: result }, { mergeTargetOidBefore: head }, { targetBranch: "other" }, { id: "foreign" }]) {
    const { client, done } = fake(d, ruleRead, ["POST " + merge, new Error("timeout")], [P, { ...landed, ...change }]);
    expect((await submit(client)).kind).toBe(Object.keys(change).length ? "refused" : "merged");
    done();
  }
});

test("a merge read back later counts only at the exact source and former target; a lost answer says it may yet land", async () => {
  for (const change of [{ mergeSourceOid: result }, { mergeTargetOidBefore: head }, { targetBranch: "other" }, { mergeRoute: "provider" }]) {
    const { client, done } = fake([P, { ...landed, ...change }]);
    expect(await client.landed!(repo, 7, head, checked)).toMatchObject({ kind: "refused", status: 412 });
    done();
  }
  expect(await fake(d).client.landed!(repo, 7, head, checked)).toBeUndefined();
  const lost = fake(d, ruleRead, ["POST " + merge, new Error("timeout")], d);
  expect(await submit(lost.client)).toMatchObject({ kind: "refused", unclear: true });
  const told = fake(d, ruleRead, ["POST " + merge, { message: "moved" }, 409], d);
  expect(await submit(told.client)).not.toHaveProperty("unclear");
});

test("a merge the train couldn't confirm is never merged by a base other than the checked one", async () => {
  for (const [change, status] of [[{}, undefined], [{ mergeTargetOidBefore: head }, 412]] as const) {
    const after: Reply = [P, { ...landed, ...change }];
    const { client, done } = fake(d, ruleRead, ["POST " + merge, new Error("timeout")], after, after);
    const out = await connected({} as Train, client).merge(repo, 7, head, undefined, "squash", checked);
    expect(out).toMatchObject(status ? { kind: "refused", status } : { kind: "merged", sha: result });
    if (status) done();
  }
});

test("unknown operation or mismatched ID cannot confirm a merge", async () => {
  for (const reply of [{ state: "done" }, { ...completed, id: "unrelated" }, new Error("timeout")]) {
    const { client, done } = fake(d, ruleRead, ["POST " + merge, { id: "op_1", state: "accepted" }, 202], [merge + "/op_1", reply], d);
    expect((await submit(client)).kind).toBe("refused");
    done();
  }
});

test("no submission without a checked base or after either ref moved", async () => {
  expect((await fake().client.merge(repo, 7, head)).kind).toBe("refused");
  for (const changed of [{ headOid: result }, { observedBaseOid: result }, { targetBranch: "different" }]) {
    const { client, done } = fake([P, { ...pull, ...changed }], d);
    expect((await submit(client)).kind).toBe("refused");
    done();
  }
});

test("bypass grants, required human approvals, missing checks, drafts and provider routes all block submission", async () => {
  for (const reads of [
    [d, [rules, { ...policy, bypassed: true }]],
    [d, [rules, { ...policy, rules: [{ ...rule, bypassed: true, ruleType: "require_linear_history", parameters: {} }] }]],
    [d, [rules, approval]],
    [d, [rules, required("build")], [checkPath, combined()]],
    [[P, { ...pull, draft: true }]],
    [[P, { ...pull, mergeRoute: "provider" }]],
  ] as Reply[][]) {
    const { client, done, calls } = fake(...reads);
    expect((await submit(client)).kind).toBe("refused");
    expect(calls.every(([method]) => method === "GET")).toBe(true);
    done();
  }
});

test("an absent required check or status remains pending through the train", async () => {
  const { client } = fake([rules, required("missing")], all, proof);
  const runs = await client.checkRuns(repo, head, "main");
  expect(requiredChecks(runs, await client.statuses(repo, head), ["missing"])).toEqual({ kind: "pending" });
});

test("an app pin accepts only the current installation, never a lookalike or a status", async () => {
  const title = "build";
  for (const id of ["install_2", "old", "install_1", null]) {
    const { client, done } = fake(
      [rules, required(title, "int_tests")],
      ["/api/orgs/acme/installations", allowed],
      [checkPath, combined({ ...green, reporter: "int_tests" })],
      [attestation, { ...evidence, installationId: id }],
    );
    const accepted = await client.checkRuns(repo, head, "main");
    expect(requiredChecks(accepted, [], [title]).kind).toBe(id === "install_2" ? "green" : "pending");
    done();
  }
  const { client } = fake([rules, required(title, "int_tests")], ["/api/orgs/acme/installations", allowed], all, [attestation, {}, 404]);
  expect(await client.checkRuns(repo, head, "main")).toEqual([]);
});

test("an unpinned fleetd check counts only for fleetd/train, which another app cannot post for us", async () => {
  for (const title of ["build", "fleetd/train"])
    for (const self of [true, false]) {
      const { client } = fake(
        [rules, required(title)],
        [checkPath, combined({ ...green, name: title })],
        [attestation, { ...evidence, name: title, ...(self && { reporterId: installation.actorId, installationId: installation.id }) }],
      );
      const runs = await client.checkRuns(repo, head, "main");
      expect(runs).toHaveLength((title === "fleetd/train") === self ? 1 : 0);
    }
});

test("the combined list authenticates status creators and keeps native Actions checks", async () => {
  const native = { ...green, provider: "gitcafe", runId: run.id, id: "job", name: "test" };
  for (const creatorId of ["person", installation.actorId]) {
    const { client, done } = fake(
      [rules, required("build")],
      [checkPath, combined(green, native)],
      [attestation, {}, 404],
      [
        R + "/commits/" + head + "/status",
        { truncated: false, statuses: [{ id: green.id, context: "build", state: "success", creatorId, updatedAt: at }] },
      ],
      workflow,
    );
    const runs = await client.checkRuns(repo, head, "main");
    expect(runs.at(-1)).toMatchObject({ id: time, run_id: time, job_id: "job_44", started_at: at });
    expect(runs.map((r) => r.name)).toEqual(creatorId === "person" ? ["build", "test"] : ["test"]);
    done();
  }
});

test("a second page's failure beats a same-name success", async () => {
  const red = { ...green, id: "check_2", conclusion: "failure" };
  const summary = { ...combined(green, red).summary, state: "failure", failing: 1, successful: 1 };
  const { client, done } = fake(
    [checkPath, { ...combined(green), summary, next: "more" }],
    [checkPath + "?after=more", { ...combined(red), summary }],
    proof,
    [R + "/check-runs/check_2", { ...evidence, id: red.id, conclusion: "failure" }],
  );
  expect(checks(await client.checkRuns(repo, head)).kind).toBe("red");
  done();
});

test("a partial page, stale commit, unknown conclusion or changed detail never goes green", async () => {
  for (const response of [
    { ...combined(green), commitOid: base },
    { ...combined(green), next: undefined },
    { ...combined(green), summary: combined(green, green).summary },
    combined({ ...green, conclusion: "ok" }),
  ])
    await expect(fake([checkPath, response]).client.checkRuns(repo, head)).rejects.toThrow("GitCafe");
  await expect(fake(all, [attestation, { ...evidence, conclusion: "failure" }]).client.checkRuns(repo, head)).rejects.toThrow("GitCafe");
});

test("a stale train check write cannot stand for a success", async () => {
  const { client, calls } = fake([
    "PUT " + R + "/commits/" + head + "/check-runs/fleetd-train",
    { outcome: "ignored_stale", checkRun: evidence },
  ]);
  await expect(client.postTrainStatus(repo, head, "ready")).rejects.toThrow("GitCafe");
  expect(calls[0]?.[2]).toMatchObject({ name: "fleetd/train", status: "completed", conclusion: "success" });
});

test("a change request holds even without a required approval", async () => {
  const { client } = fake(d, [P + "/status", { ...(status[1] as object), merge: { reasons: ["changes-requested"] } }]);
  expect(await client.reviewDecision(repo, 7)).toBe("CHANGES_REQUESTED");
  await expect(fake(d, [P + "/status", { ...(status[1] as object), headOid: base }]).client.reviewDecision(repo, 7)).rejects.toThrow("GitCafe");
});

test("adding a label preserves other labels under the observed version", async () => {
  const old = { id: "old", name: "other" };
  const { client, calls } = fake(
    d,
    [P + "/labels", page(old)],
    [R + "/labels", page(label)],
    ["PUT " + P + "/labels", { version: 6, items: [old, label] }],
  );
  await client.addLabel(repo, 7, "keep");
  expect(calls.at(-1)?.[2]).toEqual({ expectedVersion: 5, labelIds: ["old", "l"] });
});

test("file reads refuse a changed PR or incomplete set of paths", async () => {
  expect(await fake(d).client.files(repo, 7, base, 0)).toEqual({ error: expect.any(String) });
  const { client } = fake(d, prFiles[1]!, ["POST " + P + "/diff-files", { ...changes, items: [] }]);
  await expect(client.pullFiles(repo, 7)).rejects.toThrow("GitCafe");
});

test("ambiguous run IDs cannot trigger a rerun", async () => {
  const { client, done } = fake([runs, page(run, { ...run, id: "actwfrun_other" })]);
  await expect(client.rerunRun(repo, time)).rejects.toThrow("ambiguous");
  done();
});

test("rate limits belong to the transport", () => {
  const client = gitcafe(
    Object.assign(
      async () => {
        throw new Error("unexpected call");
      },
      {
        spread: (ms: number) => ms * 2,
        limitedUntil: () => time,
      },
    ),
  );
  expect(client.limitedUntil(repo)).toBe(time);
  expect(client.spread(100)).toBe(200);
});

test("ready and draft transitions use the latest PR version", async () => {
  const { client, calls, done } = fake(
    d,
    ["PATCH " + P, { ...pull, title: "Updated", version: 6 }],
    ["POST " + P + "/draft", { ...pull, draft: true, version: 7 }],
    [P, { ...pull, draft: true, version: 7 }],
    ["POST " + P + "/ready", { ...pull, version: 8 }],
  );
  await client.editPull(repo, 7, [
    ["title", "Updated"],
    ["draft", "true"],
  ]);
  await client.editPull(repo, 7, [["draft", "false"]]);
  expect(calls[2]?.[2]).toEqual({ expectedVersion: 6 });
  expect(calls[4]?.[2]).toEqual({ expectedVersion: 7 });
  done();
});

test("a draft is opened then marked with its version, never reported ready on a failed transition", async () => {
  const { client, calls, done } = fake([byBranch, page()], repoInfo, ["POST " + R + "/pulls/", pull, 201], ["POST " + P + "/draft", {}, 409]);
  await expect(client.openPull(repo, "topic", "main", "Title", "Body", true)).rejects.toThrow("409");
  expect(calls[2]?.[2]).toMatchObject({ source: "topic", target: "main", repo: info.id, submissionKey: expect.any(String) });
  expect(calls[3]?.[2]).toEqual({ expectedVersion: 5 });
  done();
});

test("a merge checks the current pinned app, even for fleetd/train", async () => {
  const title = "fleetd/train";
  for (const own of [true, false]) {
    const calls: Reply[] = [
      d,
      [rules, required(title, installation.appId)],
      [checkPath, combined({ ...green, name: title })],
      [attestation, { ...evidence, name: title, installationId: own ? installation.id : "someone-else" }],
    ];
    if (own) calls.push(["POST " + merge, completed]);
    const { client, done } = fake(...calls);
    expect((await submit(client)).kind).toBe(own ? "merged" : "refused");
    done();
  }
});

test("unknown policy shape, stale PR labels or an inaccessible workflow tree cannot remove a hold", async () => {
  await expect(submit(fake(d, [rules, { ...policy, rules: [{ ...rule, ruleType: "unknown", parameters: {} }] }]).client)).rejects.toThrow(
    "GitCafe",
  );
  await expect(fake(d, [P + "/labels", { items: [] }]).client.pull(repo, 7)).rejects.toThrow("GitCafe");
  await expect(fake(b, c, [tree, {}, 404], [R + "/tree?oid=" + head, {}, 403]).client.workflowFiles(repo, "main")).rejects.toThrow("GitCafe");
});

test("sync with GitHub cannot be mistaken for a native repo", async () => {
  await expect(
    fake(repoInfo, [R + "/github/mode", { mirror: { direction: "sync", policy: "manual" } }]).client.inspectRepo(repo, undefined),
  ).rejects.toThrow("This repo lives on GitHub. Add it from there.");
});

test("plural PR filters encode arrays, including a branch with a slash and both closed states", async () => {
  const { client, done } = fake(
    [list + "&sourceBranches=%5B%22feature%2Fone%22%5D", page()],
    [R + "/pulls/?states=%5B%22closed%22%2C%22merged%22%5D&sort=newest&limit=50", page()],
  );
  expect(await client.openPullFor(repo, "feature/one")).toBeUndefined();
  expect(await client.page(repo, true)).toEqual({ value: { pulls: [], next: undefined } });
  done();
});

test("qualified branch refs stay qualified and HEAD comparisons still verify both pins", async () => {
  expect(await fake(b, history).client.recentCommits(repo, "refs/heads/main", 1)).toEqual([head]);
  for (const [left, right] of [
    [base, base],
    [head, head],
  ]) {
    const { client } = fake([comparison, { base: left, head: right, ...page(file) }]);
    await expect(client.pushedFiles(repo, "main", head, base)).rejects.toThrow("comparison changed");
  }
});

// Public GitCafe Actions responses have null runId on both workflow and job checks.
const native = {
  ...green,
  provider: "gitcafe",
  runId: null,
  detailsUrl: "https://git.cafe/acme/web/actions/runs/" + run.id,
  name: run.workflowName,
};
for (const [conclusion, jobResult] of [
  ["success", "skipped"],
  ["failure", "timed_out"],
] as const) {
  test("native workflow and job with no run ID report " + conclusion, async () => {
    const reports = combined({ ...native, conclusion }, { ...native, id: "check_2", name: "Tests / test", conclusion: jobResult });
    reports.summary = {
      ...reports.summary,
      state: conclusion,
      successful: conclusion === "success" ? 1 : 0,
      skipped: jobResult === "skipped" ? 1 : 0,
      failing: conclusion === "failure" ? 2 : 0,
    };
    const { client, done } = fake(
      [rules, required("Tests / test")],
      [checkPath, reports],
      [runPath, { run: { ...run, conclusion }, jobs: [{ id: "actjob_44", name: "test", status: "completed", conclusion: jobResult }] }],
    );
    const results = await client.checkRuns(repo, head, "main");
    expect(checks(results).kind).toBe(conclusion === "success" ? "green" : "red");
    expect(results).toMatchObject([
      { name: "Tests", run_id: time, conclusion },
      { name: "Tests / test", job_id: "actjob_44", conclusion: jobResult },
    ]);
    done();
  });
}

test("native Actions matches the canonical repo spelling and preserves run ID case", async () => {
  const id = "actwfrun_MixedCase";
  const report = { ...native, detailsUrl: "https://git.cafe/acme/web/actions/runs/" + id };
  const { client, done } = fake(
    [checkPath.replace("/web/", "/Web/"), combined(report)],
    ["/api/repos/acme/Web/actions/runs/" + id, { run: { ...run, id }, jobs: [] }],
  );
  expect(checks(await client.checkRuns("git.cafe/acme/Web", head)).kind).toBe("green");
  done();
});

test("a native link alone cannot prove a workflow, job, commit or conclusion", async () => {
  for (const changed of [{ headOid: base }, { workflowName: "Other" }, { conclusion: "failure" }, { id: "other" }]) {
    const { client } = fake([checkPath, combined(native)], [runPath, { run: { ...run, ...changed }, jobs: [] }]);
    await expect(client.checkRuns(repo, head)).rejects.toThrow("GitCafe");
  }
  const { client } = fake([checkPath, combined({ ...native, id: "job_44", name: "Tests / missing" })], workflow);
  await expect(client.checkRuns(repo, head)).rejects.toThrow("GitCafe");
  const external = fake(
    [checkPath, combined({ ...green, detailsUrl: native.detailsUrl })],
    [attestation, { ...evidence, installationId: installation.id }],
  );
  expect(await external.client.checkRuns(repo, head)).toEqual([]);
  external.done();
});

test("without org admin, a foreign app pin stays held while unrelated checks remain visible", async () => {
  const other = { ...green, id: "other", name: "lint" };
  const reads: Reply[] = [
    [rules, required("build", "int_tests")],
    ["/api/orgs/acme/installations", {}, 403],
    [checkPath, combined(green, other)],
    [R + "/check-runs/other", { ...evidence, id: "other", name: "lint" }],
  ];
  const { client, done } = fake(...reads);
  const runs = await client.checkRuns(repo, head, "main");
  expect(runs.map((r) => r.name)).toEqual(["lint"]);
  expect(requiredChecks(runs, [], ["build"])).toEqual({ kind: "pending" });
  done();
  const attempt = fake(d, ...reads);
  expect(await submit(attempt.client)).toMatchObject({ kind: "refused", message: expect.stringMatching(/verify.*build.*int_tests/) });
  attempt.done();
});
