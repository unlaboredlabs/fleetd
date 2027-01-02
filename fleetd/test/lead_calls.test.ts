import { afterAll, expect, test } from "bun:test";
import { normalize, projectIndexForCwd } from "../src/hub/lead_calls/cwd.ts";
import { LeadCalls, leadCalls, type LeadCaller, type LeadResultFrame } from "../src/hub/lead_calls/index.ts";
import { executors } from "../src/hub/executor/index.ts";
import { send } from "../src/hub/executor/sessions.ts";
import { registerLeadCalls } from "../src/hub/leads/calls.ts";
import { slots } from "../src/hub/slots/index.ts";
import { TaskRecords } from "../src/hub/tasks/records.ts";
import { agentTools, LeadRelay } from "../src/node/lead/channel.ts";
import type { Snapshot } from "../src/cli/agent_mcp/tools.ts";
import { build } from "../src/hub/serve/index.ts";
import { NotImplemented, ToolError } from "../src/shared/errors.ts";
import { hubHome } from "./helpers.ts";

const home = hubHome();
test("a workspace on its own machines offers only own placement and no hosted jobs", () => {
  for (const own of [false, true, false]) {
    const snapshot = agentTools(undefined, undefined, undefined, false, own).snapshot as Snapshot;
    expect(snapshot.tools.some((t) => t.name === "job_run")).toBe(!own);
    const spawn = snapshot.tools.find((t) => t.name === "spawn_agent")!;
    expect(JSON.stringify(spawn).includes("hosted")).toBe(!own);
    expect(spawn.inputSchema.properties).toMatchObject({ placement: { enum: own ? ["own"] : ["hosted", "own"] } });
    if (own) expect(spawn.inputSchema.properties).not.toHaveProperty("computer");
    else expect(spawn.inputSchema.properties).toMatchObject({ computer: { enum: ["full"] } });
    expect(spawn.description).toContain("files, sign-ins, programs or devices");
  }
});
const { hub } = build(home.dir, { host: "127.0.0.1", port: 0 });
afterAll(() => {
  hub.db.close();
  home.done();
});

const db = hub.db.conn;
const project = (machineId: string, projectId: string, root: string, at: string) =>
  db
    .query("INSERT INTO projects (machine_id, project_id, search, last_activity_at, data) VALUES (?, ?, '', ?, ?)")
    .run(machineId, projectId, at, JSON.stringify({ projectId, workspaceRoot: root, machineId }));
project("devbox", "p1", "/work/app", "2026-11-08T10:00:00Z");
project("devbox", "p2", "/work/app/tools", "2026-11-08T09:00:00Z");
project("devbox", "p3", "/work/other", "2026-11-08T08:00:00Z");
db.query("INSERT INTO leads (machine_id, project_id, thread_id, started_at, session_generation) VALUES (?, ?, ?, ?, 1)").run(
  "devbox",
  "p1",
  "th-lead",
  "2026-11-08T10:00:00Z",
);
const task = (n: number, threadId: string, projectId: string) =>
  db
    .query("INSERT INTO tasks (n, machine_id, project_id, workstream_id, state, thread_id, data) VALUES (?, 'devbox', ?, 'W1', 'running', ?, ?)")
    .run(n, projectId, threadId, JSON.stringify({
      taskId: `T${n}`, workstreamId: "W1", state: "running", threadRef: { machineId: "devbox", threadId }, projectRef: { machineId: "devbox", projectId },
    }));
task(4, "th-task", "p1");
task(5, "th-other", "p3");
// A task restarted fresh: its old thread is still its own.
db.query("INSERT INTO task_threads (machine_id, thread_id, n) VALUES ('devbox', 'th-old', 4)").run();
db.query("INSERT INTO memory_refreshes (machine_id, project_id, thread_id) VALUES ('devbox', 'p1', 'th-refresh')").run();

const calls = leadCalls(hub);
const seen: LeadCaller[] = [];
for (const op of ["decide", "ask_lead", "remember", "forget", "task_spawn", "browser_session"]) {
  calls.register(op, (caller, call) => {
    seen.push(caller);
    if (call.key === "boom") throw new Error("crash");
    if (call.key === "no") throw new ToolError("invalid", "not that key", "pick another");
    if (call.key === "later") throw new NotImplemented("src/hub/project_lead (factory status)");
    return { echoed: call.op };
  });
}
const DECIDE = { op: "decide" as const, key: "a.b", value: "v" };
const SPAWN = { op: "task_spawn", workstreamId: "W1", title: "t", prompt: "p" };

test("the node never forwards a hosted spawn to a hub that would drop placement", async () => {
  const relay = new LeadRelay();
  const frame = { id: "spawn", cwd: "/work/app", call: SPAWN };
  const hosted = { ...frame, call: { ...SPAWN, placement: "hosted" } };
  const connect = (caps: string[]) => relay.attach((sent) => relay.resolve({ id: String(sent.id), result: sent.call }), caps);
  const disconnect = connect([]);
  expect((await relay.call(hosted)).error?.message).toContain("hosted placement");
  expect((await relay.call(frame)).result).toEqual(SPAWN);
  disconnect();
  connect(["task_placement"]);
  expect((await relay.call(hosted)).result).toEqual(hosted.call);
  const sized = { ...frame, call: { ...SPAWN, size: "8/16" } };
  expect((await relay.call(sized)).error?.message).toContain("computer size");
  const fresh = { ...frame, call: { ...SPAWN, fresh: true } };
  expect((await relay.call(fresh)).error?.message).toContain("fresh");
  connect(["task_placement", "task_size"]);
  expect((await relay.call(sized)).result).toEqual(sized.call);
  expect((await relay.call(fresh)).result).toEqual(fresh.call);
});

test("a node that stops waits for no link: a call that waited for one, and any after it, is answered at once", async () => {
  const relay = new LeadRelay();
  relay.attach(() => {}, [])();
  const frame = { id: "end", cwd: "/work/app", call: { op: "browser_session" } };
  const waiting = relay.call(frame);
  relay.stop();
  expect((await waiting).error?.code).toBe("machine_offline");
  expect((await relay.call(frame)).error?.code).toBe("machine_offline");
}, 2_000);

const answer = (cwd: string, call: Record<string, unknown>, threadId?: string, machineId = "devbox") =>
  calls.answer(machineId, { id: "c1", cwd, call: call as never, ...(threadId === undefined ? {} : { threadId }) });
const error = (frame: LeadResultFrame) => ("error" in frame ? frame.error : undefined);

test("cwd matching: the deepest root wins, siblings sharing a prefix don't count", () => {
  expect(normalize("/a/b/../c/./d/")).toBe("/a/c/d");
  expect(normalize("a/../../b")).toBe("../b");
  expect(normalize("")).toBe(".");
  const roots = ["/a/b", "/a/bc", "/a/b/tools/sub"];
  expect(projectIndexForCwd(roots, "/a/b/src")).toBe(0);
  expect(projectIndexForCwd(roots, "/a/b/tools/sub/x")).toBe(2);
  expect(projectIndexForCwd(roots, "/a/bc")).toBe(1);
  expect(projectIndexForCwd(roots, "/a/bcd")).toBeUndefined();
  expect(projectIndexForCwd(roots, "/")).toBeUndefined();
  expect(projectIndexForCwd(["/"], "/x")).toBe(0);
  expect(projectIndexForCwd(["rel"], "rel")).toBeUndefined();
});

test("a cwd outside every workspace is refused, naming the roots", async () => {
  expect(error(await answer("/elsewhere", DECIDE))).toEqual({
    code: "forbidden",
    message: "/elsewhere is not inside any bot workspace on devbox",
    fix: "run fleetd from the bot's workspace or a worktree under it (/work/app, /work/app/tools, /work/other)",
  });
  expect(error(await answer("/x", DECIDE, undefined, "laptop"))?.message).toBe(
    "the workspace knows no bots on laptop yet, so it cannot tell which bot /x belongs to",
  );
});

test("a session acting from another bot's workspace is refused", async () => {
  expect(error(await answer("/work/app", DECIDE, "th-other"))).toEqual({
    code: "forbidden",
    message: "this session works for bot devbox/p3, not for the bot its working directory is in",
    fix: "act only on your own bot, from its workspace",
  });
});

test("leads, tasks and the memory refresh are told apart, and the policy holds", async () => {
  expect("result" in (await answer("/work/app", SPAWN, "th-lead"))).toBe(true);
  expect(seen.at(-1)?.agent).toEqual({ kind: "lead" });
  expect(error(await answer("/work/app", SPAWN, "th-task"))?.message).toBe(
    "T4 is a task, and a task's agent can't start agents: fleetd runs one level, a lead and its tasks.",
  );
  expect(error(await answer("/work/app", DECIDE, "th-task"))?.message).toBe("decide is a lead's call, and T4 is a task.");
  expect(error(await answer("/work/app", { op: "ask_lead", question: "?" }, "th-lead"))?.code).toBe("invalid");
  expect("result" in (await answer("/work/app", { op: "remember", scope: "user", text: "a lesson" }, "th-refresh"))).toBe(true);
  expect(error(await answer("/work/app", { op: "forget", scope: "user", entry: "a lesson" }, "th-refresh"))?.message).toBe(
    "The nightly refresh only adds to user memory: it never replaces or removes an entry there.",
  );
  expect(error(await answer("/work/app", DECIDE, "th-refresh"))?.code).toBe("forbidden");
  expect(error(await answer("/work/app", DECIDE, "th-nobody"))).toEqual({
    code: "forbidden",
    message: "session th-nobody is neither a bot's lead nor a task, so it can't make fleetd's lead calls",
    fix: "a person runs these commands from their own shell; agents use their fleetd tools",
  });
});

// A call its CLI sent again after a cut (a box's link moving, a node restarting): the hub answers the repeat with the
// first's answer, and the call acts once (../src/shared/lead_once.ts).
test("a repeated callId from the same session is answered once and acts once", async () => {
  let now = 1_000_000;
  const clocked = Object.create(hub, { clock: { value: { now: () => now } } }) as typeof hub;
  const once = new LeadCalls(clocked);
  let acted = 0;
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  once.register("ask_lead", async (_caller, call) => {
    acted++;
    if (call.question === "slow") await held;
    return { asked: acted, long: call.question === "long" ? "x".repeat(70_000) : "" };
  });
  const callId = "cli-42-0b5e6a2c-3f1d-4e7a-9c2b-5d8e7f6a1b2c";
  const send = (id: string, question: string, extra: Record<string, unknown> = {}) =>
    once.answer("devbox", { id, cwd: "/work/app", threadId: "th-task", call: { op: "ask_lead", question } as never, callId, ...extra });
  // The repeat comes while the first still runs: it waits for the first's answer, under its own frame id.
  const first = send("lc-1", "slow");
  const repeat = send("lc-7", "slow", { resent: true });
  release();
  expect(await first).toEqual({ id: "lc-1", result: { asked: 1, long: "", op: "ask_lead" } });
  expect(await repeat).toEqual({ id: "lc-7", result: { asked: 1, long: "", op: "ask_lead" } });
  // And after it was answered.
  expect(await send("lc-8", "slow", { resent: true })).toEqual({ id: "lc-8", result: { asked: 1, long: "", op: "ask_lead" } });
  expect(acted).toBe(1);
  // The same id from another session, or with no id of its own (`cli-<pid>`, an older CLI's), is another call.
  await once.answer("devbox", { id: "lc-9", cwd: "/work/other", threadId: "th-other", call: { op: "ask_lead", question: "?" } as never, callId });
  await once.answer("devbox", { id: "lc-10", cwd: "/work/app", threadId: "th-task", call: { op: "ask_lead", question: "?" } as never, callId: "cli-42" });
  await once.answer("devbox", { id: "lc-11", cwd: "/work/app", threadId: "th-task", call: { op: "ask_lead", question: "?" } as never, callId: "cli-42" });
  expect(acted).toBe(4);
  // An answer too long to keep: the repeat hears the call ran, and it doesn't run again.
  const longId = "cli-42-1b5e6a2c-3f1d-4e7a-9c2b-5d8e7f6a1b2c";
  const long = { id: "lc-12", cwd: "/work/app", threadId: "th-task", call: { op: "ask_lead", question: "long" } as never, callId: longId };
  expect("result" in (await once.answer("devbox", long))).toBe(true);
  expect(error(await once.answer("devbox", { ...long, id: "lc-13", resent: true }))?.message).toBe(
    "this call ran already, and its answer was too long to keep for a repeat",
  );
  expect(acted).toBe(5);
  // Kept five minutes, then forgotten.
  now += 5 * 60_000;
  expect(await send("lc-14", "slow", { resent: true })).toEqual({ id: "lc-14", result: { asked: 6, long: "", op: "ask_lead" } });
});

test("a Monitor can dispatch only to its own session", async () => {
  registerLeadCalls(hub);
  const wake = { op: "monitor_wake", queued: true, wake: "12345678-1", text: "count ready" };
  expect(error(await answer("/work/app", wake))?.code).toBe("forbidden");
  expect(error(await answer("/work/app", wake, "th-other"))?.code).toBe("forbidden");
  const board = slots(hub);
  board.observeMachine("devbox", "devbox", { cpus: 8, load1: 0, memTotalBytes: 16 * 1024 ** 3 });
  board.acquire({ holder: "T4", projectRef: { machineId: "devbox", projectId: "p1" }, priority: "work" });
  board.bind("T4", { machineId: "devbox", threadId: "th-task" });
  const sent: string[] = [];
  const ex = executors(hub);
  ex.settled = async () => {};
  ex.call = async (_m, _op, call) => {
    if (call.op !== "send") throw new Error("expected send");
    sent.push(call.sessionId);
    return { kind: "sent", runId: call.runId, queued: false };
  };
  expect(await answer("/work/app", { ...wake, threadId: "th-other" }, "th-task")).toMatchObject({ result: { runId: "th-task-monitor-12345678-1" } });
  expect(sent).toEqual([]);
  expect(TaskRecords.get(db, "T4")?.pendingMessage).toBe("count ready");
  expect(TaskRecords.get(db, "T5")?.pendingMessage).toBeUndefined();
  const retry = () => calls.answer("devbox", {
    id: "lc-14", callId: "cli-42-5e48b71b-f2ee-4900-94c5-0693e9b4119a", cwd: "/work/app", threadId: "th-lead",
    call: { op: "monitor_wake", wake: "12345678-2", text: "count ready" },
  });
  const dispatch = ex.call;
  ex.call = async () => { throw new ToolError("machine_offline", "link dropped"); };
  expect(error(await retry())).toBeDefined();
  ex.call = dispatch;
  expect(await retry()).toMatchObject({ result: { runId: "th-lead-monitor-12345678-2" } });
  expect(await retry()).toMatchObject({ result: { runId: "th-lead-monitor-12345678-2" } });
  expect(sent).toEqual(["th-lead"]);
});

// The Monitor's outer reply can arrive after chat, or not at all. Only the inner session send
// determines delivery. Drive both halves separately so none of these orderings depends on timing.
for (const scenario of ["disconnect", "lost reply", "overlap"] as const) {
  test(`Monitor delivery across ${scenario}`, async () => {
    const h = hubHome();
    const { hub } = build(h.dir, { host: "127.0.0.1", port: 0 });
    try {
      const bot = { machineId: "devbox", projectId: "inventory" };
      const thread = { machineId: bot.machineId, threadId: "lead" };
      const at = new Date().toISOString();
      const db = hub.db.conn;
      db.query("INSERT INTO projects (machine_id, project_id, search, last_activity_at, data) VALUES (?, ?, '', ?, ?)").run(bot.machineId, bot.projectId, at, JSON.stringify({ ...bot, workspaceRoot: "/work/app" }));
      db.query("INSERT INTO leads (machine_id, project_id, thread_id, started_at, session_generation) VALUES (?, ?, ?, ?, 1)").run(bot.machineId, bot.projectId, thread.threadId, at);
      registerLeadCalls(hub);
      const ex = executors(hub);
      const frames: string[] = [];
      const offered = Promise.withResolvers<void>();
      const accepted = Promise.withResolvers<void>();
      ex.settled = async () => {};
      ex.call = async (_m, _op, call) => {
        if (call.op !== "send") throw new Error("expected send");
        expect(call.text).toContain("count ready");
        offered.resolve();
        await accepted.promise;
        if (scenario === "disconnect") throw new ToolError("machine_offline", "link dropped");
        return { kind: "sent", runId: call.runId, queued: false };
      };
      const relay = new LeadRelay();
      let reply!: Promise<LeadResultFrame>;
      const disconnect = relay.attach((frame) => { reply = leadCalls(hub).answer(bot.machineId, frame as never); }, []);
      const wake = relay.call({ id: `cli-42-${crypto.randomUUID()}`, cwd: "/work/app", threadId: thread.threadId, call: { op: "monitor_wake", wake: "12345678-1", text: "count ready" } });
      await offered.promise;
      ex.callPatient = async (_m, _op, call) => {
        if (call.op !== "send") throw new Error("expected send");
        frames.push(call.text);
        return { kind: "sent", runId: call.runId, queued: false };
      };
      if (scenario === "disconnect" || scenario === "lost reply") {
        disconnect();
        expect((await wake).error?.code).toBe("machine_offline");
        accepted.resolve();
        await reply;
        const reconnect = relay.attach((frame) => { void leadCalls(hub).answer(bot.machineId, frame as never).then((r) => relay.resolve(r)); }, []);
        await send(hub, thread, "First after reconnect", "first");
        reconnect();
        expect(frames[0]).toBe("First after reconnect");
      } else {
        const hello = send(hub, thread, "Hello", "first");
        accepted.resolve();
        await hello;
        relay.resolve(await reply);
        expect((await wake).error).toBeUndefined();
        await send(hub, thread, "Again", "second");
        expect(frames).toEqual(["Hello", "Again"]);
      }
    } finally {
      hub.db.close();
      h.done();
    }
  });
}
