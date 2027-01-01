// The stall watchdog through the hub's own watch (`hubWatch`): the real executor and its followed sessions, a stand-in
// node and the kit's clock. A run with no frame past its threshold is failed as stalled and interrupted once; a run that
// is slow, waiting on a person, between turns, or on a machine that came back is left alone.
import { expect, test } from "bun:test";
import { approvals } from "../src/hub/approvals/index.ts";
import { chat } from "../src/hub/chat/index.ts";
import { executors, type HubToNodeSession } from "../src/hub/executor/index.ts";
import { leads } from "../src/hub/leads/index.ts";
import { FROZEN_LINE, start as startLeads, stuckLine } from "../src/hub/leads/loops.ts";
import { pendingRecoveries } from "../src/hub/leads/recovery.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { events } from "../src/hub/store/events.ts";
import { death } from "../src/hub/tasks/recovery.ts";
import { hubWatch, ORPHAN_PROMPT_RETRY_MS, STALL_MS, Watchdog } from "../src/hub/watchdog/index.ts";
import type { ChatActivityEventData, ProjectRef } from "../src/shared/contracts.ts";
import type { MachineEvent, RunInfo, SessionCall, SessionSummary, ThreadEvent, ThreadItem } from "../src/shared/sessions.ts";
import { eventsOf } from "./people-kit.ts";
import { until } from "./tasks-kit.ts";
import { AT, kit } from "./work-kit.ts";

const MIN = 60_000;
const settle = () => Bun.sleep(1);

const runOf = (id: string, status: RunInfo["status"] = "running", extra: Partial<RunInfo> = {}): RunInfo => ({ id, status, ordinal: 1, ...extra });
const running = (runId: string): Partial<SessionSummary> => ({ status: "running", activeRunId: runId, latestRun: runOf(runId) });
const ended = (runId: string, extra: Partial<RunInfo> = {}): Partial<SessionSummary> => ({ status: "idle", latestRun: runOf(runId, "completed", extra) });
const activityLabels = (hub: Parameters<typeof events>[0], r: ProjectRef) =>
  events(hub)
    .page(0, ["chat.activity"])
    .events.filter((e) => e.machineId === r.machineId && e.projectId === r.projectId)
    .map((e) => (e.data as ChatActivityEventData).label);

/** A node on `devbox` that answers every call at once, and a watchdog over the hub's own watch. */
async function standIn() {
  const k = kit();
  const { hub, clock } = k;
  store(hub).machineUpsert({ machineId: "devbox", name: "devbox", nodeVersion: "1", status: "online", lastSeenAt: AT });
  const ex = executors(hub);
  const calls: SessionCall[] = [];
  const sessions = new Map<string, { summary: SessionSummary; items: ThreadItem[]; runs: Map<string, RunInfo> }>();
  const at = () => new Date(clock.ms).toISOString();
  let seq = 0;
  let linkId = 0;
  const machineEvent = (event: MachineEvent) => ex.handleFrame("devbox", { t: "machine_event", seq: ++seq, at: at(), event });
  const thread = (sessionId: string, event: ThreadEvent) => ex.handleFrame("devbox", { t: "thread_event", sessionId, at: at(), event });
  const answer = (f: HubToNodeSession) => {
    if (f.call.op === "launch") {
      const { sessionId, projectId, model, effort, runtimeMode } = f.call;
      const summary: SessionSummary = { sessionId, projectId, model: model!, effort: effort!, runtimeMode, title: "Lead", status: "idle", createdAt: at(), updatedAt: at() };
      ex.handleFrame("devbox", { t: "session_reply", id: f.id, result: { ok: { kind: "launched", summary } } });
      return;
    }
    ex.handleFrame("devbox", { t: "session_reply", id: f.id, result: { ok: { kind: "done" } } });
    if (f.call.op !== "follow") return;
    const s = sessions.get(f.call.sessionId)!;
    // Every run the node keeps, as a real node's follow says them.
    const runs = [...s.runs.values()];
    thread(f.call.sessionId, { type: "snapshot", summary: s.summary, messages: [], items: s.items, runs, truncated: false });
  };
  const n = {
    hub,
    ex,
    calls,
    watchdog: new Watchdog(STALL_MS, hubWatch(hub)),
    /** The node links (again) and sends its snapshot. */
    async link() {
      ex.attach("devbox", {
        linkId: ++linkId,
        send: (f) => {
          calls.push(f.call);
          queueMicrotask(() => answer(f));
        },
      });
      await ex.awaitLive("devbox");
      const projects = [{ projectId: "app", title: "App", workspaceRoot: "/w", updatedAt: AT }];
      machineEvent({ type: "snapshot", projects, sessions: [...sessions.values()].map((s) => s.summary) });
      await settle();
    },
    drop: () => ex.detachLink("devbox", linkId),
    /** The session's row changes, as the machine stream says. */
    async set(id: string, extra: Partial<SessionSummary>) {
      const summary: SessionSummary = {
        sessionId: id,
        projectId: "app",
        title: `work ${id}`,
        status: "idle",
        model: "claude-opus-5-5",
        effort: "high",
        runtimeMode: "full-access",
        createdAt: AT,
        updatedAt: at(),
        ...extra,
      };
      const s = sessions.get(id) ?? { summary, items: [], runs: new Map<string, RunInfo>() };
      s.summary = summary;
      if (summary.latestRun) s.runs.set(summary.latestRun.id, summary.latestRun);
      sessions.set(id, s);
      if (ex.isConnected("devbox")) machineEvent({ type: "session_updated", ...summary });
      await settle();
    },
    /** A tool call of the run, as an item frame. */
    item(id: string, runId: string, itemId: string, status: ThreadItem["status"], kind: ThreadItem["kind"]) {
      const item: ThreadItem = { id: itemId, runId, status, title: itemId, startedAt: at(), updatedAt: at(), kind };
      const items = sessions.get(id)!.items.filter((i) => i.id !== itemId);
      sessions.get(id)!.items = [...items, item];
      thread(id, { type: "item", ...item });
    },
    thread,
    /** `minutes` checks, one a minute; `each` runs before each. */
    async minutes(minutes: number, each?: (minute: number) => void) {
      for (let m = 1; m <= minutes; m++) {
        clock.ms += MIN;
        each?.(m);
        await n.watchdog.check();
      }
    },
    stalls: () => eventsOf(hub, "thread.failed").filter((e) => e.data?.reason === "stalled"),
    interrupts: () => calls.filter((c) => c.op === "interrupt"),
    end: () => hub.shutdown.abort(),
  };
  return n;
}

test("a running thread with no frame for 10 minutes gets one thread.failed{stalled} and one interrupt", async () => {
  const n = await standIn();
  await n.set("s1", { ...running("r1"), model: "gpt-6.3-astra" });
  await n.link();
  await n.minutes(9);
  expect(n.stalls()).toEqual([]);
  await n.minutes(1);
  expect(n.stalls().length).toBe(1);
  expect(n.stalls()[0]?.data).toMatchObject({ reason: "stalled", runId: "r1", inTool: false, idleSec: 600, thresholdSec: 600 });
  expect(death("thread.failed", n.stalls()[0]?.data, "devbox", undefined).text).toBe("no answer came from OpenAI");
  expect(n.stalls()[0]?.summary).toBe('"work s1" on devbox stalled: no progress for 10 min outside a tool, so fleetd interrupted it');
  expect(n.interrupts()).toEqual([{ op: "interrupt", sessionId: "s1", runId: "r1", reason: "interrupted through fleetd" }]);
  // Once per run, however long it stays running.
  await n.minutes(30);
  expect([n.stalls().length, n.interrupts().length]).toEqual([1, 1]);
  n.end();
});

test("a tool inside its stated timeout, and one with none up to its limit, are left alone; past them the run stalls", async () => {
  const n = await standIn();
  await n.set("s1", running("r1"));
  await n.set("s2", running("r2"));
  await n.link();
  n.item("s1", "r1", "bash", "running", { type: "command", command: "bun run build", timeoutMs: 25 * MIN });
  n.item("s2", "r2", "mcp", "running", { type: "tool", toolName: "mcp__docs__search", input: {} });
  // Stated: its 25 minutes plus 10. None stated: 10 minutes plus 10.
  await n.minutes(19);
  expect(n.stalls()).toEqual([]);
  await n.minutes(1);
  expect(n.stalls().map((e) => e.data)).toMatchObject([{ runId: "r2", inTool: true, thresholdSec: 1200 }]);
  await n.minutes(14);
  expect(n.stalls().length).toBe(1);
  await n.minutes(1);
  expect(n.stalls().map((e) => e.data)).toMatchObject([{ runId: "r2" }, { runId: "r1", inTool: true, thresholdSec: 2100 }]);
  expect(n.interrupts().map((c) => c.sessionId)).toEqual(["s2", "s1"]);
  n.end();
});

test("a run waiting on a person is never stalled, and the wait doesn't count once they answer", async () => {
  const n = await standIn();
  const prompts = ["Bash", "mcp__fleetd__project_propose", "mcp__fleetd__confirm_step"];
  for (const [i, toolName] of prompts.entries()) {
    await n.set(`s${i}`, { ...running(`r${i}`), status: "waiting", pendingPermission: { requestId: `p${i}`, toolName, summary: "asks" } });
  }
  await n.link();
  const r = { machineId: "devbox", threadId: "s0" };
  expect(executors(n.hub).running().length).toBe(3);
  expect(hubWatch(n.hub).running()).toEqual([]);
  // The node sends nothing while a prompt waits: five hours of it.
  await n.minutes(300);
  expect([n.stalls().length, n.interrupts().length]).toEqual([0, 0]);
  expect(n.calls.filter((c) => c.op === "release")).toEqual([]);
  expect(n.ex.views.isFollowed(r)).toBe(true);
  // Answered: watched from then on, the wait not counted.
  await n.set("s0", running("r0"));
  await n.minutes(9);
  expect(n.stalls()).toEqual([]);
  await n.minutes(1);
  expect(n.stalls().map((e) => e.data?.runId)).toEqual(["r0"]);
  n.end();
});

test("a start at its image step, an account's first build, is never stalled, and the step after it is timed from when it begins", async () => {
  const n = await standIn();
  await n.set("s1", { status: "running", activeRunId: "r1", latestRun: runOf("r1", "starting") });
  await n.link();
  // The first build says it takes minutes, once, and nothing more until it is done.
  n.item("s1", "r1", "starting-r1", "running", { type: "starting", text: "Starting its computer (first time: a few minutes)", step: "image" });
  await n.minutes(14);
  expect(n.stalls()).toEqual([]);
  // Built: the repo goes in, and then nothing more is heard.
  n.item("s1", "r1", "starting-r1", "running", { type: "starting", text: "Cloning the repo", step: "files" });
  await n.minutes(9);
  expect(n.stalls()).toEqual([]);
  await n.minutes(1);
  expect(n.stalls().map((e) => e.summary)).toEqual(['"work s1" on devbox stalled: no progress for 10 min while its computer started, so fleetd stopped it']);
  n.end();
});

test("a start waiting in line on fleetd's computers, at capacity or held for billing, is never stalled, and its clock starts once its next try is due", async () => {
  const n = await standIn();
  await n.set("s1", { status: "running", activeRunId: "r1", latestRun: runOf("r1", "starting") });
  await n.set("s2", { status: "running", activeRunId: "r2", latestRun: runOf("r2", "starting") });
  await n.link();
  // Refused at capacity, its next try when a cap frees, 40 minutes off; the other held until its team tops up. Each says
  // so once, then nothing.
  const retryAt = new Date(n.hub.clock.now() + 40 * MIN).toISOString();
  const line = "fleetd's computers are at capacity; this agent starts at about 17:41 UTC.";
  n.item("s1", "r1", "starting-r1", "running", { type: "starting", text: line, step: "box", failed: { reason: "limit", retryAt, freeAt: retryAt } });
  n.item("s2", "r2", "starting-r2", "running", { type: "starting", text: "Its computer waits for the team's credits.", step: "box", failed: { reason: "billing" } });
  await n.minutes(40);
  expect(n.stalls()).toEqual([]);
  // Its next try is due and then nothing more is heard: ten quiet minutes from then are a stall, not before.
  await n.minutes(9);
  expect(n.stalls()).toEqual([]);
  await n.minutes(1);
  expect(n.stalls().map((e) => e.data?.runId)).toEqual(["r1"]);
  await n.minutes(30);
  expect(n.interrupts().map((c) => c.sessionId)).toEqual(["s1"]);
  n.end();
});

test("a turn that ended waiting on a person, a usage reset, a Monitor or CI is left alone, and its next run is watched afresh", async () => {
  const n = await standIn();
  await n.set("s1", running("r1"));
  await n.set("s2", running("r2"));
  await n.link();
  // request_takeover, a secure input and gated_run answer at once; the person's part comes after the turn.
  for (const tool of ["mcp__fleetd__request_takeover", "mcp__fleetd__secure_input", "mcp__fleetd__gated_run"]) {
    n.item("s1", "r1", tool, "completed", { type: "tool", toolName: tool, input: {} });
  }
  n.item("s1", "r1", "wait", "completed", { type: "tool", toolName: "mcp__fleetd__wait_ci", input: {} });
  await n.set("s1", ended("r1"));
  // Parked on a usage limit: the run ended limited, and the usage layer continues it at the reset.
  await n.set("s2", { ...ended("r2", { status: "failed", end: "limited" }), status: "failed" });
  await n.minutes(300);
  expect([n.stalls().length, n.interrupts().length]).toEqual([0, 0]);
  // The Monitor fires and claude starts a turn by itself; the usage layer continues the parked one.
  await n.set("s1", running("woke-1"));
  await n.set("s2", running("r3"));
  await n.minutes(9);
  expect(n.stalls()).toEqual([]);
  n.end();
});

test("a thread whose machine link dropped and came back is watched afresh, not stalled for the gap", async () => {
  const n = await standIn();
  await n.set("s1", running("r1"));
  await n.link();
  await n.minutes(8);
  n.drop();
  await n.minutes(30);
  expect(n.stalls()).toEqual([]);
  await n.link();
  await n.minutes(9);
  expect([n.stalls().length, n.interrupts().length]).toEqual([0, 0]);
  await n.minutes(1);
  expect(n.stalls().length).toBe(1);
  n.end();
});

test("a hub restarted under runs in flight stalls none on its first checks", async () => {
  const n = await standIn();
  // Runs that started hours before this hub did, on a node that links after the first check.
  await n.set("s1", { ...running("r1"), createdAt: "2026-10-17T06:00:00.000Z" });
  await n.set("s2", { ...running("r2"), createdAt: "2026-10-17T06:00:00.000Z" });
  await n.watchdog.check();
  await n.link();
  await n.watchdog.check();
  await n.minutes(9);
  expect([n.stalls().length, n.interrupts().length]).toEqual([0, 0]);
  n.end();
});

test("a lead's stopped run that its machine ends in time is not started again", async () => {
  const n = await standIn();
  const r = { machineId: "devbox", projectId: "app" };
  leads(n.hub).records.leadPut({ projectRef: r, threadId: "s1", startedAt: AT, sessionGeneration: 1 });
  let grace: (() => void) | undefined;
  startLeads(n.hub, { sleep: () => new Promise<void>((done) => (grace = done)) });
  await n.set("s1", running("r1"));
  await n.link();
  await n.minutes(10);
  // The interrupt took: the run ended before the grace passed.
  await n.set("s1", ended("r1"));
  for (let i = 0; i < 100 && grace === undefined; i++) await Bun.sleep(10);
  grace?.();
  await Bun.sleep(50);
  expect(leads(n.hub).records.leadGet(r)?.sessionGeneration).toBe(1);
  expect(activityLabels(n.hub, r)).not.toContain(FROZEN_LINE);
  n.end();
});

// A machine every run of the lead freezes on: started again twice for the person's message, it stalls each time; the
// third stall starts nothing more, and the chat says plainly where the trouble is and what to do.
test("a lead that stalls on every run is started again twice for the same message, then the chat says it keeps stalling", async () => {
  const n = await standIn();
  const r = { machineId: "devbox", projectId: "app" };
  leads(n.hub).records.leadPut({ projectRef: r, threadId: "s1", startedAt: AT, sessionGeneration: 1 });
  leads(n.hub).settleMs = 10;
  startLeads(n.hub, { sleep: () => Promise.resolve() });
  await n.link();
  chat(n.hub).add(r, { author: "human", text: "Ship the fix?", request: "k:1", by: "a person" });
  const said = () => activityLabels(n.hub, r);
  // Each session's run freezes: it runs, sends nothing, and its machine never ends it.
  for (let run = 1; run <= 3; run++) {
    const thread = leads(n.hub).records.leadGet(r)!.threadId;
    await n.set(thread, running(`r${String(run)}`));
    const before = said().length;
    await n.minutes(10);
    for (let i = 0; i < 200 && said().length < before + (run < 3 ? 2 : 1); i++) await Bun.sleep(10);
  }
  expect(said()).toEqual([
    "The lead stopped making progress, so fleetd stopped its turn. It carries on by itself.",
    FROZEN_LINE,
    // Its restart's turn went silent too, as when its provider doesn't answer: it carries on again, with no new line.
    FROZEN_LINE,
    stuckLine("devbox"),
  ]);
  // The chat keeps what fleetd cut off, once each, where the person reads it after a reload.
  expect(chat(n.hub).page(r, undefined, undefined, 50).messages.filter((m) => m.stop).map((m) => m.text)).toEqual([
    "The lead stopped making progress, so fleetd stopped its turn. It carries on by itself.",
    stuckLine("devbox"),
  ]);
  // Started again twice, never a third time.
  expect(leads(n.hub).records.leadGet(r)?.sessionGeneration).toBe(3);
  n.end();
});

test("a lead stopped for its silence again waits before it carries on, and not at all once a newer turn ran", async () => {
  const n = await standIn();
  const r = { machineId: "devbox", projectId: "app" };
  leads(n.hub).records.leadPut({ projectRef: r, threadId: "s1", startedAt: AT, sessionGeneration: 1 });
  const slept: { ms: number; wake: () => void }[] = [];
  startLeads(n.hub, { sleep: (ms) => new Promise<void>((wake) => void slept.push({ ms, wake })) });
  await n.link();
  const wakes: string[] = [];
  leads(n.hub).wakes.trigger = (_r, t) => void wakes.push(t.kind);
  // The watchdog's interrupt ends each run, so nothing is frozen.
  const silent = async (run: string) => {
    await n.set("s1", running(run));
    await n.minutes(10);
    await n.set("s1", ended(run, { status: "interrupted", end: "requested" }));
  };
  await silent("r1");
  await until(() => wakes.length === 1);
  await silent("r2");
  await until(() => slept.length >= 3);
  expect(wakes).toHaveLength(1);
  // Kept over a restart of the hub meanwhile, and only until it carried on.
  const kept = () => pendingRecoveries(n.hub, leads(n.hub).records.leadGet(r)!).length;
  expect(kept()).toBe(1);
  slept.at(-1)!.wake();
  await until(() => wakes.length === 2);
  expect(kept()).toBe(0);
  await silent("r3");
  await until(() => slept.length >= 5);
  expect(slept.at(-1)!.ms).toBe(2 * MIN);
  // The person wrote meanwhile, and that turn is under way.
  await n.set("s1", running("r4"));
  slept.at(-1)!.wake();
  await Bun.sleep(20);
  expect(wakes).toHaveLength(2);
  n.end();
});

test("a lead waiting on an orphaned prompt is re-driven once, and one with an open approval card is left alone", async () => {
  const n = await standIn();
  const r = { machineId: "devbox", projectId: "app" };
  leads(n.hub).records.leadPut({ projectRef: r, threadId: "lead-1", startedAt: AT, sessionGeneration: 1 });
  const a = approvals(n.hub);
  a.deps.hooks.isLead = async (project, threadId) => project.machineId === "devbox" && project.projectId === "app" && threadId === "lead-1";
  const answered: string[] = [];
  a.deps.nodes.answerPermission = async (_m, _t, requestId) => {
    answered.push(requestId);
    // Answering clears the pending permission and resumes the run.
    await n.set("lead-1", running("r1"));
  };
  await n.set("lead-1", {
    ...running("r1"),
    status: "waiting",
    pendingPermission: { requestId: "acp-8", toolName: "Bash", summary: "node -e '1'", input: { command: "node -e '1'" } },
  });
  await n.link();
  // Still no open approval card: watchdog sees it as an orphaned waiting lead and re-drives approvals after ORPHAN_PROMPT_RETRY_MS.
  expect(hubWatch(n.hub).running().map(([k, runId, , promptId]) => [k, runId, promptId])).toEqual([["devbox\0lead-1", "r1", "acp-8"]]);
  await n.minutes(Math.ceil(ORPHAN_PROMPT_RETRY_MS / MIN));
  expect(answered).toEqual(["acp-8"]);
  expect(n.stalls()).toEqual([]);

  // When a genuine open approval card exists for the lead's prompt, the watchdog leaves it alone for hours.
  await n.set("lead-1", {
    ...running("r1"),
    status: "waiting",
    pendingPermission: { requestId: "acp-card", toolName: "WebFetch", summary: "https://docs.example", input: { url: "https://docs.example" } },
  });
  a.create({
    projectRef: r,
    kind: "approval",
    text: "WebFetch: https://docs.example",
    permission: { threadId: "lead-1", requestId: "acp-card", toolName: "WebFetch", summary: "https://docs.example" },
    at: AT,
    atMs: n.hub.clock.now(),
  });
  expect(hubWatch(n.hub).running()).toEqual([]);
  await n.minutes(300);
  expect([n.stalls().length, n.interrupts().length]).toEqual([0, 0]);
  n.end();
});

test("an orphaned waiting lead whose re-drive fails stalls after STALL_MS, interrupts, posts a plain chat line, and restarts if frozen", async () => {
  const n = await standIn();
  const r = { machineId: "devbox", projectId: "app" };
  leads(n.hub).records.leadPut({ projectRef: r, threadId: "lead-stuck", startedAt: AT, sessionGeneration: 1 });
  leads(n.hub).settleMs = 10;
  startLeads(n.hub, { sleep: () => Promise.resolve() });
  const a = approvals(n.hub);
  a.deps.hooks.isLead = async (project, threadId) => project.machineId === "devbox" && project.projectId === "app" && threadId === "lead-stuck";
  let retries = 0;
  a.deps.nodes.answerPermission = async () => {
    retries++;
    throw new Error("node refused answer");
  };
  await n.set("lead-stuck", {
    ...running("r1"),
    status: "waiting",
    pendingPermission: { requestId: "acp-8", toolName: "Bash", summary: "node -e '1'", input: { command: "node -e '1'" } },
  });
  await n.link();
  // Even with a running command item alongside the pending permission, the tool never started, so stall triggers at STALL_MS (10 min).
  n.item("lead-stuck", "r1", "call-1", "running", { type: "command", command: "node -e '1'", timeoutMs: 30 * MIN });
  await n.minutes(9);
  expect(retries).toBe(1);
  expect(n.stalls()).toEqual([]);
  await n.minutes(1);
  expect(n.stalls().length).toBe(1);
  expect(n.stalls()[0]?.data).toMatchObject({ reason: "stalled", runId: "r1", inTool: false, thresholdSec: 600 });
  expect(n.stalls()[0]?.summary).toBe('"work lead-stuck" on devbox stalled: no progress for 10 min while waiting on a tool prompt, so fleetd interrupted it');
  expect(n.interrupts().some((c) => c.sessionId === "lead-stuck" && c.runId === "r1")).toBe(true);
  const said = () => activityLabels(n.hub, r);
  for (let i = 0; i < 200 && !said().includes(FROZEN_LINE); i++) await Bun.sleep(10);
  expect(said()).toEqual([
    "The lead stopped making progress, so fleetd stopped its turn. It carries on by itself.",
    FROZEN_LINE,
  ]);
  expect(leads(n.hub).records.leadGet(r)?.sessionGeneration).toBe(2);
  n.end();
});
