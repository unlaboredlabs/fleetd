import { expect, test } from "bun:test";
import { Hub } from "../src/hub/api/hub.ts";
import { interruptNow } from "../src/hub/executor/projects.ts";
import { send, sendMonitor } from "../src/hub/executor/sessions.ts";
import { executors } from "../src/hub/executor/index.ts";
import { HubDb } from "../src/hub/store/db.ts";
import { AcpDriver } from "../src/node/runner/host/acp.ts";
import { SessionService } from "../src/node/sessions/index.ts";
import { hubCalls, sessionConfig, until } from "./node/session-kit.ts";
import { openHubDb, tempHome } from "./helpers.ts";
import { AT } from "./work-kit.ts";

test("a Monitor retried after node and hub restart keeps one run", async () => {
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
    await sendMonitor(connect(), thread, "ready", wake);
    await until("Monitor turn completed", () => service.store.runs("s").find((r) => r.id === wake)?.status === "completed");
    expect(service.store.message("s", wake)?.text).toBe("ready");
    await service.shutdown();
    db.close();
    db = HubDb.open(home.dir);
    service = await SessionService.start(config);
    const resumed = connect();
    await sendMonitor(resumed, thread, "ready", wake);
    expect(service.store.runs("s").filter((r) => r.id === wake)).toHaveLength(1);
    const next = await send(resumed, thread, "hello", "next");
    expect(service.store.message("s", next.runId!)?.text).toBe("hello");
  } finally {
    await service.stopAll();
    db.close();
    home.done();
  }
}, 30_000);

test("a lost session_reply after Monitor delivery does not block the next chat message", async () => {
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
    await attach(1);
    const dropped = await sendMonitor(hub, thread, "ready", wake).catch((error: Error) => error.message);
    expect(dropped).toContain("link dropped");
    await until("Monitor completed", () => service.store.runs("s").find((r) => r.id === wake)?.status === "completed");
    expect(service.store.message("s", wake)?.text).toBe("ready");
    await attach(2);
    const chat = await send(hub, thread, "Hello", "new");
    expect(service.store.message("s", chat.runId!)?.text).toBe("Hello");
    const again = await send(hub, thread, "Again", "again");
    expect(service.store.message("s", again.runId!)?.text).toBe("Again");
  } finally {
    ex.detach(bot.machineId);
    await service.stopAll();
    db.close();
    home.done();
  }
}, 30_000);

test("ACP Stop drops a queued message and /compact stays a command", async () => {
  const home = tempHome();
  const db = openHubDb(home.dir);
  try {
    const hub = new Hub({ home: home.dir, listen: { host: "127.0.0.1", port: 0 } }, db, { now: Date.now });
    const ex = executors(hub);
    const bot = { machineId: "devbox", projectId: "p" };
    const thread = { machineId: bot.machineId, threadId: "s" };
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
    await send(hub, thread, "queued", "two");
    expect(received).toHaveLength(1);
    await interruptNow(hub, thread);
    ret(3, { stopReason: "cancelled" });
    await send(hub, thread, "next", "three");
    expect(received.at(-1)).toContain("next");
    ret(4, { stopReason: "end_turn" });
    await send(hub, thread, "/compact", "four");
    expect(received.at(-1)).toBe("/compact");
    ret(5, { stopReason: "end_turn" });
    await send(hub, thread, "resume", "five");
    expect(received.at(-1)).toContain("resume");
    ex.handleFrame(bot.machineId, { t: "thread_event", sessionId: thread.threadId, at: AT,
      event: { type: "item", id: "compact", title: "Compacted", startedAt: AT, updatedAt: AT, status: "completed", kind: { type: "compaction", trigger: "auto" } } });
    ret(6, { stopReason: "end_turn" });
    await send(hub, thread, "after summary", "six");
    expect(received).toHaveLength(5);
    expect(received.at(-1)).toContain("after summary");
  } finally {
    db.close();
    home.done();
  }
});
