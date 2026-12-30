import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChangeThread } from "fleetd/contracts";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { openFindings } from "fleetd/hub/reviews/people_rules";
import { mergeLine, targetFor, waitingMerge } from "fleetd/hub/tasks/ci_rules";
import { ownNumber, prUrl } from "fleetd/shared/git_host";
import { GithubError } from "../../src/github/index.ts";
import { ciGithub, PassLimit, read, upstream, waitCi } from "../../src/tasks/ci_wait.ts";
import { executors } from "../../src/tasks/executor/index.ts";
import { tasks } from "../../src/tasks/tasks.ts";
import { prPorts } from "../../src/tasks/pr_ports.ts";
import { GithubRateLimited, REVIEW_TASKS } from "../../src/train/host.ts";
import { leadCalls } from "../../src/train/lead_calls.ts";
import { withOwn } from "../../src/train/own_host.ts";
import * as own from "../../src/train/own.ts";
import { PEOPLE_JOB, peopleJob, savePeople, schedulePeople } from "../../src/train/people.ts";
import { defaultThreads } from "../../src/train/threads.ts";
import { bySystem, viewing } from "../../src/viewer.ts";
import { database, instance, type TestDb } from "../harness.ts";
import { GitStandin } from "./git_standin.ts";
import { seedTrainTeam, simulated } from "./standin.ts";

let db: TestDb;
beforeAll(async () => void (db = await database()));
afterAll(async () => await db?.drop());

const repo = "acme/web";
const branch = "agent-a";
const ready = { action: "ready", branch, base: "main", title: "Cart", body: "Tested checkout" };

async function writer(one: Awaited<ReturnType<typeof instance>>, root: string, name: string) {
  const { service } = one;
  const { teamId: team, projectRef, author, workstreamId } = await seedTrainTeam(db, one, service.clock, name);
  const git = new GitStandin(root, repo, () => service.clock.now(), 0);
  await git.init({ a: "one" });
  const github = withOwn(git.github, git.own);
  const caller: LeadCaller = { agent: { kind: "task", taskId: author }, projectRef, threadId: "writer", by: "writer" };
  const threads = defaultThreads();
  threads.github.list = async () => [];
  const handler = leadCalls({ github, threads, host: simulated, reviewers: REVIEW_TASKS }).pull_request!;
  const call = (args: Record<string, unknown>, who = caller) => handler(service, team, who, { op: "pull_request", ...args });
  const running = { state: "running", branch, threadRef: { ...projectRef, threadId: "writer" } };
  await db.admin`update tasks set state = 'running', data = data || ${running}::jsonb where team_id = ${team} and data ->> 'taskId' = ${author}`;
  await db.admin`insert into repos (team_id, n, machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key, base)
    values (${team}, 99, 'm1', 'p1', 'web', 'm1', 'p1', 'github.com/acme/web', 'main')`;
  return { service, team, projectRef, author, workstreamId, git, github, caller, call, running };
}

function withWriter(name: string, run: (w: Awaited<ReturnType<typeof writer>>) => Promise<void>) {
  return viewing(bySystem("train test"), async () => {
    const root = mkdtempSync(join(tmpdir(), "writer-"));
    const one = await instance(db, "writer");
    try {
      await run(await writer(one, root, name));
    } finally {
      await one.stop();
      rmSync(root, { force: true, recursive: true });
    }
  });
}

for (const draft of [true, false]) test(`view reads current review summaries on a ${draft ? "draft" : "PR"} for the writer alone`, () =>
  withWriter(draft ? "draft" : "summary", async ({ service, team, git, github, call, author }) => {
    await git.push(branch, await git.commit(await git.tip("main"), { a: "two" }, "cart"));
    await call({ ...ready, draft });
    const url = prUrl(repo, 1);
    const body = "Check the minimum quantity";
    const review = { databaseId: 7, state: "CHANGES_REQUESTED", author: { login: "sam" }, authorAssociation: "MEMBER", body, url };
    const pull = { reviews: { nodes: [review] }, reviewThreads: { nodes: [] } };
    git.github.people = async () => ({ repository: { p1: pull } });
    github.reviewDecision = async () => "CHANGES_REQUESTED";
    const view = { action: "view", change: "#1" };
    expect(await call(view)).toMatchObject({ draft, threads: [], people: [{ by: "sam", said: [{ by: "sam", text: body }] }] });
    await service.db.transaction(team, tx => savePeople(tx, url, service.clock.now(), openFindings(pull)));
    review.state = "DISMISSED";
    github.reviewDecision = async () => undefined;
    expect(await call(view)).toMatchObject({ people: [] });
    github.people = async () => { throw new Error("reviewers must not read other reviews"); };
    await db.admin`update tasks set data = data || ${{ kind: "review", pr: url }}::jsonb where team_id = ${team} and data ->> 'taskId' = ${author}`;
    expect(await call(view)).not.toHaveProperty("people");
  }));

test("view reads earlier review summaries in order while the train polls once", () => withWriter("pages", async ({ git, github, call, service, team }) => {
  await git.push(branch, await git.commit(await git.tip("main"), { a: "two" }, "cart"));
  const { url } = await call(ready);
  const request = { databaseId: 1, state: "CHANGES_REQUESTED", author: { login: "sam" }, authorAssociation: "MEMBER", body: "Fix the total", url };
  const comment = { ...request, state: "COMMENTED", author: { login: "kim" }, body: "Thanks" };
  const reviews = [request, ...Array.from({ length: 99 }, (_, i) => ({ ...comment, databaseId: i + 2 }))];
  const reads: unknown[] = [];
  let missing = false;
  git.github.people = async (_s, _t, _r, numbers, before) => {
    reads.push({ numbers, before });
    if (missing && before?.reviews) return { repository: {} };
    const end = Number(before?.reviews ?? reviews.length);
    const start = Math.max(0, end - 100);
    const pageInfo = before && { hasPreviousPage: start > 0, startCursor: String(start) };
    return { repository: { p1: { reviews: { nodes: reviews.slice(start, end), pageInfo }, reviewThreads: { nodes: [] } } } };
  };
  const view = { action: "view", change: "#1" };
  const sam = { by: "sam", said: [{ text: request.body }] };
  github.reviewDecision = async () => "CHANGES_REQUESTED";
  expect(await call(view)).toMatchObject({ people: [sam] });
  reviews.push({ ...comment, databaseId: 101 });
  expect(await call(view)).toMatchObject({ people: [sam] });
  expect(reads).toEqual([{ numbers: [1], before: {} }, { numbers: [1], before: {} }, { numbers: [1], before: { reviews: "1" } }]);

  reads.length = 0;
  const job = peopleJob({ github, host: simulated, reviewers: REVIEW_TASKS }, async () => {});
  const jobId = await service.db.transaction(team, async tx => {
    await tx`update changes set state = 'reviewing', data = data || '{"state":"reviewing"}'::jsonb where repo = ${repo}`;
    await schedulePeople(tx, repo, service.clock.now());
    return (await tx<{ head: string }[]>`select head from train_waits where kind = 'train_people'`)[0]!.head;
  });
  await job.outside({ service, team, clock: service.clock }, { jobId, kind: PEOPLE_JOB, data: { repo }, attempts: 1 });
  expect(reads).toEqual([{ numbers: [1], before: undefined }]);

  github.reviewDecision = async () => undefined;
  reviews[100] = { ...request, databaseId: 101, author: { login: "lee" }, body: "Fix the tax" };
  expect(await call(view)).toMatchObject({ people: [sam, { by: "lee" }] });
  for (const state of ["APPROVED", "DISMISSED"]) {
    reviews[100] = { ...request, databaseId: 101, state };
    expect(await call(view)).toMatchObject({ people: [] });
  }
  missing = true;
  await expect(call(view)).rejects.toMatchObject({ code: "failed", message: "GitHub didn't return the reviews for acme/web#1." });
  reviews.length = 0;
  github.reviewDecision = async () => "CHANGES_REQUESTED";
  expect(await call(view)).not.toHaveProperty("message");
}));

test("a new PR opens without reading or comparing the base first", () => withWriter("opening", async ({ git, github, call }) => {
  await git.push(branch, await git.commit(await git.tip("main"), { a: "two" }, "cart"));
  const calls: string[] = [];
  const { branchSha, pullsFrom, contains, openPull } = github;
  github.branchSha = async (...args) => { calls.push("branchSha " + args[3]); return branchSha(...args); };
  github.pullsFrom = async (...args) => { calls.push("pullsFrom"); return pullsFrom(...args); };
  github.contains = async (...args) => { calls.push("contains"); return contains(...args); };
  github.openPull = async (...args) => {
    expect(calls).toEqual(["branchSha " + branch, "pullsFrom"]);
    return openPull(...args);
  };
  expect(await call(ready)).toMatchObject({ number: 1 });
}));

test("log keeps the check link when GitHub cannot supply a log", () => withWriter("logs", async ({ git, github, call }) => {
  await git.push(branch, await git.commit(await git.tip("main"), { a: "two" }, "cart"));
  await call(ready);
  const url = "https://example.com/check";
  github.checks = async () => ({ runs: [{ id: 8, name: "test", conclusion: "failure", status: "completed", html_url: url }], statuses: [] });
  for (const error of [new GithubError("Not Found", 404), new GithubError("Gone", 410), new Error("the log is over 16 MiB")]) {
    github.jobLog = async () => { throw error; };
    expect(await call({ action: "log", change: "#1", job: "8:test" })).toEqual({ url, message: "No log is available for this check." });
  }
}));

test("PR errors explain how to fix the branch or number", () => withWriter("refused", async ({ git, github, call }) => {
  const tip = await git.commit(await git.tip("main"), { a: "two" }, "cart");
  await git.push(branch, tip);
  await git.push("other", tip);
  github.openPull = async () => { throw new GithubError("Validation Failed", 422); };
  await expect(call({ ...ready, base: "missing" })).rejects.toMatchObject({ code: "invalid", message: expect.stringContaining("no branch missing"), fix: expect.any(String) });
  await expect(call({ ...ready, base: "other" })).rejects.toMatchObject({ code: "invalid", message: expect.stringContaining("adds nothing"), fix: expect.any(String) });
  await expect(call(ready)).rejects.toMatchObject({ code: "invalid", fix: expect.stringContaining("base") });
  for (const action of ["view", "log"]) await expect(call({ action, change: "#17" })).rejects.toMatchObject({ code: "not_found", fix: expect.stringContaining("number") });
  expect(git.pulls.size).toBe(0);
}));

for (const direct of [false, true]) test(`writer's change tool through ${direct ? "fleetd" : "a PR"}`, () =>
  withWriter(direct ? "local" : "pull", async ({ service, team, projectRef, author, workstreamId, git, github, caller, call, running }) => {
    if (direct) await db.admin`insert into repo_landing (team_id, repo, how) values (${team}, ${repo}, 'fleetd')`;
    await expect(call(ready, { ...caller, threadId: "elsewhere" })).rejects.toThrow("own change");
    await expect(call(ready, { ...caller, agent: { kind: "lead" } })).rejects.toThrow("own change");
    await expect(call(ready)).rejects.toThrow("no branch");
    const tip = await git.commit(await git.tip("main"), { a: "two" }, "cart");
    await git.push(branch, tip);
    await git.push("other", tip);
    await expect(call({ ...ready, branch: "other" })).rejects.toThrow("agent's branches");
    expect(await service.db.transaction(team, tx => own.open(tx, repo))).toHaveLength(0);
    const number = direct ? ownNumber(1) : 1;
    const change = direct ? "C1" : "#1";
    const url = prUrl(repo, number);
    let paused = false;
    let stale = true;
    executors(service).call = async (_team, machine, _op, request) => {
      if (request.op !== "changes" || request.sessionId !== caller.threadId || machine !== "m1") throw new Error("Wrong session");
      if (request.resumeAutoPush === branch) paused = false;
      if (request.pushed) paused = true;
      return { kind: "changes", paths: [], pushed: { branch, head: stale ? "old" : (await git.tip(branch))! } };
    };
    if (direct) {
      await expect(call(ready)).rejects.toThrow("pushed worktree");
      expect(paused).toBeFalse();
      expect(await service.db.transaction(team, tx => own.open(tx, repo))).toHaveLength(0);
    }
    stale = false;
    const answer = await call(ready);
    expect(paused).toBe(direct);
    expect(answer).toMatchObject({ number, url, state: "queued" });
    expect(answer.next).toContain(change);
    expect((await call(ready)).number).toBe(number);
    expect(git.pulls.size).toBe(direct ? 0 : 1);
    for (const action of ["merge", "release", "approve", "hold", "undo"]) await expect(call({ action, change })).rejects.toThrow("incomplete");
    await db.admin`update changes set data = data || '{"taskId":"T999"}'::jsonb where team_id = ${team}`;
    for (const action of ["edit", "comment", "withdraw"]) await expect(call({ action, change, body: "bad" })).rejects.toThrow("own change");
    await expect(call(ready)).rejects.toThrow("another writer");
    await db.admin`update changes set data = data || ${{ taskId: author }}::jsonb where team_id = ${team}`;
    if (!direct) return;
    expect(await prPorts().branchPr(service, team, "github.com/acme/web", branch, author)).toBe(url);
    await call({ action: "edit", change, title: "Updated", draft: true });
    await call({ action: "comment", change, body: "Done" });
    const view = await call({ action: "view", change: url });
    expect(view).toMatchObject({ title: "Updated", draft: true, threads: [{ comments: [{ by: { agent: { taskId: author } }, text: "Done" }] }] });
    await expect(call({ action: "edit", change, base: "other" })).rejects.toThrow("adds nothing");
    expect(await call({ action: "view", change })).toMatchObject({ state: "open", base: { ref: "main" } });
    await call({ action: "edit", change, draft: false });
    for (const merged of [false, true]) expect(await waitCi(service, team, caller, { url, merged })).toMatchObject({ url });
    const target = targetFor(url, true);
    if (target.kind !== "pr") throw new Error("expected a change");
    const limit = new PassLimit();
    expect((await read(service, team, target, limit)).kind).toBe("running");
    expect(view.checks).toEqual([]);
    // A lost reply blocks retargeting only while the original write can still succeed.
    for (const action of ["edit", "ready", "landed"]) {
      const part = `${branch}-lost-${action}`;
      const before = await git.tip("main");
      await git.push(part, await git.commit(before, { c: "mine" }, "mine"));
      const submitted = await call({ ...ready, branch: part });
      const n = submitted.number as number;
      await github.rebase(service, team, repo, await github.pull(service, team, repo, n), false);
      const attempt = (await github.pull(service, team, repo, n)).head.sha;
      git.beforeAdvance = async () => { throw new GithubError("unavailable", 503); };
      await expect(github.merge(service, team, repo, n, attempt, "squash")).rejects.toThrow("unavailable");
      git.beforeAdvance = undefined;
      const move = () => call(action === "edit" ? { action, change: submitted.url, base: "other" } : { ...ready, branch: part, base: "other" });
      await expect(move()).rejects.toThrow("confirmation");
      if (action === "landed") {
        await git.push("main", attempt);
        await expect(move()).rejects.toThrow("already landed");
        expect(await call({ action: "view", change: submitted.url })).toMatchObject({ state: "merged", base: { ref: "main" } });
        continue;
      }
      await git.push("main", await git.commit(before, { c: action }, "conflict"));
      await move();
      expect(await call({ action: "view", change: submitted.url })).toMatchObject({ state: "open", base: { ref: "other" } });
      expect(await service.db.transaction(team, tx => own.pending(tx, repo, n))).toHaveLength(0);
    }
    ciGithub(service).train = github;
    await github.rebase(service, team, repo, await github.pull(service, team, repo, number), false);
    const landing = (await github.pull(service, team, repo, number)).head.sha;
    expect(landing).not.toBe(tip);
    // A previous landing attempt is evidence only for the base the train tried to advance.
    const main = await git.tip("main");
    for (const action of ["edit", "ready"]) {
      const part = `${branch}-${action}`;
      const stack = `stack-${action}`;
      await git.push(part, tip);
      const submitted = await call({ ...ready, branch: part });
      const n = submitted.number as number;
      await github.rebase(service, team, repo, await github.pull(service, team, repo, n), false);
      const attempt = (await github.pull(service, team, repo, n)).head.sha;
      await git.push(stack, await git.commit(attempt, { b: "stacked" }, "stack"));
      const fix = await git.commit(tip, { a: "fixed" }, "fix");
      git.beforeAdvance = async () => {
        await git.push(part, fix);
        throw new GithubError("Writer pushed", 409);
      };
      await expect(github.merge(service, team, repo, n, attempt, "squash")).rejects.toThrow("Head branch was modified");
      git.beforeAdvance = undefined;
      const stored = () => service.db.transaction(team, tx => own.get(tx, repo, n));
      expect((await stored())?.tried).toContain(attempt);
      await call(action === "edit" ? { action, change: submitted.url, base: stack } : { ...ready, branch: part, base: stack });
      expect(await call({ action: "view", change: submitted.url })).toMatchObject({ state: "open", base: { ref: stack }, head: { sha: fix } });
      expect((await stored())?.landedSha).toBeUndefined();
      expect(await git.tip("main")).toBe(main);
    }
    git.requires = ["test"];
    github.checks = async (_, _team, _repo, sha) => {
      expect(sha).toBe(landing);
      return { runs: [{ id: 8, name: "test", conclusion: "failure", status: "completed" }], statuses: [] };
    };
    expect(await read(service, team, target, limit)).toMatchObject({ kind: "finished", failing: ["test"] });
    // An advance of main leaves these results visible until the train prepares another landing.
    await git.push("main", await git.commit(main, { b: "another change" }, "advance main"));
    expect(await read(service, team, target, limit)).toMatchObject({ kind: "finished", failing: ["test"] });
    github.jobLog = async () => "failed";
    await expect(call({ action: "log", change, job: "7:test" })).rejects.toThrow("incomplete");
    expect(await call({ action: "log", change, job: "8:test" })).toMatchObject({ tail: "failed" });
    const blocked = new PassLimit();
    const reset = service.clock.now() + 60_000;
    github.checks = async () => { throw new GithubRateLimited(reset); };
    await expect(read(service, team, target, blocked)).rejects.toThrow("rate limit");
    expect(blocked.untilMs).toBe(reset);
    expect(blocked.nextIn(service.clock.now())).toBe(60);
    github.checks = async () => ({ runs: [{ id: 8, name: "test", conclusion: "success", status: "completed" }], statuses: [] });
    expect(await read(service, team, target, limit)).toMatchObject({ kind: "finished", failing: [] });
    await git.push(branch, await git.commit(tip, { a: "three" }, "fix"));
    expect(await read(service, team, target, limit)).toMatchObject({ kind: "running" });
    const status = async () => waitingMerge(await upstream(service, team, target, limit));
    expect((await status()).kind).toBe("pending");
    await github.addLabel(service, team, repo, number, "hold");
    await call({ action: "withdraw", change });
    expect((await status()).kind).toBe("over");
    await db.admin`delete from repo_landing where team_id = ${team}`;
    expect(await call(ready)).toMatchObject({ number, url });
    expect((await service.db.transaction(team, tx => own.get(tx, repo, number)))?.labels).toContain("hold");
    expect(paused).toBeTrue();
    expect(git.pulls.size).toBe(0);
    const replacement = await tasks(service.db, service.clock).create(team, { projectRef, workstreamId, title: "Take over", kind: "write", prompt: "Fix it." });
    const second: LeadCaller = { ...caller, agent: { kind: "task", taskId: replacement.taskId }, threadId: "second" };
    const takeover = { ...running, pr: url, threadRef: { ...projectRef, threadId: second.threadId } };
    await db.admin`update tasks set state = 'running', data = data || ${takeover}::jsonb where team_id = ${team} and data ->> 'taskId' = ${replacement.taskId}`;
    for (const action of ["edit", "comment", "withdraw"]) await expect(call({ action, change, body: "bad" })).rejects.toThrow("own change");
    await expect(call(ready)).rejects.toThrow("another writer");
    await call({ action: "edit", change, title: "Revised" }, second);
    await call({ action: "comment", change, body: "Fixed", replyTo: (view.threads as ChangeThread[])[0]!.id }, second);
    const revised = await call({ action: "view", change }, second);
    expect(revised.title).toBe("Revised");
    expect((revised.threads as ChangeThread[])[0]!.comments[1]!.by.agent?.taskId).toBe(replacement.taskId);
    expect(await call({ action: "withdraw", change }, second)).toMatchObject({ withdrawn: true });
    await db.admin`update changes set data = data || '{"state":"merged"}'::jsonb, state = 'merged' where team_id = ${team}`;
    expect(mergeLine(url, await status(), true)).toContain("C1 has merged");
  }));
