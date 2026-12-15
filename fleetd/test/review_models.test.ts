// Real train, SQLite and git; only the model calls and GitHub are fakes.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { callOf } from "../src/cli/agent_mcp/index.ts";
import { decodeLeadCall } from "../src/hub/api/decode.ts";
import { Hub } from "../src/hub/api/hub.ts";
import { chat } from "../src/hub/chat/index.ts";
import { profiles } from "../src/hub/projects/profiles.ts";
import { leadWakes, type Trigger } from "../src/hub/api/leads.ts";
import { ClaudeAccountStore } from "../src/hub/claude_accounts/index.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { bindInput, inputOrigin } from "../src/hub/leads/inputs.ts";
import { bindChips, bindReviewers, orderChips, reviewChips } from "../src/hub/leads/chips.ts";
import { registerLeadCalls as registerBrief } from "../src/hub/leads/calls.ts";
import { leads } from "../src/hub/leads/index.ts";
import { Debouncer } from "../src/hub/leads/lead_wakes.ts";
import { leadWiring } from "../src/hub/leads/ports.ts";
import { LeadRecords, threadOf } from "../src/hub/leads/records.ts";
import { renderLeadStart } from "../src/hub/leads/prompt.ts";
import { leadModels, offered } from "../src/hub/projects/picks.ts";
import { prompts } from "../src/hub/prompts/store.ts";
import { leadCalls } from "../src/hub/lead_calls/index.ts";
import { recordDecision } from "../src/hub/ledger/repo.ts";
import { WriteQueue } from "../src/hub/queue/index.ts";
import { getCouncil, listRounds } from "../src/hub/reviews/council_store.ts";
import { openFindings, replacementModel, replanError, reviewerError, type ReviewDecision, unchangedFindings } from "../src/hub/reviews/plan.ts";
import { latest, openBlocking, reviewRead } from "../src/hub/reviews/read.ts";
import { reviewCanResume, runOf, saveRun } from "../src/hub/reviews/run.ts";
import { withReviews } from "../src/hub/reviews/service.ts";
import { prKey, type MustFixAnswer, type ReviewFinding } from "../src/hub/reviews/verdict_input.ts";
import { registerLeadCalls } from "../src/hub/train/calls.ts";
import { NEEDS_YOU_PREFIX } from "../src/hub/train/notes.ts";
import { HubHost } from "../src/hub/train/hub_host.ts";
import type { Change, Task } from "../src/shared/contracts.ts";
import { listModels } from "../src/shared/ai_models.ts";
import { chipCatalog, chipError, chipInstructions } from "../src/shared/model_chips.ts";
import { ToolError } from "../src/shared/errors.ts";
import { assignedReviewer, hubTaskPorts, spawnProfile } from "../src/hub/tasks/ports.ts";
import { leadCall } from "../src/hub/tasks/calls.ts";
import { FakePorts, launchNode, tasksKit, until } from "./tasks-kit.ts";
import { project, workstream } from "./work-kit.ts";
import { Tasks } from "../src/hub/tasks/index.ts";
import { slots } from "../src/hub/slots/index.ts";
import { UsageState } from "../src/hub/usage/state.ts";
import { answering, nodeTurn, turnFor } from "./lead-input.ts";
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

test("a same-head retarget keeps a blocker on a file newly included in the reviewed diff", async () => {
  const { k, change, report, run, reviews } = lab();
  k.host.picked = k.host.picked.slice(0, 1);
  k.pr(32, "fleetd/T32-child", { "a.ts": "unfinished\n" }, { base: "release" });
  git(k.origin, ["branch", "release", "fleetd/T32-child"]);
  await Bun.write(`${k.clone}/child.md`, "child\n");
  git(k.clone, ["add", "child.md"]);
  git(k.clone, ["commit", "-q", "-m", "child"]);
  git(k.clone, ["push", "-q", "origin", "fleetd/T32-child"]);
  const initial = await k.enqueue(32);
  await report("T50");
  await k.settle();
  expect(change().state).toBe("ready");
  k.gh.pulls.get(32)!.base = "main";
  await k.settle();
  expect(change()).toMatchObject({ state: "reviewing", headSha: initial.headSha });
  expect(change().patchId).not.toBe(initial.patchId);
  await report("T51", [bug("unfinished code from release")]);
  await k.settle();
  expect(openFindings(run()).map(f => f.claim)).toEqual(["unfinished code from release"]);
  expect(reviews.gateReady(change())).toBe(false);
  expect(change().state).toBe("reviewing");
  expect(git(k.origin, ["ls-tree", "--name-only", "main"]).split("\n")).not.toContain("a.ts");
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

test("review_read explains a duplicate Opus slot after a usage limit, including after retry", async () => {
  const { k, start, change, reviews, decide } = lab();
  k.host.picked[1]!.model = "gemini-4-neon";
  Object.assign(k.host, { reviewFallback: () => ({ picks: [], models: k.host.offeredModels() }) });
  await start();
  Object.assign(k.host.tasks.get("T51")!, { state: "idle", parked: true });
  await reviews.again(change());
  const hub = new Hub({ home: k.dir, listen: { host: "127.0.0.1", port: 0 } }, k.db, k.clock);
  const lead = { projectRef: PROJECT, by: "lead", agent: { kind: "lead" as const } };
  const checkFailure = async (taskId: string) => {
    Object.assign(k.host.tasks.get(taskId)!, { state: "failed", resultTail: "Stopped" });
    await reviews.again(change());
    const read = reviewRead(hub, lead, { pr: change().prUrl });
    if (!("prs" in read)) throw new Error("Expected a short review");
    expect(read.prs[0]!.decision).toHaveProperty("reviewers", [
      pair[0], { ...pair[0], substitutedFor: "gemini-4-neon", substitutionReason: "usage limit" },
    ]);
  };
  await checkFailure("T52");
  await reviews.decide(PROJECT, decide("retry"));
  await checkFailure("T53");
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
  expect(run().slots[1]).toMatchObject({ substitutedFor: pair[0]!.model, substitutionReason: "out of credits" });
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
    expect(lead.system).toContain("`2/4` ($0.06/h, default) for docs and small fixes");
    expect(lead.system).toContain("`4/8` ($0.12/h) for normal builds and tests");
    expect(lead.system).toContain("`8/16` ($0.24/h) for full test suites, heavy builds and benchmarks");
    expect(lead.system).toContain("`fresh: true`");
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
    expect(assigned).toEqual([pick]);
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

test("a chip message does not restrict spawns on an unrelated existing order or bind it later", async () => {
  const kit = tasksKit();
  try {
    kit.ports.spawnProfile = (project, ask) => spawnProfile(kit.hub, project, ask);
    const projectRef = kit.lead.projectRef;
    const chip = { model: "claude-opus-5-5", effort: "high", speed: "fast" } as const;
    const { message } = chat(kit.hub).add(projectRef, { author: "human", text: "Export", chips: [chip] });
    answering(kit.hub, projectRef, message);
    for (const pick of [{ model: "claude-fable-5-2", reasoning: "medium" }, { model: chip.model, reasoning: chip.effort, speed: chip.speed }]) {
      const call = decodeLeadCall(callOf("lead", "spawn_agent", { workstreamId: kit.w.workstreamId, title: pick.model, prompt: "Check login", kind: "read", ...pick }));
      await leadCall(kit.hub, kit.t, { ...kit.lead, agent: { kind: "lead" } }, call as never);
      expect(orderChips(kit.hub, kit.w.workstreamId)).toEqual([]);
    }
  } finally { kit.hub.shutdown.abort(); }
});

test("a writer keeps its chip choices for delayed reviews and replans after a new order steer", async () => {
  const kit = tasksKit();
  const { hub, lead, ports } = kit;
  try {
    hub.area("tasks", () => kit.t);
    ports.spawnProfile = (project, ask) => spawnProfile(hub, project, ask);
    const host = new HubHost(hub);
    const high = { model: "claude-opus-5-5", effort: "high" } as const;
    const medium = { ...high, effort: "medium" } as const;
    const workstreamId = kit.w.workstreamId;
    const plain = await kit.spawn("First", "write");
    bindChips(hub, workstreamId, [high]);
    const writer = await kit.spawn("Export", "write", { model: high.model, reasoning: high.effort, reviewers: [high] });
    const change = { projectRef: lead.projectRef, workstreamId, taskId: writer.taskId, branch: writer.branch } as Change;
    bindChips(hub, workstreamId, [medium]);
    await kit.spawn("Import", "read", { model: medium.model, reasoning: medium.effort });
    expect(reviewChips(hub, { ...change, taskId: plain.taskId })).toEqual([]);
    expect(() => bindReviewers(reviewChips(hub, change), [medium])).toThrow("model chips");
    const [slot] = host.assignedReviewers(change)!;
    expect(slot).toEqual({ ...high, mandate: "exact" });
    const review = await host.spawnReview({ projectRef: lead.projectRef, workstreamId, taskId: writer.taskId, by: "train", title: "Review", prompt: "Review export",
      model: slot!.model, reasoning: slot!.effort, pr: `https://github.com/${REPO}/pull/42` });
    expect(kit.t.get(review.taskId)?.profile).toBe(writer.profile);
    expect(orderChips(hub, workstreamId)).toEqual([medium]);
  } finally { hub.shutdown.abort(); }
});

test("a model chip without reasoning controls can fill an exact reviewer slot", () => {
  const model = "claude-haiku-4-5-20251001";
  const models = listModels(["claude"], new Map(), { claude: new Set([model]) }, new Set([model]), [model]);
  const chip = { model };
  expect(chipCatalog(models)[0]?.efforts).toEqual([]);
  expect(chipError(chip, chipCatalog(models))).toBeUndefined();
  expect(chipInstructions([chip])).toContain("omit reasoning, use reviewer effort high");
  const slots = bindReviewers([chip], [{ model, effort: "high" }]);
  expect(reviewerError(slots, models)).toBeUndefined();
  expect(reviewerError([{ model, effort: "medium" }], models)).toContain("Unavailable");
});

test("a chip turn binds a writer and its reviewers as whole picks through MCP, queue and later order spawns", async () => {
  const k = tasksKit();
  try {
    k.ports.spawnProfile = (project, ask) => spawnProfile(k.hub, project, ask);
    const projectRef = k.lead.projectRef;
    const writer = { model: "claude-opus-5-5", effort: "high", speed: "fast" } as const;
    const reviewer = { model: "claude-opus-5-5", effort: "medium" } as const;
    const { message } = chat(k.hub).add(projectRef, { author: "human", text: "Implement with Opus high fast, review with Opus medium", chips: [writer, reviewer] });
    answering(k.hub, projectRef, message);
    bindChips(k.hub, k.w.workstreamId, message.chips!);
    const input = { workstreamId: k.w.workstreamId, title: "Tax", prompt: "Fix the refund", model: writer.model, reasoning: writer.effort, speed: writer.speed, reviewers: [reviewer] };
    const run = async (changes: object) => {
      const call = decodeLeadCall(callOf("lead", "spawn_agent", { ...input, ...changes }));
      return await leadCall(k.hub, k.t, { ...k.lead, agent: { kind: "lead" } }, call as never) as { task: Task };
    };
    await expect(run({ model: "claude-fable-5-2" })).rejects.toThrow("model chips");
    await expect(run({ reasoning: "medium" })).rejects.toThrow("model chips");
    await expect(run({ speed: "ultrafast" })).rejects.toThrow("model chips");
    await expect(run({ reviewers: [{ ...reviewer, model: "claude-fable-5-2" }] })).rejects.toThrow("Reviewer");
    await expect(run({ reviewers: [{ ...reviewer, speed: "fast" }] })).rejects.toThrow("Reviewer");
    expect(k.ports.launches).toHaveLength(0);
    const { task } = await run({ reviewers: [reviewer, writer] });
    expect(k.ports.launches[0]!.request.chip).toEqual(writer);
    expect(profiles(k.hub).chosen(task.profile!)).toMatchObject({ model: writer.model, effort: writer.effort, fast: true });
    const assigned = new HubHost(k.hub).assignedReviewers({ projectRef, taskId: task.taskId, workstreamId: task.workstreamId, branch: task.branch } as Change);
    expect(assigned).toEqual([reviewer, writer].map(pick => ({ ...pick, mandate: "exact" })));
    expect(replanError(assigned!, [{ ...reviewer, mandate: "exact" }, { model: writer.model, effort: writer.effort }])).toContain("mandated");
    answering(k.hub, projectRef);
    await expect(k.spawn("Other", "read", { model: "claude-fable-5-2" })).rejects.toThrow("model chips");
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


for (const source of ["plain", "high", "unrelated"] as const) {
  test(`first review plan distinguishes a chip request from the ${source} writer's assignment`, async () => {
    const { l: fixture, hub, ports, host, tasks, lead, order, decide } = sharedSetup();
    try {
      const { workstreamId } = order;
      const high = pair[0]!;
      const medium = { ...high, effort: "medium" as const };
      if (source !== "plain") bindChips(hub, workstreamId, [high]);
      ports.spawnProfile = (project, ask) => spawnProfile(hub, project, ask);
      const writer = await tasks.spawn(lead, { workstreamId, title: "Login", kind: "write", prompt: "Fix login", model: high.model, reasoning: high.effort });
      const { k: kit } = fixture;
      kit.host.task = id => host.task(id) ?? kit.host.tasks.get(id);
      kit.host.assignedReviewers = () => undefined;
      kit.host.offeredModels = () => [{ id: high.model, name: "Opus", company: "claude", efforts: ["medium", "high"], defaultEffort: "high" }];
      const prUrl = kit.pr(32, writer.branch!, { "a.ts": "export const a = 1;\n" });
      const change = await kit.train.enqueue(PROJECT, { taskId: writer.taskId, prUrl });
      const person = { personId: "p-owner", name: "Ola" };
      turnFor(hub, PROJECT, person);
      const { message } = chat(hub).add(PROJECT, { author: "human", person, delivery: "turn", chips: [medium],
        text: source === "unrelated" ? "Write docs with Opus medium" : "Review this PR with Opus medium" });
      answering(hub, PROJECT, message);
      registerBrief(hub);
      await leadCalls(hub).handler("brief_create")!(lead, { op: "brief_create", workstreamId, requestedBy: message.messageId,
        brief: { goal: "Login", why: "Review", constraints: [], pointers: [], doneWhen: ["Ready"] } });
      expect(orderChips(hub, workstreamId)).toEqual([medium]);
      expect(reviewChips(hub, change)).toEqual(source === "plain" ? [] : [high]);
      await expect(decide(fixture.decide("plan", { reviewers: [high] }))).rejects.toThrow("requestedBy");
      const requestedBy = source === "unrelated" ? "writer" : message.messageId;
      const [wanted, wrong] = source === "unrelated" ? [high, medium] : [medium, high];
      await expect(decide(fixture.decide("plan", { requestedBy, reviewers: [wrong] }))).rejects.toThrow("model chips");
      await decide(fixture.decide("plan", { requestedBy, reviewers: [wanted] }));
      const run = fixture.run();
      expect(run.slots[0]).toMatchObject({ ...wanted, mandate: "exact" });
      if (source !== "unrelated") expect(run.chips).toEqual([medium]);
      expect(ports.launches.at(-1)?.request.chip).toEqual(wanted);
    } finally { hub.shutdown.abort(); }
  });
}

test("train reviewers start on a shared order's own account after the writer's completion wake", async () => {
  const { l, hub, ports, host, tasks, lead, order } = sharedSetup();
  const { k } = l;
  // The writer's completion wakes the lead: no person's message is in this turn.
  const thread = threadOf(new LeadRecords(hub.db).leadGet(PROJECT)!);
  bindInput(hub, PROJECT, thread, "done", { kind: "background", continuations: [order.workstreamId] });
  nodeTurn(hub, thread, ["done"]);
  const pick = { ...pair[0]!, mandate: "exact" as const };
  const call = decodeLeadCall(callOf("lead", "spawn_agent", {
    workstreamId: order.workstreamId, title: "Refund totals", prompt: "Fix the refund total", reviewers: [pick],
  }));
  const { task } = await leadCall(hub, tasks, lead, call as never) as { task: Task };
  expect(ports.launches).toHaveLength(1);
  expect(host.assignedReviewers({ projectRef: PROJECT, taskId: task.taskId, workstreamId: order.workstreamId, branch: task.branch } as Change))
    .toEqual([pick]);
  const calls = launchNode(hub, PROJECT.machineId);
  ports.launch = hubTaskPorts(hub).launch;
  k.host.task = id => host.task(id) ?? k.host.tasks.get(id);
  Object.assign(k.host, { assignedReviewers: host.assignedReviewers.bind(host) });
  const prUrl = k.pr(32, task.branch!, { "a.ts": "export const a = 1;\n" });
  await k.train.enqueue(PROJECT, { taskId: task.taskId, prUrl });
  await k.train.step(REPO);
  expect(l.run().pending).toBeUndefined();
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ exactReview: true, model: pick.model, effort: pick.effort, claudeAccount: { kind: "hub" } });
  hub.shutdown.abort();
});

const sharedRefusal = "This request can't use the account that runs this shared work.";

for (const count of [1, 2]) {
  test(`after restart the train retries ${count} refused shared-account reviewer slots without a lead decision`, async () => {
    const fixture = lab();
    const { host, train } = fixture.k;
    host.picked.length = count;
    const spawn = host.spawnReview;
    const hint = count === 1 ? " No verified requester for this shared review. Keep the assignment and retry only on a direct request from someone authorized for the account." : "";
    host.spawnReview = async () => { throw new ToolError("forbidden", sharedRefusal + hint); };
    await fixture.start();
    expect(fixture.run().pending?.kind).toBe("failure");
    host.spawnReview = spawn;
    host.wakes.length = 0;
    fixture.restart();
    await train.step(REPO);
    await train.step(REPO);
    expect(host.spawns.map(({ model, reasoning }) => ({ model, effort: reasoning }))).toEqual(pair.slice(0, count));
    expect(fixture.run().pending).toBeUndefined();
    expect(host.wakes).toHaveLength(0);
    expect(fixture.reviews.gateReady(fixture.change())).toBe(false);
  });
}

test("the train retries a failed shared-account launch but keeps the other reviewer's verdict", async () => {
  const fixture = lab();
  const { host, train } = fixture.k;
  host.reviewSpawnFails = spawn => spawn.model === pair[1]!.model ? `fleetd could not start the task: ${sharedRefusal}` : undefined;
  await fixture.start();
  expect(fixture.run().pending?.kind).toBe("failure");
  fixture.write("T50", [bug("keep this finding")]);
  host.reviewSpawnFails = undefined;
  fixture.restart();
  await train.step(REPO);
  expect(fixture.run().slots.map(slot => slot.taskId)).toEqual(["T50", "T52"]);
  await fixture.report("T52");
  expect(openFindings(fixture.run())).toHaveLength(1);
});

for (const wait of ["a Monitor (tests)", "wait_ci on https://github.com/acme/shop/actions/runs/123"]) {
  test(`a reviewer waiting on ${wait} can report when it wakes`, async () => {
    const { k, start, change, run, reviews, report } = lab();
    k.host.picked.length = 1;
    await start();
    const reviewer = k.host.tasks.get("T50")!;
    reviewer.state = "done";
    k.host.waits.set("T50", wait);
    await reviews.handle({ seq: 1, eventType: "task.completed", data: { taskId: "T50" } });
    expect(run().slots[0]!.failure).toBeUndefined();
    expect(run().pending).toBeUndefined();
    expect(reviews.gateReady(change())).toBe(false);

    k.host.waits.delete("T50");
    reviewer.state = "running";
    await report("T50");
    expect(reviews.gateReady(change())).toBe(true);
    expect(k.host.spawns).toHaveLength(1);
  });
}

test("a reviewer whose Monitor is lost without waking it still fails for the missing verdict", async () => {
  const fixture = lab();
  const { k, start, change, run } = fixture;
  k.host.picked.length = 1;
  await start();
  k.host.tasks.get("T50")!.state = "done";
  k.host.waits.set("T50", "a Monitor");
  await fixture.reviews.again(change());
  expect(run().pending).toBeUndefined();
  k.host.waits.delete("T50");
  fixture.restart();
  await fixture.reviews.again(change());
  expect(run().pending?.kind).toBe("failure");
  expect(run().slots[0]!.failure).toBe("Review ended without a verdict.");
});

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

test("an open must-fix without a pending decision can be rechecked, never waived, on the same head", async () => {
  const { k, start, report, run, reviews, change } = lab();
  k.host.picked = k.host.picked.slice(0, 1);
  const { headSha } = await start();
  await report("T50", [bug("Preview only")]);
  expect(run().pending).toBeUndefined();
  const request = { repo: REPO, number: 32, headSha, request: "M1", action: "recheck" as const, reason: "The person approved publishing." };
  for (const invalid of [{ headSha: "old" }, { request: "M2" }, { action: "fix" as const }, { reason: "" }]) {
    await expect(reviews.decide(PROJECT, { ...request, ...invalid })).rejects.toThrow();
  }
  await reviews.decide(PROJECT, request);
  expect(k.host.spawns).toHaveLength(2);
  expect(k.host.spawns[1]?.prompt).toContain("M1:");
  expect(reviews.gateReady(change())).toBe(false);
  await report("T51", [], [{ id: "M1", status: "open" }]);
  expect(openFindings(run())).toMatchObject([{ id: "M1" }]);
  expect(reviews.gateReady(change())).toBe(false);
  await reviews.decide(PROJECT, request);
  await report("T52", [], [{ id: "M1", status: "fixed" }]);
  expect(reviews.gateReady(change())).toBe(true);
  await expect(reviews.decide(PROJECT, request)).rejects.toThrow();
});

test("#2938: same-head notes require the raising slot or an ID-specific recheck, even on the same model", async () => {
  const { k, start, report, run, reviews, change, decide } = lab();
  k.host.picked = [k.host.picked[1]!, k.host.picked[1]!];
  const { headSha } = await start();
  await report("T50");
  await report("T51", [{ ...bug("new destination asks again"), line: 2 }, bug("lost receipt"), { ...bug("retry repeats"), line: 3 }]);
  const fixed = (id: string): MustFixAnswer => ({ id, status: "fixed" });
  const note = (id: string): MustFixAnswer => ({ id, status: "note", why: "Unchanged, but non-blocking." });
  await reviews.decide(PROJECT, decide("recheck", { request: "M3", reason: "Check the retry scope independently." }));
  await report("T52", [], [fixed("M1"), note("M2"), note("M3")]);
  await report("T53", [{ ...bug("Confusing timeout name"), severity: "nonBlocking", outOfScope: true }], [note("M1"), fixed("M2"), fixed("M3")]);
  expect(openFindings(run()).map(finding => finding.id)).toEqual(["M2"]);
  expect(run().settled?.filter(finding => finding.bucket === "note").map(finding => finding.claim)).toEqual([
    "new destination asks again", "retry repeats", "Confusing timeout name",
  ]);
  expect(reviews.gateReady(change())).toBe(false);

  await reviews.decide(PROJECT, decide("recheck", { reason: "Check the remaining finding." }));
  await report("T54", [], [fixed("M2")]);
  await report("T55", [], [note("M2")]);
  expect(run().settled).toMatchObject([{ id: "M2", bucket: "note", claim: "lost receipt" }]);
  expect(change().headSha).toBe(headSha);
  expect(reviews.gateReady(change())).toBe(true);
});

test("a recheck reads the edited brief and uncited active decisions for just this order", async () => {
  const { k, start, report, decide, reviews } = lab();
  let goal = "Preview only";
  Object.assign(k.host, { workstreamGoal: () => goal });
  const { workstreamId } = await start();
  expect(k.host.spawns[0]?.prompt).toContain(goal);
  await report("T50", [bug(goal)]);
  await report("T51");
  goal = "Publish the portfolio";
  for (const [id, value] of [[workstreamId, "Wait for approval"], [workstreamId, "Ship it"], ["W999", "Other order"]] as const) {
    recordDecision(k.db.conn, { projectRef: PROJECT, scope: { kind: "workstream", workstreamId: id }, key: "release.scope", value },
      { source: "lead", by: "lead" }, 1000);
  }
  await reviews.decide(PROJECT, decide("recheck", { request: "M1", reason: "Check scope again." }));
  const prompt = k.host.spawns[2]!.prompt;
  expect(prompt).toContain(goal);
  expect(prompt).toContain("release.scope = Ship it");
  expect(prompt).toContain("override earlier brief constraints");
  expect(prompt).not.toContain("Wait for approval");
  expect(prompt).not.toContain("Other order");
});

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

test("a later review plan must still match the order's chips and carries speed into the queued review", async () => {
  const l = lab();
  l.k.host.assignedReviewers = () => undefined;
  const change = await l.start();
  const hub = new Hub({ home: l.k.dir, listen: { host: "127.0.0.1", port: 0 } }, l.k.db, l.k.clock);
  hub.area("merge_train", () => ({ train: l.k.train, reviews: l.reviews, host: new HubHost(hub) }));
  registerLeadCalls(hub);
  const lead = { projectRef: PROJECT, by: "lead", agent: { kind: "lead" as const } };
  const { workstream } = new LeadRecords(hub.db).workstreamCreate({
    projectRef: PROJECT, title: "Refund", text: "Refund", channel: "lead", by: lead.by, at: change.createdAt,
  });
  const pick = { ...pair[0]!, speed: "fast" as const };
  bindChips(hub, workstream.workstreamId, [pick]);
  const plan = (reviewers: ReviewDecision["reviewers"]) => {
    const call = decodeLeadCall(callOf("lead", "review_plan", l.decide("plan", { reviewers })));
    return leadCalls(hub).handler("review_plan")!(lead, call as never);
  };
  await expect(plan(pair)).rejects.toThrow("model chips");
  await plan([pick]);
  expect(l.k.host.spawns[0]).toMatchObject({ taskId: change.taskId, model: pick.model, reasoning: pick.effort, speed: pick.speed });
  const profile = new HubHost(hub).profileFor({ ...pair[0]!, fast: true });
  const request = { profile, reviewTask: l.run().slots[0]!.taskId! };
  expect(assignedReviewer(hub, request)).toMatchObject(pick);
  l.k.db.conn.query("UPDATE profiles SET fast = 0 WHERE name = ?").run(profile);
  expect(() => assignedReviewer(hub, request)).toThrow("stale");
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

test("a review fix after a failed writer's takeover wakes only the newest writer on that PR", async () => {
  const labRun = lab();
  const change = await labRun.start();
  await labRun.report("T50", [bug("lost receipt")]);
  await labRun.report("T51");
  const decision = labRun.decide("fix");
  const host = labRun.k.host;
  const writer = host.tasks.get(change.taskId!)!;
  writer.state = "failed";
  for (const taskId of ["T99", "T100"]) {
    host.tasks.set(taskId, { ...writer, taskId, state: "running" });
    host.underWay.push({ taskId, workstreamId: change.workstreamId, text: "Take over", pr: change.prUrl, notDuplicateOf: [writer.taskId] });
  }
  await labRun.reviews.decide(PROJECT, decision);
  expect(host.sends).toEqual([["T100", expect.stringContaining("lost receipt")]]);
  expect(labRun.change().taskId).toBe("T100");
});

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
