// Reviews run only on models the person picked in Settings › AI: the bot's Agents pick, then its Leads pick, each as it
// runs now, one lane per company. A company no pick names gets no lane, so the OpenAI lane never runs GPT-6.2 Sol by
// itself, as it did on the devbox with every company connected and nothing picking it. A lane that can't run (stopped,
// parked on a usage limit, its sign-in gone) is dropped with a note while another company's lane decides, and never
// starts again on its model.
import { afterEach, expect, test } from "bun:test";
import { ClaudeAccountStore } from "../src/hub/claude_accounts/index.ts";
import { executors } from "../src/hub/executor/index.ts";
import { picks } from "../src/hub/projects/picks.ts";
import { Panel } from "../src/hub/reviews/panel.ts";
import { withReviews } from "../src/hub/reviews/service.ts";
import type { CheckVerdict, ReviewFinding } from "../src/hub/reviews/verdict_input.ts";
import { HubHost } from "../src/hub/train/hub_host.ts";
import { KEY_MISSING_TEXT, KEY_TEXT, SIGNIN_TEXT } from "../src/node/runner/codex_spec.ts";
import { listModels, type RunsOn } from "../src/shared/ai_models.ts";
import type { Change } from "../src/shared/contracts.ts";
import { PROJECT, testHub } from "./hub-helpers.ts";
import { Kit } from "./train_kit.ts";

const opus: RunsOn = { model: "claude-opus-5-5", fast: false, effort: "high" };
const astra: RunsOn = { model: "gpt-6.3-astra", fast: false, effort: "high" };

let kits: Kit[] = [];
afterEach(() => {
  for (const k of kits) k.done();
  kits = [];
});

function lab(picked: RunsOn[]) {
  const k = new Kit();
  kits.push(k);
  const host = k.host as unknown as Record<string, unknown>;
  // A devbox with all three companies connected offers every model nobody switched off, GPT-6.2 Sol among them.
  host.offeredModels = () => listModels(["claude", "google", "openai"]);
  host.reviewModels = () => picked;
  host.profileFor = (on: RunsOn) => `${on.model}-${on.effort}`;
  const notes: string[] = [];
  const panel = new Panel({
    db: k.db.conn,
    host: k.host as never,
    train: k.train,
    by: "hub:reviews",
    note: (_id, text) => notes.push(text),
    lastError: (id) => k.train.records.get(id)?.lastError,
    wakeLead: async (_change, text) => {
      k.host.wakes.push(text);
    },
  });
  const spawned = () => k.host.spawns.map((s) => [(s as { lane?: string }).lane, (s as { model?: string }).model]);
  const verdict = (taskId: string, change: Change, findings: ReviewFinding[] = []) => {
    const blocking = findings.filter((f) => f.severity === "blocking").length;
    k.db.conn
      .query("INSERT INTO review_verdicts (task_id, pr_key, sha, blocking, at_ms, data) VALUES (?, NULL, ?, ?, 0, ?)")
      .run(taskId, change.headSha, blocking, JSON.stringify({ taskId, prHeadSha: change.headSha, blocking, nonBlocking: 0, summary: "ran the tests", findings }));
    k.db.conn
      .query("INSERT OR REPLACE INTO review_bindings (task_id, pr_head_sha, patch_id, blocking, non_blocking) VALUES (?, ?, ?, ?, 0)")
      .run(taskId, change.headSha, change.patchId!, blocking);
  };
  return { k, panel, notes, spawned, verdict, picked };
}

const start = (panel: Panel, change: Change) => panel.startCouncil(change, change.patchId!, { body: "", round: 1, earlierMustFixes: [], repros: [] });

/** A risky PR (it touches billing): the council, one lane per picked company. */
async function risky(k: Kit): Promise<Change> {
  k.pr(21, "fleetd/T21-a", { "src/billing/invoice.ts": "export const total = (a: number) => a;\n" });
  return k.enqueue(21);
}

/** A low-risk PR: one reviewer. */
async function plain(k: Kit): Promise<Change> {
  k.pr(22, "fleetd/T22-a", { "src/format.ts": "export const trim = (s: string) => s.trim();\n" });
  return k.enqueue(22);
}

test("the OpenAI lane runs the person's OpenAI pick, never GPT-6.2 Sol, and a company nobody picked gets no lane", async () => {
  const { k, panel, spawned } = lab([opus, astra]);
  const change = await risky(k);
  await start(panel, change);
  expect(spawned()).toEqual([
    ["claude", "claude-opus-5-5"],
    ["openai", "gpt-6.3-astra"],
  ]);
});

test("with only the Agents pick, a risky PR gets that model and the failing-test check, and no other company", async () => {
  const { k, panel, spawned } = lab([opus]);
  const change = await risky(k);
  await start(panel, change);
  expect(spawned()).toEqual([
    ["claude", "claude-opus-5-5"],
    ["breaker", "claude-opus-5-5"],
  ]);
});

test("with no picked model that can run, no reviewer starts and the lead is told why", async () => {
  const { k, panel, spawned } = lab([]);
  const change = await plain(k);
  await start(panel, change);
  expect(spawned()).toEqual([]);
  expect(k.host.wakes).toEqual(["held: the reviewer couldn't run (no model picked in Settings › AI can review it), so this PR doesn't merge until it reports; enqueue it again to start it again"]);
});

test("a stopped lane is dropped, never started again, and the other company's verdict decides", async () => {
  const { k, panel, notes, spawned, verdict } = lab([opus, astra]);
  const change = await risky(k);
  await start(panel, change);
  await k.host.cancelTask(change.projectRef, "lead", "T51", "stopped by the lead");
  verdict("T50", change);
  await panel.advanceCouncil(change, change.patchId!);

  expect(spawned()).toHaveLength(2);
  const state = panel.stateCouncil(change.changeId, change.patchId!);
  expect(state?.lanes.map((l) => l.lane)).toEqual(["claude"]);
  expect(state?.missing).toEqual([]);
  expect(state?.complete).toBe(true);
  expect(notes).toContain("review council: OpenAI's reviewer T51 was stopped, so the review went on without OpenAI.");
  expect(k.host.wakes).toEqual([]);
});

test("a lane parked on a usage limit is dropped and stopped, so it doesn't run on at the reset", async () => {
  const { k, panel, notes, spawned, verdict } = lab([opus, astra]);
  const change = await risky(k);
  await start(panel, change);
  Object.assign(k.host.tasks.get("T51")!, { state: "idle", parked: true });
  verdict("T50", change);
  await panel.advanceCouncil(change, change.patchId!);

  expect(spawned()).toHaveLength(2);
  expect(k.host.tasks.get("T51")?.state).toBe("cancelled");
  expect(panel.stateCouncil(change.changeId, change.patchId!)?.complete).toBe(true);
  expect(notes).toContain("review council: OpenAI's reviewer T51 is parked on a usage limit, so the review went on without OpenAI.");
});

test("a lane whose sign-in is gone is dropped rather than tried again on its model", async () => {
  const { k, panel, spawned, verdict } = lab([opus, astra]);
  const change = await risky(k);
  await start(panel, change);
  Object.assign(k.host.tasks.get("T51")!, { state: "failed", resultTail: "OpenAI: not signed in on this machine" });
  verdict("T50", change);
  await panel.advanceCouncil(change, change.patchId!);

  expect(spawned()).toHaveLength(2);
  expect(panel.stateCouncil(change.changeId, change.patchId!)?.complete).toBe(true);
});

test("a blocker beside a dropped lane is proven by a picked model that can run, never the dropped company's; a proof that can't start leaves it standing", async () => {
  const { k, panel, spawned, verdict } = lab([opus, astra]);
  const change = await risky(k);
  await start(panel, change);
  // OpenAI's lane loses its sign-in and is dropped; Claude's reviewer finds a blocker, and Claude's proof can't start.
  Object.assign(k.host.tasks.get("T51")!, { state: "failed", resultTail: "OpenAI: not signed in on this machine" });
  k.host.reviewSpawnFails = () => "no machine can run claude-opus-5-5 now";
  verdict("T50", change, [{ severity: "blocking", path: "src/billing/invoice.ts", line: 1, claim: "total() drops the tax line" }]);
  await panel.advanceCouncil(change, change.patchId!);

  expect(spawned().slice(2)).toEqual([["breaker", "claude-opus-5-5"]]);
  const state = panel.stateCouncil(change.changeId, change.patchId!);
  expect(state?.blocks).toBe(true);
  expect(state?.merged.filter((m) => m.counts).map((m) => m.why)).toEqual(["upheld"]);
});

test("the only reviewer that can't run moves to the next pick, never the same model again", async () => {
  const { k, panel, spawned } = lab([opus, astra]);
  const change = await plain(k);
  await start(panel, change);
  await k.host.cancelTask(change.projectRef, "lead", "T50", "stopped by the lead");
  await panel.advanceCouncil(change, change.patchId!);
  expect(spawned()).toEqual([
    ["reviewer", "claude-opus-5-5"],
    ["reviewer", "gpt-6.3-astra"],
  ]);
});

test("the only reviewer parked on a usage limit, with no other pick, waits for the reset: no hold, no new model", async () => {
  const { k, panel, spawned } = lab([opus]);
  const change = await plain(k);
  await start(panel, change);
  Object.assign(k.host.tasks.get("T50")!, { state: "idle", parked: true });
  await panel.advanceCouncil(change, change.patchId!);
  expect(spawned()).toHaveLength(1);
  expect(k.host.tasks.get("T50")?.state).toBe("idle");
  expect(k.host.wakes).toEqual([]);
});

test("an OpenAI lane that ends twice without a verdict is dropped while Claude's lane decides: never held, no lead woken", async () => {
  const { k, panel, spawned, verdict, notes } = lab([opus, astra]);
  const change = await risky(k);
  await start(panel, change);
  Object.assign(k.host.tasks.get("T51")!, { state: "failed", resultTail: "crashed" });
  await panel.advanceCouncil(change, change.patchId!);
  expect(spawned().at(-1)).toEqual(["openai", "gpt-6.3-astra"]);
  Object.assign(k.host.tasks.get("T52")!, { state: "failed", resultTail: "crashed" });
  await panel.advanceCouncil(change, change.patchId!);
  expect(spawned()).toHaveLength(3);
  expect(k.host.wakes).toEqual([]);
  expect(notes.at(-1)).toBe("review council: OpenAI's reviewer T52 failed: crashed, so the review went on without OpenAI.");
  verdict("T50", change);
  const state = panel.stateCouncil(change.changeId, change.patchId!);
  expect(state?.lanes.map((l) => l.lane)).toEqual(["claude"]);
  expect(state?.complete).toBe(true);
});

test("enqueued again, a lane held before this fix whose company nobody picks now is dropped, and the other verdicts decide", async () => {
  const { k, panel, spawned, verdict, picked } = lab([opus, astra]);
  const change = await risky(k);
  await start(panel, change);
  Object.assign(k.host.tasks.get("T51")!, { state: "failed", resultTail: "crashed" });
  await panel.advanceCouncil(change, change.patchId!);
  Object.assign(k.host.tasks.get("T52")!, { state: "failed", resultTail: "crashed" });
  // The row fleetd wrote when a lane out of tries held the PR.
  k.db.conn
    .query("INSERT INTO review_tasks (task_id, change_id, role, patch_id, lane) VALUES (?1, ?2, 'unrun', ?3, 'openai')")
    .run(`unrun:${change.changeId}:${change.patchId}:openai`, change.changeId, change.patchId!);
  verdict("T50", change);

  // The person's picks no longer name an OpenAI model; the lead enqueues the PR again.
  picked.splice(1);
  expect(await panel.retryHeld(change, change.patchId!)).toBe(true);
  expect(spawned()).toHaveLength(3);
  const state = panel.stateCouncil(change.changeId, change.patchId!);
  expect(state?.lanes.map((l) => l.lane)).toEqual(["claude"]);
  expect(state?.complete).toBe(true);
});

/** A workspace key saved in Settings › AI on the devbox. */
const key = { sealedOn: [{ machineId: PROJECT.machineId, fingerprint: "ab12cd34" }], updatedAt: "2026-11-08T10:00:00.000Z", updatedBy: { personId: "p-own", name: "Own" } };

test("a bot's reviewers are its Agents pick, then its Leads pick, as each runs now", () => {
  const t = testHub();
  try {
    new ClaudeAccountStore(t.hub.db).putGeminiKey(key);
    new ClaudeAccountStore(t.hub.db).putOpenaiKey(key);
    picks(t.hub).set(PROJECT, "agents", { model: "gemini-4-neon", reasoning: "xhigh" });
    picks(t.hub).set(undefined, "leads", { model: "gpt-6.3-astra", reasoning: "high" });
    expect(new HubHost(t.hub).reviewModels(PROJECT)).toEqual([
      { model: "gemini-4-neon", fast: false, effort: "xhigh" },
      { model: "gpt-6.3-astra", fast: false, effort: "high" },
    ]);
  } finally {
    t.done();
  }
});

test("an OpenAI-only workspace on Auto reviews on GPT-6.3 Astra, never GPT-6.2 Sol", () => {
  const t = testHub();
  try {
    // Only the workspace's OpenAI key on the devbox, which is signed out of Claude; Agents and Leads both on Auto.
    t.hub.db.conn.run("INSERT OR IGNORE INTO machines (machine_id, data) VALUES (?, '{}')", [PROJECT.machineId]);
    executors(t.hub).rememberRunner(PROJECT.machineId, { runner: "claude", supported: ">=2", versionOk: true, login: "logged_out" });
    new ClaudeAccountStore(t.hub.db).putOpenaiKey(key);
    picks(t.hub).set(PROJECT, "agents", { auto: true });
    picks(t.hub).set(undefined, "leads", { auto: true });
    expect(new HubHost(t.hub).reviewModels(PROJECT)).toEqual([
      { model: "gpt-6.3-astra", fast: false, effort: "high" },
      { model: "gpt-6.3-astra", fast: false, effort: "high" },
    ]);
  } finally {
    t.done();
  }
});

test("with OpenAI not connected (no workspace key, no one's sign-in), a pick of an OpenAI model gets no lane", async () => {
  const t = testHub();
  try {
    // Google connected by a workspace key; OpenAI not at all, though the Leads pick names GPT-6.3 Astra.
    new ClaudeAccountStore(t.hub.db).putGeminiKey(key);
    picks(t.hub).set(PROJECT, "agents", { model: "gemini-4-neon", reasoning: "xhigh" });
    picks(t.hub).set(undefined, "leads", { model: "gpt-6.3-astra", reasoning: "high" });
    const reviewers = new HubHost(t.hub).reviewModels(PROJECT);
    expect(reviewers).toEqual([{ model: "gemini-4-neon", fast: false, effort: "xhigh" }]);

    // The council on a risky PR: Google's pick and the failing-test check, no OpenAI lane.
    const { k, panel, spawned } = lab(reviewers);
    const change = await risky(k);
    await start(panel, change);
    expect(spawned()).toEqual([
      ["google", "gemini-4-neon"],
      ["breaker", "gemini-4-neon"],
    ]);
  } finally {
    t.done();
  }
});

/** The train with its reviews over the kit, reviewing on `picked`. */
function train(picked: RunsOn[]) {
  const k = new Kit();
  kits.push(k);
  k.host.picked = picked;
  const host = k.host as unknown as Record<string, unknown>;
  host.offeredModels = () => listModels(["claude", "google", "openai"]);
  host.profileFor = (on: RunsOn) => `${on.model}-${on.effort}`;
  const reviews = withReviews(k.train, k.host);
  const ended = async (taskId: string, state: "cancelled" | "failed", tail = "") => {
    Object.assign(k.host.tasks.get(taskId)!, { state, resultTail: tail });
    await reviews.handle({ seq: 0, eventType: `task.${state}`, data: { taskId } });
  };
  const report = async (taskId: string, sha: string, findings: ReviewFinding[], checks?: CheckVerdict[]) => {
    const blocking = checks ? checks.filter((c) => c.verdict === "upheld" && c.blocking !== false).length : findings.filter((f) => f.severity === "blocking").length;
    const { company, model } = k.host.tasks.get(taskId) ?? {};
    const data = { taskId, prHeadSha: sha, blocking, nonBlocking: 0, summary: "ran the tests", ...(checks ? { checks } : { findings }), company, model };
    k.db.conn.query("INSERT INTO review_verdicts (task_id, pr_key, sha, blocking, at_ms, data) VALUES (?, NULL, ?, ?, 0, ?)").run(taskId, sha, blocking, JSON.stringify(data));
    await reviews.handle({ seq: 0, eventType: "review.verdict", data: { taskId, prHeadSha: sha, blocking, nonBlocking: 0, company, model } });
  };
  /** Each review task the train started: its lane and model. A reviewer nobody picked has neither. */
  const spawned = () => k.host.spawns.map((s) => [(s as { lane?: string }).lane, (s as { model?: string }).model]);
  return { k, ended, report, spawned };
}

/** A reviewer's result on 2026-11-12: a usage limit. */
const LIMIT = "[invalid_request] API Error: Request rejected (429) · All credentials for model claude-opus-5-5 are cooling down (last error: rate_limit_error: This request would exceed your account's rate limit. Please try again later.) (reset after 4m15s)";

test("with no pick that can run, no reviewer starts on a model nobody picked: the PR waits, saying why", async () => {
  const { k, spawned } = train([]);
  k.pr(31, "fleetd/T31-a", { "src/format.ts": "export const trim = (s: string) => s.trim();\n" });
  await k.enqueue(31);
  await k.train.step("acme/storefront");
  await k.train.step("acme/storefront");
  expect(spawned()).toEqual([]);
  expect(k.change(31).lastError).toContain("no model picked in Settings › AI can review it");
});

test("a stopped reviewer of a low-risk PR hands it to the next pick, never to a reviewer nobody picked", async () => {
  const { k, ended, spawned } = train([opus, astra]);
  k.pr(32, "fleetd/T32-a", { "src/format.ts": "export const trim = (s: string) => s.trim();\n" });
  await k.enqueue(32);
  expect(spawned()).toEqual([["reviewer", "claude-opus-5-5"]]);
  await ended("T50", "cancelled");
  await k.train.step("acme/storefront");
  expect(spawned()).toEqual([
    ["reviewer", "claude-opus-5-5"],
    ["reviewer", "gpt-6.3-astra"],
  ]);
});

test("a usage limit on the reviewer of a low-risk PR moves it to the next pick at once, not after the reset", async () => {
  const { k, ended, spawned } = train([opus, astra]);
  k.pr(33, "fleetd/T33-a", { "src/format.ts": "export const trim = (s: string) => s.trim();\n" });
  await k.enqueue(33);
  await ended("T50", "failed", LIMIT);
  expect(spawned()).toEqual([
    ["reviewer", "claude-opus-5-5"],
    ["reviewer", "gpt-6.3-astra"],
  ]);
  expect(k.change(33).lastError).toContain("so GPT-6.3 Astra reviews instead");
});

test("a blocker beside a dropped OpenAI lane is proven on Claude's pick, never sent to OpenAI's: it reaches the writer", async () => {
  const { k, ended, report, spawned } = train([opus, astra]);
  k.pr(34, "fleetd/T34-a", { "src/billing/invoice.ts": "export const total = (a: number) => a;\n" });
  const change = await k.enqueue(34);
  expect(spawned()).toEqual([
    ["claude", "claude-opus-5-5"],
    ["openai", "gpt-6.3-astra"],
  ]);
  await ended("T51", "failed", "OpenAI: not signed in on this machine");
  await report("T50", change.headSha, [{ severity: "blocking", path: "src/billing/invoice.ts", line: 1, claim: "total() drops the tax" }]);
  // OpenAI's lane was dropped: Claude's own pick proves the blocker with a failing test.
  expect(spawned().slice(2)).toEqual([["breaker", "claude-opus-5-5"]]);
  await report("T52", change.headSha, [], [{ id: "F1", verdict: "upheld", blocking: true, evidence: "invoice.test.ts fails", repro: { command: "bun test invoice.test.ts", output: "expected 110, got 100" } }]);
  expect(k.change(34).state).toBe("reviewing");
  expect(k.host.sends.map(([to, text]) => [to, text.includes("total() drops the tax")])).toEqual([["T34", true]]);
});

/** A blocking finding on line 1 of `path`. */
const blocker = (path: string, claim: string): ReviewFinding => ({ severity: "blocking", path, line: 1, claim });

test("a low-risk reviewer that lost its sign-in hands over, and its company never checks the next pick's blocker", async () => {
  const { k, ended, report, spawned } = train([opus, astra]);
  k.pr(43, "fleetd/T43-a", { "src/format.ts": "export const trim = (s: string) => s.trim();\n" });
  const change = await k.enqueue(43);
  await ended("T50", "failed", "[auth] Not logged in · Please run /login");
  await report("T51", change.headSha, [blocker("src/format.ts", "trim() crashes on null")]);
  // Claude couldn't run: OpenAI's own pick proves the blocker with a failing test.
  expect(spawned()).toEqual([
    ["reviewer", "claude-opus-5-5"],
    ["reviewer", "gpt-6.3-astra"],
    ["breaker", "gpt-6.3-astra"],
  ]);
  // That proof loses its sign-in too: nothing is left to check it, so the blocker stands and reaches the writer.
  await ended("T52", "failed", `[auth] ${SIGNIN_TEXT}`);
  await k.settle();
  expect(k.change(43).state).toBe("reviewing");
  expect(k.host.sends.map(([to, text]) => [to, text.includes("trim() crashes on null")])).toEqual([["T43", true]]);
});

test("a company that can't start on a risky PR never checks the other company's blocker", async () => {
  const { k, report, spawned } = train([opus, astra]);
  k.host.reviewSpawnFails = (s) => ((s as { lane?: string }).lane === "openai" ? "OpenAI: not signed in on this machine" : undefined);
  k.pr(44, "fleetd/T44-a", { "src/billing/pay.ts": "export const pay = () => 1;\n" });
  const change = await k.enqueue(44);
  const lane = (l: string) => `T${50 + spawned().findIndex(([x]) => x === l)}`;
  // OpenAI couldn't start: the council runs Claude's reviewer and the failing-test check, which finds nothing.
  expect(spawned().map(([l]) => l)).toEqual(["claude", "openai", "breaker"]);
  await report(lane("breaker"), change.headSha, []);
  await report(lane("claude"), change.headSha, [blocker("src/billing/pay.ts", "pay() charges twice on retry")]);
  expect(spawned().filter(([l]) => l === "check")).toEqual([]);
  expect(spawned().at(-1)).toEqual(["breaker", "claude-opus-5-5"]);
});

test("a low-risk PR whose first pick can't start is reviewed by the next, and the first never checks its blocker", async () => {
  const { k, report, spawned } = train([opus, astra]);
  k.host.reviewSpawnFails = (s) => ((s as { model?: string }).model === "claude-opus-5-5" ? "Claude: not signed in" : undefined);
  k.pr(45, "fleetd/T45-a", { "src/format.ts": "export const trim = (s: string) => s.trim();\n" });
  const change = await k.enqueue(45);
  expect(spawned()).toEqual([
    ["reviewer", "claude-opus-5-5"],
    ["reviewer", "gpt-6.3-astra"],
  ]);
  await report("T51", change.headSha, [blocker("src/format.ts", "trim() crashes on null")]);
  expect(spawned().at(-1)).toEqual(["breaker", "gpt-6.3-astra"]);
});

/** How a run ends when its sign-in or key was gone, expired or refused, in the node's own words (src/node/runner/codex_spec.ts). */
const SIGNED_OUT_ENDS = [
  ["its ChatGPT sign-in expired", `[auth] ${SIGNIN_TEXT}`],
  ["OpenAI refused its key", `[auth] ${KEY_TEXT}`],
  ["the devbox doesn't hold the workspace's OpenAI key", KEY_MISSING_TEXT],
  ["its start found no sign-in", "OpenAI: not signed in"],
] as const;

for (const [how, tail] of SIGNED_OUT_ENDS) {
  test(`a check that couldn't run as ${how} refutes nothing: the blocker goes to the picked model left`, async () => {
    const { k, ended, report, spawned } = train([opus, astra]);
    k.pr(46, "fleetd/T46-a", { "src/billing/pay.ts": "export const pay = () => 1;\n" });
    const change = await k.enqueue(46);
    const lane = (l: string) => `T${50 + spawned().findIndex(([x]) => x === l)}`;
    await report(lane("openai"), change.headSha, []);
    await report(lane("claude"), change.headSha, [blocker("src/billing/pay.ts", "pay() charges twice on retry")]);
    expect(spawned().at(-1)).toEqual(["check", "gpt-6.3-astra"]);
    await ended(lane("check"), "failed", tail);
    await k.settle();
    expect(k.change(46).state).toBe("reviewing");
    expect(spawned().at(-1)).toEqual(["breaker", "claude-opus-5-5"]);
  });
}
