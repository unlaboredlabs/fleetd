// The PR views: GitHub's answers joined with the merge queue and the agents,
// rolled up checks and reviews, a patch as numbered lines, GitHub read once per burst with a failed read remembered
// rather than retried, and the four tools through the registry against a fake `gh`.
import { afterAll, expect, test } from "bun:test";
import { registerAll } from "../src/hub/serve/areas.ts";
import { Hub } from "../src/hub/api/hub.ts";
import { Registry, type Caller } from "../src/hub/api/registry.ts";
import { type GhCheck, type GhReview, PrsGitHub } from "../src/hub/prs/github.ts";
import { personReview } from "../src/hub/prs/index.ts";
import * as join from "../src/hub/prs/join.ts";
import { HubDb } from "../src/hub/store/db.ts";
import type { GhOut, GhRunner } from "../src/hub/train/gh.ts";
import { ChangeRecords } from "../src/hub/train/records.ts";
import type { Change, PrCouncil, Task } from "../src/shared/contracts.ts";
import { tempHome } from "./helpers.ts";

const AT = "2026-10-22T10:00:00.000Z";
const SHA = "b".repeat(40);

class ManualClock {
  constructor(public ms: number) {}
  now() {
    return this.ms;
  }
}

const task = (id: string, branch: string): Task =>
  ({
    taskId: id,
    projectRef: { machineId: "devbox", projectId: "web" },
    workstreamId: "W3",
    title: "Add the pricing page",
    kind: "write",
    prompt: "do it",
    profile: "high",
    state: "done",
    attempt: 1,
    createdAt: AT,
    branch,
    threadRef: { machineId: "devbox", threadId: `s-${id}` },
  }) as unknown as Task;

const change = (n: number, number: number, state: string, reviews: unknown[]): Change =>
  ({
    changeId: `X${n}`,
    projectRef: { machineId: "devbox", projectId: "web" },
    repo: "acme/web",
    prNumber: number,
    prUrl: `https://github.com/acme/web/pull/${number}`,
    branch: "fleetd/T4-pricing",
    taskId: "T4",
    workstreamId: "W3",
    headSha: SHA,
    patchId: "c".repeat(40),
    state,
    reviews,
    position: 0,
    lastError: "conflict in src/app.ts; token ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    createdAt: AT,
    updatedAt: AT,
  }) as Change;

test("checks roll up failing over pending over passing, without fleetd's own", () => {
  const rollup: GhCheck[] = [
    { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" },
    { __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "SKIPPED" },
    { __typename: "CheckRun", name: "build", status: "IN_PROGRESS" },
    { __typename: "StatusContext", context: "fleetd/train", state: "PENDING" },
    { __typename: "StatusContext", context: "deploy/preview", state: "SUCCESS" },
  ];
  const summary = join.checksSummary(rollup);
  expect(summary).toEqual({ state: "pending", passed: 3, failed: 0, pending: 1 });
  const failing = [...rollup, { __typename: "CheckRun", name: "e2e", status: "COMPLETED", conclusion: "TIMED_OUT" }];
  expect(join.checksSummary(failing).state).toBe("failing");
  expect(join.checksSummary([]).state).toBe("none");
  expect(rollup.map(join.check).filter(Boolean).map((c) => c!.name)).toEqual(["test", "lint", "build", "deploy/preview"]);
});

test("a patch reads as numbered lines without secrets", () => {
  const patch =
    '@@ -10,4 +10,5 @@ fn main() {\n let a = 1;\n-let b = 2;\n+let b = 3;\n+let key = "sk-ant-api03-abcdefghijklmnop";\n let c = 4;\n\\ No newline at end of file';
  const lines = join.diffLines(patch);
  expect(lines.map((l) => l.kind)).toEqual(["hunk", "context", "del", "add", "add", "context"]);
  expect(lines[0]!.text).toBe("fn main() {");
  expect(lines.map((l) => [l.old, l.new])).toEqual([
    [10, 10],
    [10, 10],
    [11, undefined],
    [undefined, 11],
    [undefined, 12],
    [12, 13],
  ]);
  expect(lines[4]!.text).toBe('let key = "[secret]";');
  const cut = join.diffLines(`@@ -1 +1 @@\n+${"x".repeat(1000)}`)[1]!;
  expect([cut.text.length, cut.cut]).toEqual([400, true]);
  const shown = join.file({ filename: "logo.png", status: "added", additions: 0, deletions: 0 })!;
  expect([shown.status, shown.diffLines]).toEqual(["added", undefined]);
});

test("a person's pending review is left out and secrets are never shown", () => {
  const r = (state: string): GhReview => ({
    author: { login: "dana" },
    state,
    body: "LGTM, but rotate AKIAABCDEFGHIJKLMNOP",
    submittedAt: "2026-10-22T09:00:00Z",
    commit: { oid: SHA },
  });
  expect(personReview(r("PENDING"), SHA)).toBeUndefined();
  const shown = personReview(r("CHANGES_REQUESTED"), SHA)!;
  expect(shown.verdict).toBe("changes_requested");
  expect(shown.current).toBe(true);
  expect(shown.text).toBe("LGTM, but rotate [secret]");
  expect(personReview(r("APPROVED"), "other")!.current).toBe(false);
});

// --- the tools, through the registry ---

const home = tempHome();
afterAll(home.done);

/** A fake GitHub behind `gh`: PR 7's detail, its two files' pages, the list pages. */
class FakeGh implements GhRunner {
  runs: string[][] = [];
  state = "OPEN";
  listed: object[] = [];
  async run(args: string[]): Promise<GhOut> {
    this.runs.push(args);
    const ok = (v: unknown): GhOut => ({ exitCode: 0, stdout: JSON.stringify(v), stderr: "" });
    if (args[0] === "pr" && args[1] === "view") {
      if (args[2] !== "7") return { exitCode: 1, stdout: "", stderr: "gh: Could not resolve to a PullRequest with the number of 8." };
      return ok({
        number: 7,
        title: "Add pricing",
        state: this.state,
        isDraft: false,
        author: { login: "octo" },
        headRefName: "fleetd/T4-pricing",
        headRefOid: SHA,
        createdAt: AT,
        updatedAt: AT,
        body: "Adds it. GH_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789",
        baseRefName: "main",
        additions: 12,
        deletions: 3,
        changedFiles: 2,
        statusCheckRollup: [{ __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://ci/1" }],
        reviews: [{ author: { login: "dana" }, state: "COMMENTED", body: "nice", submittedAt: "2026-10-22T11:00:00Z", commit: { oid: SHA } }],
      });
    }
    if (args[0] === "api" && args[1]?.includes("/pulls/7/files")) {
      return ok([
        { filename: "src/pricing.ts", status: "added", additions: 10, deletions: 0, patch: "@@ -0,0 +1,2 @@\n+export const a = 1;\n+export const b = 2;" },
        { filename: "logo.png", status: "modified", additions: 0, deletions: 0 },
      ]);
    }
    if (args[0] === "api" && args[1] === "graphql") return ok({ data: { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: args[3]?.includes("[CLOSED") ? this.listed : [] } } } });
    return { exitCode: 1, stdout: "", stderr: `gh: unexpected ${args.join(" ")}` };
  }
}

function toolLab() {
  const clock = new ManualClock(Date.parse("2026-10-22T12:00:00Z"));
  const hub = new Hub({ home: home.dir, listen: { host: "127.0.0.1", port: 0 } }, HubDb.memory(), clock);
  const tools = new Registry();
  registerAll(tools);
  const gh = new FakeGh();
  hub.area("prs", (h) => new PrsGitHub(gh, h.clock));
  hub.db.conn
    .query("INSERT INTO projects (machine_id, project_id, search, last_activity_at, data) VALUES ('devbox', 'web', 'web', ?, ?)")
    .run(AT, JSON.stringify({ machineId: "devbox", projectId: "web", title: "web", workspaceRoot: "/w" }));
  hub.db.conn.query("INSERT INTO tasks (machine_id, project_id, workstream_id, state, data) VALUES ('devbox', 'web', 'W3', 'done', ?)").run(JSON.stringify(task("T1", "x")));
  for (let i = 2; i <= 4; i++) {
    hub.db.conn.query("INSERT INTO tasks (machine_id, project_id, workstream_id, state, data) VALUES ('devbox', 'web', 'W3', 'done', ?)").run(JSON.stringify(task(`T${i}`, `b${i}`)));
  }
  const records = new ChangeRecords(hub.db);
  records.ensureTrain("acme/web", { machineId: "devbox", projectId: "web" }, clock.ms);
  const made = records.create({ ...change(0, 7, "reviewing", []), patchId: undefined } as unknown as Change);
  return { hub, tools, gh, records, made };
}

const reader: Caller = { keyId: "k", name: "reader", prefix: "fld_cccccc", grants: [{ role: "read", machines: "*" }], createdAt: AT };

async function call(l: ReturnType<typeof toolLab>, tool: string, input: unknown): Promise<any> {
  const out = await l.tools.call(l.hub, reader, tool, input);
  if ("error" in out) throw new Error(JSON.stringify(out.error.kind === "tool" ? out.error.error.toJSON() : out.error));
  return out.output;
}

test("pr_get joins GitHub's detail, the reviewer's verdict and the queue, with secrets out", async () => {
  const l = toolLab();
  l.hub.db.conn
    .query("INSERT INTO review_verdicts (task_id, pr_key, sha, blocking, at_ms, data) VALUES ('T2', 'github.com/acme/web/pull/7', ?, 0, ?, ?)")
    .run(SHA, Date.parse("2026-10-22T10:30:00Z"), JSON.stringify({ taskId: "T2", prHeadSha: SHA, blocking: 0, nonBlocking: 1, summary: "fine" }));
  const out = await call(l, "pr_get", { repo: "acme/web", number: 7 });
  expect(out.pr.queue.changeId).toBe(l.made.changeId);
  expect(out.pr.author.taskId).toBe("T4");
  expect(out.body).toBe("Adds it. GH_TOKEN=[secret]");
  expect([out.baseBranch, out.headSha, out.additions, out.deletions, out.changedFiles]).toEqual(["main", SHA, 12, 3, 2]);
  expect(out.checks).toEqual([{ name: "ci", state: "passing", conclusion: "success", url: "https://ci/1" }]);
  // Raw reports are not a decision, even if the only reviewer reported no new blockers.
  expect(out.reviews.map((r: any) => [r.verdict, r.login ?? r.agent?.taskId, r.current])).toEqual([
    ["commented", "dana", true],
    ["commented", "T2", true],
  ]);
  expect(out.pr.council).toBeUndefined();
  expect(out.pr.review).toEqual({ state: "pending", done: 0, needed: 0 });
  expect(out.links).toEqual({ files: "https://github.com/acme/web/pull/7/files", checks: "https://github.com/acme/web/pull/7/checks", pr: "https://github.com/acme/web/pull/7" });
  const missing = await l.tools.call(l.hub, reader, "pr_get", { repo: "acme/web", number: 8 });
  expect("error" in missing && missing.error.kind === "tool" && missing.error.error.code).toBe("not_found");
  const nobody = await l.tools.call(l.hub, reader, "pr_get", { repo: "other/repo", number: 1 });
  expect("error" in nobody && nobody.error.kind === "tool" && nobody.error.error.message).toBe("No bot of this fleet lands PRs on other/repo.");
});

test("a batch landing stays merged even when GitHub only closed the PR", async () => {
  const l = toolLab();
  l.gh.state = "CLOSED";
  const pull = (await new PrsGitHub(l.gh, l.hub.clock).detail("acme/web", 7)).value!.pull;
  const landed = { ...l.made, state: "merged" as const, mergedSha: "a".repeat(40) };
  expect(join.rows([[landed.repo, pull]], [landed], "", join.rowCtx([]), 10).rows[0]?.state).toBe("merged");
  expect(join.row(landed.repo, undefined, landed, join.rowCtx([]))?.state).toBe("merged");
  expect(join.row(landed.repo, pull, l.made, join.rowCtx([]))?.state).toBe("closed");
  l.records.put(landed);
  const detail = await call(l, "pr_get", { repo: landed.repo, number: landed.prNumber });
  expect(detail.pr).toMatchObject({ state: "merged", queue: { state: "merged" }, mergedAt: landed.updatedAt });
  expect(detail.links.mergeCommit).toBe(`https://github.com/acme/web/commit/${landed.mergedSha}`);
  const list = await call(l, "pr_list", { projectRef: landed.projectRef });
  expect(list.prs[0]).toMatchObject({ state: "merged", queue: { state: "merged" } });
});

test("progress counts independent reports in either order; only a current decision approves", () => {
  const c = change(1, 21, "reviewing", [{ taskId: "T2", patchId: "c".repeat(40), prHeadSha: SHA, blocking: 0 }]);
  expect(join.isCurrent({ ...c, headSha: "a".repeat(40) }, "T2", SHA)).toBe(false);
  const ctx = join.rowCtx([]);
  const summary = () => join.row(c.repo, undefined, c, ctx)!.review;
  expect(summary()).toEqual({ state: "pending", done: 0, needed: 0 });
  const lane = (verdict: string) => ({ company: "Claude", model: "Opus 5.5", verdict });
  const pending: PrCouncil = { verdict: "reviewing", line: "In review.", short: "Reviewing", round: 1, rounds: 3, lanes: [], findings: [] };
  for (const lanes of [[lane("approved"), lane("reviewing")], [lane("reviewing"), lane("approved")]]) {
    ctx.councils.set(c.changeId, { ...pending, lanes });
    expect(summary()).toEqual({ state: "pending", done: 1, needed: 2 });
  }
  const complete = { ...pending, lanes: [lane("approved"), lane("approved")] };
  ctx.councils.set(c.changeId, complete);
  expect(summary()).toEqual({ state: "pending", done: 2, needed: 2 });
  ctx.councils.set(c.changeId, { ...complete, verdict: "approved", current: true });
  expect(summary()).toEqual({ state: "approved", done: 2, needed: 2 });
  ctx.holds.set(c.changeId, { blocking: 0, people: 1 });
  expect(summary()).toEqual({ state: "changes_requested", people: 1, done: 2, needed: 2 });
  ctx.holds.set(c.changeId, { blocking: 1, people: 0 });
  expect(summary()).toEqual({ state: "changes_requested", blocking: 1, done: 2, needed: 2 });
});

test("an old or pending snapshot cannot approve; the current roster identifies duplicate models by task", () => {
  const c = change(1, 21, "reviewing", []);
  const lane = { company: "Claude", model: "Opus 5.5", verdict: "approved" };
  const snapshot: PrCouncil = { verdict: "approved", line: "Approved.", short: "Approved", round: 1, rounds: 3, lanes: [lane, lane], findings: [] };
  const slots = [1, 2].map((n) => ({ model: "claude-opus-5-5", effort: "high" as const, taskId: `T${n}`, reportId: n }));
  const run = { headSha: SHA, patchId: c.patchId!, slots, earlier: [], settled: [] };
  const current = join.councilFor(c, snapshot, run)!;
  expect(current.current).toBe(true);
  expect(join.reviewSummary(c, current, "REVIEW_REQUIRED").state).toBe("pending");
  expect(join.reviewSummary(c, current, "CHANGES_REQUESTED").state).toBe("changes_requested");
  expect(current.lanes.map((l) => [l.taskId, l.effort])).toEqual([["T1", "high"], ["T2", "high"]]);
  expect(join.councilFor(c, snapshot, undefined)?.verdict).not.toBe("approved");
  expect(join.councilFor(c, snapshot, { ...run, headSha: "a".repeat(40) })).toBeUndefined();
  expect(join.councilFor(c, snapshot, { ...run, pending: { kind: "dispute", request: "ask", why: "Review disagreement" } })?.verdict).not.toBe("approved");
  const failed = join.councilFor(c, snapshot, { ...run, slots: [slots[0]!, { ...slots[1]!, failure: "stopped" }] });
  expect(join.reviewSummary(c, failed, undefined)).toEqual({ state: "pending", done: 1, needed: 2 });
});

test("a held revision keeps the hub's one-round choice, not earlier reports, when the head moves", () => {
  const c = change(1, 21, "reviewing", []);
  const hold: PrCouncil = {
    verdict: "needs-you", short: "3 rounds", line: "Review stopped.", round: 3, rounds: 3,
    lanes: [{ company: "Claude", model: "Opus 5.5", verdict: "blocked" }],
    ask: { why: "Review incomplete.", limit: "rounds", choices: [{ id: "round", label: "One more round" }] },
    findings: [{ bucket: "must", state: "open", claim: "Duplicate alert", by: "Opus 5.5" }],
  };
  const run = { headSha: "a".repeat(40), patchId: c.patchId!, slots: [], earlier: [] };
  expect(join.councilFor(c, hold, run)).toEqual({ ...hold, lanes: [] });
});

test("pr_list and pr_get read the same plan, even if a clean report leaves an earlier finding open", async () => {
  const l = toolLab();
  const c = { ...l.made, patchId: SHA };
  l.records.put(c);
  const lane = { model: "Opus 5.5", company: "Claude", verdict: "approved" };
  const snapshot = {
    verdict: "reviewing", line: "In review.", short: "Reviewing", round: 2, rounds: 3,
    lanes: [lane, { ...lane, verdict: "reviewing" }],
    findings: [{ bucket: "must", state: "open", claim: "Duplicate alert", by: "Opus 5.5" }],
  };
  const slot = { model: "claude-opus-5-5", effort: "high" };
  const plan = { headSha: SHA, patchId: SHA, slots: [{ ...slot, taskId: "T2", reportId: 1 }, { ...slot, taskId: "T3" }], earlier: [] };
  l.hub.db.conn.query("INSERT INTO review_councils(change_id, snapshot, plan, updated_ms) VALUES (?, ?, ?, 0)")
    .run(c.changeId, JSON.stringify(snapshot), JSON.stringify(plan));
  const input = { repo: c.repo, number: c.prNumber };
  const detail = await call(l, "pr_get", input);
  const list = await call(l, "pr_list", { projectRef: c.projectRef });
  expect(detail.pr.review).toEqual({ state: "changes_requested", done: 1, needed: 2, blocking: 1 });
  expect(detail.pr.council.lanes[1]).toMatchObject({ taskId: "T3", effort: "high", verdict: "reviewing" });
  expect(detail.reviews[0].login).toBe("dana");
  expect(list.prs[0].review).toEqual(detail.pr.review);
  expect(list.prs[0].council).toEqual(detail.pr.council);
  l.records.put({ ...c, headSha: "a".repeat(40) });
  expect((await call(l, "pr_get", input)).pr.council).toBeUndefined();
});

test("a later refusal cannot hide a landing, but a new head has not landed", async () => {
  const l = toolLab();
  l.gh.state = "CLOSED";
  const landed = { ...l.made, state: "merged" as const, mergedSha: "a".repeat(40) };
  l.records.put(landed);
  l.records.create({ ...landed, state: "refused", updatedAt: "2026-10-23T12:00:00Z" });
  const pull = (await new PrsGitHub(l.gh, l.hub.clock).detail(landed.repo, 7)).value!.pull;
  const pushed = join.row(landed.repo, { ...pull, state: "OPEN", headRefOid: "f".repeat(40) }, landed, join.rowCtx([]))!;
  expect([pushed.state, pushed.queue, pushed.mergedAt]).toEqual(["open", undefined, undefined]);
  l.gh.listed = [pull];
  const detail = await call(l, "pr_get", { repo: landed.repo, number: 7 });
  expect(detail.links.mergeCommit).toEndWith(landed.mergedSha);
  for (const pr of [detail.pr, (await call(l, "pr_list", { projectRef: landed.projectRef })).prs[0]]) {
    expect(pr).toMatchObject({ state: "merged", queue: { changeId: landed.changeId, state: "merged" }, mergedAt: landed.updatedAt });
  }
});

test("a recently updated GitHub page includes landings outside the recent change window", async () => {
  const l = toolLab();
  l.gh.state = "CLOSED";
  l.records.put({ ...l.made, state: "merged", mergedSha: "a".repeat(40) });
  for (let n = 8; n <= 208; n++) l.records.create(change(n, n, "merged", []));
  const pull = (await new PrsGitHub(l.gh, l.hub.clock).detail(l.made.repo, 7)).value!.pull;
  l.gh.listed = [{ ...pull, updatedAt: "2026-10-23T12:00:00Z" }];
  const list = await call(l, "pr_list", { projectRef: l.made.projectRef });
  expect(list.prs[0]).toMatchObject({ number: 7, state: "merged", queue: { state: "merged" } });
});

test("a second assigned reviewer can report while a failure is with the lead", async () => {
  const l = toolLab();
  const c = { ...l.made, patchId: SHA };
  l.records.put(c);
  const lane = { model: "Opus 5.5", company: "Claude", verdict: "reviewing" };
  const snapshot = { verdict: "reviewing", line: "Waiting for lead.", short: "Waiting for lead", round: 1, rounds: 3, lanes: [lane, lane], findings: [] };
  const slot = { model: "claude-opus-5-5", effort: "high" };
  const plan = { headSha: SHA, patchId: SHA, pending: { kind: "failure" }, slots: [{ ...slot, taskId: "T2", failure: "stopped" }, { ...slot, taskId: "T3" }], earlier: [] };
  l.hub.db.conn.query("INSERT INTO review_councils(change_id, snapshot, plan, updated_ms) VALUES (?, ?, ?, 0)")
    .run(c.changeId, JSON.stringify(snapshot), JSON.stringify(plan));
  const report = (taskId: string, sha: string) => l.hub.db.conn.query("INSERT INTO review_verdicts(task_id, pr_key, sha, blocking, at_ms, data) VALUES (?, ?, ?, 0, 0, ?)")
    .run(taskId, "github.com/acme/web/pull/7", sha, JSON.stringify({ taskId, prHeadSha: sha, blocking: 0, nonBlocking: 0, findings: [], summary: "Checked" }));
  const read = async () => (await call(l, "pr_get", { repo: c.repo, number: 7 })).pr;
  report("T2", SHA);
  report("T3", "a".repeat(40));
  expect((await read()).review.done).toBe(0);
  report("T3", SHA);
  const pr = await read();
  expect(pr.review).toEqual({ state: "pending", done: 1, needed: 2 });
  expect(pr.council.lanes[1].verdict).toBe("reported");
  expect(pr.council.current).toBeUndefined();
});

test("the queue owner sees a writer bot's landing after a train move, without its private details", async () => {
  const l = toolLab();
  const writer = l.made.projectRef;
  const owner = { machineId: "devbox", projectId: "queue-owner" };
  l.hub.db.conn.query("INSERT INTO projects (machine_id, project_id, search, last_activity_at, data) VALUES (?, ?, ?, ?, ?)")
    .run(owner.machineId, owner.projectId, owner.projectId, AT, JSON.stringify({ ...owner, title: owner.projectId, workspaceRoot: "/w" }));
  l.records.put({ ...l.made, state: "merged", mergedSha: "a".repeat(40), mergeRule: "Writer-only rule" });
  l.records.rebindTrain(l.made.repo, owner);
  l.gh.state = "CLOSED";
  const pull = (await new PrsGitHub(l.gh, l.hub.clock).detail(l.made.repo, 7)).value!.pull;
  l.gh.listed = [pull];
  const detail = await call(l, "pr_get", { repo: l.made.repo, number: 7 });
  expect(detail.pr.state).toBe("merged");
  for (const projectRef of [writer, owner]) {
    const [pr] = (await call(l, "pr_list", { projectRef })).prs;
    expect(pr).toMatchObject({ number: 7, state: "merged", mergedAt: detail.pr.mergedAt, queue: { state: "merged" } });
    if (projectRef === owner) {
      expect(pr.workstreamId).toBeUndefined();
      expect(pr.author.taskId).toBeUndefined();
      expect(pr.queue.mergeRule).toBeUndefined();
    }
  }
});
