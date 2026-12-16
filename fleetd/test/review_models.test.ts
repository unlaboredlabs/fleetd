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
import { bindInput } from "../src/hub/leads/inputs.ts";
import { bindChips } from "../src/hub/leads/chips.ts";
import { leads } from "../src/hub/leads/index.ts";
import { Debouncer } from "../src/hub/leads/lead_wakes.ts";
import { leadWiring } from "../src/hub/leads/ports.ts";
import { LeadRecords, threadOf } from "../src/hub/leads/records.ts";
import { leadCalls } from "../src/hub/lead_calls/index.ts";
import { getCouncil, listRounds } from "../src/hub/reviews/council_store.ts";
import { candidateFindingError } from "../src/hub/reviews/candidate.ts";
import { openFindings, replacementModel, replanError, type ReviewDecision, unchangedFindings } from "../src/hub/reviews/plan.ts";
import { latest, openBlocking, reviewRead } from "../src/hub/reviews/read.ts";
import { reviewCanResume, runOf, saveRun } from "../src/hub/reviews/run.ts";
import { withReviews } from "../src/hub/reviews/service.ts";
import { prKey, type MustFixAnswer, type ReviewFinding } from "../src/hub/reviews/verdict_input.ts";
import { registerLeadCalls } from "../src/hub/train/calls.ts";
import { NEEDS_YOU_PREFIX } from "../src/hub/train/notes.ts";
import { HubHost } from "../src/hub/train/hub_host.ts";
import type { Change, Task } from "../src/shared/contracts.ts";
import { ToolError } from "../src/shared/errors.ts";
import { hubTaskPorts, spawnProfile } from "../src/hub/tasks/ports.ts";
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
  const report = async (id: string, findings: ReviewFinding[] = [], resolved?: MustFixAnswer[], sha?: string) => {
    write(id, findings, resolved, sha);
    await reviews.handle({ seq: 1, eventType: "review.verdict", data: { taskId: id } });
  };
  const decide = (action: ReviewDecision["action"], extra: Partial<ReviewDecision> = {}) => ({
    action, repo: REPO, number: 32, headSha: change().headSha, request: run().pending!.request, ...extra,
  });
  return { k, start, change, run, write, report, decide, get reviews() { return reviews; }, restart() { reviews = withReviews(k.train, k.host); } };
}

const labelledWorkflow = { ".github/workflows/ci.yml": `on: {pull_request: {types: [opened, labeled, synchronize]}}
jobs:
  ci:
    if: contains(github.event.pull_request.labels.*.name, 'fleetd:next')
` };

test("a bot's frozen candidate starts checks and both slots together, previews once and returns one complete repair", async () => {
  const fixture = lab();
  const { k, run, start, report, change } = fixture;
  const hub = new Hub({ home: k.dir, listen: { host: "127.0.0.1", port: 0 } }, k.db, k.clock);
  const host = new HubHost(hub);
  k.db.conn.query("INSERT INTO project_env (machine_id, project_id, name, kind, value, bytes, updated_at) VALUES (?, ?, 'SPEED_FROZEN_CANDIDATE', 'plain', ?, 1, '')")
    .run(PROJECT.machineId, PROJECT.projectId, "1");
  Object.assign(k.host, { frozenCandidate: host.frozenCandidate.bind(host) });
  k.commitMain(labelledWorkflow);
  const checks: string[] = [];
  k.gh.runs = sha => {
    checks.push(sha);
    return [{ id: 1, name: "ci", status: "completed", conclusion: checks[0] === sha ? "failure" : "success", html_url: "https://ci.example.invalid/1" }];
  };
  const started: string[] = [];
  const watch = k.train.startCandidateChecks.bind(k.train);
  k.train.startCandidateChecks = async (current, pull) => {
    started.push(current.headSha);
    await Promise.resolve();
    expect(k.host.spawns).toHaveLength(2 * started.length);
    await watch(current, pull);
  };
  const first = await start();
  expect(started).toEqual([first.headSha]);
  expect(checks).toContain(first.headSha);
  expect(k.gh.pulls.get(32)!.labels).toContain("fleetd:next");
  await k.train.step(REPO);
  expect(k.gh.log.filter(line => line.includes("label #32"))).toEqual(["label #32"]);
  const tree = git(k.origin, ["rev-parse", `${first.headSha}^{tree}`]);
  expect(run().candidate?.tree).toBe(tree);
  for (const slot of k.host.spawns) {
    expect(slot.prompt).toContain(tree);
    expect(slot.prompt).toContain(`git diff ${run().candidate!.base}...${first.headSha}`);
    expect(slot.prompt).not.toContain("gh pr diff");
    expect(slot.prompt).toContain("Proposed edit:");
  }
  const lost = { ...bug("lost receipt"), evidence: "trace: lost receipt. Proposed edit: store it first." };
  const double = { ...bug("double charge"), evidence: "trace: double charge. Proposed edit: stop on retry." };
  expect(candidateFindingError([lost, bug("no fix")])).toContain("Resubmit");
  expect(candidateFindingError([lost, double])).toBeUndefined();
  await report("T51", [lost]);
  fixture.restart();
  await fixture.reviews.again(change());
  expect(k.host.sends).toEqual([[first.taskId!, expect.stringContaining("do not push")]]);
  expect(run().settled).toBeUndefined();
  await report("T50", [double]);
  await fixture.reviews.again(change());
  expect(k.host.sends).toHaveLength(2);
  const packet = k.host.sends[1]![1];
  expect(packet).toContain(`Repair packet for ${first.headSha}`);
  expect(packet).toContain(lost.evidence);
  expect(packet).toContain("trace: double charge");
  expect(packet).toContain("ci https://ci.example.invalid/1");
  k.pr(32, first.branch, { "a.ts": "export const a = 2;\n" });
  await k.train.refresh(REPO);
  await k.train.refresh(REPO);
  const second = change();
  expect(started).toEqual([first.headSha, second.headSha]);
  expect(checks).toContain(second.headSha);
  expect(k.host.spawns).toHaveLength(4);
  for (const slot of k.host.spawns.slice(2)) {
    expect(slot.prompt).toContain(`${first.headSha}..${second.headSha}`);
    expect(slot.prompt).toContain("M1:");
    expect(slot.prompt).toContain("M2:");
  }
  const fixed = ["M1", "M2"].map(id => ({ id, status: "fixed" as const }));
  await report("T52", [], fixed);
  expect(fixture.reviews.gateReady(change())).toBe(false);
  await report("T53", [], fixed);
  expect(change().state).toBe("ready");
  expect(change().reviews.map(review => review.prHeadSha)).toEqual([second.headSha, second.headSha]);
  hub.shutdown.abort();
});

test("a frozen candidate previews the last review blocker while CI runs and sends one packet after it fails", async () => {
  const { k, start, report, run } = lab();
  Object.assign(k.host, { frozenCandidate: () => true });
  k.commitMain({ ".github/workflows/ci.yml": "on: pull_request\njobs:\n  ci:\n    runs-on: ubuntu-latest\n" });
  let running = true;
  k.gh.runs = () => [{ id: 1, name: "ci", status: running ? "in_progress" : "completed", conclusion: running ? null : "failure", html_url: "https://ci.example.invalid/7" }];
  const first = await start();
  await report("T50");
  await report("T51", [{ ...bug("lost receipt"), evidence: "trace. Proposed edit: store it." }]);
  expect(k.host.sends).toEqual([[first.taskId!, expect.stringContaining("do not push")]]);
  expect(run().sent).toBeFalsy();
  await k.train.step(REPO);
  expect(k.host.sends).toHaveLength(1);
  const runs = k.gh.runs;
  k.gh.runs = sha => [...runs(sha), { id: 2, name: "lint", status: "completed", conclusion: "failure", html_url: "https://ci.example.invalid/lint" }];
  await k.train.step(REPO);
  expect(k.host.sends).toHaveLength(1);
  running = false;
  await k.train.step(REPO);
  await k.train.refresh(REPO);
  expect(k.host.sends).toHaveLength(2);
  expect(k.host.sends[1]![1]).toContain("lost receipt");
  expect(k.host.sends[1]![1]).toContain("https://ci.example.invalid/7");
  expect(k.host.sends[1]![1]).toContain("https://ci.example.invalid/lint");
});

test("a frozen candidate waits past a pre-label skip before sending its packet", async () => {
  const { k, start, report } = lab();
  Object.assign(k.host, { frozenCandidate: () => true });
  k.commitMain(labelledWorkflow);
  const skippedAt = new Date(k.clock.ms - 5000).toISOString();
  k.gh.runs = () => [{ id: 1, name: "ci", status: "completed", conclusion: "skipped", completed_at: skippedAt }];
  const first = await start();
  await report("T50");
  await report("T51", [{ ...bug("lost receipt"), evidence: "trace. Proposed edit: store it." }]);
  expect(k.host.sends).toEqual([[first.taskId!, expect.stringContaining("do not push")]]);
  k.gh.runs = () => [{ id: 2, name: "ci", status: "completed", conclusion: "failure", html_url: "https://ci.example.invalid/32" }];
  await k.train.step(REPO);
  expect(k.host.sends[1]![1]).toContain("https://ci.example.invalid/32");
});

test("a ready frozen candidate keeps its label while the train takes another PR", async () => {
  const { k, start, report } = lab();
  Object.assign(k.host, { frozenCandidate: () => true });
  k.commitMain(labelledWorkflow);
  const first = await start();
  await report("T50");
  await report("T51");
  k.pr(33, "fleetd/T33-b", { "b.ts": "export const b = 1;\n" });
  k.gh.runs = sha => [{ id: 1, name: "ci", status: sha === first.headSha ? "completed" : "in_progress", conclusion: sha === first.headSha ? "failure" : null }];
  const second = await k.enqueue(33);
  for (const taskId of ["T52", "T53"]) await report(taskId, [], undefined, second.headSha);
  await k.train.step(REPO);
  expect(k.change(32).state).toBe("ci_failed");
  expect(k.change(33).state).toBe("ready");
  expect(k.gh.log.filter(line => line.includes("label #33"))).toEqual(["label #33"]);
});

test("a frozen candidate reports a check timeout without approving the change", async () => {
  const { k, start, report, change, reviews } = lab();
  Object.assign(k.host, { frozenCandidate: () => true });
  k.gh.runs = () => [{ id: 1, name: "ci", status: "in_progress", conclusion: null }];
  await start();
  await report("T50");
  await report("T51", [{ ...bug("lost receipt"), evidence: "trace. Proposed edit: store it." }]);
  expect(k.host.sends).toHaveLength(1);
  k.clock.ms += k.train.options.ciTimeoutMs;
  await reviews.again(change());
  expect(k.host.sends[1]![1]).toContain("Timed out waiting");
  expect(reviews.gateReady(change())).toBe(false);
});

test("a frozen candidate with red CI on a changed push waits for both re-reviewers", async () => {
  const { k, start, report, change } = lab();
  Object.assign(k.host, { frozenCandidate: () => true });
  const first = await start();
  await report("T50");
  await report("T51");
  expect(change().state).toBe("ready");
  k.pr(32, first.branch, { "a.ts": "export const a = 2;\n" });
  k.gh.runs = () => [{ id: 1, name: "ci", status: "completed", conclusion: "failure", html_url: "https://ci.example.invalid/8" }];
  await k.train.step(REPO);
  expect(change().state).toBe("reviewing");
  await report("T52");
  expect(k.host.sends.some(([, text]) => text.includes("Fix your PR"))).toBe(false);
  await report("T53", [{ ...bug("wrong value"), evidence: "trace. Proposed edit: use 3." }]);
  const repairs = k.host.sends.filter(([, text]) => text.includes("Fix your PR"));
  expect(repairs).toHaveLength(1);
  expect(repairs[0]![1]).toContain("wrong value");
  expect(repairs[0]![1]).toContain("https://ci.example.invalid/8");
});

test("a frozen candidate moves only on a ready push; stale and clean siblings cannot erase a blocker", async () => {
  const { k, start, run, report, change, reviews } = lab();
  Object.assign(k.host, { frozenCandidate: () => true });
  const first = await start();
  await report("T50");
  k.pr(32, first.branch, { "a.ts": "export const a = 2;\n" }, { draft: true });
  await report("T51");
  expect(run().settled).toBeUndefined();
  await k.train.refresh(REPO);
  expect(k.host.spawns).toHaveLength(2);
  k.pr(32, first.branch, { "a.ts": "export const a = 3;\n" });
  await k.train.refresh(REPO);
  expect(k.host.spawns).toHaveLength(4);
  await report("T52");
  await report("T53", [{ ...bug("double charge"), evidence: "retry charges twice. Proposed edit: stop on retry." }]);
  expect(run().pending).toBeUndefined();
  expect(reviews.gateReady(change())).toBe(false);
  expect(k.host.sends).toEqual([[first.taskId!, expect.stringContaining(`Repair packet for ${change().headSha}`)]]);
});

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
