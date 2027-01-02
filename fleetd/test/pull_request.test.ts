import { expect, test } from "bun:test";
import { join } from "node:path";
import { callOf } from "../src/cli/agent_mcp/index.ts";
import { BUILT_IN, type Snapshot, toolList, useSnapshot } from "../src/cli/agent_mcp/tools.ts";
import { decodeLeadCall } from "../src/hub/api/decode.ts";
import { renderLeadStart } from "../src/hub/leads/prompt.ts";
import { PromptSet } from "../src/hub/prompts/set.ts";
import { findingsText, type PersonFinding } from "../src/hub/reviews/people_rules.ts";
import { reviewPrompt } from "../src/hub/reviews/rules.ts";
import { hubReads, readHead, SETTLE_MS } from "../src/hub/tasks/ci_wait.ts";
import { leadCall } from "../src/hub/tasks/calls.ts";
import { agentPullRequest } from "../src/hub/tasks/pull_request.ts";
import { renderTaskPrompt } from "../src/hub/tasks/render.ts";
import { repoOf } from "../src/hub/github_app/gh.ts";
import { GhError, type Pull, TrainGitHub } from "../src/hub/train/github.ts";
import { type HostApi, UNSUPPORTED } from "../src/hub/train/host_api.ts";
import { Locks } from "../src/hub/train/mutex.ts";
import { agentTools, answerLine, type LeadSocketHooks, keptOut } from "../src/node/lead/channel.ts";
import { overLimits } from "../src/node/runner/antigravity_spec.ts";
import { SessionService } from "../src/node/sessions/index.ts";
import { pushTaskBranch } from "../src/node/worktree/autopush.ts";
import * as git from "../src/node/worktree/index.ts";
import type { Change, ProjectRepo, Task } from "../src/shared/contracts.ts";
import { gitTools } from "../src/shared/git_agent.ts";
import { hostOf, prUrl, repoKeyOf } from "../src/shared/git_host.ts";
import { tempHome } from "./helpers.ts";
import { gitRepo, hubCalls, sessionConfig, until } from "./node/session-kit.ts";
import { Kit, PROJECT } from "./train_kit.ts";
import { SPREAD } from "../src/hub/train/budget.ts";
import { POLL_EVERY_MS } from "../src/hub/tasks/ci_rules.ts";
import { P, tasksKit } from "./tasks-kit.ts";

const cafe = "git.cafe/acme/shop";
const origin = "origin.cursor.com/acme/shop";
const branch = "fleetd/T1-orders";
const task = { projectRef: P, taskId: "T1", workstreamId: "W1", repoId: "R1", branch, kind: "write", title: "Orders", prompt: "Keep GitHub links" } as Task;
const repoRow = (repo: string): ProjectRepo => ({ name: "shop", repoKey: repoKeyOf(repo), repoId: "R1", checkout: P });
const open = { action: "open", branch, title: "Orders", body: "Tested\nUnsure: nothing" };
const head = "b".repeat(40);
const base = "a".repeat(40);

function fixture(repo: string) {
  const url = prUrl(repo, 7);
  const link = `${url}/checks`;
  const writes: unknown[] = [];
  const queued: unknown[] = [];
  const kicks: string[] = [];
  const finding: PersonFinding = {
    kind: "thread", by: "Pat", url, path: "a.ts", said: [{ by: "Pat", text: "Why?" }], keys: ["c"],
    ...(repo === origin ? { threadId: "cth_123" } : { replyTo: "00017" }),
  };
  const pull: Pull = {
    number: 7, state: "open", title: "Orders", head: { ref: branch, sha: head, repo: { full_name: repo } },
    base: { ref: "main", sha: base }, labels: [], draft: false, merged: false,
  };
  let created = false;
  const host = {
    branchTip: async () => pull.head.sha,
    defaultBranch: async () => "main",
    pullsFor: async (): Promise<Pull[]> => created ? [pull] : [],
    openPullFor: async () => created ? 7 : undefined,
    openPull: async (...args) => { created = true; writes.push(args); pull.base.ref = args[2]; pull.body = args[4]; pull.draft = args[5]; return 7; },
    pull: async () => pull,
    editPull: async (...args) => { writes.push(args); },
    postReviewComment: async (...args) => { writes.push(args); return "c"; },
    replyToReview: async (...args) => { writes.push(args); },
    reviewDecision: async () => UNSUPPORTED,
    people: async () => new Map([[7, [finding]]]),
    statuses: async () => [],
    checkRuns: async () => [
      { id: 9, name: "External", status: "completed", conclusion: "failure" },
      { id: 8, name: "Lint", status: "completed", conclusion: "success" },
      { id: 9, name: "Test", status: "completed", conclusion: "failure", html_url: link, ...(repo === cafe ? { job_id: "job_9" } : {}) },
    ],
    jobLog: async (_, id) => {
      if (repo === origin) return UNSUPPORTED;
      expect(id).toBe("job_9");
      return "before\n" + "line\n".repeat(80) + "\x1b[31mfailed\x1b[0m\n";
    },
  } satisfies Partial<HostApi>;
  const ports: Parameters<typeof agentPullRequest>[4] = {
    host: name => { expect(name).toBe(repo); return host; },
    locks: new Locks(),
    pushed: async () => ({ branch, head }),
    resumeAutoPush: async () => {},
    enqueue: async call => {
      queued.push(call);
      return { state: "reviewing" } as Change;
    },
    kick: name => kicks.push(name),
    authorize: () => {},
    assigned: () => task,
    latest: () => undefined,
  };
  const call = (input: Parameters<typeof agentPullRequest>[3], agent = task) => agentPullRequest(agent, [repoRow(repo)], "Ada", input, ports);
  return { url, link, writes, queued, kicks, finding, pull, host, ports, call };
}

test("a real worktree push opens one attributed PR, links it to this writer and wakes the train even on a retry", async () => {
  const home = tempHome();
  try {
    const remote = join(home.dir, "remote");
    const path = join(home.dir, "agent");
    await git.initWithCommit(home.dir);
    await git.git(home.dir, ["init", "--bare", remote]);
    await git.git(home.dir, ["remote", "add", "origin", remote]);
    await git.ensure(home.dir, path, branch, "HEAD");
    await git.git(path, ["-c", "user.name=Test", "-c", "user.email=t@example.org", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "Orders"]);
    const f = fixture(cafe);
    f.ports.pushed = () => git.pushedHead(home.dir, path, branch);
    await expect(f.call(open)).rejects.toThrow("pushed worktree");
    await git.git(path, ["push", "origin", branch]);
    f.pull.head.sha = (await git.refSha(remote, `refs/heads/${branch}`))!;
    const [a, b] = await Promise.all([f.call(open), f.call(open)]);
    expect(a).toEqual({ url: f.url, number: 7, state: "reviewing" });
    expect(b).toEqual(a);
    expect(f.writes).toEqual([[cafe, branch, "main", open.title, `Opened by fleetd for Ada.\n\n${open.body}`, false]]);
    expect(f.queued[0]).toMatchObject({ taskId: task.taskId, workstreamId: task.workstreamId, prUrl: f.url });
    expect(f.kicks).toEqual([cafe, cafe]);
    await f.call({ action: "edit", url: f.url, body: "Details", draft: false, base: "parent", title: "New" });
    expect(f.writes[1]).toEqual([cafe, 7, [["title","New"], ["base","parent"], ["draft","false"], ["body","Opened by fleetd for Ada.\n\nDetails"]]]);
  } finally { home.done(); }
});

test("a lost pushed-head reply resumes backups, even if a lost resume needs a fresh launch", async () => {
  const home = tempHome();
  const service = await SessionService.start(sessionConfig(home.dir));
  const { ok } = hubCalls(() => service);
  try {
    const root = join(home.dir, "repo"), remote = join(home.dir, "remote");
    gitRepo(root);
    await git.git(home.dir, ["init", "--bare", remote]);
    await git.git(root, ["remote", "add", "origin", remote]);
    await git.git(root, ["push", "origin", "main"]);
    await ok("project_upsert", { projectId: "p", title: "shop", workspaceRoot: root });
    const launch = async (sessionId: string, fromSession?: string) => {
      const { summary } = await ok("launch", {
        sessionId, projectId: "p", runtimeMode: "full-access", role: "worker", prompt: "write", runId: "start",
        workspace: { type: "worktree", baseRef: "main", branch, stopAutoPush: false, fromSession },
        gitTools: { host: "origin", access: "write" },
      });
      await until("first turn", () => service.store.session(sessionId)?.summary.latestRun?.status === "completed");
      return summary.worktreePath;
    };
    const sessionId = "writer", path = await launch(sessionId);
    const commit = (msg: string) => git.git(path, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-m", msg]);
    await commit("checked");
    await git.git(path, ["push", "origin", branch]);
    const f = fixture(origin);
    let checks = 0;
    f.host.pullsFor = async () => { checks++; return []; };
    f.ports.resumeAutoPush = async resumeAutoPush => { await ok("changes", { sessionId, resumeAutoPush }); };
    // The hub can time out either before or after the node finishes reading the head.
    let read: ReturnType<typeof ok> | undefined;
    for (const pending of [false, true]) {
      f.ports.pushed = async () => {
        read = ok("changes", { sessionId, pushed: true });
        if (!pending) await read;
        return undefined;
      };
      await expect(f.call(open)).rejects.toThrow("pushed worktree");
      expect((await read)?.pushed?.branch).toBe(branch);
      expect(service.store.session(sessionId)?.local.stopAutoPush).toBe(false);
    }
    expect(checks).toBe(2);
    f.ports.resumeAutoPush = async () => {};
    await expect(f.call(open)).rejects.toThrow("pushed worktree");
    await read;
    expect(service.store.session(sessionId)?.local.stopAutoPush).toBe(true);
    expect(await launch("replacement", sessionId)).toBe(path);
    const stopAutoPush = service.store.session("replacement")?.local.stopAutoPush;
    expect(stopAutoPush).toBe(false);
    await commit("next");
    expect(await pushTaskBranch(path, branch, undefined, service.gitTools("replacement"), { stopAutoPush })).toBe("pushed");
  } finally { await service.stopAll(); home.done(); }
}, 30_000);

for (const repo of [cafe, origin]) {
  test.each(["none", "wrong part", "timeout", "closed", "unknown"])(`${hostOf(repo).name} rechecks a refused open before resuming backups (%s)`, async result => {
    const f = fixture(repo);
    const resumed: string[] = [];
    const checked: string[] = [];
    f.ports.resumeAutoPush = async b => { resumed.push(b); };
    f.host.openPull = async () => { throw new Error("no such base"); };
    if (result === "timeout") f.ports.pushed = async () => { throw new Error("timeout"); };
    f.ports.host = () => ({
      ...f.host,
      pullsFor: async (name, b, state) => {
        checked.push(name, b, state);
        if (result === "unknown") throw new Error("offline");
        return result === "closed" ? [{ ...f.pull, state: "closed" }] : [];
      },
    });
    if (result === "wrong part") await expect(f.call({ ...open, branch: branch + "-1" })).rejects.toThrow("pushed worktree");
    else await expect(f.call({ ...open, base: "missing" })).rejects.toThrow(hostOf(repo).name);
    expect(checked).toEqual([repo, branch, "all"]);
    expect(resumed).toEqual(result === "closed" || result === "unknown" ? [] : [branch]);
  });
}

test("no sibling branch, stale remote, removed repo or takeover of another order", async () => {
  const f = fixture(origin);
  await expect(f.call({ ...open, branch: "fleetd/T2-other" })).rejects.toThrow("pushed worktree");
  f.pull.head.sha = base;
  await expect(f.call(open)).rejects.toThrow("pushed worktree");
  f.pull.head.sha = head;
  f.ports.authorize = () => { throw new Error("gone"); };
  await expect(f.call(open)).rejects.toThrow("Origin");
  expect(f.writes).toEqual([]);
  f.ports.authorize = () => {};
  f.ports.enqueue = async input => {
    input.authorizeExisting!({ taskId: task.taskId, workstreamId: "W2" } as Change);
    throw new Error("took over");
  };
  await expect(f.call(open)).rejects.toThrow("another agent or order");
  expect(f.kicks).toEqual([]);
});

for (const repo of [cafe, origin]) {
  const name = hostOf(repo).name;
  test(`${name} scoped tools, prompts and waits through task launch`, async () => {
    const k = tasksKit();
    k.hub.db.conn.query("INSERT INTO work_projects (machine_id, project_id, repo_key, base, updated_ms) VALUES ('lab-a', 'p1', ?, 'main', 0)").run(repo);
    const writer = await k.spawn("Orders");
    const request = k.ports.launches[0]!.request;
    expect(request.systemPrompt).toContain(`Push your branch to ${name}`);
    expect(request.systemPrompt).not.toMatch(/GitHub|\bgh\b|GH_TOKEN/);
    const caller = { ...k.lead, agent: { kind: "task" as const, taskId: writer.taskId }, threadId: writer.threadRef!.threadId };
    const url = prUrl(repo, 7);
    for (const merged of [false, true]) {
      const answer = await leadCall(k.hub, k.t, caller, { op: "wait_ci", url: url + "/files", merged });
      expect(answer.url).toBe(url);
    }
    await expect(leadCall(k.hub, k.t, caller, { op: "wait_ci", url: prUrl("git.cafe/other/shop", 9) })).rejects.toThrow("bot's repos");
    await expect(leadCall(k.hub, k.t, { ...caller, threadId: "wrong" }, { op: "pull_request", action: "view", url })).rejects.toThrow("own session");
    await expect(leadCall(k.hub, k.t, caller, { op: "pull_request", action: "view", url })).rejects.toThrow("can't access");
    const reader = await k.spawn("Inspect", "read");
    expect(k.ports.launches.at(-1)?.request.systemPrompt).toContain(`checks and reviews on ${name}`);
    const readCaller = { ...caller, agent: { ...caller.agent, taskId: reader.taskId }, threadId: reader.threadRef!.threadId };
    await expect(leadCall(k.hub, k.t, readCaller, { op: "pull_request", ...open })).rejects.toThrow("Only a writer");
    const git = request.gitTools!;
    const listed = await answerLine('{"t":"agent_tools"}', { box: caller.threadId }, {
      gitTools: session => session === caller.threadId ? git : undefined,
    } as LeadSocketHooks);
    expect(listed).toEqual(agentTools(undefined, undefined, git));
    expect(agentTools(listed.hash, undefined, git)).not.toHaveProperty("snapshot");
    expect(agentTools(listed.hash)).toHaveProperty("snapshot");
    try {
      useSnapshot(listed.snapshot as Snapshot);
      expect(overLimits(toolList("worker").tools)).toEqual([]);
      expect(toolList("worker").tools.find(t => t.name === "pull_request")?.description).toContain(name);
      const c = callOf("worker", "pull_request", open);
      expect(decodeLeadCall(c)).toEqual({ op: "pull_request", ...open });
      for (const action of ["merge", "approve", "review", "check"]) expect(() => decodeLeadCall({ ...c, action })).toThrow();
      expect(() => decodeLeadCall({ ...c, workstreamId: "W2" })).toThrow();
      expect(() => callOf("lead", "pull_request", open)).toThrow();
      useSnapshot(agentTools(undefined, undefined, { ...git, access: "read" }).snapshot as Snapshot);
      expect(() => callOf("worker", "pull_request", open)).toThrow();
      expect(callOf("worker", "pull_request", { action: "view", url })).toMatchObject({ action: "view" });
      expect(keptOut([], "pull_request")?.code).toBe("forbidden");
    } finally { useSnapshot(BUILT_IN); }
    const lead = renderLeadStart(PromptSet.defaults(), P, "Example", "", "", "", "", undefined, gitTools([repoRow(repo)]));
    expect(lead.system).toContain(`\n${name} PRs merge one at a time. Writers push with git`);
    expect(lead.system).not.toContain("on GitHub");
    k.hub.shutdown.abort();
  });

  test(`${name} review instructions, thread replies, check logs and host failures`, async () => {
    const f = fixture(repo);
    const { url, link } = f;
    const change = { prNumber: 7, repo, prUrl: url, headSha: head } as Change;
    const prompt = reviewPrompt(PromptSet.defaults(), change, undefined, null, undefined, { baseSha: base });
    expect(prompt).toContain(`git diff ${base}...${head}`);
    expect(prompt).not.toContain("gh pr");
    const replyTo = repo === origin ? "cth_123" : "00017";
    const text = findingsText(change, [f.finding]);
    expect(text).toContain(name);
    expect(text).toContain(JSON.stringify(replyTo));
    expect(text).not.toContain("gh api");
    for (const kind of ["read", "review"] as const) {
      const reader = { ...task, kind, pr: url };
      for (const action of ["open", "edit", "comment"]) await expect(f.call({ ...open, action, url }, reader)).rejects.toThrow("Only a writer");
      const view = await f.call({ action: "view", url }, reader);
      expect(view.reviewDecision).toContain("can't confirm approval");
      if (kind === "review") {
        expect(view).not.toHaveProperty("reviews");
        await expect(f.call({ action: "view", url: prUrl(repo, 9) }, reader)).rejects.toThrow("assigned PR");
      } else expect(view.reviews).toMatchObject([{ replyTo }]);
      const job = repo === cafe ? "job_9" : "9:Test";
      expect(view.checks).toMatchObject([{ job: "9:External" }, { job: "8:Lint" }, { job }]);
      expect((await f.call({ action: "log", url, job: "9:External" }, reader)).message).toContain(url);
      const log = await f.call({ action: "log", url, job }, reader);
      if (repo === origin) expect(log.message).toContain(link);
      else {
        expect(log.tail).not.toContain("before");
        expect(log.tail).toEndWith("failed");
      }
      await expect(f.call({ action: "log", url, job: "8:Lint" }, reader)).rejects.toThrow("incomplete");
    }
    for (const action of ["view", "edit", "comment", "log"]) {
      await expect(f.call({ action, url: prUrl("git.cafe/other/shop", 7), body: "No" })).rejects.toThrow("bot's repos");
    }
    await expect(f.call({ action: "comment", url, replyTo: "elsewhere", body: "No" })).rejects.toThrow("open thread");
    await f.call({ action: "comment", url, replyTo, body: "Fixed" });
    await f.call({ action: "comment", url, body: "Thank you" });
    expect(f.writes).toEqual([[repo, 7, replyTo, "Fixed"], [repo, 7, "Thank you"]]);
    for (const status of [403, 404]) {
      f.host.pull = async () => { throw new GhError("failed", "internal", undefined, { status, message: "internal" }); };
      await expect(f.call({ action: "view", url })).rejects.toThrow(status === 403 ? "can't access" : "couldn't find");
    }
  });
}

test("Origin refs without repo metadata and numbered branches open only at the pushed tip", async () => {
  const f = fixture(origin);
  const stack = branch + "-2";
  f.pull.head = { ref: stack, sha: head };
  f.ports.pushed = async () => ({ branch: stack, head });
  const resumed: string[] = [];
  f.ports.resumeAutoPush = async b => { resumed.push(b); };
  f.ports.host = () => ({ ...f.host, pullsFor: async (_, b) => b === branch ? [] : [f.pull] });
  await f.call({ ...open, branch: stack, base: branch });
  expect(resumed).toEqual([branch]);
  expect(f.writes[0]).toMatchObject([origin, stack, branch, open.title, `Opened by fleetd for Ada.\n\n${open.body}`, false]);
  f.pull.head.repo = { full_name: "origin.cursor.com/not/ours" };
  await expect(f.call({ ...open, branch: stack })).rejects.toThrow("pushed worktree");
});

test("disconnection can't signal a merge and changed checks restart the settling interval", async () => {
  const k = tasksKit();
  const reads = hubReads(k.hub, { github: {} as HostApi }, { upstream: async () => undefined });
  expect(await reads.merge(P, { kind: "pr", repo: cafe, number: 7 }, false)).toMatchObject({ kind: "over" });
  const target = { kind: "pr" as const, repo: cafe, number: 7 };
  const failed = { id: 17, name: "test", status: "completed", conclusion: "failure" };
  const read = () => readHead(k.hub, target, head, [], [failed]);
  expect(read().kind).toBe("running");
  k.clock.ms += POLL_EVERY_MS * SPREAD + 1;
  expect(read()).toMatchObject({ kind: "finished", failing: ["test"] });
  failed.id++;
  expect(read().kind).toBe("running");
  k.clock.ms += SETTLE_MS;
  expect(readHead(k.hub, target, head, ["running"], [failed]).kind).toBe("running");
  expect(read().kind).toBe("running");
  k.clock.ms += SETTLE_MS;
  expect(readHead(k.hub, target, base, [], [failed]).kind).toBe("running");
  expect(readHead(k.hub, { ...target, repo: "acme/shop" }, head, [], [failed]).kind).toBe("running");
  k.hub.shutdown.abort();
});

test("lead setup tools still name the host that creates repos", () => {
  const git = gitTools([repoRow("acme/main"), repoRow(origin)])!;
  const lead = renderLeadStart(PromptSet.defaults(), P, "Example", "", "", "", "", undefined, git);
    const tools = (agentTools(undefined, undefined, git).snapshot as Snapshot).tools;
  for (const name of ["repo_create", "repo_add", "project_propose"]) {
    expect(tools.find(t => t.name === name)).toEqual(BUILT_IN.tools.find(t => t.name === name));
  }
});

test("a conflicting draft or base on an existing PR can't enqueue it", async () => {
  const f = fixture(cafe);
  f.host.openPullFor = async () => 7;
  await expect(f.call({ ...open, base: "parent" })).rejects.toThrow("ready against main");
  await expect(f.call({ ...open, draft: true })).rejects.toThrow("ready against main");
  f.pull.draft = true;
  await expect(f.call({ ...open, draft: false })).rejects.toThrow("draft against main");
  expect(f.queued).toHaveLength(0);
  expect(f.writes).toHaveLength(0);
});

test("edits and comments require the live train assignment for this writer and order", async () => {
  const f = fixture(cafe);
  for (const owner of [undefined, { ...task, taskId: "T2" }, { ...task, workstreamId: "W2" }]) {
    f.ports.assigned = () => owner;
    for (const action of ["edit", "comment"]) {
      await expect(f.call({ action, url: f.url, body: "No" })).rejects.toThrow("assigned");
    }
  }
  f.ports.assigned = () => task;
  const repos = [repoRow(cafe), { ...repoRow(origin), repoId: "R2" }];
  await expect(agentPullRequest(task, repos, "Ada", { action: "edit", url: prUrl(origin, 7), draft: false }, f.ports)).rejects.toThrow("assigned");
  f.host.people = async () => {
    f.ports.assigned = () => undefined;
    return new Map([[7, [f.finding]]]);
  };
  await expect(f.call({ action: "comment", url: f.url, replyTo: "00017", body: "No" })).rejects.toThrow("assigned");
  expect(f.writes).toHaveLength(0);
});

test("a writer's enqueue retry leaves a review hold and a CI timeout in place", async () => {
  const k = new Kit();
  try {
    const prUrl = k.pr(1, branch, { a: "one" });
    const first = await k.enqueue(1);
    let disputes = 0;
    k.gate.resolved = async () => { disputes++; return "disputed"; };
    for (const state of ["reviewing", "ci_failed"] as const) {
      const lastError = state === "ci_failed" ? "CI timed out" : "waiting for a new head";
      k.train.update(first.changeId, undefined, c => ({ ...c, state, lastError }));
      const retry = await k.train.enqueueTaskPr(PROJECT, { taskId: "T1", prUrl });
      expect(retry).toMatchObject({ changeId: first.changeId, state, lastError });
    }
    expect(disputes).toBe(0);
  } finally { k.done(); }
});

test("the change tool keeps the pull_request wire op and the GitHub hand-in line", () => {
  const repos = [repoRow("acme/shop")];
  const set = PromptSet.defaults();
  const git = gitTools(repos, task);
  expect(git).toBeUndefined();
  expect(agentTools(undefined, undefined, git).snapshot).toEqual(BUILT_IN);
  expect(toolList("worker").tools.some(t => t.name === "pull_request")).toBeFalse();
  const input = { task, projectTitle: "Shop", decisions: [], elsewhere: [], memory: "", branch, baseBranch: "main" };
  const ready = { ...open, action: "ready" };
  expect(decodeLeadCall(callOf("worker", "pull_request", open))).toEqual({ op: "pull_request", ...open });
  expect(decodeLeadCall(callOf("worker", "change", ready))).toEqual({ op: "pull_request", ...ready });
  for (const action of ["view", "log", "comment", "edit", "withdraw"]) {
    const input = { action, change: "C12" };
    expect(decodeLeadCall(callOf("worker", "change", input))).toEqual({ op: "pull_request", ...input });
  }
  for (const action of ["merge", "release", "approve", "hold", "undo"]) {
    expect(() => callOf("worker", "change", { action, change: "C12" })).toThrow();
    expect(() => decodeLeadCall({ op: "pull_request", action, change: "#7" })).toThrow();
  }
  expect(() => callOf("lead", "change", ready)).toThrow();
  expect(keptOut(["mcp__fleetd__change"], "pull_request")).toBeUndefined();
  expect(keptOut(["mcp__fleetd__pull_request"], "pull_request")).toBeUndefined();
  // Snapshots of the unchanged lead tools and review prompt.
  const hash = (v: unknown) => new Bun.CryptoHasher("sha256").update(JSON.stringify(v)).digest("hex");
  expect(overLimits(toolList("worker").tools)).toEqual([]);
  expect(hash(toolList("lead"))).toBe("4655ed525aee5bf2bea8a19bb739af9856ccd3ea06abce58182a51e0f6063b4b");
  const briefs = (["write", "read", "review"] as const).map(kind => renderTaskPrompt(set, { ...input, task: { ...task, kind }, git }));
  expect(briefs[0]!.system).toContain(`git rebase origin/${branch}`);
  expect(briefs[0]!.system).toContain("With a GitHub origin, push and open a ready PR against main.");
  const direct = renderTaskPrompt(set, { ...input, git: "fleetd" });
  expect(direct.system).toContain("use `change` with action ready");
  expect(direct.system).not.toContain("gh pr create");
  expect(renderLeadStart(set, P, "Example", "", "", "", "", undefined, gitTools(repos)).system).toContain("C12 in fleetd");
  const change = { prNumber: 7, repo: "acme/shop", prUrl: prUrl("acme/shop", 7), headSha: head } as Change;
  expect(hash(reviewPrompt(set, change, undefined, null, undefined)))
    .toBe("4ac1760e2b8cd49ef1e19d08c4cfcddacb62dd79a908d8eb177838164c918b85");
  const directReview = reviewPrompt(set, { ...change, prNumber: 1_000_000_012, prUrl: prUrl(change.repo, 1_000_000_012) }, undefined, null, undefined);
  expect(directReview).toContain("acme/shop C12");
  expect(directReview).not.toMatch(/gh pr|1000000012/);
  const other = renderTaskPrompt(set, { ...input, git: gitTools([repoRow(origin)], task) });
  expect(other.first).toContain(task.prompt);
});

test("a writer can hand in, inspect and withdraw its GitHub PR, never somebody else's", async () => {
  const f = fixture("acme/shop");
  const ready = { ...open, action: "ready" };
  expect(await f.call(ready)).toMatchObject({ number: 7, url: f.url, next: expect.stringContaining("#7") });
  expect(await f.call({ action: "view", change: "#7" })).toMatchObject({ title: "Orders" });
  await expect(f.call({ action: "view", change: "C7" })).rejects.toThrow("self-hosted");
  f.ports.host = () => ({ ...f.host, close: async (...args) => { f.writes.push(args); } });
  const owner = f.ports.assigned;
  f.ports.assigned = () => ({ ...task, taskId: "T2" });
  for (const action of ["edit", "withdraw", "comment"]) {
    await expect(f.call({ action, change: "#7", body: "bad" })).rejects.toThrow("assigned");
  }
  for (const action of ["merge", "approve", "release"]) await expect(f.call({ action, change: "#7" })).rejects.toThrow("incomplete");
  expect(f.writes).toHaveLength(1);
  f.ports.assigned = owner;
  expect(await f.call({ action: "withdraw", change: f.url })).toEqual({ url: f.url, withdrawn: true });
  expect(f.writes[1]).toEqual(["acme/shop", 7, "Withdrawn by its writer."]);
  f.pull.state = "closed";
  f.ports.latest = () => ({ ...task, state: "abandoned" } as unknown as Change);
  f.ports.host = () => ({ ...f.host, reopen: async (...args) => { f.writes.push(args); f.pull.state = "open"; } });
  expect(await f.call(ready)).toMatchObject({ number: 7 });
  expect(f.writes[2]).toEqual(["acme/shop", 7, "Handed in again by its writer."]);
});

test("both draft mutations use the PR's GitHub App installation", async () => {
  const repo = "acme/shop";
  const calls: (string | undefined)[] = [];
  let draft = true;
  const github = new TrainGitHub({
    async run(args) {
      calls.push(repoOf(args));
      const answer = args.includes("graphql") ? { data: {} } : { ...fixture(repo).pull, node_id: "PR_7", draft };
      return { exitCode: 0, stdout: `HTTP/2 200 OK\r\n\r\n${JSON.stringify(answer)}`, stderr: "" };
    },
  }, { expect() {}, forget() {}, touch() {}, fail() {} }, Date.now, async () => {});
  await github.editPull(repo, 7, [["draft", "false"]]);
  draft = false;
  await github.editPull(repo, 7, [["draft", "true"]]);
  expect(calls).toEqual([repo, repo, repo, repo]);
});
