import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sendRunId } from "../../src/hub/executor/sessions.ts";
import { leadCalls } from "../../src/hub/lead_calls/index.ts";
import { registerLeadCalls } from "../../src/hub/leads/calls.ts";
import { slots } from "../../src/hub/slots/index.ts";
import { PortError } from "../../src/hub/tasks/ports.ts";
import { TaskRecords } from "../../src/hub/tasks/records.ts";
import { LeadRelay, type LeadCallFrame } from "../../src/node/lead/channel.ts";
import { classify } from "../../src/node/runner/host/failure.ts";
import { StreamMapper } from "../../src/node/runner/host/mapper.ts";
import { startSession, type Session } from "../../src/node/runner/host/session.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import { NodeStore } from "../../src/node/sessions/store.ts";
import { P, tasksKit } from "../tasks-kit.ts";
import { gitRepo, hubCalls, sessionConfig } from "./session-kit.ts";

test.each(["after dispatch", "after an earlier wake queued"])("an adopted host receives each input once if the Monitor reply drops %s", async scenario => {
  const kit = tasksKit();
  const queued = scenario === "after an earlier wake queued";
  registerLeadCalls(kit.hub);
  slots(kit.hub).setCap({ cap: 1 });
  await kit.spawn("Bench", "read");
  kit.threadRow("s1", "completed");
  kit.thread("thread.completed", "s1");
  await kit.t.sweep();
  if (queued) {
    await kit.spawn("Other", "read");
    kit.threadRow("s2", "running");
  }
  const relay = new LeadRelay();
  const drop = relay.attach(async frame => {
    await leadCalls(kit.hub).answer(P.machineId, { ...frame, cwd: "/home/me/shop" } as never);
    await kit.t.startsRecorded();
    drop();
  }, []);
  const barrier = Promise.withResolvers<void>();
  const notices: string[] = [];
  const server = createServer(socket => socket.once("data", async data => {
    const frame: LeadCallFrame = JSON.parse(data.toString());
    if (String(frame.call.text).includes('"barrier"')) {
      socket.end(JSON.stringify({ t: "lead_result", id: frame.id, result: { runId: `s1-monitor-${frame.call.wake}` } }) + "\n");
      barrier.resolve();
      return;
    }
    notices.push(String(frame.call.text));
    const result = queued && notices.length === 1
      ? await leadCalls(kit.hub).answer(P.machineId, { ...frame, cwd: "/home/me/shop" } as never)
      : await relay.call(frame);
    socket.end(JSON.stringify({ t: "lead_result", ...result }) + "\n");
  }));
  const path = join(tmpdir(), `drop-${crypto.randomUUID().slice(0, 8)}.sock`);
  await new Promise<void>(resolve => server.listen(path, resolve));
  const mapper = new StreamMapper("s1", classify);
  const send = mapper.send.bind(mapper);
  const inputs: string[] = [];
  const messages: string[] = [];
  mapper.send = (id, text, ...args) => {
    inputs.push(id);
    messages.push(text);
    return send(id, text, ...args);
  };
  const child = `
    import { sendMonitorRequest } from ${JSON.stringify(import.meta.resolve("../../src/node/runner/host/monitor.ts"))};
    const arm = description => sendMonitorRequest(process.env.FLEETD_MONITOR_SOCK, { command: "true", description });
    await arm("build");
    if (${queued}) await arm("check");
    let first = true;
    for await (const chunk of Bun.stdin.stream()) {
      if (first) await arm("barrier");
      first = false;
    }`;
  const vars = { FLEETD_THREAD_ID: "s1", FLEETD_NODE_SOCK: path, FLEETD_TASK_MONITORS: "0" };
  const prior = Object.keys(vars).map(key => [key, process.env[key]] as const);
  let host: Session | undefined;
  try {
    Object.assign(process.env, vars);
    kit.ports.send = async (thread, text, id) => host!.command({ Send: { run_id: sendRunId(thread, id), text, mode: "plain" } });
    host = await startSession(process.execPath, ["-e", child], "s1", crypto.randomUUID(), () => {}, mapper);
    await barrier.promise;
    if (queued) {
      expect(inputs).toEqual([expect.stringMatching(/^s1-monitor-[a-f0-9]{8}-2$/)]);
      const runId = inputs[0]!;
      kit.threadRow("s1", "running");
      kit.thread("thread.started", "s1", { runId });
      await kit.t.sweep();
      kit.threadRow("s1", "completed");
      kit.thread("thread.completed", "s1", { runId });
      await kit.t.sweep();
      kit.threadRow("s2", "completed");
      kit.thread("thread.completed", "s2");
      await kit.t.sweep();
      await kit.t.startsRecorded();
      expect(messages).toEqual([notices[1]!, notices[0]!]);
    } else expect(inputs).toEqual([expect.stringMatching(/^s1-monitor-[a-f0-9]{8}-1$/)]);
  } finally {
    for (const [key, value] of prior) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    host?.close();
    server.close();
    kit.hub.shutdown.abort();
  }
});

describe("held-Monitor stale thread stop on reconnect", () => {
  test("a worker's lost Monitor waits for hub admission instead of starting locally", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fleetd-lost-wake-"));
    try {
      const config = sessionConfig(dir);
      mkdirSync(config.home, { recursive: true });
      const store = new NodeStore(join(config.home, "sessions.sqlite"));
      const now = new Date().toISOString();
      store.upsertProject({ projectId: "p1", title: "Shop", workspaceRoot: dir, updatedAt: now });
      store.commit({
        summary: {
          sessionId: "s1", projectId: "p1", title: "Build", status: "idle", model: "claude-sonnet-4-6", effort: "high",
          runtimeMode: "full-access", createdAt: now, updatedAt: now,
        },
        local: {
          cwd: dir, addDirs: [], workspaceRoot: dir, configDir: join(dir, "claude"), role: "worker", started: true,
          monitors: [{ id: "m1", description: "build", untilMs: Date.now() + 60_000 }],
        },
      }, [], false);
      store.close();
      const service = await SessionService.start(config);
      try {
        const sent: LeadCallFrame[] = [];
        service.monitorRelay = { call: async frame => {
          sent.push(frame);
          return { id: frame.id, result: { runId: `s1-monitor-${frame.call.wake}` } };
        } };
        service.attach(() => {});
        await hubCalls(() => service).ok("subscribe", { caughtUp: true });
        expect(sent).toHaveLength(1);
        expect(sent[0]).toMatchObject({ threadId: "s1", call: { op: "monitor_wake", text: expect.stringContaining('"build" was lost') } });
        expect(sent[0]?.call.wake).toMatch(/^[a-f0-9]{8}-1$/);
        expect(service.store.runs("s1")).toEqual([]);
      } finally {
        await service.shutdown();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a done task stopped past its Monitor deadline needs its node back before stop can prevent a wake on subscribe", async () => {
    const kit = tasksKit();
    const dir = mkdtempSync(join(tmpdir(), "fleetd-lost-stop-"));
    try {
      const { taskId } = await kit.spawn("Wait for a build");
      const at = new Date(kit.clock.ms - 120_000).toISOString();
      kit.threadRow("s1", "completed", "done", { watchingUntil: new Date(kit.clock.ms - 1000).toISOString() });
      TaskRecords.put(kit.hub.db.conn, { task: { ...kit.t.get(taskId)!, state: "done", endedAt: at, result: { at, status: "done", tail: "done" } } });
      kit.ports.stop = async () => { throw PortError.offline("lab-a"); };
      await expect(kit.t.stop(kit.lead, taskId)).rejects.toThrow("could not be stopped");
      expect(kit.t.get(taskId)?.state).toBe("done");

      const config = sessionConfig(dir);
      mkdirSync(config.home, { recursive: true });
      const store = new NodeStore(join(config.home, "sessions.sqlite"));
      const now = new Date().toISOString();
      const untilMs = Date.now() - 1000;
      store.upsertProject({ projectId: "p1", title: "Shop", workspaceRoot: dir, updatedAt: now });
      store.commit({
        summary: {
          sessionId: "s1", projectId: "p1", title: "Build", status: "idle", model: "claude-sonnet-4-6", effort: "high",
          runtimeMode: "full-access", createdAt: now, updatedAt: now, watchingUntil: new Date(untilMs).toISOString(),
        },
        local: {
          cwd: dir, addDirs: [], workspaceRoot: dir, configDir: join(dir, "claude"), role: "worker", started: true,
          monitors: [{ id: "m1", description: "build", untilMs }],
        },
      }, [], false);
      store.close();
      const service = await SessionService.start(config);
      try {
        const hub = hubCalls(() => service);
        service.attach(() => {});
        kit.ports.stop = async (thread) => void await hub.ok("stop", { sessionId: thread.threadId, removeWorktree: false });
        expect((await kit.t.stop(kit.lead, taskId)).said).toContain("stopped for good");
        expect(service.store.session("s1")?.local.monitors).toBeUndefined();
        await hub.ok("subscribe", { caughtUp: true });
        expect(service.store.runs("s1")).toEqual([]);
        expect(kit.t.get(taskId)?.state).toBe("cancelled");
      } finally {
        await service.shutdown();
      }
    } finally {
      kit.hub.shutdown.abort();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("stopping a held-Monitor stale thread before subscribe prevents Monitor-lost wake and clears its monitors", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fleetd-held-stop-"));
    try {
      const repo = join(dir, "repo");
      gitRepo(repo);
      const cfg = sessionConfig(dir, { heldWakeMs: 50 });
      mkdirSync(cfg.home, { recursive: true });
      const store = new NodeStore(join(cfg.home, "sessions.sqlite"));
      const now = new Date().toISOString();
      store.upsertProject({ projectId: "p1", title: "Shop", workspaceRoot: repo, updatedAt: now });
      store.commit(
        {
          summary: {
            sessionId: "old-1",
            projectId: "p1",
            title: "T1",
            status: "idle",
            model: "claude-sonnet-4-6",
            effort: "high",
            runtimeMode: "full-access",
            createdAt: now,
            updatedAt: now,
          },
          local: {
            cwd: repo,
            addDirs: [],
            workspaceRoot: repo,
            configDir: join(dir, "claude"),
            role: "worker",
            started: true,
            monitors: [{ id: "m1", description: "build", untilMs: Date.now() + 60_000 }],
          },
        },
        [],
        false,
      );
      store.close();

      const service = await SessionService.start(cfg);
      try {
        const hub = hubCalls(() => service);
        service.attach(() => {});
        // Even if heldWakeMs elapses before subscribe, the unsubscribed node must not wake old-1.
        await Bun.sleep(100);
        expect(service.store.runs("old-1")).toEqual([]);

        // Hub's beforeSubscribe stops the stale thread before sending subscribe.
        await hub.ok("stop", { sessionId: "old-1", removeWorktree: false, superseded: true });
        expect(service.store.session("old-1")?.local.monitors).toBeUndefined();
        expect(service.store.session("old-1")?.local.superseded).toBe(true);

        await hub.ok("subscribe", { caughtUp: true });
        await Bun.sleep(150);
        expect(service.store.runs("old-1")).toEqual([]);

        // The old node refuses to run a superseded thread even if a send arrives for it.
        await expect(hub.ok("send", { sessionId: "old-1", runId: "r-stale", text: "do not run" })).rejects.toThrow("superseded");
        expect(service.store.runs("old-1")).toEqual([]);
      } finally {
        await service.shutdown();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
