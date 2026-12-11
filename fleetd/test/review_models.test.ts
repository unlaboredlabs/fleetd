// Reviews run only on models the person picked in Settings › AI: the bot's Agents pick, then its Leads pick, each as it
// runs now, one lane per company. A company no pick names gets no lane, so the OpenAI lane never runs GPT-6.2 Sol by
// itself, as it did on the devbox with every company connected and nothing picking it. A lane that can't run (stopped,
// parked on a usage limit, its sign-in gone) is dropped with a note while another company's lane decides, and never
// starts again on its model.
import { afterEach, expect, test } from "bun:test";
import { ClaudeAccountStore } from "../src/hub/claude_accounts/index.ts";
import { picks } from "../src/hub/projects/picks.ts";
import { Panel } from "../src/hub/reviews/panel.ts";
import type { ReviewFinding } from "../src/hub/reviews/verdict_input.ts";
import { HubHost } from "../src/hub/train/hub_host.ts";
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
