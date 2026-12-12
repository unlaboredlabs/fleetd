// The write queue's sends reach the node through the executor's sendWith (queue/ports.rs `impl ThreadWriter for
// Executors`, executor/mod.rs `send_with`): a lead wake or steer, with its mode and steer tag.
import { expect, test } from "bun:test";
import { Hub } from "../src/hub/api/hub.ts";
import { interruptNow } from "../src/hub/executor/projects.ts";
import { send, sendMonitor } from "../src/hub/executor/sessions.ts";
import { LeadWakes } from "../src/hub/leads/lead_wakes.ts";
import { LeadRecords } from "../src/hub/leads/records.ts";
import { wire } from "../src/hub/leads/wiring.ts";
import { entry } from "../src/hub/prompts/entry.ts";
import { prompts } from "../src/hub/prompts/store.ts";
import { executors, type HubToNodeSession } from "../src/hub/executor/index.ts";
import { writeQueue } from "../src/hub/queue/index.ts";
import { HubDb } from "../src/hub/store/db.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { AcpDriver } from "../src/node/runner/host/acp.ts";
import { SessionService } from "../src/node/sessions/index.ts";
import { hubCalls, sessionConfig, until } from "./node/session-kit.ts";
import type { SessionOutput } from "../src/shared/sessions.ts";
import { openHubDb, tempHome } from "./helpers.ts";
import { AT, kit } from "./work-kit.ts";

const settle = () => Bun.sleep(5);

async function readyNode(hub = kit().hub) {
  store(hub).machineUpsert({ machineId: "devbox", name: "devbox", nodeVersion: "1", status: "online", lastSeenAt: AT });
  const ex = executors(hub);
  const calls: HubToNodeSession[] = [];
  ex.attach("devbox", { linkId: 1, send: (f) => void calls.push(f) });
  const reply = (frame: HubToNodeSession, ok: SessionOutput) => ex.handleFrame("devbox", { t: "session_reply", id: frame.id, result: { ok } });
  await settle();
  reply(calls.shift()!, { kind: "done" });
  await ex.awaitLive("devbox");
  // The link announced it online: queued writes go out.
  ex.setRunnerReady("devbox", true);
  const next = async () => {
    for (let i = 0; i < 100; i++) {
      const at = calls.findIndex((c) => c.call.op === "send");
      if (at >= 0) return calls.splice(at, 1)[0]!;
      await settle();
    }
    throw new Error("no send came");
  };
  return { hub, ex, reply, next };
}

test("a queued steer goes to the node as one send, with its mode and steer tag", async () => {
  const { hub, reply, next } = await readyNode();
  const r = { machineId: "devbox", threadId: "s1" };
  const sent = writeQueue(hub).send(r, "use the new API", "req-1", undefined, { mode: "boundary", steer: "S4", riders: ["S3"] });
  const frame = await next();
  expect(frame.call).toEqual({
    op: "send",
    sessionId: "s1",
    runId: (frame.call as { runId: string }).runId,
    text: "use the new API",
    mode: "boundary",
    steer: { id: "S4", riders: ["S3"] },
  });
  reply(frame, { kind: "sent", runId: "run-9", queued: true });
  const result = await sent;
  expect(result).toMatchObject({ runId: "run-9", queued: false });
});

for (const role of ["lead", "task"] as const) {
  test(`${role}: the next turn carries changed workspace and bot instructions once, including a clear`, async () => {
    const home = tempHome();
    const db = openHubDb(home.dir);
    try {
      let now = Date.parse(AT);
      const hub = new Hub({ home: home.dir, listen: { host: "127.0.0.1", port: 0 } }, db, { now: () => now });
      const { next, reply } = await readyNode(hub);
      const bot = { machineId: "devbox", projectId: "inventory" };
      const thread = { machineId: bot.machineId, threadId: "session" };
      const p = prompts(db);
      const e = entry("instructions");
      p.save(e, "global", undefined, "Old rules");
      const start = p.current(bot);
      p.pin(start, role, bot, thread.threadId, AT, start.withInstructions("Start"), "", { text: "" });
      wire(hub);
      const wakes = new LeadWakes(hub, async () => {});
      if (role === "lead") new LeadRecords(db).leadPut({ projectRef: bot, threadId: thread.threadId, startedAt: AT, sessionGeneration: 1 });
      const turn = async (during?: () => void) => {
        now++;
        const sent = role === "lead"
          ? wakes.trigger(bot, { kind: "line", line: "task_result", text: "Report ready" })
          : send(hub, thread, "Report ready", `resume-${now}`);
        const frame = await next();
        if (frame.call.op !== "send") throw new Error("expected send");
        during?.();
        reply(frame, { kind: "sent", runId: frame.call.runId, queued: true });
        await sent;
        await settle();
        expect(frame.call.text).toContain("Report ready");
        return frame.call.text;
      };
      p.save(e, "project", { ...bot, projectId: "another" }, "Other bot");
      expect(await turn()).not.toContain("Old rules");
      p.save(e, "global", undefined, "Use metric units");
      const global = await turn();
      expect(global).toContain("Use metric units");
      expect(global).not.toContain("Other bot");
      expect(await turn(() => p.save(e, "project", bot, "Count crates"))).not.toContain("Use metric units");
      expect(await turn()).toContain("Use metric units\n\nCount crates");
      expect(await turn()).not.toContain("Count crates");
      p.reset(e, "global", undefined);
      p.save(e, "project", bot, "");
      expect(await turn()).toContain("No custom instructions");
      expect(await turn()).not.toContain("No custom instructions");
      expect(p.session(bot.machineId, thread.threadId)?.text).toContain("Old rules");
    } finally {
      db.close();
      home.done();
    }
  });
}


test("a steer not accepted or withdrawn leaves the new instructions for the next turn on another machine", () => {
  const home = tempHome();
  const db = openHubDb(home.dir);
  try {
    const bot = { machineId: "devbox", projectId: "inventory" };
    const thread = { machineId: "other", threadId: "lead" };
    const p = prompts(db);
    p.pin(p.current(bot), "lead", { ...bot, machineId: thread.machineId }, thread.threadId, AT, "Start", "", { text: "" });
    new LeadRecords(db).leadPut({ projectRef: bot, threadId: thread.threadId, threadMachine: thread.machineId, startedAt: AT, sessionGeneration: 1 });
    p.save(entry("instructions"), "project", bot, "Count crates");
    expect(p.forTurn(thread, "failed")?.prefix).toContain("Count crates");
    const steer = p.forTurn(thread, "steer")!;
    steer.accepted();
    expect(p.forTurn(thread, "next")).toBeUndefined();
    p.withdrawn(thread.threadId, "steer");
    expect(p.forTurn(thread, "next")?.prefix).toContain("Count crates");
  } finally {
    db.close();
    home.done();
  }
});

test("racing messages carry the same edit once, but a save during dispatch still reaches the next message", async () => {
  const home = tempHome();
  const db = openHubDb(home.dir);
  try {
    const hub = new Hub({ home: home.dir, listen: { host: "127.0.0.1", port: 0 } }, db, { now: Date.now });
    const { next, reply } = await readyNode(hub);
    const p = prompts(db);
    const bot = { machineId: "devbox", projectId: "inventory" };
    const thread = { machineId: bot.machineId, threadId: "lead" };
    p.pin(p.current(bot), "lead", bot, thread.threadId, AT, "Start", "", { text: "" });
    const edit = (text: string) => p.save(entry("instructions"), "project", bot, text);
    edit("Count crates");
    const done = Promise.all(["one", "two", "three"].map((id) => send(hub, thread, "Report", id)));
    for (const expected of ["Count crates", "Count boxes", undefined]) {
      const frame = await next();
      if (frame.call.op !== "send") throw new Error("expected send");
      if (expected) expect(frame.call.text).toContain(expected);
      else expect(frame.call.text).toBe("Report");
      if (expected === "Count crates") edit("Count boxes");
      reply(frame, { kind: "sent", runId: frame.call.runId, queued: true });
    }
    await done;
  } finally {
    db.close();
    home.done();
  }
});

test("a retry with the same id but new text must not consume the edit on a deduplicated node run", async () => {
  const home = tempHome();
  const db = openHubDb(home.dir);
  const service = await SessionService.start(sessionConfig(home.dir));
  try {
    const { ok } = hubCalls(() => service);
    const hub = new Hub({ home: home.dir, listen: { host: "127.0.0.1", port: 0 } }, db, { now: Date.now });
    const ex = executors(hub);
    ex.settled = async () => {};
    ex.callPatient = async (_machine, _op, call) => {
      const reply = await service.handle({ id: "send", call });
      if (!("ok" in reply.result)) throw new Error(JSON.stringify(reply.result));
      return reply.result.ok;
    };
    const bot = { machineId: "devbox", projectId: "p" };
    const thread = { machineId: bot.machineId, threadId: "s" };
    await ok("project_upsert", { projectId: "p", title: "demo", workspaceRoot: home.dir });
    await ok("launch", { sessionId: "s", projectId: "p", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "start", runId: "first", role: "lead" });
    const p = prompts(db);
    p.pin(p.current(bot), "lead", bot, "s", AT, "start", "", { text: "" });
    await send(hub, thread, "hello", "chat");
    p.save(entry("instructions"), "project", bot, "Count crates");
    await send(hub, thread, "hello", "chat");
    expect(service.store.runs("s")).toHaveLength(2);
    const next = await send(hub, thread, "hello", "next");
    expect(service.store.message("s", next.runId!)?.text).toContain("Count crates");
  } finally {
    await service.stopAll();
    db.close();
    home.done();
  }
});

test("a Monitor retried after node and hub restart keeps one run and cannot consume the next edit", async () => {
  const home = tempHome();
  const config = sessionConfig(home.dir);
  let service = await SessionService.start(config);
  let db = openHubDb(home.dir);
  const connect = () => {
    const hub = new Hub({ home: home.dir, listen: { host: "127.0.0.1", port: 0 } }, db, { now: Date.now });
    const ex = executors(hub);
    ex.settled = async () => {};
    ex.call = ex.callPatient = async (_machine, _op, call) => {
      const reply = await service.handle({ id: "send", call });
      if (!("ok" in reply.result)) throw new Error(JSON.stringify(reply.result));
      return reply.result.ok;
    };
    return hub;
  };
  try {
    const { ok } = hubCalls(() => service);
    const bot = { machineId: "devbox", projectId: "p" };
    const thread = { machineId: bot.machineId, threadId: "s" };
    const wake = "s-monitor-12345678-1";
    await ok("project_upsert", { projectId: "p", title: "demo", workspaceRoot: home.dir });
    await ok("launch", { sessionId: "s", projectId: "p", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "start", runId: "first", role: "lead" });
    const p = prompts(db);
    p.pin(p.current(bot), "lead", bot, "s", AT, "start", "", { text: "" });
    p.save(entry("instructions"), "project", bot, "Count crates");
    await sendMonitor(connect(), thread, "ready", wake);
    await until("Monitor turn completed", () => service.store.runs("s").find((r) => r.id === wake)?.status === "completed");
    expect(service.store.message("s", wake)?.text).toContain("Count crates");
    await service.shutdown();
    db.close();
    db = HubDb.open(home.dir);
    service = await SessionService.start(config);
    const resumed = connect();
    expect(prompts(db).forTurn(thread, "unchanged")).toBeUndefined();
    prompts(db).reset(entry("instructions"), "project", bot);
    await sendMonitor(resumed, thread, "ready", wake);
    expect(service.store.runs("s").filter((r) => r.id === wake)).toHaveLength(1);
    const next = await send(resumed, thread, "hello", "next");
    expect(service.store.message("s", next.runId!)?.text).toContain("No custom instructions remain.");
  } finally {
    await service.stopAll();
    db.close();
    home.done();
  }
}, 30_000);

test("a lost session_reply after Monitor delivery cannot hide a clear back to the launch settings", async () => {
  const home = tempHome();
  const db = openHubDb(home.dir);
  const service = await SessionService.start(sessionConfig(home.dir));
  const hub = new Hub({ home: home.dir, listen: { host: "127.0.0.1", port: 0 } }, db, { now: Date.now });
  const ex = executors(hub);
  const bot = { machineId: "devbox", projectId: "p" };
  const thread = { machineId: bot.machineId, threadId: "s" };
  const wake = "s-monitor-12345678-1";
  const attach = async (linkId: number) => {
    ex.attach(bot.machineId, { linkId, send: (frame) => {
      if (frame.call.op !== "send") {
        ex.handleFrame(bot.machineId, { t: "session_reply", id: frame.id, result: { ok: { kind: "done" } } });
        return;
      }
      void service.handle(frame).then(({ result }) => {
        // The real node took this input. Drop the inner reply, not the outer Monitor call's answer.
        if ("ok" in result && result.ok.kind === "sent" && result.ok.runId === wake) ex.detach(bot.machineId);
        else ex.handleFrame(bot.machineId, { t: "session_reply", id: frame.id, result });
      });
    } });
    await ex.awaitLive(bot.machineId);
  };
  try {
    const { ok } = hubCalls(() => service);
    await ok("project_upsert", { projectId: "p", title: "demo", workspaceRoot: home.dir });
    await ok("launch", { sessionId: "s", projectId: "p", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "start", runId: "first", role: "lead" });
    const p = prompts(db);
    p.pin(p.current(bot), "lead", bot, thread.threadId, AT, "start", "", { text: "" });
    p.save(entry("instructions"), "project", bot, "Count crates");
    await attach(1);
    const dropped = await sendMonitor(hub, thread, "ready", wake).catch((error: Error) => error.message);
    expect(dropped).toContain("link dropped");
    await until("Monitor completed", () => service.store.runs("s").find((r) => r.id === wake)?.status === "completed");
    expect(service.store.message("s", wake)?.text).toContain("Count crates");
    p.reset(entry("instructions"), "project", bot);
    await attach(2);
    const chat = await send(hub, thread, "Hello", "new");
    expect(service.store.message("s", chat.runId!)?.text).toContain("No custom instructions remain.");
    const again = await send(hub, thread, "Again", "again");
    expect(service.store.message("s", again.runId!)?.text).toBe("Again");
  } finally {
    ex.detach(bot.machineId);
    await service.stopAll();
    db.close();
    home.done();
  }
}, 30_000);

test("ACP Stop drops a queued message, not its instructions; /compact stays a command and consumes no edit", async () => {
  const home = tempHome();
  const db = openHubDb(home.dir);
  try {
    const hub = new Hub({ home: home.dir, listen: { host: "127.0.0.1", port: 0 } }, db, { now: Date.now });
    const ex = executors(hub);
    const bot = { machineId: "devbox", projectId: "p" };
    const thread = { machineId: bot.machineId, threadId: "s" };
    const p = prompts(db);
    p.pin(p.current(bot), "lead", bot, "s", AT, "start", "", { text: "" });
    const driver = new AcpDriver({
      agent: "antigravity", cwd: home.dir, addDirs: [], mcpServers: [], model: "gemini-4-neon", effort: "high",
      approval: false, deny: [], allow: [], ask: [], stateFile: "unused",
    }, undefined, () => undefined);
    const now = { ms: Date.parse(AT), at: AT };
    const ret = (id: number, result: unknown) => driver.line(JSON.stringify({ jsonrpc: "2.0", id, result }), now);
    driver.start();
    ret(1, { agentInfo: { version: "1.5.28" } });
    ret(2, { sessionId: "s", configOptions: [] });
    const received: string[] = [];
    ex.settled = async () => {};
    ex.callPatient = async (_machine, _op, call) => {
      if (call.op !== "send") throw new Error("expected send");
      const out = driver.send(call.runId, call.text, "plain", now);
      for (const r of out.replies) received.push((r as { params: { prompt: [{ text: string }] } }).params.prompt[0].text);
      return { kind: "sent", runId: call.runId, queued: !out.replies.length };
    };
    ex.call = async (_machine, _op, call) => {
      if (call.op !== "interrupt") throw new Error("expected interrupt");
      expect(driver.stop(now).events.some((e) => typeof e === "object" && "Withdrawn" in e && e.Withdrawn.by_stop)).toBe(true);
      return { kind: "done" };
    };
    await send(hub, thread, "working", "one");
    p.save(entry("instructions"), "global", undefined, "Count crates");
    await send(hub, thread, "queued", "two");
    expect(received).toHaveLength(1);
    await interruptNow(hub, thread);
    ret(3, { stopReason: "cancelled" });
    await send(hub, thread, "next", "three");
    expect(received.at(-1)).toContain("Count crates");
    ret(4, { stopReason: "end_turn" });
    p.save(entry("instructions"), "global", undefined, "Count boxes");
    await send(hub, thread, "/compact", "four");
    expect(received.at(-1)).toBe("/compact");
    ret(5, { stopReason: "end_turn" });
    await send(hub, thread, "resume", "five");
    expect(received.at(-1)).toContain("Count boxes");
    ex.handleFrame(bot.machineId, { t: "thread_event", sessionId: thread.threadId, at: AT,
      event: { type: "item", id: "compact", title: "Compacted", startedAt: AT, updatedAt: AT, status: "completed", kind: { type: "compaction", trigger: "auto" } } });
    ret(6, { stopReason: "end_turn" });
    await send(hub, thread, "after summary", "six");
    expect(received).toHaveLength(5);
    expect(received.at(-1)).toContain("Count boxes");
    expect(received.at(-1)).toContain("after summary");
  } finally {
    db.close();
    home.done();
  }
});
