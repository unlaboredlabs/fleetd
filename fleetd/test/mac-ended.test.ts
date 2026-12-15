import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Hub } from "../src/hub/api/hub.ts";
import { link, NodeCommands } from "../src/hub/link/index.ts";
import { registerLeadCalls, tellEnded } from "../src/hub/mac_tool/index.ts";
import { slots } from "../src/hub/slots/index.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { isoMs } from "../src/hub/store/time.ts";
import { Tasks } from "../src/hub/tasks/index.ts";
import { TaskRecords } from "../src/hub/tasks/records.ts";
import { ended, host } from "../src/node/mac_tool/index.ts";
import { ENDED_QUIET, reapEndedNode } from "../src/node/mac_tool/host.ts";
import type { NodeAction } from "../src/shared/node_link.ts";
import { CAP_AGENTS_MAC } from "../src/shared/screens_wire.ts";
import { testNode } from "./node_helpers.ts";
import { addMachine, FakeLink, testHub } from "./screens_helpers.ts";
import { P, tasksKit, until } from "./tasks-kit.ts";

test("only a stranded managed Node process still in the confirmed checkout is signaled", async () => {
  const tool = "/devbox/mac/node/bin/node";
  const dir = "/devbox/work/T1";
  const row = (pid: number, parent = 1, binary = tool) => `${pid} ${parent} ${process.getuid?.()} Mon Dec 14 23:40:56 2026 ${binary}`;
  const processes = [row(100), row(101, 2), row(102, 1, "/usr/local/bin/node"), row(103), row(104), row(105, 1, "node"), row(106, 1, "node"), row(107, 1, "node")];
  const stopped: number[] = [];
  let replaced = false;
  await reapEndedNode(dir, tool, async (argv) => {
    const pid = Number(argv[argv.indexOf("-p") + 1]);
    const stdout = argv.includes("-A") ? processes.join("\n") : argv.includes("-d")
      ? `p${pid}\0\nfcwd\0n${pid === 103 ? dir + "0" : dir}/repo\0\n`
      : processes[pid - 100]!.replace("23:40:56", pid === 104 ? "23:41:00" : "23:40:56");
    if (pid === 107 && argv.includes("-d")) replaced = true;
    return { code: 0, stdout, stderr: "" };
  }, (pid) => stopped.push(pid), (pid) => pid === 102 || pid === 106 || (pid === 107 && replaced) ? "/usr/local/bin/node" : tool);
  expect(stopped).toEqual([100, 105]);
});

test.skipIf(process.getuid?.() === 0)("an inaccessible app leaves the protected subtree but not its ended siblings", async () => {
  const mac = testNode();
  const managed = host(mac.node);
  const owner = join(managed.root, "T1");
  const app = join(owner, "scratch", "DevTools.app");
  const build = join(owner, "DerivedData");
  try {
    mkdirSync(app, { recursive: true });
    writeFileSync(join(app, "binary"), "tool");
    chmodSync(app, 0);
    mkdirSync(build);
    writeFileSync(join(build, "build"), "ended");
    utimesSync(owner, 1, 1);
    await managed.prepareEnded(["T1"]);
    await managed.ended("T1");
    expect(existsSync(app)).toBe(true);
    expect(statSync(app).mode & 0o777).toBe(0);
    expect(existsSync(build)).toBe(false);
  } finally {
    if (existsSync(app)) chmodSync(app, 0o755);
    mac.done();
  }
});

test("only a confirmed ended folder can shed read-only DotSlash directories, without following links", async () => {
  const mac = testNode();
  const managed = host(mac.node);
  const owner = join(managed.root, "T1");
  const cache = join(owner, "scratch/home/Library/Caches/dotslash");
  const app = join(cache, "React Native DevTools.app");
  const live = join(managed.root, "T2");
  try {
    mkdirSync(app, { recursive: true });
    mkdirSync(live);
    writeFileSync(join(app, "binary"), "tool");
    writeFileSync(join(live, "build"), "live");
    symlinkSync(live, join(app, "link"));
    for (const dir of [app, cache, live]) chmodSync(dir, 0o555);
    utimesSync(owner, 1, 1);
    expect(await managed.prepareEnded(["T1"])).toEqual(["T1"]);
    expect(statSync(app).mode & 0o777).toBe(0o555);
    await managed.ended("T1");
    expect(existsSync(owner)).toBe(false);
    expect(statSync(live).mode & 0o777).toBe(0o555);
    expect(existsSync(join(live, "build"))).toBe(true);
  } finally {
    for (const dir of [cache, app, live]) if (existsSync(dir)) chmodSync(dir, 0o755);
    mac.done();
  }
});

test("the Mac checks ended folders on link without waiting for a periodic sweep", async () => {
  const { hub, clock, link, done } = testHub();
  const mac = testNode();
  try {
    registerLeadCalls(hub);
    addMachine(hub, "devbox", { agentsMac: true });
    const createdAt = isoMs(clock.ms - 2 * ENDED_QUIET);
    const { taskId } = TaskRecords.create(hub.db.conn, {
      taskId: "", projectRef: P, workstreamId: "W1", kind: "write", state: "done", title: "finished", prompt: "", attempt: 1, createdAt, endedAt: createdAt,
    });
    const dir = join(host(mac.node).root, taskId);
    mkdirSync(dir, { recursive: true });
    utimesSync(dir, 1, 1);
    link.answer = async (_, frame) => ended(mac.node, frame as unknown as NodeAction);
    link.link("devbox", [CAP_AGENTS_MAC]);
    await until(() => !existsSync(dir) && !hub.db.conn.query("SELECT 1 FROM mac_removals").get());
  } finally {
    mac.done();
    done();
  }
});

test("the Mac keeps quiet folders through Monitor, CI, helper and lead waits, then cleans them when the waits are gone", async () => {
  const { hub, clock, link, done } = testHub();
  const mac = testNode();
  try {
    addMachine(hub, "devbox", { agentsMac: true });
    const root = host(mac.node).root;
    const createdAt = isoMs(clock.ms - 2 * ENDED_QUIET);
    const task = (threadId: string, state: "running" | "done" | "failed" | "cancelled" = "done") => {
      const { taskId } = TaskRecords.create(hub.db.conn, {
        taskId: "", projectRef: { machineId: "devbox", projectId: "p1" }, workstreamId: "W1", kind: "write", state,
        title: threadId, prompt: "", attempt: 1, createdAt, endedAt: createdAt, threadRef: { machineId: "runner", threadId },
      });
      const dir = join(root, taskId);
      mkdirSync(dir, { recursive: true });
      utimesSync(dir, 1, 1);
      return taskId;
    };
    const monitor = task("build");
    const ci = task("checks");
    const build = join(root, ci, "DerivedData");
    mkdirSync(build);
    writeFileSync(join(root, ci, ".used"), "");
    utimesSync(join(root, ci, ".used"), 1, 1);
    const managed = host(mac.node);
    managed.freeBytes = () => 22e9;
    managed.listOpenFiles = async () => `p10\0n${build}/app.o\0`;
    const asking = task("question");
    const waiting = task("helper");
    const helper = TaskRecords.create(hub.db.conn, {
      taskId: "", projectRef: { machineId: "devbox", projectId: "p1" }, workstreamId: "W1", kind: "read", state: "running",
      title: "helper", prompt: "", attempt: 1, createdAt, helperOf: waiting,
    });
    hub.db.conn.query("INSERT INTO task_questions (task_id, question_id, asked_ms, question) VALUES (?, 'q', ?, 'Which build?')").run(asking, clock.ms);
    const running = task("active", "running");
    const finished = [task("finished"), task("failed", "failed"), task("cancelled", "cancelled")];
    store(hub).threadUpsert({ thread: {
      machineId: "runner", projectId: "p1", threadId: "build", title: "Watching", status: "completed", headline: "", latestMessageTail: "",
      stale: false, asOf: createdAt, lastProgressAt: createdAt, watchingUntil: isoMs(clock.ms + 60_000),
    } });
    hub.db.conn.query("INSERT INTO ci_waits (task_id, url, created_ms) VALUES (?, ?, ?)").run(ci, "https://github.com/acme/app/pull/7", clock.ms);
    expect(TaskRecords.endedSince(hub.db.conn, createdAt.slice(0, 10), isoMs(clock.ms), ci, "runner")).toEqual([]);
    link.answer = async (_, frame) => ended(mac.node, frame as unknown as NodeAction);
    const kept = (taskId: string) => existsSync(join(root, taskId));
    await tellEnded(hub);
    expect(existsSync(build)).toBe(true);
    managed.listOpenFiles = async () => "p10\0n/usr/bin/tool\0";
    await tellEnded(hub);
    const active = [monitor, ci, asking, waiting, running];
    expect(active.filter(kept)).toEqual(active);
    expect(existsSync(build)).toBe(false);
    expect(finished.filter(kept)).toEqual([]);
    clock.ms += 60_001;
    hub.db.conn.query("DELETE FROM ci_waits WHERE task_id = ?").run(ci);
    hub.db.conn.query("DELETE FROM task_questions WHERE task_id = ?").run(asking);
    TaskRecords.put(hub.db.conn, { task: { ...helper, state: "done", endedAt: isoMs(clock.ms) } });
    await tellEnded(hub);
    expect(active.filter(kept)).toEqual([running]);
  } finally {
    mac.done();
    done();
  }
});

test("the hub rechecks each folder after simulator pruning and earlier removals, even before the next mac command", async () => {
  const { hub, clock, link, done } = testHub();
  const mac = testNode();
  try {
    addMachine(hub, "devbox", { agentsMac: true });
    const nodeHost = host(mac.node);
    const createdAt = isoMs(clock.ms - 2 * ENDED_QUIET);
    const writer = (title: string) => {
      const task = TaskRecords.create(hub.db.conn, {
        taskId: "", projectRef: { machineId: "devbox", projectId: "p1" }, workstreamId: "W1", kind: "write", state: "done",
        title, prompt: "", attempt: 1, createdAt, endedAt: createdAt,
      });
      const dir = join(nodeHost.root, task.taskId);
      mkdirSync(dir, { recursive: true });
      utimesSync(dir, 1, 1);
      return task;
    };
    const first = writer("first");
    const resumed = writer("resumed");
    const last = writer("last");
    nodeHost.pruneTaskSims = async () => {
      TaskRecords.put(hub.db.conn, { task: { ...resumed, state: "running", endedAt: undefined } });
      return [];
    };
    link.answer = async (_, frame) => {
      const result = await ended(mac.node, frame as unknown as NodeAction);
      if (!existsSync(join(nodeHost.root, first.taskId))) TaskRecords.put(hub.db.conn, { task: { ...last, state: "running", endedAt: undefined } });
      return result;
    };
    await tellEnded(hub);
    expect(existsSync(join(nodeHost.root, first.taskId))).toBe(false);
    expect(existsSync(join(nodeHost.root, resumed.taskId))).toBe(true);
    expect(existsSync(join(nodeHost.root, last.taskId))).toBe(true);
  } finally {
    mac.done();
    done();
  }
});

test("without a checked list and a separate confirmation the Mac keeps even a quiet folder", async () => {
  const mac = testNode();
  try {
    const dir = join(host(mac.node).root, "T1");
    mkdirSync(dir, { recursive: true });
    utimesSync(dir, 1, 1);
    const action = { id: "legacy", action: "mac_ended" as const, tasks: ["T1"] };
    expect((await ended(mac.node, action)).ok).toBe(false);
    expect((await ended(mac.node, { ...action, waitsChecked: true })).readyTasks).toEqual(["T1"]);
    expect(existsSync(dir)).toBe(true);
  } finally {
    mac.done();
  }
});

test("a writer's start and the Mac's final folder confirmation cannot be in flight together", async () => {
  const { hub, clock, t: service, ports, lead, w: order } = tasksKit();
  const mac = testNode();
  const link = hub.area("link", () => new FakeLink());
  const sending = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  try {
    addMachine(hub, "devbox", { agentsMac: true });
    const createdAt = isoMs(clock.ms - 2 * ENDED_QUIET);
    const writer = (threadId: string) => {
      const { taskId } = TaskRecords.create(hub.db.conn, {
        taskId: "", projectRef: P, workstreamId: order.workstreamId, kind: "write", state: "done", title: threadId,
        prompt: "", attempt: 1, createdAt, endedAt: createdAt, threadRef: { machineId: P.machineId, threadId },
      });
      const dir = join(host(mac.node).root, taskId);
      mkdirSync(dir, { recursive: true });
      utimesSync(dir, 1, 1);
      return { taskId, dir };
    };
    const starting = writer("starting");
    const removing = writer("removing");
    const send = ports.send;
    ports.send = async (thread, message, id) => {
      if (thread.threadId === "starting") {
        sending.resolve();
        await resume.promise;
      }
      return send(thread, message, id);
    };
    const start = service.message(lead, starting.taskId, "continue");
    await sending.promise;
    let during: string | undefined;
    link.answer = async (_, frame) => {
      const action = frame as unknown as NodeAction;
      if (action.confirmed && action.tasks?.includes(removing.taskId)) {
        during = (await service.message(lead, removing.taskId, "verify the build")).state;
      }
      return ended(mac.node, action);
    };
    await tellEnded(hub);
    resume.resolve();
    await start;
    expect(during).toBe("queued");
    expect(existsSync(starting.dir)).toBe(true);
    expect(existsSync(removing.dir)).toBe(false);
    await until(() => service.get(removing.taskId)?.state === "running");
    expect(ports.sends.some((sent) => sent.message === "verify the build")).toBe(true);
  } finally {
    resume.resolve();
    mac.done();
    hub.shutdown.abort();
    hub.db.close();
  }
});

for (const delivery of ["during disconnect", "after reconnect", "before hub restart"]) {
  test(`a Mac confirmation delivered ${delivery} cannot delete a running writer's folder`, async () => {
    const { hub, clock, t: service, lead, w: order, ports } = tasksKit();
    const mac = testNode();
    let active = hub;
    let removal: ReturnType<typeof ended> | undefined;
    try {
      addMachine(hub, "devbox", { agentsMac: true });
      const createdAt = isoMs(clock.ms - 2 * ENDED_QUIET);
      const { taskId } = TaskRecords.create(hub.db.conn, {
        taskId: "", projectRef: P, workstreamId: order.workstreamId, kind: "write", state: "done", title: "test",
        prompt: "", attempt: 1, createdAt, endedAt: createdAt, threadRef: { machineId: P.machineId, threadId: "build" },
      });
      const dir = join(host(mac.node).root, taskId);
      mkdirSync(dir, { recursive: true });
      if (delivery === "before hub restart") {
        for (let index = 0; index < 500; index++) mkdirSync(join(dir, String(index)));
      }
      utimesSync(dir, 1, 1);
      const commands = new NodeCommands();
      link(hub).request = commands.request.bind(commands);
      let buffered: NodeAction | undefined;
      const deliver = (action: NodeAction) => {
        void ended(mac.node, action).then((reply) => commands.resolve("devbox", { t: "node_action_result", ...reply }));
        return true;
      };
      const detach = commands.attach("devbox", 1, (frame) => {
        const action = frame as unknown as NodeAction;
        if (!action.confirmed) return deliver(action);
        buffered = action;
        if (delivery === "before hub restart") removal = ended(mac.node, action);
        queueMicrotask(detach);
        return true;
      });
      await tellEnded(hub);
      expect(buffered).toBeDefined();
      expect((await service.message(lead, taskId, "verify the build")).state).toBe("queued");
      if (delivery === "during disconnect") removal = ended(mac.node, buffered!);
      let current = service;
      if (delivery === "before hub restart") {
        hub.shutdown.abort();
        active = new Hub(hub.config, hub.db, clock);
        slots(active).observeMachine(P.machineId, P.machineId, { cpus: 16, load1: 0.5, memTotalBytes: 32 * 1024 ** 3 });
        current = active.area("tasks", () => new Tasks(active, ports));
        current.retrySoon();
        await new Promise((resolve) => setImmediate(resolve));
        expect(current.get(taskId)?.state).toBe("queued");
        link(active).request = commands.request.bind(commands);
      }
      commands.attach("devbox", 2, (frame) => deliver(frame as unknown as NodeAction));
      await tellEnded(active);
      await until(() => current.get(taskId)?.state === "running");
      expect(active.db.conn.query("SELECT task_id FROM mac_removals").all()).toEqual([]);
      if (removal) await removal;
      else await ended(mac.node, buffered!);
      expect(existsSync(dir)).toBe(delivery === "after reconnect");
    } finally {
      await removal;
      mac.done();
      active.shutdown.abort();
      hub.db.close();
    }
  });
}
