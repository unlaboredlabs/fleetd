// The PR views: GitHub's answers joined with the merge queue and the agents,
// rolled up checks and reviews, a patch as numbered lines, GitHub read once per burst with a failed read remembered
// rather than retried, and the four tools through the registry against a fake `gh`.
import { afterAll, expect, test } from "bun:test";
import { registerAll } from "../src/hub/serve/areas.ts";
import { Hub } from "../src/hub/api/hub.ts";
import { Registry, type Caller } from "../src/hub/api/registry.ts";
import { type GhReview, PrsGitHub } from "../src/hub/prs/github.ts";
import { personReview } from "../src/hub/prs/index.ts";
import * as join from "../src/hub/prs/join.ts";
import { readDetail } from "../src/hub/prs/shapes.ts";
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
  reviews = [{ author: { login: "dana" }, state: "COMMENTED", body: "nice", submittedAt: "2026-10-22T11:00:00Z", commit: { oid: SHA } }];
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
        reviews: this.reviews,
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

test("a new head loses the council's approval but keeps GitHub's decision separate from the queue", () => {
  const queued = change(1, 7, "ready", []);
  const ctx = join.rowCtx([]);
  ctx.councils.set(queued.changeId, { verdict: "approved", current: true, short: "Approved", line: "Approved.", round: 1, rounds: 3, lanes: [], findings: [] });
  const detail = (headRefOid: string, reviewDecision: string) => {
    const { pull } = readDetail({ number: 7, state: "OPEN", headRefOid, reviewDecision })!;
    return join.row(queued.repo, pull, queued, ctx)!;
  };
  expect(detail(SHA, "APPROVED").review.state).toBe("approved");
  const rebased = "a".repeat(40);
  expect(detail(rebased, "APPROVED").council).toBeUndefined();
  expect(detail(rebased, "APPROVED").review).toMatchObject({ state: "pending", github: "approved" });
  expect(detail(rebased, "REVIEW_REQUIRED").review).toMatchObject({ state: "pending", github: "pending" });
  queued.headSha = rebased;
  ctx.councils.set(queued.changeId, { verdict: "reviewing", short: "Reviewing", line: "Reviewing.", round: 2, rounds: 3,
    lanes: [{ company: "OpenAI", model: "Astra", verdict: "reviewing" }], findings: [] });
  expect(detail(rebased, "APPROVED").review).toEqual({ state: "pending", done: 0, needed: 1, github: "approved" });
  expect(detail(rebased, "REVIEW_REQUIRED").review).toEqual({ state: "pending", done: 0, needed: 1, github: "pending" });
});

test("pr_get keeps a standing GitHub approval beyond the 30 displayed reviews", async () => {
  const lab = toolLab();
  const comment = lab.gh.reviews[0]!;
  lab.gh.reviews = [
    { ...comment, commit: { oid: "a".repeat(40) }, state: "APPROVED", submittedAt: AT },
    ...Array.from({ length: 30 }, () => comment),
  ];
  const detail = await call(lab, "pr_get", { repo: lab.made.repo, number: 7 });
  expect(detail.reviews).toHaveLength(30);
  expect(detail.reviews[29].verdict).toBe("commented");
  expect(detail.pr.review).toMatchObject({ state: "pending", github: "approved" });
});

test("refreshing the PR list picks up changes to the writer even with a cached GitHub page", async () => {
  const lab = toolLab();
  const writer = async () => (await call(lab, "pr_list", { projectRef: lab.made.projectRef })).prs[0].author;
  expect(await writer()).toMatchObject({ taskId: "T4", title: "Add the pricing page" });
  lab.hub.db.conn.run("UPDATE tasks SET data = json_set(data, '$.title', 'Revised title') WHERE n = 4");
  expect(await writer()).toMatchObject({ taskId: "T4", title: "Revised title" });
  lab.hub.db.conn.run("DELETE FROM tasks WHERE n = 4");
  expect((await writer()).taskId).toBeUndefined();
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

test("pr_files asks for the files with the detail when fleetd knows the head, and never keeps an older head's for the new one", async () => {
  const l = toolLab();
  // The detail answers only once the files have been asked for: one after the other, this would never finish.
  const run = l.gh.run.bind(l.gh);
  let filesAsked!: () => void;
  const asked = new Promise<void>((resolve) => (filesAsked = resolve));
  l.gh.run = async (args) => {
    if (args[0] === "api" && args[1]?.includes("/files")) filesAsked();
    if (args[0] === "pr") await asked;
    return run(args);
  };
  const filesRead = () => l.gh.runs.filter((a) => a[1]?.includes("/files")).length;
  const out = await call(l, "pr_files", { repo: "acme/web", number: 7 });
  expect(out.files.map((f: any) => f.path)).toEqual(["src/pricing.ts", "logo.png"]);
  expect(out.headSha).toBe(SHA);
  expect(filesRead()).toBe(1);

  // Pushed since: the head the detail says is read for itself.
  const moved = toolLab();
  moved.hub.db.conn.query("UPDATE changes SET data = json_set(data, '$.headSha', ?)").run("a".repeat(40));
  const after = await call(moved, "pr_files", { repo: "acme/web", number: 7 });
  expect(after.headSha).toBe(SHA);
  expect(moved.gh.runs.filter((a) => a[1]?.includes("/files")).length).toBe(2);
});

test("checksSummary separates skipped and not_started checks into notRun instead of passed", () => {
  expect(
    join.checksSummary([{ name: "migrations", status: "COMPLETED", conclusion: "SKIPPED" }]),
  ).toEqual({ state: "none", passed: 0, failed: 0, pending: 0, notRun: 1 });

  expect(
    join.checksSummary([
      { name: "unit", status: "COMPLETED", conclusion: "SUCCESS" },
      { name: "migrations", status: "COMPLETED", conclusion: "SKIPPED" },
      { name: "smoke", status: "COMPLETED", conclusion: "NOT_STARTED" },
    ]),
  ).toEqual({ state: "passing", passed: 1, failed: 0, pending: 0, notRun: 2 });

  expect(
    join.checksSummary([{ name: "unit", status: "COMPLETED", conclusion: "SUCCESS" }]),
  ).toEqual({ state: "passing", passed: 1, failed: 0, pending: 0 });
});
