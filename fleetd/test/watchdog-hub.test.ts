// The stall watchdog through the hub's own watch (`hubWatch`): the real executor and its followed sessions, a stand-in
// node and the kit's clock. A run with no frame past its threshold is failed as stalled and interrupted once; a run that
// is slow, waiting on a person, between turns, or on a machine that came back is left alone.
import { expect, spyOn, test } from "bun:test";
import { approvals } from "../src/hub/approvals/index.ts";
import { leadWorking } from "../src/hub/chat/flow.ts";
import { chat } from "../src/hub/chat/index.ts";
import { executors, type HubToNodeSession } from "../src/hub/executor/index.ts";
import { leads } from "../src/hub/leads/index.ts";
import { FROZEN_CARRIES_LINE, FROZEN_LINE, start as startLeads, stuckLine } from "../src/hub/leads/loops.ts";
import { link } from "../src/hub/link/server.ts";
import { CAP_LAUNCH_AHEAD } from "../src/shared/node_link.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { events } from "../src/hub/store/events.ts";
import { hubWatch, ORPHAN_PROMPT_RETRY_MS, STALL_MS, Watchdog } from "../src/hub/watchdog/index.ts";
import type { ChatActivityEventData, ProjectRef } from "../src/shared/contracts.ts";
import type { MachineEvent, RunInfo, SessionCall, SessionSummary, ThreadEvent, ThreadItem } from "../src/shared/sessions.ts";
import { eventsOf } from "./people-kit.ts";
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
  await n.set("s1", running("r1"));
  await n.link();
  await n.minutes(9);
  expect(n.stalls()).toEqual([]);
  await n.minutes(1);
  expect(n.stalls().length).toBe(1);
  expect(n.stalls()[0]?.data).toMatchObject({ reason: "stalled", runId: "r1", inTool: false, idleSec: 600, thresholdSec: 600 });
  expect(n.stalls()[0]?.summary).toBe('"work s1" on devbox stalled: no progress for 10 min outside a tool, so fleetd interrupted it');
  expect(n.interrupts()).toEqual([{ op: "interrupt", sessionId: "s1", runId: "r1", reason: "interrupted through fleetd" }]);
  // Once per run, however long it stays running.
  await n.minutes(30);
  expect([n.stalls().length, n.interrupts().length]).toEqual([1, 1]);
  n.end();
});

test("a long model turn that is still streaming is left alone", async () => {
  const n = await standIn();
  await n.set("s1", running("r1"));
  await n.link();
  // Text deltas every few minutes, and in between the usage the node sends once a minute while claude thinks.
  await n.minutes(90, (m) =>
    m % 3 === 0
      ? n.thread("s1", { type: "delta", messageId: "m1", runId: "r1", append: "more" })
      : n.thread("s1", { type: "usage", runId: "r1", usage: { inputTokens: 10, outputTokens: m, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } }),
  );
  expect([n.stalls().length, n.interrupts().length]).toEqual([0, 0]);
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

test("a start whose steps keep saying themselves is left alone; one quiet for 10 minutes is stopped, saying its computer was starting", async () => {
  const n = await standIn();
  // A new agent's computer starting, and another's with a message from its lead queued behind its start (the latest run
  // is then that message's, while the start's run is still the active one).
  await n.set("s1", { status: "running", activeRunId: "r1", latestRun: runOf("r1", "starting") });
  await n.set("s2", { status: "running", activeRunId: "r2", latestRun: runOf("r2", "starting") });
  await n.set("s2", { status: "running", activeRunId: "r2", latestRun: runOf("r3", "queued", { ordinal: 2 }) });
  await n.link();
  const steps = ["Starting its computer", "Cloning the repo", "Running setup"];
  n.item("s1", "r1", "start-r1", "running", { type: "starting", text: steps[0]! });
  n.item("s2", "r2", "start-r2", "running", { type: "starting", text: steps[0]! });
  // Each step says itself within ten minutes: a slow start, not a hung one.
  await n.minutes(27, (m) => {
    if (m % 9 === 0) for (const [id, run] of [["s1", "r1"], ["s2", "r2"]] as const) n.item(id, run, `start-${run}`, "running", { type: "starting", text: steps[m / 9 - 1]! });
  });
  expect(n.stalls()).toEqual([]);
  // Then nothing: its setup hangs.
  await n.minutes(10);
  expect(n.stalls().map((e) => [e.data?.runId, e.summary])).toEqual([
    ["r1", '"work s1" on devbox stalled: no progress for 10 min while its computer started, so fleetd stopped it'],
    ["r2", '"work s2" on devbox stalled: no progress for 10 min while its computer started, so fleetd stopped it'],
  ]);
  expect(n.interrupts().map((c) => c.sessionId)).toEqual(["s1", "s2"]);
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

test("a subagent's tool call is left alone while the node says claude is at work", async () => {
  const n = await standIn();
  await n.set("s1", running("r1"));
  await n.link();
  // The Agent call is open for three hours; its subagent's own lines reach the hub as the run's usage, once a minute.
  n.item("s1", "r1", "agent", "running", { type: "tool", toolName: "Agent", input: { description: "survey" } });
  await n.minutes(180, (m) =>
    n.thread("s1", { type: "usage", runId: "r1", usage: { inputTokens: m, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } }),
  );
  expect([n.stalls().length, n.interrupts().length]).toEqual([0, 0]);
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

// W852: a lead's run the watchdog stopped that its node never ends (a claude frozen, a host that lost the run) read
// "working" for ever, and the chat's bot sat on its typing dots. It reads idle once stopped, and the chat says so.
test("a lead's run the watchdog stopped is no longer working, though its node never ends it, and its chat says so", async () => {
  const n = await standIn();
  const r = { machineId: "devbox", projectId: "app" };
  leads(n.hub).records.leadPut({ projectRef: r, threadId: "s1", startedAt: AT, sessionGeneration: 1 });
  startLeads(n.hub);
  await n.set("s1", running("r1"));
  await n.link();
  expect(leadWorking(n.hub, r)).toBe(true);
  await n.minutes(10);
  expect(n.interrupts().length).toBe(1);
  // The interrupt took nothing: the node still says the run is on.
  expect(store(n.hub).threadGet({ machineId: "devbox", threadId: "s1" })?.thread.status).toBe("running");
  expect(leadWorking(n.hub, r)).toBe(false);
  const said = () => activityLabels(n.hub, r);
  for (let i = 0; i < 100 && said().length === 0; i++) await Bun.sleep(10);
  expect(chat(n.hub).page(r, undefined, undefined, 10).messages).toEqual([]);
  expect(said()).toEqual(["The lead stopped making progress, so fleetd stopped its turn. It carries on by itself."]);
  // Its next run is a turn like any other; stalled again with no completed turn between, it waits for the person.
  await n.set("s1", running("r2"));
  expect(leadWorking(n.hub, r)).toBe(true);
  await n.minutes(10);
  expect(leadWorking(n.hub, r)).toBe(false);
  for (let i = 0; i < 100 && said().length < 2; i++) await Bun.sleep(10);
  expect(said()[1]).toBe("The lead stopped making progress, so fleetd stopped its turn. Your next message starts it again.");
  n.end();
});

// A lead's stopped run that its machine never ends: past the grace, the lead starts again (a person's Restart lead), so
// "it carries on by itself" is true, the next message reaches it, and Stop and its orders read its new session.
test("a lead's stopped run its machine never ends starts the lead again, and its chat says so", async () => {
  const n = await standIn();
  const r = { machineId: "devbox", projectId: "app" };
  leads(n.hub).records.leadPut({ projectRef: r, threadId: "s1", startedAt: AT, sessionGeneration: 1 });
  leads(n.hub).settleMs = 10;
  // The grace passes at once.
  startLeads(n.hub, { sleep: () => Promise.resolve() });
  await n.set("s1", running("r1"));
  await n.link();
  await n.minutes(10);
  expect(n.interrupts().length).toBeGreaterThanOrEqual(1);
  const said = () => activityLabels(n.hub, r);
  for (let i = 0; i < 200 && !said().includes(FROZEN_LINE); i++) await Bun.sleep(10);
  expect(said()).toEqual(["The lead stopped making progress, so fleetd stopped its turn. It carries on by itself.", FROZEN_LINE]);
  const lead = leads(n.hub).records.leadGet(r);
  expect(lead?.sessionGeneration).toBe(2);
  expect(lead?.threadId).not.toBe("s1");
  // It carries on, as the line said: its new session starts with a turn.
  const launches = n.calls.filter((c) => c.op === "launch");
  expect(launches.at(-1)).not.toHaveProperty("ahead");
  n.end();
});

const CASES = [
  { ahead: true, asked: false, how: "with no turn" },
];
for (const { ahead, asked, how } of CASES) {
test(`a second stall that waits for the person, never ended by its machine, starts the lead again ${how}`, async () => {
  const n = await standIn();
  // Whether its node can start a lead with no turn (CAP_LAUNCH_AHEAD).
  spyOn(link(n.hub), "can").mockImplementation((_machine: string, cap: string) => (cap === CAP_LAUNCH_AHEAD ? ahead : true));
  const r = { machineId: "devbox", projectId: "app" };
  leads(n.hub).records.leadPut({ projectRef: r, threadId: "s1", startedAt: AT, sessionGeneration: 1 });
  leads(n.hub).settleMs = 10;
  // Each grace passes when the test says.
  const graces: (() => void)[] = [];
  const pass = async () => {
    for (let i = 0; i < 100 && graces.length === 0; i++) await Bun.sleep(10);
    for (const done of graces.splice(0)) done();
    await Bun.sleep(30);
  };
  startLeads(n.hub, { sleep: () => new Promise<void>((done) => graces.push(done)) });
  await n.set("s1", running("r1"));
  await n.link();
  // The first stall ends on its machine (its interrupt took, the run interrupted): it carries on, and nothing is started
  // again.
  await n.minutes(10);
  await n.set("s1", { status: "idle", latestRun: runOf("r1", "interrupted") });
  await pass();
  expect(leads(n.hub).records.leadGet(r)?.sessionGeneration).toBe(1);
  // The second, with no completed turn between, waits for the person; and this one its machine never ends.
  await n.set("s1", running("r2"));
  await n.minutes(10);
  // Within the grace, the person writes, as the line asked: it goes into the frozen turn, which never reads it.
  if (asked) chat(n.hub).add(r, { author: "human", text: "Are you there?", request: "k:1", by: "a person" });
  await pass();
  const said = () => activityLabels(n.hub, r);
  for (let i = 0; i < 200 && !said().includes(FROZEN_LINE); i++) await Bun.sleep(10);
  expect(said()).toEqual([
    "The lead stopped making progress, so fleetd stopped its turn. It carries on by itself.",
    "The lead stopped making progress, so fleetd stopped its turn. Your next message starts it again.",
    ahead && !asked ? FROZEN_LINE : FROZEN_CARRIES_LINE,
  ]);
  // As the lines said: started again with no turn, its claude waiting for the person's next message; or, on an older
  // node, with one.
  expect(leads(n.hub).records.leadGet(r)?.sessionGeneration).toBe(2);
  const launch = n.calls.filter((c) => c.op === "launch").at(-1);
  if (ahead && !asked) expect(launch).toMatchObject({ ahead: true });
  else expect(launch).not.toHaveProperty("ahead");
  // The person's message is in its first turn, marked for an answer.
  if (asked) expect(JSON.stringify(launch)).toContain("Are you there?");
  n.end();
});
}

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
    // Its restart's turn stalled too, with no completed turn between: it would wait for the person, but their message
    // still waits for an answer, so it starts with a turn again.
    "The lead stopped making progress, so fleetd stopped its turn. Your next message starts it again.",
    FROZEN_CARRIES_LINE,
    stuckLine("devbox"),
  ]);
  // Started again twice, never a third time.
  expect(leads(n.hub).records.leadGet(r)?.sessionGeneration).toBe(3);
  await Bun.sleep(50);
  expect(leads(n.hub).records.leadGet(r)?.sessionGeneration).toBe(3);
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
