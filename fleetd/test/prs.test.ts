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
import type { Change, Task } from "../src/shared/contracts.ts";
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
  async run(args: string[]): Promise<GhOut> {
    this.runs.push(args);
    const ok = (v: unknown): GhOut => ({ exitCode: 0, stdout: JSON.stringify(v), stderr: "" });
    if (args[0] === "pr" && args[1] === "view") {
      if (args[2] !== "7") return { exitCode: 1, stdout: "", stderr: "gh: Could not resolve to a PullRequest with the number of 8." };
      return ok({
        number: 7,
        title: "Add pricing",
        state: "OPEN",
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
    if (args[0] === "api" && args[1] === "graphql") return ok({ data: { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } });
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
  // People's GitHub reviews stay in `reviews`; clipped agent review texts are replaced by `pr.council`.
  expect(out.reviews.map((r: any) => [r.verdict, r.login ?? r.agent?.taskId, r.current])).toEqual([
    ["commented", "dana", true],
  ]);
  expect(out.pr.council).toMatchObject({
    verdict: "approved",
    line: "Approved by Opus 5.5.",
    short: "Approved",
    round: 1,
    rounds: 3,
    lanes: [{ company: "Claude", model: "Opus 5.5", verdict: "approved" }],
    findings: [],
    size: { first: 15, now: 15, budget: 135 },
  });
  expect(out.links).toEqual({ files: "https://github.com/acme/web/pull/7/files", checks: "https://github.com/acme/web/pull/7/checks", pr: "https://github.com/acme/web/pull/7" });
  const missing = await l.tools.call(l.hub, reader, "pr_get", { repo: "acme/web", number: 8 });
  expect("error" in missing && missing.error.kind === "tool" && missing.error.error.code).toBe("not_found");
  const nobody = await l.tools.call(l.hub, reader, "pr_get", { repo: "other/repo", number: 1 });
  expect("error" in nobody && nobody.error.kind === "tool" && nobody.error.error.message).toBe("No bot of this fleet lands PRs on other/repo.");
});
