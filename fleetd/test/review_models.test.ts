// Real train, SQLite and git; only the model calls and GitHub are fakes.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { callOf } from "../src/cli/agent_mcp/index.ts";
import { decodeLeadCall } from "../src/hub/api/decode.ts";
import { Hub } from "../src/hub/api/hub.ts";
import { leadWakes, type Trigger } from "../src/hub/api/leads.ts";
import { ClaudeAccountStore } from "../src/hub/claude_accounts/index.ts";
import { executors } from "../src/hub/executor/index.ts";
import { found } from "../src/hub/executor/sessions.ts";
import { link } from "../src/hub/link/index.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { bindInput, inputOrigin } from "../src/hub/leads/inputs.ts";
import { leads } from "../src/hub/leads/index.ts";
import { Debouncer } from "../src/hub/leads/lead_wakes.ts";
import { leadWiring } from "../src/hub/leads/ports.ts";
import { LeadRecords, threadOf } from "../src/hub/leads/records.ts";
import { renderLeadStart } from "../src/hub/leads/prompt.ts";
import { leadModels, offered } from "../src/hub/projects/picks.ts";
import { prompts } from "../src/hub/prompts/store.ts";
import { leadCalls } from "../src/hub/lead_calls/index.ts";
import { WriteQueue } from "../src/hub/queue/index.ts";
import { getCouncil, listRounds } from "../src/hub/reviews/council_store.ts";
import { openFindings, replacementModel, replanError, type ReviewDecision, unchangedFindings } from "../src/hub/reviews/plan.ts";
import { latest, openBlocking, reviewRead } from "../src/hub/reviews/read.ts";
import { reviewCanResume, runOf, saveRun } from "../src/hub/reviews/run.ts";
import { withReviews } from "../src/hub/reviews/service.ts";
import { prKey, type MustFixAnswer, type ReviewFinding } from "../src/hub/reviews/verdict_input.ts";
import { registerLeadCalls } from "../src/hub/train/calls.ts";
import { NEEDS_YOU_PREFIX } from "../src/hub/train/notes.ts";
import { HubHost } from "../src/hub/train/hub_host.ts";
import type { Change, Task } from "../src/shared/contracts.ts";
import { CAP_CLAUDE_ACCOUNTS, CAP_EXACT_REVIEW } from "../src/shared/node_link.ts";
import type { SessionLaunch } from "../src/shared/sessions.ts";
import { assignedReviewer, hubTaskPorts } from "../src/hub/tasks/ports.ts";
import { leadCall } from "../src/hub/tasks/calls.ts";
import { FakePorts, tasksKit, until } from "./tasks-kit.ts";
import { project, workstream } from "./work-kit.ts";
import { Tasks } from "../src/hub/tasks/index.ts";
import { slots } from "../src/hub/slots/index.ts";
import { UsageState } from "../src/hub/usage/state.ts";
import { nodeTurn, turnFor } from "./lead-input.ts";
import { git, Kit, PROJECT, REPO } from "./train_kit.ts";

setDefaultTimeout(30_000);
const pair = ["claude-opus-5-5", "gpt-6.3-astra"].map(model => ({ model, effort: "high" as const }));
const kits: Kit[] = [];
afterEach(() => { for (const k of kits.splice(0)) k.done(); });
const bug = (claim: string): ReviewFinding => ({ severity: "blocking", claim, path: "a.ts", line: 1, evidence: `trace: ${claim}` });

function lab() {
  const k = new Kit();
  kits.push(k);
  k.host.picked = pair.map(pick => ({ ...pick, fast: false }));
  let reviews = withReviews(k.train, k.host);
  const start = async () => {
    k.pr(32, "fleetd/T32-a", { "a.ts": "export const a = 1;\n" }, { body: "Do not show reviewers this.\nUnsure: refunds" });
    return k.enqueue(32);
  };
  const change = () => k.change(32);
  const run = () => runOf(k.db.conn, change().changeId)!;
  const write = (taskId: string, findings: ReviewFinding[] = [], resolved?: MustFixAnswer[], sha = change().headSha) => {
    const blocking = findings.filter(f => f.severity === "blocking").length;
    const data = { taskId, prHeadSha: sha, blocking, nonBlocking: findings.length - blocking, summary: "Checked the complete diff against the goal and ran the focused tests.", findings, resolved };
    k.db.conn.query("INSERT INTO review_verdicts (task_id, pr_key, sha, blocking, at_ms, data) VALUES (?, ?, ?, ?, 0, ?)")
      .run(taskId, prKey(change().prUrl), sha, blocking, JSON.stringify(data));
  };
  const report = async (id: string, findings: ReviewFinding[] = [], resolved?: MustFixAnswer[]) => {
    write(id, findings, resolved);
    await reviews.handle({ seq: 1, eventType: "review.verdict", data: { taskId: id } });
  };
  const decide = (action: ReviewDecision["action"], extra: Partial<ReviewDecision> = {}) => ({
    action, repo: REPO, number: 32, headSha: change().headSha, request: run().pending!.request, ...extra,
  });
  return { k, start, change, run, write, report, decide, get reviews() { return reviews; }, restart() { reviews = withReviews(k.train, k.host); } };
}

test("cloud #1737: fresh demands on untouched lines cannot keep restarting review after each fix", async () => {
  const removed = [1, 2, 3].map(line => ({ ...bug("removed guard"), line }));
  const deletionNotes = (after?: string) => unchangedFindings(removed, "before", "after", async (_, sha) =>
    sha === "before" ? "start\nguard\ncharge\n" : after);
  expect(await deletionNotes("start\ncharge\n")).toEqual([0, 2]);
  expect(await deletionNotes("start\nguard\n")).toEqual([0]);
  expect(await deletionNotes()).toEqual([]);
  const fixture = lab();
  const { k, report, change, run } = fixture;
  k.host.picked = k.host.picked.slice(0, 1);
  k.pr(32, "fleetd/T32-a", { "a.ts": "export const a = 1;\noriginal\n" });
  const first = await k.enqueue(32);
  await report("T50", [bug("original")]);
  k.pr(32, first.branch, { "a.ts": "export const a = 1;\nsecond\n" });
  await k.train.refresh(REPO);
  await report("T51", [bug("late demand"), { ...bug("new defect"), endLine: 2 }], [{ id: "M1", status: "open" }]);
  expect(openFindings(run()).map(f => f.claim)).toEqual(["original", "new defect"]);
  expect(k.host.wakes).toEqual([expect.stringContaining("late demand")]);
  k.pr(32, first.branch, { "a.ts": "export const a = 1;\nfixed\n" });
  await k.train.refresh(REPO);
  await report("T52", [bug("another late demand"), { severity: "blocking", claim: "unlocated" }],
    ["M1", "M2"].map(id => ({ id, status: "fixed" })));
  expect(run().settled?.map(f => f.bucket)).toEqual(["note", "note"]);
  expect(latest(k.db, first.prUrl, { run: run() })[0]?.items?.map(item => item.severity)).toEqual(["nonBlocking", "nonBlocking"]);
  expect(fixture.reviews.gateReady(change())).toBe(true);
  expect(change().reviews[0]).toMatchObject({ blocking: 0, nonBlocking: 2 });
  const github = k.train.github;
  const file = (path: string, sha: string) => github.reviewFile(REPO, path, sha);
  const base = await github.branchSha(REPO, "main");
  expect(await unchangedFindings([bug("new file defect")], base, change().headSha, file)).toEqual([]);
  const missing = "f".repeat(40);
  expect(await unchangedFindings([bug("late demand")], missing, change().headSha, file)).toEqual([0]);
});

test("only a falling must-fix count extends the cap, one round at a time", async () => {
  const { k, start, report, run } = lab();
  k.host.picked = k.host.picked.slice(0, 1);
  const first = await start();
  const council = () => getCouncil(k.db.conn, first.changeId)!;
  await report("T50", [bug("first"), bug("second")]);
  for (const round of [2, 3, 4]) {
    k.pr(32, first.branch, { "a.ts": `revision ${round}\n` });
    await k.train.refresh(REPO);
    await report(`T${49 + round}`, [], run().earlier.map(({ id }) => ({ id: id!, status: round === 3 && id === "M1" ? "fixed" : "open" })));
    if (round === 3) {
      expect(council().extraRounds).toBe(1);
      expect(council().needsYou).toBeUndefined();
      expect(k.host.sends).toHaveLength(3);
    }
  }
  expect(council()).toMatchObject({ extraRounds: 1, needsYou: { limit: "rounds" } });
  expect(k.host.wakes).toEqual([expect.stringContaining("review_choose")]);
});

test("usage and credit outages replace only discretionary reviewers at equal effort, once", async () => {
  const { k, start, reviews, run, report, change } = lab();
  Object.assign(k.host, { reviewFallback: () => ({ picks: pair.map(pick => pick.model), models: k.host.offeredModels() }) });
  expect(replacementModel(pair[0]!, [pair[0]!, { ...pair[1]!, mandate: "exact" }], [], k.host.offeredModels(), new Set())).toBeUndefined();
  expect(replacementModel(pair[0]!, pair, [], k.host.offeredModels(), new Set([pair[1]!.model]))).toBeUndefined();
  expect(replacementModel(pair[0]!, [pair[0]!], [], k.host.offeredModels(), new Set())).toBe(pair[1]!.model);
  k.host.assignedReviewers = () => [undefined, undefined, "required" as const].map(mandate => ({ ...k.host.picked[0]!, mandate }));
  const first = await start();
  Object.assign(k.host.tasks.get("T50")!, { state: "idle", parked: true });
  Object.assign(k.host.tasks.get("T51")!, { state: "failed", resultTail: "Your credit balance is too low" });
  Object.assign(k.host.tasks.get("T52")!, { state: "queued", parked: true });
  await reviews.again(first);
  expect(k.host.spawns.slice(3).map(s => [s.model, s.reasoning])).toEqual([[pair[1]!.model, "high"], [pair[1]!.model, "high"]]);
  expect(k.host.task("T50")?.state).toBe("cancelled");
  expect(run().slots[2]).toMatchObject({ taskId: "T52", mandate: "required" });
  await report("T53");
  await report("T54");
  expect(reviews.gateReady(change())).toBe(false);
  await report("T52");
  expect(reviews.gateReady(change())).toBe(true);
  await reviews.posted();
  const comment = k.gh.pulls.get(32)!.comments.join("\n");
  for (const pick of pair) expect(comment).toContain(pick.model);
});

test("a fresh bot with no instructions can assign its one usable model to an independent clean review", async () => {
  const k = tasksKit();
  try {
    const { projectRef } = k.lead;
    const set = prompts(k.hub.db).current(projectRef);
    expect(set.instructions).toEqual([]);
    const served = { claude: new Set([pair[0]!.model]) };
    const choices = offered(k.hub, served);
    expect(choices).toHaveLength(1);
    const model = choices[0]!;
    const lead = renderLeadStart(set, projectRef, "Shop", leadModels(k.hub, projectRef, served), "", "", "", undefined);
    expect(lead.system).toContain(`\`${model.id}\``);
    expect(lead.system).toContain("one capable reviewer");
    expect(lead.system).toContain("a second perspective");
    expect(lead.system).toContain("separate session");

    const pick = { model: model.id, effort: model.defaultEffort };
    const call = decodeLeadCall(callOf("lead", "spawn_agent", {
      workstreamId: k.w.workstreamId, title: "Refund totals", prompt: "Fix the refund total", reviewers: [pick],
    }));
    const { task } = await leadCall(k.hub, k.t, { ...k.lead, agent: { kind: "lead" } }, call as never) as { task: Task };
    expect(k.ports.launches[0]!.request.systemPrompt).toContain("smallest fix");
    expect(k.ports.launches[0]!.request.systemPrompt).toContain("unrelated work");
    const assigned = new HubHost(k.hub).assignedReviewers({ projectRef, taskId: task.taskId, workstreamId: task.workstreamId, branch: task.branch } as Change)!;
    expect(assigned).toEqual([{ ...pick, funding: [null] }]);
    const l = lab();
    l.k.host.picked = assigned.map(p => ({ ...p, fast: false }));
    const change = await l.start();
    expect(l.k.host.spawns).toHaveLength(1);
    expect(l.k.host.spawns[0]).toMatchObject({ model: pick.model, reasoning: pick.effort });
    const reviewer = l.run().slots[0]!.taskId!;
    expect(reviewer).not.toBe(change.taskId);
    await l.report(reviewer);
    expect(l.reviews.gateReady(l.change())).toBe(true);
    expect(l.k.host.wakes).toHaveLength(0);
  } finally { k.hub.shutdown.abort(); }
});

test("the lead's exact choices survive MCP, task creation and multiple PRs; neither tool accepts a worker", async () => {
  const k = tasksKit();
  const reviewers = [{ ...pair[0]!, mandate: "required" as const }];
  const input = { workstreamId: k.w.workstreamId, title: "Tax", prompt: "Fix the refund", reviewers };
  const decoded = decodeLeadCall(callOf("lead", "spawn_agent", input));
  expect(decoded).toMatchObject({ reviewers });
  expect(() => callOf("worker", "review_plan", {})).toThrow();
  expect(() => callOf("worker", "spawn_agent", input)).toThrow();
  await expect(k.spawn("bad", "write", { reviewers: [{ model: "not-offered", effort: "high" }] })).rejects.toThrow("Unavailable");
  const writer = await k.spawn("Tax", "write", { reviewers });
  for (const prNumber of [7, 8]) {
    const branch = prNumber === 7 ? writer.branch : `${writer.branch}-2`;
    const change = { prNumber, branch, workstreamId: k.w.workstreamId, taskId: writer.taskId, projectRef: writer.projectRef } as Change;
    expect(new HubHost(k.hub).assignedReviewers(change)).toEqual(reviewers);
    expect(new HubHost(k.hub).assignedReviewers({ ...change, projectRef: PROJECT })).toBeUndefined();
    // A task result can end in a dependency URL. Its PR is not part of this writer's assignment.
    expect(new HubHost(k.hub).assignedReviewers({ ...change, branch: "dependency" })).toBeUndefined();
  }
  k.hub.shutdown.abort();
});

test("train review task completion doesn't start another lead turn", async () => {
  const k = tasksKit();
  const loop = k.t.run();
  try {
    const task = await k.spawn("Check tax", "review", { pr: `https://github.com/${REPO}/pull/7`, onReviewCreated: (id: string) => {
      k.hub.db.conn.query("INSERT INTO review_tasks (task_id, change_id, role, patch_id) VALUES (?, 'X1', 'reviewer', 'p')").run(id);
    } });
    const reviewer = { ...k.lead, agent: { kind: "task" as const, taskId: task.taskId } };
    await expect(leadCall(k.hub, k.t, reviewer, { op: "task_list" })).rejects.toThrow("independently");
    k.threadRow("s1", "completed", "Waiting for the benchmark to finish.");
    k.thread("thread.completed", "s1", { runId: "r1", endCause: "completed", toolCalls: 1 });
    await until(() => k.t.get(task.taskId)?.state === "done");
    expect(k.ports.wakes.filter(w => w.kind === "task_result")).toHaveLength(0);
  } finally { k.hub.shutdown.abort(); await loop; }
});

test("clean benchmark: two parallel reviewers, one round, no lead wake or checker; restart recovers missed verdict events", async () => {
  const l = lab();
  const spawn = l.k.host.spawnReview.bind(l.k.host);
  const both = Promise.withResolvers<void>();
  let started = 0;
  l.k.host.spawnReview = async input => {
    if (++started === 2) both.resolve();
    await both.promise;
    return spawn(input);
  };
  await l.start();
  expect(l.k.host.spawns.map(s => ({ model: s.model, effort: s.reasoning }))).toEqual(pair);
  for (const s of l.k.host.spawns) {
    expect(s.prompt).toContain("refunds");
    expect(s.prompt).not.toContain("Do not show reviewers this.");
    expect(s.routine).toBeUndefined();
  }
  await l.report("T50");
  expect(l.reviews.gateReady(l.change())).toBe(false);
  l.write("T51");
  l.restart();
  expect((await l.reviews.again(l.change())).kind).toBe("ready");
  expect(l.reviews.gateReady(l.change())).toBe(true);
  expect(l.k.host.wakes).toHaveLength(0);
  expect(l.k.host.spawns).toHaveLength(2);
  expect(listRounds(l.k.db.conn, l.change().changeId)).toHaveLength(1);
  expect(getCouncil(l.k.db.conn, l.change().changeId)?.snapshot?.lanes).toHaveLength(2);
});

test("missing plan survives absent lead and restart; only the owning lead can answer the current request once", async () => {
  const l = lab();
  l.k.host.assignedReviewers = () => undefined;
  const wake = l.k.host.wakeLead.bind(l.k.host);
  l.k.host.wakeLead = async () => { throw new Error("offline"); };
  const c = await l.start();
  expect(l.k.host.spawns).toHaveLength(0);
  const decision = l.decide("plan", { reviewers: pair });
  l.restart();
  l.k.host.wakeLead = wake;
  await l.reviews.again(c);
  expect(l.k.host.wakes).toHaveLength(1);
  const hub = new Hub({ home: l.k.dir, listen: { host: "127.0.0.1", port: 0 } }, l.k.db, l.k.clock);
  hub.area("merge_train", () => ({ train: l.k.train, reviews: l.reviews, host: new HubHost(hub) }));
  registerLeadCalls(hub);
  const lead = { projectRef: PROJECT, by: "lead", agent: { kind: "lead" as const } };
  const read = await leadCalls(hub).handler("review_read")!(lead, { op: "review_read", pr: c.prUrl });
  expect(read).toMatchObject({ prs: [{ decision: { request: decision.request, headSha: c.headSha } }] });
  await expect(l.reviews.decide({ ...PROJECT, projectId: "other" }, decision)).rejects.toThrow("this bot");
  await expect(l.reviews.decide(PROJECT, { ...decision, headSha: "stale" })).rejects.toThrow("changed");
  const call = decodeLeadCall(callOf("lead", "review_plan", decision));
  const starter = { personId: "p-ada", name: "Ada" };
  const { workstream } = new LeadRecords(hub.db).workstreamCreate({
    projectRef: PROJECT, title: "Refund", text: "Refund", channel: "lead", by: lead.by, at: c.createdAt, startedBy: starter,
  });
  expect(workstream.workstreamId).toBe(c.workstreamId);
  turnFor(hub, PROJECT, { personId: "p-bo", name: "Bo" });
  await expect(leadCalls(hub).handler("review_plan")!(lead, call as never)).rejects.toMatchObject({ code: "forbidden" });
  expect(l.k.host.spawns).toHaveLength(0);
  turnFor(hub, PROJECT, starter);
  await Promise.all([leadCalls(hub).handler("review_plan")!(lead, call as never), l.reviews.decide(PROJECT, decision)]);
  expect(l.k.host.spawns).toHaveLength(2);
  expect(l.run().pending).toBeUndefined();
});

function sharedSetup() {
  const l = lab();
  const at = new Date(l.k.clock.now()).toISOString();
  const hub = new Hub({ home: l.k.dir, listen: { host: "127.0.0.1", port: 0 } }, l.k.db, l.k.clock);
  const host = new HubHost(hub);
  hub.area("merge_train", () => ({ train: l.k.train, reviews: l.reviews, host }));
  registerLeadCalls(hub);
  project(hub, PROJECT);
  const order = workstream(hub, PROJECT, "Review");
  const ports = new FakePorts();
  ports.link(PROJECT.machineId);
  ports.workstreamOf = () => order;
  const tasks = hub.area("tasks", () => new Tasks(hub, ports));
  slots(hub).observeMachine(PROJECT.machineId, "devbox", { cpus: 16, load1: 0.1, memTotalBytes: 32 * 2 ** 30 });
  store(hub).machineUpsert({ machineId: PROJECT.machineId, name: "devbox", nodeVersion: "1", status: "online", lastSeenAt: at });
  l.k.host.spawnReview = request => host.spawnReview(request);
  const accounts = new ClaudeAccountStore(hub.db);
  accounts.putHubApi({ sealedOn: [{ machineId: PROJECT.machineId, fingerprint: "ab12cd34" }], updatedAt: at });
  accounts.setSettings({ membersUseHubApi: false });
  const lead = { projectRef: PROJECT, by: "lead", agent: { kind: "lead" as const } };
  const decide = (decision: ReviewDecision, threadId?: string) => leadCalls(hub).handler("review_plan")!({ ...lead, threadId }, decodeLeadCall(callOf("lead", "review_plan", decision)) as never);
  turnFor(hub, PROJECT, { personId: "p-bo", name: "Bo" });
  hub.db.conn.query("UPDATE people SET role = 'member' WHERE person_id = 'p-bo'").run();
  return { l, hub, ports, decide, accounts, host, tasks, lead, order };
}

async function sharedReview() {
  const setup = sharedSetup();
  setup.l.k.host.assignedReviewers = () => undefined;
  const change = await setup.l.start();
  expect(setup.order.workstreamId).toBe(change.workstreamId);
  return { ...setup, change };
}

function reviewNode(hub: Hub) {
  const calls: SessionLaunch[] = [];
  const executor = executors(hub);
  link(hub).can = (_, cap) => cap === CAP_EXACT_REVIEW || cap === CAP_CLAUDE_ACCOUNTS;
  executor.rememberRunner(PROJECT.machineId, { runner: "claude", supported: ">=2", versionOk: true, login: "logged_in" });
  executor.callPatient = async (_, operation, call) => {
    if (call.op !== "launch") throw new Error(`Unexpected ${operation}`);
    calls.push(call);
    const at = new Date(hub.clock.now()).toISOString();
    return { kind: "launched", summary: { sessionId: call.sessionId, projectId: call.projectId, title: "Review", status: "running",
      runtimeMode: call.runtimeMode, model: call.model!, effort: call.effort!, createdAt: at, updatedAt: at } };
  };
  return calls;
}

for (const access of ["eligible", "revoked", "removed", "revoked during preparation", "legacy", "legacy verdict", "verified verdict on legacy writer", "stopped", "scheduled", "personal"] as const) {
  test(`scheduled exact review checks the writer assignment's requester after admission and restart: ${access}`, async () => {
    const { l, hub, ports, accounts, host, tasks, lead, order } = sharedSetup();
    const { k } = l;
    accounts.setSettings({ membersUseHubApi: true });
    if (access === "scheduled") {
      const thread = threadOf(new LeadRecords(hub.db).leadGet(PROJECT)!);
      bindInput(hub, PROJECT, thread, "schedule", { kind: "order", workstreamId: order.workstreamId });
      nodeTurn(hub, thread, ["schedule"]);
    }
    if (access === "personal") {
      order.startedBy = { personId: "p-bo", name: "Bo" };
      hub.db.conn.query("UPDATE workstreams SET data = ? WHERE 'W' || n = ?").run(JSON.stringify(order), order.workstreamId);
      accounts.putSubscription("p-bo", { sealedOn: [{ machineId: PROJECT.machineId, fingerprint: "ab12cd34" }], connectedAt: order.createdAt });
    }
    const pick = { ...pair[0]!, mandate: "exact" as const };
    const call = decodeLeadCall(callOf("lead", "spawn_agent", {
      workstreamId: order.workstreamId, title: "Refund totals", prompt: "Fix the refund total", reviewers: [pick],
    }));
    const { task } = await leadCall(hub, tasks, lead, call as never) as { task: Task };
    const funding = access === "scheduled" || access === "personal" ? undefined : ["p-bo"];
    expect(ports.launches.map(call => call.request.funding)).toEqual([funding]);
    expect(hub.db.conn.query("SELECT funding_requesters FROM tasks WHERE 'T' || n = ?").get(task.taskId)).toEqual({ funding_requesters: null });
    if (access === "legacy") hub.db.conn.query("UPDATE tasks SET reviewers = ? WHERE 'T' || n = ?").run(JSON.stringify([pick]), task.taskId);
    const calls = reviewNode(hub);
    ports.launch = hubTaskPorts(hub).launch;
    k.host.task = id => host.task(id) ?? k.host.tasks.get(id);
    Object.assign(k.host, { assignedReviewers: host.assignedReviewers.bind(host) });
    const prUrl = k.pr(32, task.branch!, { "a.ts": "export const a = 1;\n" }, { draft: true });
    await k.train.enqueue(PROJECT, { taskId: task.taskId, prUrl });
    turnFor(hub, PROJECT);
    if (access === "revoked") accounts.setSettings({ membersUseHubApi: false });
    if (access === "removed") hub.db.conn.query("UPDATE people SET removed_ms = 1 WHERE person_id = 'p-bo'").run();
    if (access === "stopped") ports.pausedWhy = "Waiting for admission";
    const train = k.restarted();
    const reviews = withReviews(train, k.host);
    k.gh.pulls.get(32)!.draft = false;
    const before = found.beforeLaunch;
    try {
      if (access === "revoked during preparation") found.beforeLaunch = async () => accounts.setSettings({ membersUseHubApi: false });
      await train.step(REPO);
    } finally { found.beforeLaunch = before; }
    if (access === "stopped") {
      await host.cancelTask(PROJECT, "lead", l.run().slots[0]!.taskId!, "Stopped before review");
      ports.pausedWhy = undefined;
      await tasks["retryQueue"]();
      await tasks.startsRecorded();
    }
    await train.step(REPO);
    const slot = l.run().slots[0]!;
    const legacyWriter = access === "legacy verdict" || access === "verified verdict on legacy writer";
    if (access === "eligible" || legacyWriter || access === "scheduled" || access === "personal") {
      expect(slot.failure).toBeUndefined();
      const account = access === "personal" ? { kind: "person", personId: "p-bo" } : { kind: "hub" };
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ exactReview: true, model: pick.model, effort: pick.effort, claudeAccount: account });
      const taskId = slot.taskId!;
      const threadId = calls[0]!.sessionId;
      const at = new Date(hub.clock.now()).toISOString();
      store(hub).threadUpsert({ thread: { ...PROJECT, threadId, status: "running", model: pick.model, effort: pick.effort,
        asOf: at, lastProgressAt: at, stale: false, title: "Review", headline: "", latestMessageTail: "" } });
      await leadCalls(hub).handler("review_verdict")!({ ...lead, via: PROJECT.machineId, threadId, agent: { kind: "task", taskId } },
        { op: "review_verdict", prHeadSha: l.change().headSha, summary: "Checked the complete diff against the goal and ran the focused tests.", findings: [] });
      await reviews.handle({ seq: 1, eventType: "review.verdict", data: { taskId } });
      expect(l.change().state).toBe("ready");
      expect(listRounds(k.db.conn, l.change().changeId)).toHaveLength(1);
      if (access !== "personal") {
        if (access === "legacy verdict") {
          const prior = l.run();
          expect(prior.slots[0]!.reportId).toBeDefined();
          delete prior.slots[0]!.funding;
          saveRun(k.db.conn, l.change().changeId, prior, k.clock.now());
        }
        if (legacyWriter) hub.db.conn.query("UPDATE tasks SET reviewers = ? WHERE 'T' || n = ?").run(JSON.stringify([pick]), task.taskId);
        accounts.setSettings({ membersUseHubApi: false });
        k.pr(32, task.branch!, { "a.ts": "export const a = 2;\n" });
        await train.step(REPO);
        expect(calls).toHaveLength(access === "scheduled" ? 2 : 1);
        expect(l.run().slots[0]).toMatchObject(pick);
        expect(l.run().slots[0]!.funding).toEqual(access === "legacy verdict" ? [null] : funding);
        if (access !== "scheduled") expect(l.run().pending?.why).toContain(access === "legacy verdict" ? "verified requester" : "can't use the account");
      }
    } else {
      expect(calls).toHaveLength(0);
      const why = access === "stopped" ? "Stopped" : access === "legacy" ? "verified requester" : "can't use the account";
      expect(l.run().pending).toMatchObject({ kind: "failure", why: expect.stringContaining(why) });
    }
    expect(slot).toMatchObject(pick);
    expect(slot.funding).toEqual(access === "legacy" ? [null] : funding);
    hub.shutdown.abort();
  });
}

test("a shared review plan and its retry use the deciding turn's funding", async () => {
  const { l, change, hub, ports, decide } = await sharedReview();
  await decide(l.decide("plan", { reviewers: [pair[0]!] }));
  expect(ports.launches).toHaveLength(0);
  expect(l.run().pending?.kind).toBe("failure");
  await expect(decide(l.decide("retry"))).rejects.toMatchObject({ code: "forbidden" });
  expect(ports.launches).toHaveLength(0);
  l.k.pr(32, "fleetd/T32-a", { "a.ts": "export const a = 2;\n" });
  await l.k.train.step(REPO);
  expect(l.change().headSha).not.toBe(change.headSha);
  expect(ports.launches).toHaveLength(0);
  expect(l.run().pending?.kind).toBe("failure");
  await l.reviews.decide(PROJECT, l.decide("retry"));
  expect(ports.launches).toHaveLength(0);
  turnFor(hub, PROJECT, { personId: "p-ada", name: "Ada" });
  await decide(l.decide("retry"));
  expect(ports.launches).toHaveLength(1);
  hub.shutdown.abort();
});

async function failedExactReview(kind: "fresh" | "unmarked" | "migrated") {
  const fixture = await sharedReview();
  const { l, hub, host, change, accounts, ports, decide } = fixture;
  l.k.host.task = id => host.task(id) ?? l.k.host.tasks.get(id);
  const reviewers = pair.map(pick => ({ ...pick, mandate: "exact" as const }));
  const plan = l.decide("plan", { reviewers });
  accounts.setSettings({ membersUseHubApi: true });
  if (kind === "fresh") await decide(plan);
  else {
    ports.pausedWhy = "Waiting for admission";
    await l.reviews.decide(PROJECT, plan);
  }
  const [failed, other] = l.run().slots;
  if (kind === "migrated") {
    expect(hub.db.conn.query(`UPDATE tasks SET funding_requesters = '[null]'
      WHERE 'T' || n = ? AND state = 'queued' AND thread_id IS NULL`).run(failed!.taskId!).changes).toBe(1);
  }
  if (kind === "fresh") await l.report(other!.taskId!, [bug("Missing refund")]);
  await host.cancelTask(PROJECT, "lead", failed!.taskId!, "Stopped before reporting");
  await l.reviews.again(l.change());
  expect(l.run().pending?.kind).toBe("failure");
  const thread = threadOf(new LeadRecords(hub.db).leadGet(PROJECT)!);
  const { workstreamId } = change;
  bindInput(hub, PROJECT, thread, "order", { kind: "order", workstreamId });
  bindInput(hub, PROJECT, thread, "train", { kind: "background", continuations: [workstreamId], funding: [] });
  const turn = (...ids: string[]) => nodeTurn(hub, thread, ids);
  return { ...fixture, turn, thread, retry: l.decide("retry") };
}

for (const kind of ["unmarked", "migrated"] as const) {
  test(`legacy exact retry (${kind}) needs direct authorization and preserves the other assignment`, async () => {
    const { l, hub, ports, decide, turn, retry } = await failedExactReview(kind);
    const before = l.run();
    turn("train");
    await expect(decide(retry)).rejects.toMatchObject({ code: "forbidden", fix: expect.stringContaining("still open") });
    expect(l.run()).toEqual(before);
    expect(ports.launches).toHaveLength(0);
    ports.pausedWhy = undefined;
    turnFor(hub, PROJECT);
    await Promise.all([decide(retry), decide(retry)]);
    expect(ports.launches.map(call => call.request.funding)).toEqual([["p-owner"]]);
    expect(l.run().slots[0]).toMatchObject({ ...pair[0], mandate: "exact", funding: ["p-owner"] });
    expect(l.run().slots[1]).toEqual(before.slots[1]!);
    hub.shutdown.abort();
  });
}

test("only a verified turn can replace a failed exact reviewer's funding, even across a racing retry and delayed admission", async () => {
  const { l, hub, ports, accounts, decide, turn, thread, retry } = await failedExactReview("fresh");
  const before = l.run();
  expect(before.slots[0]?.funding).toEqual(["p-bo"]);
  expect(before.slots[1]?.reportId).toBeDefined();
  const unrelated = workstream(hub, PROJECT, "Other order");
  bindInput(hub, PROJECT, thread, "other", { kind: "order", workstreamId: unrelated.workstreamId });
  turn("other");
  await expect(decide(retry)).rejects.toMatchObject({ code: "forbidden" });
  turnFor(hub, PROJECT);
  await expect(decide(retry, "stale")).rejects.toMatchObject({ code: "forbidden" });
  bindInput(hub, PROJECT, thread, "owner", { kind: "steer", personId: "p-owner" });
  bindInput(hub, PROJECT, thread, "member", { kind: "steer", personId: "p-bo" });
  turn("owner", "member");
  await expect(decide(retry)).rejects.toMatchObject({ code: "forbidden" });
  turn("owner", "other");
  await expect(decide(retry)).rejects.toMatchObject({ code: "forbidden" });
  accounts.setSettings({ membersUseHubApi: false });
  turn("order");
  await expect(decide(retry)).rejects.toMatchObject({ code: "forbidden" });
  expect(l.run()).toEqual(before);
  accounts.setSettings({ membersUseHubApi: true });
  ports.pausedWhy = "Waiting for admission";
  turn("train");
  const continuation = decide(retry);
  turnFor(hub, PROJECT);
  const results = await Promise.all([continuation, decide(retry)]);
  for (const result of results) expect(result.next).toContain("does not confirm a launch");
  const queued = l.run().slots[0]!;
  expect(queued.funding).toEqual(["p-bo"]);
  expect(ports.launches).toHaveLength(2);
  accounts.setSettings({ membersUseHubApi: false });
  ports.pausedWhy = undefined;
  const restarted = new Tasks(hub, ports);
  await restarted["retryQueue"]();
  await restarted.startsRecorded();
  expect(restarted.get(queued.taskId!)?.state).toBe("failed");
  await l.reviews.again(l.change());
  expect(ports.launches).toHaveLength(2);
  await decide(l.decide("retry"));
  expect(ports.launches.map(call => call.request.funding)).toEqual([["p-bo"], ["p-bo"], ["p-owner"]]);
  expect(l.run().slots[1]).toEqual(before.slots[1]!);
  await l.report(l.run().slots[0]!.taskId!);
  expect(openFindings(l.run())).toMatchObject([{ claim: "Missing refund" }]);
  hub.shutdown.abort();
});

test("a train wake cannot bypass a refused retry by submitting the same exact plan", async () => {
  const { l, hub, ports, accounts, decide, turn, retry } = await failedExactReview("fresh");
  const before = l.run();
  const reviewers = pair.map(pick => ({ ...pick, mandate: "exact" as const }));
  const plan = l.decide("plan", { reviewers, reason: "Restart the required reviews." });
  accounts.setSettings({ membersUseHubApi: false });
  turn("train");
  await expect(decide(retry)).rejects.toMatchObject({ code: "forbidden" });
  await expect(decide(plan)).rejects.toMatchObject({ code: "forbidden" });
  expect(ports.launches).toHaveLength(2);
  expect(l.run()).toEqual(before);
  turnFor(hub, PROJECT);
  await decide(plan);
  expect(ports.launches.slice(2).map(call => call.request.funding)).toEqual([["p-owner"], ["p-owner"]]);
  expect(l.run().earlier).toMatchObject([{ claim: "Missing refund" }]);
  hub.shutdown.abort();
});

test("an immediate account refusal after retry preflight reports the new failure instead of success", async () => {
  const { l, hub, ports, accounts, decide, turn, retry } = await failedExactReview("fresh");
  turn("order");
  const spawn = l.k.host.spawnReview;
  l.k.host.spawnReview = request => {
    accounts.setSettings({ membersUseHubApi: false });
    return spawn(request);
  };
  const result = await decide(retry);
  expect(result.next).toContain("can't use the account");
  expect(result.next).toContain("review_read");
  expect(await decide(retry)).toEqual(result);
  expect(l.run().pending?.kind).toBe("failure");
  expect(l.run().pending?.request).not.toBe(retry.request);
  expect(ports.launches).toHaveLength(2);
  hub.shutdown.abort();
});

for (const replacement of ["head change", "unattended retry"]) {
  test(`a queued legacy shared reviewer keeps its migrated funding on ${replacement}`, async () => {
    const { l, change, hub, ports, decide, accounts } = await sharedReview();
    ports.usagePaused = "Paused";
    accounts.setSettings({ membersUseHubApi: true });
    await l.reviews.decide(PROJECT, l.decide("plan", { reviewers: [pair[0]!] }));
    const slot = l.run().slots[0]!;
    expect(slot.funding).toBeUndefined();
    expect(slot.taskId).toBeDefined();
    const migrated = hub.db.conn.query(`UPDATE tasks SET funding_requesters = '[null]'
      WHERE 'T' || n = ? AND state = 'queued' AND thread_id IS NULL`).run(slot.taskId!);
    expect(migrated.changes).toBe(1);
    accounts.setSettings({ membersUseHubApi: false });
    ports.usagePaused = undefined;
    if (replacement === "head change") {
      l.k.pr(32, "fleetd/T32-a", { "a.ts": "export const a = 2;\n" });
      await l.k.train.step(REPO);
      expect(l.change().headSha).not.toBe(change.headSha);
    } else {
      await l.reviews.decide(PROJECT, l.decide("retry"));
    }
    expect(ports.launches).toHaveLength(0);
    expect(l.run().slots[0]?.funding).toEqual([null]);
    expect(l.run().pending?.kind).toBe("failure");
    turnFor(hub, PROJECT, { personId: "p-ada", name: "Ada" });
    await decide(l.decide("retry"));
    expect(ports.launches).toHaveLength(1);
    hub.shutdown.abort();
  });
}

for (const state of ["failed", "done", "cancelled"]) {
  test(`when a review ends without a verdict (${state}), no finding is refuted; only the missing slot retries`, async () => {
    const l = lab();
    await l.start();
    await l.report("T50", [bug("First unproved claim"), bug("Second unproved claim"), bug("Third unproved claim")]);
    Object.assign(l.k.host.tasks.get("T51")!, { state, resultTail: "timed out" });
    await l.reviews.handle({ seq: 2, eventType: "task.failed", data: { taskId: "T51" } });
    await l.k.settle();
    expect(l.change().state).toBe("reviewing");
    expect(l.run().pending?.kind).toBe("failure");
    const retry = l.decide("retry");
    l.restart();
    await l.reviews.decide(PROJECT, retry);
    await l.reviews.decide(PROJECT, retry);
    expect(l.k.host.spawns).toHaveLength(3);
    expect(l.k.host.spawns[2]).toMatchObject({ model: pair[1]!.model, reasoning: "high" });
    await l.report("T51"); // late result from the stopped attempt
    expect(l.reviews.gateReady(l.change())).toBe(false);
    await l.report("T52");
    expect(openFindings(l.run())).toHaveLength(3);
    expect(l.change().state).toBe("reviewing");
  });
}

for (const reviewers of [1, 2]) {
  test(`${reviewers === 1 ? "two defects from one reviewer" : "two reports of the same defect"} reach the writer together without a lead decision`, async () => {
    const l = lab();
    l.k.host.picked.length = reviewers;
    await l.start();
    const first = bug("refund applied twice");
    const second = reviewers === 1 ? bug("balance missing") : { ...first, evidence: "trace: second reproduction" };
    if (reviewers === 1) await l.report("T50", [first, second]);
    else {
      await l.report("T50", [first]);
      expect(l.k.host.sends).toHaveLength(0);
      await l.report("T51", [second]);
    }
    expect(l.run().sent).toBe(true);
    expect(l.run().pending).toBeUndefined();
    l.restart();
    await l.reviews.again(l.change());
    expect(l.k.host.spawns).toHaveLength(reviewers);
    expect(l.k.host.wakes).toHaveLength(0);
    expect(l.k.host.sends).toHaveLength(1);
    const [writer, message] = l.k.host.sends[0]!;
    expect(writer).toBe(l.change().taskId!);
    expect(openFindings(l.run())).toMatchObject([{ id: "M1", evidence: first.evidence }, { id: "M2", evidence: second.evidence }]);
    for (const part of ["M1:", "M2:", first.evidence!, second.evidence!]) expect(message).toContain(part);
    expect(l.reviews.gateReady(l.change())).toBe(false);
  });
}

test("dissent allows grouping without losing evidence; a split answer still escalates when both reviewers see blockers", async () => {
  const l = lab();
  await l.start();
  await l.report("T50", [bug("refund applied twice"), bug("balance credited twice")]);
  await l.report("T51");
  expect(l.k.host.sends).toHaveLength(0);
  expect(l.k.host.wakes).toHaveLength(1);
  expect(l.k.host.spawns).toHaveLength(2);
  await expect(l.reviews.decide(PROJECT, l.decide("fix", { groups: [{ ids: ["M1", "M3"] }] }))).rejects.toThrow("distinct");
  await l.reviews.decide(PROJECT, l.decide("fix", { groups: [{ ids: ["M1", "M2"] }] }));
  expect(getCouncil(l.k.db.conn, l.change().changeId)?.snapshot?.verdict).toBe("fixing");
  const message = l.k.host.sends.at(-1)![1];
  for (const part of ["One fix for M1, M2", "trace: refund applied twice", "trace: balance credited twice"]) expect(message).toContain(part);
  l.k.pr(32, "fleetd/T32-a", { "a.ts": "export const a = 2;\n" });
  await l.k.train.step(REPO);
  expect(l.k.host.spawns).toHaveLength(4);
  const fixed = ["M1", "M2"].map(id => ({ id, status: "fixed" as const, why: "checked the updated path" }));
  const open = { id: "M1", status: "open" as const, why: "still charged twice" };
  await l.report("T52", [], [open, fixed[1]!]);
  await l.report("T53", [], [open, { id: "M2", status: "open", why: "retry path remains" }]);
  expect(openFindings(l.run()).map(f => f.id)).toEqual(["M1", "M2"]);
  expect(l.run().pending?.kind).toBe("dispute");
  expect(l.reviews.gateReady(l.change())).toBe(false);
  await l.reviews.decide(PROJECT, l.decide("recheck", { reason: "Look at the retry path on this head." }));
  expect(l.k.host.spawns).toHaveLength(6);
  await l.report("T54", [], fixed);
  await l.report("T55", [], fixed);
  expect(l.reviews.gateReady(l.change())).toBe(true);
  expect(l.k.host.wakes).toHaveLength(2);
  expect(getCouncil(l.k.db.conn, l.change().changeId)?.snapshot?.findings.filter(f => f.state === "open")).toEqual([]);
});

test("an unavailable assigned effort, stale report or omitted answer can never satisfy a required review", async () => {
  const l = lab();
  l.k.host.assignedReviewers = () => [{ model: pair[0]!.model, fast: false, effort: "low" }];
  await l.start();
  expect(l.k.host.spawns).toHaveLength(0);
  await expect(l.reviews.decide(PROJECT, l.decide("retry"))).rejects.toThrow("Unavailable");
  await l.reviews.decide(PROJECT, l.decide("plan", { reviewers: [pair[0]!], reason: "Person corrected the requested effort." }));
  await l.report("T50", [bug("data loss")]);
  await l.reviews.resolved(l.change());
  await l.report("T51");
  expect(l.run().pending?.kind).toBe("failure");
  await l.reviews.decide(PROJECT, l.decide("retry"));
  l.write("T52", [], [{ id: "M1", status: "fixed" }], "stale");
  await l.reviews.again(l.change());
  expect(l.run().pending?.kind).toBe("failure");
  expect(openFindings(l.run())).toHaveLength(1);
  expect(l.reviews.gateReady(l.change())).toBe(false);
});

test("three blocked rounds hold for a decision; only a person can accept the open finding", async () => {
  const l = lab();
  l.k.host.picked = l.k.host.picked.slice(0, 1);
  await l.start();
  await l.report("T50", [bug("data loss")]);
  for (const round of [1, 2]) {
    l.k.pr(32, "fleetd/T32-a", { "a.ts": `export const a = ${round + 2};\n` });
    await l.k.train.step(REPO);
    await l.report(`T5${round}`, [], [{ id: "M1", status: "open", why: "data still lost" }]);
  }
  const held = l.change();
  const choices = () => getCouncil(l.k.db.conn, held.changeId)?.snapshot?.ask?.choices.map(c => c.id);
  expect(choices()).toEqual(["round", "merge"]);
  l.k.pr(32, held.branch, { "a.ts": "export const a = 5;\n" });
  await l.k.train.refresh(REPO);
  expect(l.change().headSha).not.toBe(held.headSha);
  expect(choices()).toEqual(["round"]);
  git(l.k.origin, ["update-ref", `refs/heads/${held.branch}`, held.headSha]);
  await l.k.train.refresh(REPO);
  expect(l.change()).toMatchObject({ changeId: held.changeId, headSha: held.headSha, patchId: held.patchId });
  expect(choices()).toEqual(["round", "merge"]);
  expect(l.k.host.spawns).toHaveLength(3);
  expect(await l.reviews.resolved(l.change())).toBeUndefined();
  const authorize = (project: typeof PROJECT) => expect(project).toEqual(PROJECT);
  await expect(l.reviews.choose(REPO, 32, "merge", { authorize, by: "lead", isPerson: false })).rejects.toThrow("Only a person");
  await l.reviews.choose(REPO, 32, "round", { authorize, by: "lead", isPerson: false });
  expect(l.reviews.gateReady(l.change())).toBe(false);
  const before = l.change();
  l.k.train.records.put({ ...before, headSha: "e".repeat(40) });
  await expect(l.reviews.choose(REPO, 32, "merge", { authorize, by: "person", isPerson: true })).rejects.toThrow("complete review");
  expect(l.reviews.gateReady(l.change())).toBe(false);
  l.k.train.records.put(before);
  await l.reviews.choose(REPO, 32, "merge", { authorize, by: "person", isPerson: true });
  expect(l.reviews.gateReady(l.change())).toBe(true);
});


test("legacy checker crash cannot refute three open claims; re-planning preserves all the evidence", async () => {
  const l = lab();
  const c = await l.start();
  const claims = [bug("First unproved claim"), bug("Second unproved claim"), bug("Third unproved claim")];
  l.write("T50", claims);
  l.k.db.conn.query("UPDATE review_tasks SET lane = 'check' WHERE task_id = 'T51'").run();
  l.k.db.conn.query("UPDATE review_councils SET plan = NULL WHERE change_id = ?").run(c.changeId);
  l.k.host.tasks.get("T51")!.state = "failed";
  l.k.host.assignedReviewers = () => undefined;
  l.restart();
  await l.reviews.again(c);
  expect(l.run().pending?.kind).toBe("plan");
  expect(l.change().state).toBe("reviewing");
  expect(openFindings(l.run()).map(f => f.evidence)).toEqual(claims.map(f => f.evidence));
  await l.reviews.decide(PROJECT, l.decide("plan", { reviewers: pair }));
  expect(l.k.host.spawns.at(-1)?.prompt).toContain("trace: Third unproved claim");
  await l.report("T52");
  expect(l.reviews.gateReady(l.change())).toBe(false);
  expect(openFindings(l.run())).toHaveLength(3);
});

test("a queued train review never follows an edited profile to a different effort", async () => {
  const l = lab();
  await l.start();
  const hub = new Hub({ home: l.k.dir, listen: { host: "127.0.0.1", port: 0 } }, l.k.db, l.k.clock);
  const profile = new HubHost(hub).profileFor({ ...pair[0]!, fast: false });
  const request = { profile, reviewTask: "T50" };
  expect(assignedReviewer(hub, request)).toMatchObject(pair[0]!);
  l.k.db.conn.query("UPDATE profiles SET effort = 'low' WHERE name = ?").run(profile);
  expect(() => assignedReviewer(hub, request)).toThrow("stale");
});

test("a new head during partial review carries claims but no approvals, and rejects stale decisions", async () => {
  const l = lab();
  await l.start();
  await l.report("T50", [bug("save loses data")]);
  l.k.host.tasks.get("T51")!.state = "cancelled";
  await l.reviews.again(l.change());
  const stale = l.decide("retry");
  l.k.pr(32, "fleetd/T32-a", { "a.ts": "export const a = 2;\n" });
  await l.k.train.step(REPO);
  await expect(l.reviews.decide(PROJECT, stale)).rejects.toThrow("changed");
  expect(l.k.host.spawns).toHaveLength(4);
  expect(l.k.host.spawns[2]?.prompt).toContain("trace: save loses data");
  const fixed = [{ id: "M1", status: "fixed" as const, why: "checked save on this head" }];
  await l.report("T52", [], fixed);
  expect(l.reviews.gateReady(l.change())).toBe(false);
  await l.report("T53", [], fixed);
  expect(l.reviews.gateReady(l.change())).toBe(true);
});


test("priority never turns a partial plan into approval, including two independent slots on the same model", async () => {
  const l = lab();
  l.k.host.picked = [l.k.host.picked[0]!, l.k.host.picked[0]!];
  const change = await l.start();
  const urgent = { ...change, urgent: true };
  l.k.train.records.put(urgent);
  await l.report("T50");
  expect((await l.reviews.again(urgent)).kind).toBe("pending");
  expect(l.reviews.gateReady(urgent)).toBe(false);
  l.k.host.tasks.get("T51")!.state = "failed";
  await l.reviews.again(urgent);
  expect(l.run().pending?.kind).toBe("failure");
  expect(l.reviews.gateReady(urgent)).toBe(false);
  expect(l.k.host.spawns).toHaveLength(2);
});

test("a late unrelated verdict cannot hide the bound reports or replace open claims on reopen", async () => {
  const l = lab();
  const first = await l.start();
  await l.report("T50", [bug("lost refund")]);
  await l.report("T51");
  await l.reviews.decide(PROJECT, l.decide("fix"));
  l.k.pr(32, "fleetd/T32-a", { "a.ts": "export const a = 2;\n" });
  await l.k.train.step(REPO);
  const current = l.change();
  expect(current.headSha).not.toBe(first.headSha);
  await l.report("T52", [], [{ id: "M1", status: "open", why: "retry still loses it" }]);
  await l.report("T53", [], [{ id: "M1", status: "fixed", why: "normal path works" }]);
  l.write("T99", [bug("obsolete report")], [], first.headSha);
  l.restart();
  const hub = new Hub({ home: l.k.dir, listen: { host: "127.0.0.1", port: 0 } }, l.k.db, l.k.clock);
  const lead = { projectRef: PROJECT, by: "lead", agent: { kind: "lead" as const } };
  const read = reviewRead(hub, lead, { pr: current.prUrl });
  if (!("prs" in read)) throw new Error("Expected a short review");
  const result = read.prs[0]!;
  expect(result.reviews.map(v => v.taskId)).toEqual(["T53", "T52"]);
  expect(result.open?.map(f => f.claim)).toEqual(["lost refund"]);
  expect(openBlocking(l.k.db, current.prUrl)).toContain("lost refund");
  expect(openBlocking(l.k.db, current.prUrl)).not.toContain("obsolete report");
  expect(l.reviews.gateReady(current)).toBe(false);
});


test("revision: a Python indentation change keeps git patch-id but cannot inherit an approval", async () => {
  const l = lab();
  l.k.host.picked.length = 1;
  const push = (indent: string) => l.k.pr(32, "fleetd/T32-a", { "x.py": `def update(can_edit):\n    if can_edit:\n        validate()\n${indent}save()\n` });
  push("        ");
  const first = await l.k.enqueue(32);
  await l.report("T50");
  expect(l.change().state).toBe("ready");
  push("    ");
  await l.k.settle();
  const moved = l.change();
  expect(moved.headSha).not.toBe(first.headSha);
  expect(moved.patchId).toBe(first.patchId);
  expect(moved.state).toBe("reviewing");
  expect(l.reviews.gateReady(moved)).toBe(false);
  expect(l.k.host.spawns).toHaveLength(2);
  await l.report("T51", [{ ...bug("unauthorized save"), path: "x.py", line: 4 }]);
  expect(l.reviews.gateReady(l.change())).toBe(false);
});

test("revision: closing and reopening a PR at the same head preserves claims but not approval", async () => {
  const l = lab();
  l.k.host.picked.length = 1;
  const c = await l.start();
  await l.report("T50", [bug("lost refund")]);
  l.k.gh.pulls.get(32)!.state = "closed";
  await l.k.train.step(REPO);
  l.k.gh.pulls.get(32)!.state = "open";
  const reopened = await l.k.enqueue(32);
  expect(reopened.changeId).not.toBe(c.changeId);
  expect(reopened.headSha).toBe(c.headSha);
  expect(runOf(l.k.db.conn, reopened.changeId)?.earlier).toMatchObject([{ id: "M1", claim: "lost refund", evidence: "trace: lost refund" }]);
  await l.report("T51");
  expect(l.reviews.gateReady(reopened)).toBe(false);
});

test("revision: the latest settled legacy round supersedes older raw blockers at cutover", async () => {
  const l = lab();
  l.k.host.picked.length = 1;
  const c = await l.start();
  await l.report("T50", [bug("Saving loses data on network failure")]);
  l.k.pr(32, "fleetd/T32-a", { "a.ts": "export const a = 2;\n" });
  await l.k.train.step(REPO);
  await l.report("T51", [], [{ id: "M1", status: "fixed", why: "retry now saves" }]);
  l.k.db.conn.query("UPDATE review_tasks SET role = 'panel' WHERE change_id = ?").run(c.changeId);
  l.k.db.conn.query("UPDATE review_councils SET plan = NULL WHERE change_id = ?").run(c.changeId);
  l.k.host.assignedReviewers = () => undefined;
  l.restart();
  await l.reviews.again(l.change());
  expect(l.run().pending?.kind).toBe("plan");
  expect(l.run().earlier).toEqual([]);
});

test("revision: the lead can find its pending decision past 200 newer Changes without reading another bot", async () => {
  const l = lab();
  l.k.host.assignedReviewers = () => undefined;
  const c = await l.start();
  for (let i = 1; i <= 201; i++) l.k.train.records.create({ ...c, prNumber: 100 + i, prUrl: `https://github.com/${REPO}/pull/${100+i}`, state: "merged" });
  const hub = new Hub({ home: l.k.dir, listen: { host: "127.0.0.1", port: 0 } }, l.k.db, l.k.clock);
  const lead = { projectRef: PROJECT, by: "lead", agent: { kind: "lead" as const } };
  for (const pr of [c.prUrl, "#32", undefined]) {
    expect(reviewRead(hub, lead, { pr })).toMatchObject({ prs: [{ pr: c.prUrl, decision: { request: l.run().pending!.request } }] });
  }
  expect(() => reviewRead(hub, { ...lead, projectRef: { ...PROJECT, projectId: "other" } }, { pr: c.prUrl })).toThrow("not one of");
});

for (const failure of ["external PR", "failed writer send", "cancelled writer without a successor"]) {
  test(`revision: ${failure} leaves a durable lead handoff, not a sent claim`, async () => {
    const l = lab();
    l.k.host.picked.length = 1;
    const c = await l.start();
    if (failure === "external PR") l.k.train.records.put({ ...c, taskId: undefined });
    else if (failure === "cancelled writer without a successor") {
      l.k.host.tasks.get(c.taskId!)!.state = "cancelled";
      l.k.host.underWay.push({ taskId: "T33", workstreamId: c.workstreamId, text: "Other work", notDuplicateOf: [c.taskId!] });
    } else l.k.host.messageTask = async () => { throw new Error("offline writer"); };
    const calls: unknown[] = [];
    l.k.host.wakeLead = async (_project, _line, startIfAbsent?: "review") => { calls.push(startIfAbsent); };
    await l.report("T50", [bug("payment doubled"), bug("lost receipt")]);
    expect(l.run().sent).not.toBe(true);
    expect(l.run().pending?.kind).toBe("dispute");
    if (failure === "cancelled writer without a successor") {
      expect(l.run().pending?.why).toContain("was cancelled");
      expect(l.k.host.writerSpawns).toHaveLength(0);
    }
    if (failure === "failed writer send") expect(l.run().pending?.why).toContain("offline writer");
    expect(getCouncil(l.k.db.conn, c.changeId)?.snapshot?.short).toBe("Waiting for lead");
    expect(l.change().lastError).toContain("held: needs you:");
    l.restart();
    await l.reviews.again(l.change());
    expect(calls).toEqual(["review", "review"]);
    expect(openFindings(l.run()).map(f => f.id)).toEqual(["M1", "M2"]);
    expect(l.reviews.gateReady(l.change())).toBe(false);
    if (failure === "cancelled writer without a successor") {
      l.k.host.tasks.set("T33", { ...l.k.host.tasks.get(c.taskId!)!, taskId: "T33", state: "running" });
      await l.k.train.enqueue(c.projectRef, { taskId: "T33", prUrl: c.prUrl });
      expect(l.k.host.sends.at(-1)?.[0]).toBe("T33");
      expect(l.run().pending).toBeUndefined();
      expect(getCouncil(l.k.db.conn, c.changeId)?.snapshot?.short).not.toBe("Waiting for lead");
    }
  });
}


test("reopening a held PR preserves its round budget and requires a decision before another review", async () => {
  const l = lab();
  l.k.host.picked.length = 1;
  await l.start();
  await l.report("T50", [bug("retry loses data")]);
  for (const n of [1, 2]) {
    l.k.pr(32, "fleetd/T32-a", { "a.ts": `export const a = ${n + 2};\n` });
    await l.k.train.refresh(REPO);
    await l.report(`T5${n}`, [], [{ id: "M1", status: "open", why: "still lost" }]);
  }
  const old = l.change();
  const pr = l.k.gh.pulls.get(32)!;
  pr.state = "closed";
  await l.k.train.refresh(REPO);
  pr.state = "open";
  const reopened = await l.k.enqueue(32);
  expect(reopened.headSha).toBe(old.headSha);
  expect(reopened.changeId).not.toBe(old.changeId);
  expect(l.k.host.spawns).toHaveLength(3);
  expect(getCouncil(l.k.db.conn, old.changeId)?.snapshot?.ask?.choices.map(c => c.id)).toEqual(["round", "merge"]);
  expect(getCouncil(l.k.db.conn, reopened.changeId)?.snapshot).toMatchObject({ round: 3, rounds: 3, verdict: "needs-you" });
  expect(getCouncil(l.k.db.conn, reopened.changeId)?.snapshot?.ask?.choices.map(c => c.id)).toEqual(["round"]);
  expect(runOf(l.k.db.conn, reopened.changeId)?.earlier).toMatchObject([{ id: "M1", claim: "retry loses data" }]);
  l.restart();
  await l.reviews.again(reopened);
  expect(l.k.host.spawns).toHaveLength(3);
  const authorize = (project: typeof PROJECT) => expect(project).toEqual(PROJECT);
  await expect(l.reviews.choose(REPO, 32, "merge", { authorize, by: "person", isPerson: true })).rejects.toThrow("complete review");
  await l.reviews.choose(REPO, 32, "round", { authorize, by: "lead", isPerson: false });
  await l.reviews.again(l.k.train.records.get(reopened.changeId)!);
  expect(l.k.host.spawns).toHaveLength(4);
  await l.report("T53", [], [{ id: "M1", status: "open", why: "still lost" }]);
  expect(getCouncil(l.k.db.conn, reopened.changeId)?.snapshot).toMatchObject({ round: 4, rounds: 4, verdict: "needs-you" });
});


test("mandates protect exact tuples and the number of independent sessions, not discretionary choices", () => {
  const required = { ...pair[0]!, mandate: "required" as const };
  const exact = { ...pair[1]!, mandate: "exact" as const };
  expect(replanError([required], [pair[0]!])).toBeDefined(); // cannot strip the flag
  expect(replanError([required], [{ ...required, effort: "low" }])).toBeDefined();
  expect(replanError([required, required], [required])).toBeDefined();
  expect(replanError([required, pair[1]!], [required])).toBeUndefined();
  expect(replanError([required, exact], [exact, required])).toBeUndefined();
  expect(replanError([required, exact], [required, pair[1]!])).toBeDefined();
  expect(replanError([required, exact], [required, exact, pair[0]!])).toBeDefined();
  expect(replanError([required, exact], [exact, exact])).toBeDefined();
});

test("a discretionary change requires a reason and carries contrary evidence for independent review", async () => {
  const l = lab();
  await l.start();
  await l.report("T50", [bug("missing receipt")]);
  l.k.host.tasks.get("T51")!.state = "failed";
  await l.reviews.again(l.change());
  const next = l.decide("plan", { reviewers: [pair[0]!] });
  await expect(l.reviews.decide(PROJECT, next)).rejects.toThrow("Explain");
  await l.reviews.decide(PROJECT, { ...next, reason: "One reviewer is unavailable; a single independent check is sufficient here." });
  expect(l.run().earlier).toMatchObject([{ id: "M1", evidence: "trace: missing receipt" }]);
  expect(l.k.host.spawns.at(-1)?.prompt).toContain("trace: missing receipt");
  await l.report("T52");
  expect(l.reviews.gateReady(l.change())).toBe(false);
});

test("mandates survive assignment and cannot be dropped from a failed exact roster", async () => {
  const l = lab();
  const exact = pair.map(pick => ({ ...pick, mandate: "exact" as const }));
  l.k.host.assignedReviewers = () => exact.map(pick => ({ ...pick, fast: false }));
  const { headSha } = await l.start();
  await l.report("T50", [bug("retry loses data")]);
  l.k.host.tasks.get("T51")!.state = "failed";
  await l.reviews.again(l.change());
  l.restart();
  const replace = l.decide("plan", { reviewers: [pair[0]!], reason: "The second reviewer cannot run today." });
  await expect(l.reviews.decide(PROJECT, replace)).rejects.toThrow("mandate");
  expect(l.run().pending?.request).toBe(replace.request);
  expect(l.k.host.spawns).toHaveLength(2);
  expect(l.run().slots.map(s => s.mandate)).toEqual(["exact", "exact"]);
  const call = decodeLeadCall(callOf("lead", "review_plan", { ...replace, reviewers: exact }));
  expect(call).toMatchObject({ reviewers: exact });
  l.k.host.picked.pop();
  await expect(l.reviews.decide(PROJECT, l.decide("retry"))).rejects.toThrow("Unavailable");
  l.k.host.picked.push({ ...pair[1]!, fast: false });
  await l.reviews.decide(PROJECT, l.decide("retry"));
  expect(l.k.host.spawns[2]).toMatchObject({ model: pair[1]!.model, reasoning: "high" });
  await l.report("T52");
  expect(openFindings(l.run())).toMatchObject([{ claim: "retry loses data" }]);
  await l.reviews.decide(PROJECT, l.decide("fix"));
  l.k.pr(32, "fleetd/T32-a", { "a.ts": "export const a = 2;\n" });
  await l.k.train.refresh(REPO);
  expect(l.change().headSha).not.toBe(headSha);
  expect(l.run().slots.map(s => s.mandate)).toEqual(["exact", "exact"]);
  const pr = l.k.gh.pulls.get(32)!;
  pr.state = "closed";
  await l.k.train.refresh(REPO);
  l.k.host.assignedReviewers = () => [l.k.host.picked[0]!];
  pr.state = "open";
  const reopened = await l.k.enqueue(32);
  const restored = runOf(l.k.db.conn, reopened.changeId)!;
  expect(restored.slots.map(s => s.mandate)).toEqual(["exact", "exact"]);
  expect(openFindings(restored)).toMatchObject([{ id: "M1", evidence: "trace: retry loses data" }]);
});

test("a node update holds only managed review starts and resumes the same task on reconnect", async () => {
  const k = tasksKit();
  let capable = false;
  Object.assign(k.ports, { exactReview: () => capable });
  const loop = k.t.run();
  try {
    const pr = `https://github.com/${REPO}/pull/7`;
    const bound = await k.spawn("Assigned", "review", { pr, reviewProfile: "assigned-high", onReviewCreated: (id: string) => {
      k.hub.db.conn.query("INSERT INTO review_tasks (task_id, change_id, role, patch_id) VALUES (?, 'X1', 'reviewer', 'p')").run(id);
    } });
    expect(bound.state).toBe("queued");
    expect(bound.queuedReason).toContain("update");
    expect(k.ports.launches).toHaveLength(0);
    const manual = await k.spawn("Manual", "review", { pr });
    expect(manual.state).toBe("running");
    capable = true;
    k.t.retrySoon(); // the executor's caughtUp callback
    await until(() => k.t.get(bound.taskId)?.state === "running");
    expect(k.t.get(bound.taskId)).toMatchObject({ profile: "assigned-high", attempt: 1 });
    expect(k.ports.launches.map(l => l.request.profile)).toEqual(["high", "assigned-high"]);
    expect(k.ports.wakes).toHaveLength(0);
  } finally { k.hub.shutdown.abort(); await loop; }
});

test("reopening at the same head retires the closed Change's held reviewer so reconnect starts one session per slot", async () => {
  const k = new Kit();
  const hub = new Hub({ home: k.dir, listen: { host: "127.0.0.1", port: 0 } }, k.db, k.clock);
  project(hub, PROJECT);
  const w = workstream(hub, PROJECT, "Review");
  slots(hub).observeMachine(PROJECT.machineId, PROJECT.machineId, { cpus: 16, load1: 0.1, memTotalBytes: 32 * 2 ** 30 });
  const p = new FakePorts();
  p.connected.add(PROJECT.machineId);
  p.workstreamOf = () => w;
  let capable = false;
  Object.assign(p, { exactReview: () => capable });
  const t = new Tasks(hub, p);
  hub.area("tasks", () => t);
  const h = new HubHost(hub);
  k.host.assignedReviewers = () => [{ ...k.host.picked[0]!, mandate: "exact" }];
  k.host.spawnReview = x => h.spawnReview(x);
  k.host.cancelTask = (...args) => h.cancelTask(...args);
  k.host.task = id => h.task(id) ?? k.host.tasks.get(id);
  const loop = t.run();
  try {
    withReviews(k.train, k.host);
    k.pr(32, "fleetd/T32-a", { "a.ts": "export const a = 1;\n" });
    await k.enqueue(32);
    const pr = k.gh.pulls.get(32)!;
    pr.state = "closed";
    await k.train.refresh(REPO);
    pr.state = "open";
    await k.enqueue(32);
    const active = () => k.db.conn.query<{ n: number }, []>("SELECT count(*) AS n FROM tasks WHERE state IN ('queued', 'running')").get()!.n;
    expect(active()).toBe(1);
    capable = true;
    t.retrySoon();
    await t.startsRecorded();
    expect(p.launches).toHaveLength(1);
  } finally { hub.shutdown.abort(); await loop; k.done(); }
});

test("entering the update hold gives back a queued slot claim so other work can run", async () => {
  const k = tasksKit();
  const s = slots(k.hub);
  s.setCap({ cap: 1 });
  let capable = true;
  Object.assign(k.ports, { exactReview: () => capable });
  const loop = k.t.run();
  try {
    const first = await k.spawn("First", "read");
    const review = await k.spawn("Review", "review", { pr: `https://github.com/${REPO}/pull/42`, onReviewCreated: (id: string) => {
      k.hub.db.conn.query("INSERT INTO review_tasks (task_id, change_id, role, patch_id) VALUES (?, 'X1', 'reviewer', 'p')").run(id);
    } });
    expect(review.state).toBe("queued");
    capable = false;
    await k.t.cancel(k.lead, first.taskId, "done");
    await k.t.startsRecorded();
    expect(k.t.get(review.taskId)?.queuedReason).toContain("update");
    expect(s.placeOf(review.taskId)).toBeUndefined();
    const other = await k.spawn("Other", "read");
    expect(other.state).toBe("running");
  } finally { k.hub.shutdown.abort(); await loop; }
});

function legacyRetry(fixture: ReturnType<typeof lab>) {
  const run = fixture.run();
  run.pending = { kind: "failure", request: "old-request", why: run.slots.filter(slot => slot.failure || slot.waiting).map(slot => `${slot.model} (${slot.effort}): ${slot.failure ?? slot.waiting}`).join("; ") };
  delete run.writer;
  fixture.k.train.records.note(fixture.change().changeId, NEEDS_YOU_PREFIX + run.pending.why);
  saveRun(fixture.k.db.conn, fixture.change().changeId, run, fixture.k.clock.ms);
  return fixture.decide("retry");
}

test("two confirmed blockers reach the writer once while a required reviewer waits for usage", async () => {
  const l = lab();
  l.k.host.picked = pair.map(pick => ({ ...pick, mandate: "exact", fast: false }));
  const change = await l.start();
  Object.assign(l.k.host.tasks.get("T50")!, { state: "idle", parked: true });
  await l.report("T51", [bug("duplicate refund"), { ...bug("lost receipt"), repro: { command: "bun test", output: "receipt missing" } },
    { ...bug("unrelated"), outOfScope: true }, { ...bug("styling"), severity: "nonBlocking" }]);
  l.k.host.tasks.get("T51")!.state = "failed";
  l.restart();
  await l.reviews.again(l.change());
  await l.reviews.again(l.change());
  expect({ requests: l.k.host.wakes.length, sends: l.k.host.sends.length }).toEqual({ requests: 0, sends: 1 });
  expect(l.k.host.sends[0]![0]).toBe(change.taskId!);
  for (const claim of ["duplicate refund", "lost receipt"]) expect(l.k.host.sends[0]![1]).toContain(`trace: ${claim}`);
  expect(l.k.host.sends[0]![1]).toContain("receipt missing");
  expect(l.k.host.sends[0]![1]).not.toMatch(/trace: unrelated|styling/);
  expect(l.run().earlier).toEqual([]);
  expect(l.run().slots.map(slot => slot.mandate)).toEqual(["exact", "exact"]);
  expect(getCouncil(l.k.db.conn, change.changeId)?.snapshot).toMatchObject({ short: "Waiting for usage", verdict: "reviewing", findings: [] });
  expect(l.run().pending).toBeUndefined();
  expect(l.run().settled).toBeUndefined();
  expect(listRounds(l.k.db.conn, change.changeId)).toHaveLength(0);
  expect(l.reviews.gateReady(l.change())).toBe(false);
  expect(l.k.host.spawns).toHaveLength(2);
  Object.assign(l.k.host.tasks.get("T50")!, { state: "running", parked: undefined });
  await l.report("T50", [bug("wrong customer")]);
  expect(l.k.host.sends).toHaveLength(2);
  expect(l.k.host.sends[1]![1]).toContain("trace: wrong customer");
  expect(l.k.host.sends[1]![1]).not.toMatch(/duplicate refund|lost receipt/);
  expect(openFindings(l.run())).toHaveLength(3);
  expect(listRounds(l.k.db.conn, change.changeId)).toHaveLength(1);
});

test("a queued review uses the scheduler gate, not its stored reason, and cannot read its sibling's evidence", async () => {
  const { l, hub, ports, accounts, change } = await sharedReview();
  const host = new HubHost(hub);
  l.k.host.task = id => host.task(id) ?? l.k.host.tasks.get(id);
  accounts.setSettings({ membersUseHubApi: true });
  ports.usagePaused = "Paused";
  await l.reviews.decide(PROJECT, l.decide("plan", { reviewers: pair }));
  const [first, second] = l.run().slots;
  expect(first!.waiting).toBeDefined();
  ports.usagePaused = undefined;
  expect(host.task(first!.taskId!)?.parked).toBeUndefined();
  ports.usagePaused = "Paused";
  await l.report(second!.taskId!, [bug("lost receipt")]);
  expect(l.k.host.sends).toHaveLength(1);
  const reviewer = { projectRef: PROJECT, by: "reviewer", agent: { kind: "task" as const, taskId: first!.taskId! } };
  expect(reviewRead(hub, reviewer, { pr: change.prUrl })).toMatchObject({ prs: [{ open: [], reviews: [] }] });
  hub.shutdown.abort();
});

test("an early blocker wakes the writer waiting for this PR to merge without settling the review", async () => {
  const l = lab();
  const change = await l.start();
  l.k.host.waits.set(change.taskId!, `wait_ci on ${change.prUrl} (merge)`);
  Object.assign(l.k.host.tasks.get("T50")!, { state: "idle", parked: true });
  await l.report("T51", [bug("lost receipt")]);
  l.restart();
  await l.reviews.again(l.change());
  expect(l.k.host.held).toHaveLength(0);
  expect(l.k.host.sends).toEqual([[change.taskId!, expect.stringContaining("trace: lost receipt")]]);
  expect(l.run().settled).toBeUndefined();
  expect(l.reviews.gateReady(l.change())).toBe(false);
});

for (const transition of ["amendment", "dissent", "recheck"]) {
  test(`an interrupted handoff needs verification after same-head ${transition}`, async () => {
    const l = lab();
    const change = await l.start();
    Object.assign(l.k.host.tasks.get("T50")!, { state: "idle", parked: true });
    const send = l.k.host.messageTask.bind(l.k.host);
    let interrupted: ReturnType<typeof l.run> | undefined;
    l.k.host.messageTask = async (...args) => {
      interrupted = l.run();
      await send(...args);
    };
    await l.report("T51", [bug("lost receipt")]);
    l.k.host.messageTask = send;
    saveRun(l.k.db.conn, change.changeId, interrupted!, l.k.clock.ms);
    l.restart();
    if (transition === "amendment") {
      await l.reviews.again(l.change());
      await l.reviews.amend({ repo: REPO, number: 32, headSha: change.headSha, confirm: true,
        revision: l.reviews.assignment(l.change())!.revision, reviewers: [pair[1]!] }, () => undefined, () => {});
      await l.reviews.again(l.change());
      expect(l.run().pending).toBeUndefined();
      await l.report("T52", [], [{ id: "M1", status: "open" }]);
    } else {
      await l.report("T50");
      expect(l.run().pending?.why).toContain("Reviewers reported open issues");
      if (transition === "recheck") {
        await l.reviews.decide(PROJECT, l.decide("recheck", { reason: "Check the receipt again." }));
        for (const id of ["T52", "T53"]) await l.report(id, [], [{ id: "M1", status: "open" }]);
      }
    }
    expect(l.k.host.sends).toHaveLength(1);
    expect(l.run().pending?.why).toContain("Check whether the writer received");
    expect(l.reviews.gateReady(l.change())).toBe(false);
  });
}

for (const action of ["recheck", "fix"] as const) {
  test(`a refused handoff followed by ${action} does not repeat on a same-head usage wait`, async () => {
    const l = lab();
    const change = await l.start();
    Object.assign(l.k.host.tasks.get("T50")!, { state: "idle", parked: true });
    const send = l.k.host.messageTask.bind(l.k.host);
    l.k.host.messageTask = async () => { throw new Error("offline writer"); };
    await l.report("T51", [bug("lost receipt")]);
    l.k.host.messageTask = send;
    await l.report("T50");
    expect(l.run().pending?.why).toContain("offline writer");
    await l.reviews.decide(PROJECT, l.decide(action, { reason: "Check the receipt again." }));
    if (action === "fix") {
      expect(l.k.host.sends).toEqual([[change.taskId!, expect.stringContaining("trace: lost receipt")]]);
      l.k.gh.pulls.get(32)!.state = "closed";
      await l.k.train.step(REPO);
      l.k.gh.pulls.get(32)!.state = "open";
      expect(await l.k.enqueue(32)).toMatchObject({ headSha: change.headSha, taskId: change.taskId });
    }
    Object.assign(l.k.host.tasks.get("T52")!, { state: "idle", parked: true });
    await l.report("T53", [], [{ id: "M1", status: action === "fix" ? "open" : "fixed" }]);
    l.restart();
    await l.reviews.again(l.change());
    expect(l.run().slots[0]!.waiting).toBeDefined();
    expect(l.run().pending).toBeUndefined();
    expect(l.k.host.sends).toHaveLength(action === "fix" ? 1 : 0);
    if (action === "fix") expect(l.run().delivered).toHaveLength(1);
    else expect(l.run().deliveryError).toContain("offline writer");
    expect(l.reviews.gateReady(l.change())).toBe(false);
  });
}

test("writer takeover clears a refused handoff but preserves the reviewers' disagreement", async () => {
  const l = lab();
  const change = await l.start();
  Object.assign(l.k.host.tasks.get("T50")!, { state: "idle", parked: true });
  const send = l.k.host.messageTask.bind(l.k.host);
  l.k.host.messageTask = async () => { throw new Error("offline writer"); };
  await l.report("T51", [bug("lost receipt")]);
  l.k.host.messageTask = send;
  await l.report("T50");
  expect(l.run().pending?.why).toContain("offline writer");
  const writer = l.k.host.tasks.get(change.taskId!)!;
  writer.state = "cancelled";
  for (const taskId of ["T33", "T34"]) l.k.host.tasks.set(taskId, { ...writer, taskId, state: "running" });
  l.k.host.underWay.push({ taskId: "T33", workstreamId: change.workstreamId, text: "Take over", pr: change.prUrl, notDuplicateOf: [writer.taskId] });
  await l.reviews.again(l.change());
  expect(l.change().taskId).toBe("T33");
  expect(l.run().pending?.why).toContain("recheck");
  expect(l.run().pending?.why).not.toContain("offline writer");
  await l.k.train.enqueue(PROJECT, { taskId: "T34", prUrl: change.prUrl });
  expect(l.k.host.sends).toHaveLength(0);
  await l.reviews.decide(PROJECT, l.decide("fix"));
  expect(l.k.host.sends).toEqual([["T34", expect.stringContaining("lost receipt")]]);
});

test("a refused handoff remains pending until authorized recovery sends once to the same writer", async () => {
  const l = lab();
  const change = await l.start();
  const hub = new Hub({ home: l.k.dir, listen: { host: "127.0.0.1", port: 0 } }, l.k.db, l.k.clock);
  const host = new HubHost(hub);
  const attempts: unknown[] = [];
  hub.area("tasks", () => ({ message: async (caller: unknown, taskId: string, text: string) => {
    attempts.push({ caller, taskId, text });
    const task = l.k.host.tasks.get(taskId)!;
    task.state = attempts.length === 1 ? "failed" : "running";
    return task;
  } }));
  l.k.host.messageTask = host.messageTask.bind(host);
  Object.assign(l.k.host.tasks.get("T50")!, { state: "idle", parked: true });
  await l.report("T51", [bug("lost receipt")]);
  const fix = l.decide("fix");
  l.restart();
  await l.reviews.again(l.change());
  await expect(l.reviews.decide(PROJECT, fix, () => { throw new Error("refused"); })).rejects.toThrow("refused");
  expect(l.run().pending).toMatchObject({ kind: "dispute", request: fix.request });
  expect(l.run().delivered).toBeUndefined();
  expect(l.run().sent).toBeUndefined();
  expect(attempts).toHaveLength(1);
  Object.assign(l.k.host.tasks.get("T50")!, { state: "running", parked: undefined });
  await l.reviews.decide(PROJECT, fix, () => ({
    funding: ["not-the-writer"],
    retry: () => { throw new Error("A writer handoff must not retry a reviewer."); },
  }));
  await l.reviews.decide(PROJECT, fix);
  l.restart();
  await l.reviews.again(l.change());
  expect(attempts).toHaveLength(2);
  expect(attempts[1]).toEqual({ caller: { projectRef: PROJECT, by: "hub:reviews" }, taskId: change.taskId, text: expect.stringContaining("trace: lost receipt") });
  expect(l.run().delivered).toHaveLength(1);
  expect(l.run().pending).toBeUndefined();
  expect(l.k.host.spawns).toHaveLength(2);
  expect(l.reviews.gateReady(l.change())).toBe(false);
  hub.shutdown.abort();
});

test("a parked review resumes once, preserves dissent, and a lead fix cannot redeliver the same evidence", async () => {
  const l = lab();
  const change = await l.start();
  const usage = new UsageState();
  const reset = l.k.clock.ms + 1000;
  usage.apply({ seq: 1, type: "thread.usage_limited", at: new Date(l.k.clock.ms).toISOString(), machineId: "devbox",
    threadId: "review", summary: "paused", data: { usageClass: "usage_limit", resumeAt: new Date(reset).toISOString() } },
  { kind: "review", taskId: "T50" }, undefined);
  const resume = () => usage.due(reset).flatMap(due => usage.takeInOrder(due.threads))
    .filter(thread => reviewCanResume(l.k.db, thread.taskId!)).map(thread => thread.taskId);
  Object.assign(l.k.host.tasks.get("T50")!, { state: "idle", parked: true });
  await l.reviews.again(change);
  const stale = legacyRetry(l);
  l.write("T51", [bug("lost refund")]);
  l.restart();
  await Promise.all([l.reviews.again(l.change()), l.reviews.again(l.change())]);
  expect(l.k.host.sends).toHaveLength(1);
  expect(l.k.host.wakes).toHaveLength(0);
  await expect(l.reviews.decide(PROJECT, stale)).rejects.toThrow("no longer open");
  expect(resume()).toEqual(["T50"]);
  expect(resume()).toEqual([]);
  Object.assign(l.k.host.tasks.get("T50")!, { state: "running", parked: undefined });
  await l.report("T50");
  expect(reviewCanResume(l.k.db, "T50")).toBe(false);
  expect(l.run().pending?.kind).toBe("dispute");
  await l.reviews.decide(PROJECT, l.decide("fix"));
  expect(l.k.host.sends).toHaveLength(1);
  expect(l.run().sent).toBe(true);
  expect(l.reviews.gateReady(l.change())).toBe(false);
});

test("a push retires the wait, carries the evidence and requires both exact assignments anew", async () => {
  const l = lab();
  l.k.host.assignedReviewers = () => pair.map(pick => ({ ...pick, mandate: "exact", fast: false }));
  const change = await l.start();
  Object.assign(l.k.host.tasks.get("T50")!, { state: "idle", parked: true });
  await l.report("T51", [bug("lost receipt")]);
  expect(l.k.host.sends).toHaveLength(1);
  l.k.pr(32, change.branch, { "a.ts": "export const a = 2;\n" });
  await l.k.train.refresh(REPO);
  expect(reviewCanResume(l.k.db, "T50")).toBe(false);
  expect(l.run().slots).toMatchObject(pair.map(pick => ({ ...pick, mandate: "exact" })));
  expect(l.run().earlier).toMatchObject([{ id: "M1", evidence: "trace: lost receipt" }]);
  expect(l.run().delivered).toBeUndefined();
  l.write("T50", [bug("late")], [], change.headSha);
  await l.reviews.handle({ seq: 2, eventType: "review.verdict", data: { taskId: "T50" } });
  await l.report("T52", [], [{ id: "M1", status: "fixed" }]);
  expect(l.reviews.gateReady(l.change())).toBe(false);
  await l.report("T53", [], [{ id: "M1", status: "fixed" }]);
  expect(l.reviews.gateReady(l.change())).toBe(true);
  expect(l.k.host.spawns).toHaveLength(4);
  expect(l.k.host.sends).toHaveLength(1);
});

test("partial delivery requires the original eligible writer, fresh head and no known dissent", async () => {
  const l = lab();
  l.k.host.picked.push(l.k.host.picked[0]!);
  const change = await l.start();
  const writer = l.k.host.tasks.get(change.taskId!)!;
  Object.assign(l.k.host.tasks.get("T50")!, { state: "idle", parked: true });
  writer.state = "cancelled";
  await l.report("T51", [bug("lost receipt")]);
  expect(l.k.host.writerSpawns).toHaveLength(0);
  writer.state = "done";
  l.k.host.tasks.set("T33", { ...writer, taskId: "T33" });
  l.k.train.records.put({ ...change, taskId: "T33" });
  await l.reviews.again(change);
  await l.reviews.again(l.change());
  l.k.train.records.put(change);
  await l.report("T52");
  expect(l.k.host.sends).toHaveLength(0);
  expect(l.reviews.gateReady(change)).toBe(false);

  const moved = lab();
  const before = await moved.start();
  Object.assign(moved.k.host.tasks.get("T50")!, { state: "idle", parked: true });
  moved.k.pr(32, before.branch, { "a.ts": "new version\n" });
  await moved.report("T51", [bug("stale")]);
  expect(moved.k.host.sends).toHaveLength(0);
});

async function parkedLastRound() {
  const fixture = lab();
  const { k } = fixture;
  const first = await fixture.start();
  await fixture.report("T50", [bug("lost receipt")]);
  await fixture.report("T51", [bug("duplicate refund")]);
  const open = ["M1", "M2"].map(id => ({ id, status: "open" as const }));
  k.pr(32, first.branch, { "a.ts": "second revision\n" });
  await k.train.refresh(REPO);
  await fixture.report("T52", [], open);
  await fixture.report("T53", [], open);
  k.pr(32, first.branch, { "a.ts": "third revision\n" });
  await k.train.refresh(REPO);
  const head = fixture.change().headSha;
  const fixed = open.map(({ id }) => ({ id, status: "fixed" as const }));
  k.host.waits.set(first.taskId!, `wait_ci on ${first.prUrl} (merge)`);
  Object.assign(k.host.tasks.get("T54")!, { state: "idle", parked: true });
  fixture.write("T55", [bug("balance doubled"), bug("deposit missing"), { ...bug("other"), outOfScope: true }], fixed);
  const sent: string[] = [];
  const restart = async () => {
    const train = k.restarted();
    const reviews = withReviews(train, k.host);
    const hub = new Hub({ home: k.dir, listen: { host: "127.0.0.1", port: 0 } }, k.db, k.clock);
    project(hub, PROJECT);
    const { records, wakes } = leads(hub);
    records.leadPut({ projectRef: PROJECT, threadId: "lead", startedAt: new Date(k.clock.ms).toISOString(), sessionGeneration: 1 });
    const host = new HubHost(hub);
    k.host.wakeLead = host.wakeLead.bind(host);
    const pending: (() => void)[] = [];
    Object.assign(wakes, { debouncer: new Debouncer<Trigger>(() => k.clock.ms, 10, 60, 5,
      () => new Promise<void>(resolve => pending.push(resolve))) });
    wakes.freshIfDue = async () => false;
    leadWakes(hub).trigger = (owner, trigger) => wakes.trigger(owner, trigger);
    leadWiring(hub).ports.send = async (_thread, text) => { sent.push(text); return false; };
    await train.step(REPO);
    return { hub, train, reviews, pending, flush: async () => {
      for (const resolve of pending.splice(0)) resolve();
      await Promise.resolve();
      await wakes["flushing"];
    } };
  };
  return { fixture, k, first, head, fixed, sent, restart };
}

test("the last round's parked review reaches the lead once through restart before and after the wake flush", async () => {
  const { fixture, k, first, head, fixed, sent, restart } = await parkedLastRound();
  const before = await restart();
  expect(before.pending).toHaveLength(1);
  before.hub.shutdown.abort();
  const stopped = await restart();
  k.host.wsClosed = true;
  await stopped.flush();
  expect(sent).toHaveLength(0);
  stopped.hub.shutdown.abort();
  k.host.wsClosed = false;
  const again = await restart();
  await again.train.step(REPO);
  await again.flush();
  expect(sent).toHaveLength(1);
  for (const text of ["round limit", "usage", "review_read", head.slice(0, 7), "balance doubled", "deposit missing"]) expect(sent[0]).toContain(text);
  expect(sent[0]).not.toMatch(/lost receipt|duplicate refund|trace: other|review_choose/);
  again.hub.shutdown.abort();
  const after = await restart();
  await after.flush();
  expect(sent).toHaveLength(1);
  expect(fixture.run().pending).toBeUndefined();
  expect(fixture.run().delivered).toBeUndefined();
  expect(getCouncil(k.db.conn, first.changeId)?.needsYou).toBeUndefined();
  expect(after.reviews.gateReady(fixture.change())).toBe(false);
  expect(listRounds(k.db.conn, first.changeId)).toHaveLength(2);
  Object.assign(k.host.tasks.get("T54")!, { state: "running", parked: undefined });
  fixture.write("T54", [], fixed);
  await after.train.step(REPO);
  await after.train.step(REPO);
  await after.flush();
  expect(sent).toHaveLength(2);
  expect(sent[1]).toContain("review_choose");
  expect(getCouncil(k.db.conn, first.changeId)?.needsYou?.limit).toBe("rounds");
  expect(listRounds(k.db.conn, first.changeId)).toHaveLength(3);
  expect(k.host.sends).toHaveLength(2);
  expect(k.host.held).toHaveLength(0);
  expect(k.host.spawns).toHaveLength(6);
  after.hub.shutdown.abort();
});

test("a hold added while the last-round notice is pending defers it until release", async () => {
  const { k, sent, restart } = await parkedLastRound();
  const { hub, train, flush } = await restart();
  const pull = k.gh.pulls.get(32)!;
  pull.labels.push("hold");
  await train.step(REPO);
  await flush();
  expect(sent).toHaveLength(0);
  pull.labels.pop();
  await train.step(REPO);
  await flush();
  expect(sent).toEqual([expect.stringContaining("balance doubled")]);
  hub.shutdown.abort();
});

for (const otherTrigger of ["offline", "task_result", "intent"] as const) {
  test(`a last-round notice stays out of the lead's queue: ${otherTrigger}`, async () => {
    const { fixture, k, first, head, sent, restart } = await parkedLastRound();
    const { hub, train, flush } = await restart();
    const fallback = otherTrigger !== "offline";
    let online = false;
    const queue = new WriteQueue(hub, {
      isConnected: () => online,
      awaitLive: (_machine, signal) => new Promise<void>(resolve => signal?.addEventListener("abort", () => resolve())),
      sendWith: async (_target, message) => { sent.push(message); return {}; },
    });
    const { ports } = leadWiring(hub);
    ports.isOnline = () => fallback || online;
    ports.send = async (target, text, id) => (await queue.send(target, text, id)).queued;
    const review = workstream(hub, PROJECT, "Review");
    expect(review.workstreamId).toBe(first.workstreamId);
    const other = workstream(hub, PROJECT, "Other");
    other.createdAt = new Date(k.clock.ms).toISOString();
    leads(hub).records.workstreamPut(other);
    if (fallback) leadWakes(hub).trigger(PROJECT, otherTrigger === "intent"
      ? { kind: "intent", workstreamId: other.workstreamId, text: "Start Other work" }
      : { kind: "line", line: "task_result", workstreamId: other.workstreamId, text: "Other work" });
    await flush();
    expect(k.db.all("SELECT 1 FROM train_waits WHERE kind LIKE 'review-limit:%'")).toHaveLength(0);
    if (fallback) {
      expect(k.db.all("SELECT 1 FROM queued_writes")).toHaveLength(1);
      if (otherTrigger === "intent") leads(hub).records.workstreamPut({ ...other, state: "stopped" });
      k.pr(32, first.branch, { "a.ts": "fourth revision\n" });
      await train.step(REPO);
      expect(fixture.change().headSha).not.toBe(head);
      online = true;
      await queue["flush"](PROJECT.machineId);
      expect(sent).toEqual(otherTrigger === "intent" ? [] : [expect.stringContaining("Other work")]);
      expect(sent.join("")).not.toContain("balance doubled");
      const inputs = k.db.all<{ input: string }>("SELECT input FROM lead_run_inputs").map(row => JSON.parse(row.input));
      expect(inputOrigin(hub, PROJECT, inputs)).toMatchObject({ kind: "order", workstreamId: other.workstreamId });
    } else {
      expect(k.db.all("SELECT 1 FROM queued_writes")).toHaveLength(0);
      k.clock.ms += 25 * 60 * 60 * 1000;
      hub.shutdown.abort();
      const resumed = await restart();
      await resumed.flush();
      expect(sent).toEqual([expect.stringContaining("balance doubled")]);
      resumed.hub.shutdown.abort();
    }
    queue.stop();
    hub.shutdown.abort();
  });
}

test("only confirmed open evidence goes early, never at the round limit", async () => {
  const l = lab();
  const change = await l.start();
  await l.report("T50", [bug("resolved")]);
  await l.report("T51", [bug("still broken")]);
  const answers = [{ id: "M1", status: "fixed" as const }, { id: "M2", status: "open" as const }];
  l.k.pr(32, change.branch, { "a.ts": "second revision\n" });
  await l.k.train.refresh(REPO);
  Object.assign(l.k.host.tasks.get("T52")!, { state: "idle", parked: true });
  await l.report("T53", [], answers);
  expect(l.k.host.sends[1]![1]).toContain("trace: still broken");
  expect(l.k.host.sends[1]![1]).not.toContain("trace: resolved");
  await l.report("T52", [], answers);
  expect(l.k.host.sends).toHaveLength(2);
  l.k.pr(32, change.branch, { "a.ts": "third revision\n" });
  await l.k.train.refresh(REPO);
  Object.assign(l.k.host.tasks.get("T54")!, { state: "idle", parked: true });
  const pull = l.k.gh.pulls.get(32)!;
  pull.labels.push("hold");
  await l.report("T55", [], [answers[1]!]);
  expect(l.k.host.wakes).toHaveLength(0);
  pull.labels.pop();
  await l.reviews.again(l.change());
  l.restart();
  await l.reviews.again(l.change());
  expect(l.k.host.wakes).toEqual([expect.stringContaining("still broken")]);
  expect(listRounds(l.k.db.conn, change.changeId)).toHaveLength(2);
  expect(l.run().pending).toBeUndefined();
  await l.report("T54", [], [answers[1]!]);
  expect(getCouncil(l.k.db.conn, change.changeId)?.needsYou?.limit).toBe("rounds");
  expect(l.k.host.sends).toHaveLength(2);
});

test("a reviewer parked on a usage limit stays assigned without a retry request, and its verdict after resuming counts once", async () => {
  const l = lab();
  await l.start();
  // One starts queued behind the usage pause, the other is parked mid-review.
  Object.assign(l.k.host.tasks.get("T50")!, { state: "queued", parked: true });
  Object.assign(l.k.host.tasks.get("T51")!, { state: "idle", parked: true });
  await l.reviews.again(l.change());
  expect(l.run().pending).toBeUndefined();
  const stale = legacyRetry(l);
  // Persisted across a restart, then both continue at the reset.
  l.restart();
  for (const id of ["T50", "T51"]) Object.assign(l.k.host.tasks.get(id)!, { state: "running", parked: undefined });
  await l.report("T50", [bug("refund applied twice")]);
  expect(l.run().pending).toBeUndefined();
  await expect(l.reviews.decide(PROJECT, stale)).rejects.toThrow("no longer open");
  await l.report("T51");
  expect(l.k.host.spawns).toHaveLength(2);
  expect(openFindings(l.run()).map(f => f.claim)).toEqual(["refund applied twice"]);
  expect(l.reviews.gateReady(l.change())).toBe(false);
  expect(l.run().slots.map(s => s.taskId)).toEqual(["T50", "T51"]);
});

test("a parked reviewer that ends without reporting requires a decision for the real reason, also after a restart", async () => {
  for (const end of [{ state: "cancelled" }, { state: "failed", resultTail: "Stopped" }, { state: "done" }] as const) {
    const l = lab();
    await l.start();
    await l.report("T50");
    Object.assign(l.k.host.tasks.get("T51")!, { state: "idle", parked: true });
    await l.reviews.again(l.change());
    const wait = legacyRetry(l);
    Object.assign(l.k.host.tasks.get("T51")!, { ...end, parked: undefined });
    await l.reviews.again(l.change());
    l.restart();
    await l.reviews.again(l.change());
    expect(l.run().slots[1]!.failure).toBeDefined();
    expect(l.run().slots[1]!.waiting).toBeUndefined();
    expect(l.run().pending?.kind).toBe("failure");
    expect(l.run().pending?.request).not.toBe(wait.request);
    await expect(l.reviews.decide(PROJECT, wait)).rejects.toThrow("no longer open");
    await l.reviews.decide(PROJECT, l.decide("retry"));
    expect(l.run().slots.map(s => s.taskId)).toEqual(["T50", "T52"]);
    await l.report("T52");
    expect(l.reviews.gateReady(l.change())).toBe(true);
  }
});

test("a lead's retry keeps a parked reviewer that has since reported, and replaces only what is still unavailable", async () => {
  const l = lab();
  await l.start();
  Object.assign(l.k.host.tasks.get("T50")!, { state: "idle", parked: true });
  Object.assign(l.k.host.tasks.get("T51")!, { state: "failed", resultTail: "Stopped" });
  await l.reviews.again(l.change());
  const both = legacyRetry(l);
  Object.assign(l.k.host.tasks.get("T50")!, { state: "running", parked: undefined });
  await l.report("T50");
  await expect(l.reviews.decide(PROJECT, both)).rejects.toThrow("no longer open");
  await l.reviews.decide(PROJECT, l.decide("retry"));
  expect(l.run().slots.map(s => s.taskId)).toEqual(["T50", "T52"]);
  expect(l.k.host.spawns).toHaveLength(3);
  await l.report("T52");
  expect(l.reviews.gateReady(l.change())).toBe(true);
});

test("a retry sent after the parked reviewer's verdict is stored, before the train sees it, replaces nobody", async () => {
  const l = lab();
  await l.start();
  await l.report("T50");
  Object.assign(l.k.host.tasks.get("T51")!, { state: "idle", parked: true });
  await l.reviews.again(l.change());
  const retry = legacyRetry(l);
  Object.assign(l.k.host.tasks.get("T51")!, { state: "running", parked: undefined });
  l.write("T51");
  await expect(l.reviews.decide(PROJECT, retry)).rejects.toThrow("no longer open");
  expect(l.k.host.spawns).toHaveLength(2);
  await l.reviews.again(l.change());
  expect(l.reviews.gateReady(l.change())).toBe(true);
  expect(l.run().slots.map(s => s.taskId)).toEqual(["T50", "T51"]);
});

test("a retry refused because the parked reviewer went on releases the hold, and a later failure is shown with its reason", async () => {
  const l = lab();
  await l.start();
  await l.report("T50");
  const task = l.k.host.tasks.get("T51")!;
  Object.assign(task, { state: "idle", parked: true });
  await l.reviews.again(l.change());
  const retry = legacyRetry(l);
  Object.assign(task, { state: "running", parked: undefined });
  await expect(l.reviews.decide(PROJECT, retry)).rejects.toThrow("no longer open");
  l.restart();
  await l.reviews.again(l.change());
  expect(l.change().lastError?.startsWith(NEEDS_YOU_PREFIX)).toBe(false);
  Object.assign(task, { state: "failed", resultTail: "Stopped" });
  await l.reviews.again(l.change());
  expect(l.change().lastError).toBe(NEEDS_YOU_PREFIX + l.run().pending!.why);
});

test("a legacy retry cannot replace a parked reviewer; retrying a real failure leaves the parked slot alone", async () => {
  const l = lab();
  await l.start();
  Object.assign(l.k.host.tasks.get("T51")!, { state: "idle", parked: true });
  await l.reviews.again(l.change());
  const stale = legacyRetry(l);
  l.restart();
  await expect(l.reviews.decide(PROJECT, stale)).rejects.toThrow("no longer open");
  expect(l.run().pending).toBeUndefined();
  expect(l.k.host.wakes).toHaveLength(0);
  Object.assign(l.k.host.tasks.get("T50")!, { state: "failed", resultTail: "usage limit" });
  await l.reviews.again(l.change());
  expect(l.run().pending?.why).not.toContain(pair[1]!.model);
  await l.reviews.decide(PROJECT, l.decide("retry"));
  expect(l.k.host.spawns).toHaveLength(3);
  expect(l.run().slots.map(s => s.taskId)).toEqual(["T52", "T51"]);
  expect(l.k.host.tasks.get("T51")?.state).toBe("idle");
  await l.report("T50", [bug("late")]);
  expect(l.k.host.sends).toHaveLength(0);
  Object.assign(l.k.host.tasks.get("T51")!, { state: "running", parked: undefined });
  await l.report("T51");
  expect(l.reviews.gateReady(l.change())).toBe(false);
  await l.report("T52");
  expect(l.reviews.gateReady(l.change())).toBe(true);
});
