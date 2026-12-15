// The real lead decoder, requests store, approval tool and linked-node handler, with two
// synthetic computers and a recording executor. No process or service is started.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, realpathSync, renameSync } from "node:fs";
import { join } from "node:path";
import { approvals } from "../src/hub/approvals/index.ts";
import { registerLeadCalls } from "../src/hub/approvals/lead_calls.ts";
import { chatItem } from "../src/hub/approvals/outcome.ts";
import { NodeCommandError as ApprovalNodeError } from "../src/hub/approvals/ports.ts";
import { canonical, kindRule } from "../src/hub/approvals/store.ts";
import { chat } from "../src/hub/chat/index.ts";
import { showRequest } from "../src/hub/chat/flow.ts";
import { bindInput } from "../src/hub/leads/inputs.ts";
import { executors } from "../src/hub/executor/index.ts";
import { leadCalls } from "../src/hub/lead_calls/index.ts";
import { LeadRecords } from "../src/hub/leads/records.ts";
import { workstreams } from "../src/hub/leads/workstreams.ts";
import { NodeCommandError } from "../src/hub/link/commands.ts";
import { fakeNodePort } from "../src/hub/link/node_port.ts";
import { approvalNotice } from "../src/hub/push/payload.ts";
import { slots } from "../src/hub/slots/index.ts";
import { steerTasks } from "../src/hub/steer/index.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { Tasks, tasks } from "../src/hub/tasks/index.ts";
import { TaskRecords } from "../src/hub/tasks/records.ts";
import { taskCommand, type TaskFrame } from "../src/node/gated/target.ts";
import type { SessionRow } from "../src/node/sessions/store.ts";
import type { GatedRun } from "../src/node/wire.ts";
import type { HumanRequest } from "../src/shared/contracts.ts";
import { tempHome } from "./helpers.ts";
import { answering, nodeRuns, nodeTurn, turnFor } from "./lead-input.ts";
import { FakePorts, until } from "./tasks-kit.ts";
import { AT, key, kit, project } from "./work-kit.ts";

const bot = { machineId: "home", projectId: "shop" };
const writer = { machineId: "devbox", threadId: "writer" };
const person = { personId: "p-ada", name: "Ada" };
const human = key("operate", { human: true, person });
const cmd = { argv: ["echo", "example"], class: "credential", reason: "Check the example" };
let cleanup: () => Promise<void>;
afterEach(() => cleanup());

function setup(leadMachine = bot.machineId) {
  const k = kit();
  const { hub } = k;
  const home = tempHome();
  let follower: Promise<void> | undefined;
  cleanup = async () => { hub.shutdown.abort(); await follower; hub.db.close(); home.done(); };
  const root = realpathSync(home.dir);
  const cwd = join(root, ".fleetd", "node", "worktrees", ".cow", bot.projectId, writer.threadId);
  mkdirSync(cwd, { recursive: true });
  const { workspaceRoot } = project(hub, bot);
  if (leadMachine !== bot.machineId) {
    new LeadRecords(hub.db).leadPut({ projectRef: bot, threadId: "th-lead", threadMachine: leadMachine, sessionGeneration: 1, startedAt: AT });
    store(hub).checkoutUpsert(bot, leadMachine, "hosted-shop", "/hosted/shop");
  }
  store(hub).machineUpsert({ machineId: writer.machineId, name: "Build computer", nodeVersion: "1", status: "online", lastSeenAt: AT });
  hub.db.conn.query("INSERT INTO node_keys (machine_id, pub_key) VALUES (?, ?)").run(writer.machineId, "test-node");
  store(hub).checkoutUpsert(bot, writer.machineId, "shop", root);
  nodeTurn(hub, writer, ["run"]);
  let worker = executors(hub).tracked(writer);
  const asked = turnFor(hub, bot, person);
  const syncWriter = () => {
    const lead = executors(hub).tracked;
    executors(hub).tracked = (r) => r.machineId === writer.machineId && r.threadId === writer.threadId ? worker : lead(r);
  };
  syncWriter();
  const open = () => workstreams(hub).open({ projectRef: bot, text: "Report", clientRequestId: crypto.randomUUID(), channel: "lead", by: "lead:home/shop", requestedBy: asked }).workstreamId;
  const workstreamId = open();
  const task = TaskRecords.create(hub.db.conn, { projectRef: bot, taskId: "", threadRef: writer, workstreamId, title: "Report", kind: "write", state: "running", attempt: 1, prompt: "Check", createdAt: AT });
  slots(hub).observeMachine(writer.machineId, "devbox", { cpus: 8, load1: 0.1, memTotalBytes: 32 * 2 ** 30 });
  slots(hub).acquire({ holder: task.taskId, machineId: writer.machineId, projectRef: bot, priority: "work" });
  slots(hub).bind(task.taskId, writer);
  const session = {
    summary: { status: "running", sessionId: writer.threadId, projectId: "shop", worktreePath: cwd },
    local: { role: "worker", orderId: workstreamId, workspaceRoot: root, cwd, started: true, baseRef: "main", branch: "writer" },
  } as SessionRow;
  const ran: GatedRun[] = [];
  const delivered: string[] = [];
  const link = { online: true, capable: true, drop: false, unknown: false, probeTimeout: false };
  hub.area("node_port", () => fakeNodePort({
    can: () => link.capable,
    linkId: () => link.online ? "live" : undefined,
    async request(machineId, frame) {
      delivered.push(`${machineId}:${String(frame.t)}`);
      if (link.probeTimeout && frame.t === "gated_task_target") throw new NodeCommandError(machineId, "no_reply", "timeout");
      if (frame.t === "gated_resume") return link.unknown ? { unknown: "lost" } : { exitCode: 0, outputTail: "recovered" };
      if (frame.t === "gated_run") {
        ran.push(frame as GatedRun);
        return { exitCode: 0, outputTail: "default" };
      }
      const result = await taskCommand({ ...frame, id: "pending" } as TaskFrame, { machineId, roots: [root], hubId: "workspace" },
        { session: () => session, project: () => ({ workspaceRoot: root }) }, async (command) => {
          ran.push(command);
          return { id: command.id, exitCode: 0, outputTail: "example", timedOut: false };
        });
      if (link.drop && frame.t === "gated_task_run") throw new Error("lost reply");
      return result;
    },
  }));
  registerLeadCalls(hub);
  const a = approvals(hub);
  const wakeRequest = a.deps.hub.wakeRequest;
  const woke = Promise.withResolvers<HumanRequest>();
  a.deps.hub.wakeRequest = async (r) => { woke.resolve(r); };
  const ask = (extra = {}) => leadCalls(hub).answer(leadMachine, { id: "test", cwd: leadMachine === bot.machineId ? workspaceRoot : "/hosted/shop", threadId: "th-lead",
    call: { op: "gated_task_run", ...cmd, taskId: task.taskId, workstreamId, ...extra } });
  const pending = async () => {
    const result = await ask();
    if ("error" in result) throw new Error(result.error.message);
    const requestId = String(result.result.requestId);
    const request = a.get(requestId)!;
    return { request, input: { requestId, decision: "approve", confirmationId: request.taskGated?.confirmationId } };
  };
  const endSession = () => {
    const completed = { id: "run", ordinal: 1, status: "completed" } as const;
    const lead = executors(hub).tracked;
    nodeRuns(hub, writer, "test", [completed]);
    worker = executors(hub).tracked(writer);
    executors(hub).tracked = lead;
    session.summary.status = "idle";
    session.summary.latestRun = completed;
  };
  const finish = (attempt = task.attempt) => {
    endSession();
    TaskRecords.put(hub.db.conn, { task: { ...task, attempt, state: "done", endedAt: AT } });
    slots(hub).release(task.taskId);
  };
  const complete = async () => {
    const ports = new FakePorts();
    const tasks = new Tasks(hub, ports);
    follower = tasks.run();
    endSession();
    events(hub).append({ ...writer, at: AT, type: "thread.completed", summary: "Done", data: { runId: "run", endCause: "completed" } });
    await until(() => tasks.get(task.taskId)?.state === "done");
    return ports.idleStops;
  };
  return { ...k, a, ran, delivered, cwd, link, ask, pending, open, task, syncWriter, endSession, finish, complete, wakeRequest, wake: woke.promise };
}

test("the starter's admin device can approve after completion on the self-hosted hub, and the result wakes the writer", async () => {
  const k = setup();
  const { input } = await k.pending();
  expect(await k.complete()).toEqual([]);
  const told = Promise.withResolvers<string>();
  steerTasks(k.hub).message = async (_, id, text) => { if (id === k.task.taskId) told.resolve(text); };
  k.a.deps.hub.wakeRequest = k.wakeRequest;
  await k.ok(key("admin", { human: true, person }), "approval_answer", input);
  expect(await told.promise).toContain("example");
  expect(k.delivered).toEqual(["devbox:gated_task_target", "devbox:gated_task_run"]);
  expect(k.ran).toHaveLength(1);
});

test("the lead can request a command after the writer finishes only while its checkout exists", async () => {
  const sample = setup();
  sample.finish();
  const { input } = await sample.pending();
  expect(sample.ran).toHaveLength(0);
  await sample.ok(human, "approval_answer", input);
  expect((await sample.wake).state).toBe("ran");
  renameSync(sample.cwd, `${sample.cwd}-removed`);
  expect(await sample.ask()).toHaveProperty("error");
  expect(sample.ran).toHaveLength(1);
});

test("a completed writer still requires the order starter and both machine grants", async () => {
  const k = setup();
  const { input } = await k.pending();
  k.finish();
  const otherAdmin = key("admin", { human: true, person: { personId: "p-bo", name: "Bo" } });
  const homeOnly = key("operate", { human: true, person, machines: [bot.machineId] });
  expect(await k.refused(otherAdmin, "approval_answer", input)).toBe("forbidden");
  expect(await k.refused(homeOnly, "approval_answer", input)).toBe("forbidden");
  expect(k.a.get(input.requestId)?.state).toBe("open");
  expect(k.ran).toHaveLength(0);
});

test("a denied command does not prevent idle release of the writer's pushed checkout", async () => {
  const k = setup();
  const { request } = await k.pending();
  await k.ok(human, "approval_answer", { requestId: request.requestId, decision: "deny" });
  expect(await k.complete()).toEqual([writer]);
});

test("a pending card saved before the hub upgrade still matches its writer", async () => {
  const k = setup();
  const { input } = await k.pending();
  k.hub.db.conn.run("UPDATE requests SET data = json_set(data, '$.taskRoute.attempt', ?)", [k.task.attempt]);
  await k.ok(key("admin", { human: true, person }), "approval_answer", input);
  expect((await k.wake).state).toBe("ran");
  expect(k.ran).toHaveLength(1);
});

test("another turn in the same writer session keeps the card, but a different thread does not", async () => {
  const k = setup();
  const { input } = await k.pending();
  const changed = await k.pending();
  k.finish(k.task.attempt + 1);
  await k.ok(human, "approval_answer", input);
  expect((await k.wake).state).toBe("ran");
  const replacement = { ...writer, threadId: "replacement" };
  nodeRuns(k.hub, replacement, "test", [{ id: "next", ordinal: 1, status: "completed" }]);
  TaskRecords.put(k.hub.db.conn, { task: { ...k.task, state: "done", threadRef: replacement } });
  expect(await k.refused(human, "approval_answer", changed.input)).toBe("invalid");
  expect(k.ran).toHaveLength(1);
});

test("the person sees the exact command and linked folder; a legacy app or downgraded hub cannot approve it", async () => {
  const k = setup();
  const { request, input } = await k.pending();
  const { requestId } = request;
  expect(request.taskGated).toMatchObject({ argv: cmd.argv, cwd: k.cwd, machineId: "devbox", machineName: "Build computer", taskId: k.task.taskId });
  expect(chatItem(request)).toMatchObject({ machineId: "devbox", taskGated: request.taskGated });
  expect(approvalNotice(request)[1]).toBe("review");
  const raw = JSON.parse(k.hub.db.all<{ data: string }>("SELECT data FROM requests")[0]!.data);
  expect(raw.gated).toBeUndefined();
  expect(request).not.toHaveProperty("taskRoute");
  expect(request.taskGated).not.toHaveProperty("binding");
  delete raw.taskGated; // A legacy reader drops this unknown field.
  expect(kindRule(canonical(raw))).toBeDefined();
  expect(await k.refused(human, "approval_answer", { requestId, decision: "approve" })).toBe("invalid");
  expect(await k.refused(human, "approval_answer", { ...input, confirmationId: "old" })).toBe("invalid");
  expect(await k.refused(key("operate"), "approval_answer", input)).toBe("forbidden");
  for (const machines of [["home"], ["devbox"]]) {
    expect(await k.refused(key("operate", { human: true, person, machines }), "approval_answer", input)).toBe("forbidden");
  }
  expect(k.ran).toHaveLength(0);
  await k.ok(human, "approval_answer", input);
  expect(await k.wake).toMatchObject({ state: "ran", outputTail: "example", evidence: expect.stringContaining("on devbox") });
  expect(k.delivered).toEqual(["devbox:gated_task_target", "devbox:gated_task_run"]);
  expect(k.ran).toEqual([{ argv: cmd.argv, cwd: k.cwd, timeoutSec: 1800, requestId, id: "pending" }]);
  expect(await k.refused(human, "approval_answer", input)).toBe("invalid");
});

test.each(["order", "folder"])("a linked card closes when its %s is gone", async (gone) => {
  const k = setup();
  const { input, request } = await k.pending();
  const message = chat(k.hub).item(bot, chatItem(request));
  k.finish();
  if (gone === "order") await workstreams(k.hub).close(bot, k.task.workstreamId, "finished", "lead");
  else {
    const service = tasks(k.hub);
    service.ports.removeWorktree = async () => {};
    expect(await service.removeEndedWorktree(service.get(k.task.taskId)!)).toBe(false);
    TaskRecords.setWorktree(k.hub.db.conn, k.task.taskId, "removed");
    await k.a.closeTaskCommands(bot, k.task.workstreamId, k.task.taskId);
  }
  const closed = k.a.get(input.requestId)!;
  expect(closed).toMatchObject({ state: "denied", answeredBy: "hub" });
  await showRequest(k.hub, input.requestId);
  const line = chat(k.hub).byId(message.messageId);
  expect(line?.item).toBeUndefined();
  expect(line?.text).toContain(gone);
  expect(line?.text).toContain("Nothing ran.");
  expect(await k.refused(human, "approval_answer", input)).toBe("invalid");
  expect(k.ran).toHaveLength(0);
});

test("the lead hears whether the writer was offline or its folder probe timed out", async () => {
  const k = setup("hosted");
  k.link.online = false;
  expect(await k.ask()).toMatchObject({ error: { message: expect.stringContaining("devbox isn't connected") } });
  k.link.online = true;
  k.link.probeTimeout = true;
  expect(await k.ask()).toMatchObject({ error: { message: expect.stringContaining("devbox didn't answer") } });
  expect(k.delivered).toEqual(["devbox:gated_task_target"]);
  expect(k.a.list({ kind: "approval", limit: 1 })).toEqual([]);
});

test.each(["running", "finished"])("a reconnecting %s writer names the machine still synchronizing before any probe", async (state) => {
  const k = setup("hosted");
  if (state === "finished") k.finish();
  const executor = executors(k.hub);
  const caughtUp = executor.caughtUp;
  executor.caughtUp = (machine) => machine === writer.machineId ? undefined : caughtUp(machine);
  expect(await k.ask()).toMatchObject({ error: { message: expect.stringContaining("devbox hasn't synchronized") } });
  expect(k.delivered).toEqual([]);
  executor.caughtUp = caughtUp;
  await k.pending();
  expect(k.delivered).toEqual(["devbox:gated_task_target"]);
});

test("denial is final, even when the writer is offline", async () => {
  const k = setup();
  const { input } = await k.pending();
  k.link.online = false;
  await k.ok(human, "approval_answer", { requestId: input.requestId, decision: "deny" });
  k.link.online = true;
  expect(await k.refused(human, "approval_answer", input)).toBe("invalid");
  expect(k.a.get(input.requestId)?.state).toBe("denied");
  expect(k.delivered).toEqual(["devbox:gated_task_target"]);
});

test("no arbitrary host, path, variables, other order, other bot or unsupported computer", async () => {
  const k = setup();
  for (const extra of [{ op: "gated_run" }, { cwd: k.cwd }, { machineId: "home" }, { secretEnv: [] }, { workstreamId: k.open() }]) expect(await k.ask(extra)).toHaveProperty("error");
  k.link.capable = false;
  expect(await k.ask()).toHaveProperty("error");
  k.link.capable = true;
  TaskRecords.put(k.hub.db.conn, { task: { ...k.task, projectRef: { ...bot, projectId: "other" } } });
  expect(await k.ask()).toHaveProperty("error");
  expect(k.delivered).toEqual([]);
});

test("a relayed or unrelated request cannot use the writer; a trusted continuation of its order can", async () => {
  const k = setup();
  const thread = { machineId: bot.machineId, threadId: "th-lead" };
  answering(k.hub, bot, chat(k.hub).add(bot, { author: "human", person, client: "share", text: "Check", delivery: "turn" }).message);
  k.syncWriter();
  expect(await k.ask()).toMatchObject({ error: { code: "forbidden" } });
  turnFor(k.hub, bot, { personId: "p-bo", name: "Bo" });
  k.syncWriter();
  expect(await k.ask()).toMatchObject({ error: { code: "forbidden" } });
  expect(k.delivered).toEqual([]);
  bindInput(k.hub, bot, thread, "resume", { kind: "order", workstreamId: k.task.workstreamId });
  nodeTurn(k.hub, thread, ["resume"]);
  k.syncWriter();
  const { input } = await k.pending();
  expect(await k.refused(key("operate", { human: true, person: { personId: "p-bo", name: "Bo" } }), "approval_answer", input)).toBe("forbidden");
  expect(k.delivered).toEqual(["devbox:gated_task_target"]);
});

test("offline, downgraded, moved and revoked targets cannot receive the approved command", async () => {
  const k = setup();
  const { input } = await k.pending();
  k.link.online = false;
  expect(await k.refused(human, "approval_answer", input)).toBe("invalid");
  k.link.online = true;
  k.link.capable = false;
  expect(await k.refused(human, "approval_answer", input)).toBe("invalid");
  k.link.capable = true;
  TaskRecords.put(k.hub.db.conn, { task: { ...k.task, threadRef: { ...writer, machineId: "home" } } });
  expect(await k.refused(human, "approval_answer", input)).toBe("invalid");
  TaskRecords.put(k.hub.db.conn, { task: k.task });
  const records = new LeadRecords(k.hub.db);
  const original = records.leadGet(bot)!;
  records.leadPut({ ...original, threadMachine: "other" });
  expect(await k.refused(human, "approval_answer", input)).toBe("invalid");
  records.leadPut(original);
  const replace = k.hub.db.conn.query("UPDATE node_keys SET pub_key = ? WHERE machine_id = ?");
  replace.run("replacement", writer.machineId);
  expect(await k.refused(human, "approval_answer", input)).toBe("invalid");
  replace.run("test-node", writer.machineId);
  k.hub.db.conn.query("UPDATE people SET removed_ms = 1 WHERE person_id = ?").run(person.personId);
  expect(await k.refused(human, "approval_answer", input)).toBe("invalid");
  expect(k.delivered).toEqual(["devbox:gated_task_target"]);
});

test("moving the folder after approval was requested fails closed on the node", async () => {
  const k = setup();
  const { input } = await k.pending();
  renameSync(k.cwd, `${k.cwd}-old`);
  mkdirSync(k.cwd);
  await k.ok(human, "approval_answer", input);
  expect((await k.wake).state).toBe("failed");
  expect(k.ran).toHaveLength(0);
});

for (const gone of ["order", "folder"]) test.each(["during", "after"])(`the ${gone} ends %s recovery of an unknown result`, async (timing) => {
  const sample = setup();
  const { input, request } = await sample.pending();
  const message = chat(sample.hub).item(bot, chatItem(request));
  const reply = Promise.withResolvers<void>();
  const resume = sample.a.deps.nodes.resumeGated;
  sample.a.deps.nodes.resumeGated = async (...args) => { await reply.promise; return resume(...args); };
  sample.link.drop = sample.link.unknown = true;
  await sample.ok(human, "approval_answer", input);
  sample.finish();
  if (timing === "after") {
    reply.resolve();
    expect((await sample.wake).state).toBe("open");
  }
  if (gone === "order") await workstreams(sample.hub).close(bot, sample.task.workstreamId, "finished", "lead");
  else {
    const service = tasks(sample.hub);
    service.ports.removeWorktree = async () => {};
    expect(await service.removeEndedWorktree(service.get(sample.task.taskId)!)).toBe(false);
    TaskRecords.setWorktree(sample.hub.db.conn, sample.task.taskId, "removed");
    await sample.a.closeTaskCommands(bot, sample.task.workstreamId, sample.task.taskId);
  }
  if (timing === "during") {
    expect(sample.a.get(input.requestId)?.state).toBe("approved");
    reply.resolve();
    await sample.wake;
  }
  expect(sample.ran).toHaveLength(1);
  expect(sample.a.get(input.requestId)?.state).toBe("denied");
  await showRequest(sample.hub, input.requestId);
  const line = chat(sample.hub).byId(message.messageId);
  expect(line?.item).toBeUndefined();
  expect(line?.text).toContain(gone);
  expect(line?.text).toContain("may have run");
  expect(line?.text).not.toContain("Nothing ran");
});

test.each([true, false])("removing and rebuilding a checkout during recovery never reopens the old card (unknown: %s)", async (unknown) => {
  const sample = setup();
  const { input, request } = await sample.pending();
  const message = chat(sample.hub).item(bot, chatItem(request));
  const reply = Promise.withResolvers<void>();
  const resume = sample.a.deps.nodes.resumeGated;
  sample.a.deps.nodes.resumeGated = async (...args) => { await reply.promise; return resume(...args); };
  sample.link.drop = true;
  sample.link.unknown = unknown;
  await sample.ok(human, "approval_answer", input);
  sample.finish();
  const ports = new FakePorts();
  ports.link(writer.machineId);
  ports.link(bot.machineId);
  const service = new Tasks(sample.hub, ports);
  const { taskId } = sample.task;
  expect(await service.removeEndedWorktree(service.get(taskId)!)).toBe(false);
  expect(ports.removed).toEqual([]);
  TaskRecords.setWorktree(sample.hub.db.conn, taskId, "removed");
  await sample.a.closeTaskCommands(bot, sample.task.workstreamId, taskId);
  renameSync(sample.cwd, `${sample.cwd}-old`);
  mkdirSync(sample.cwd);
  await service.message({ projectRef: bot, by: "lead:home/shop" }, taskId, "check the merge");
  await until(() => service.get(taskId)?.state === "running");
  expect(TaskRecords.worktreeRemoved(sample.hub.db.conn, taskId)).toBe(false);
  expect(sample.a.get(input.requestId)?.state).toBe("approved");
  reply.resolve();
  expect((await sample.wake).state).toBe(unknown ? "denied" : "ran");
  await showRequest(sample.hub, input.requestId);
  const line = chat(sample.hub).byId(message.messageId);
  if (unknown) {
    expect(line?.item).toBeUndefined();
    expect(line?.text).toContain("folder was removed. The command may have run");
  } else expect(line?.item).toMatchObject({ state: "ran" });
  expect(sample.ran).toHaveLength(1);
});

test("lost reply only asks the same computer for its result; reopening invalidates the first confirmation", async () => {
  const k = setup();
  const { input } = await k.pending();
  k.link.drop = k.link.unknown = true;
  await k.ok(human, "approval_answer", input);
  expect((await k.wake).state).toBe("open");
  expect(await k.refused(human, "approval_answer", input)).toBe("invalid");
  expect(k.delivered).toEqual(["devbox:gated_task_target", "devbox:gated_task_run", "devbox:gated_resume"]);
  expect(k.ran).toHaveLength(1);
});

test("a hosted lead's plain command runs on the bot's own computer", async () => {
  const k = setup("hosted");
  const r = await k.a.gatedRun(bot, { ...cmd, timeoutSec: 60 });
  await k.ok(human, "approval_answer", { requestId: r.requestId, decision: "approve" });
  expect((await k.wake).state).toBe("ran");
  expect(k.delivered).toEqual(["home:gated_run"]);
  expect(r.text).toContain("on home in /home/me/shop");
  expect(k.ran).toMatchObject([{ cwd: "/home/me/shop", projectId: "shop" }]);
});

test.each(["before approval", "during relink"])("a replacement using the home machine ID %s cannot inherit an approval", async (when) => {
  const k = setup("hosted");
  const enroll = (key: string) => k.hub.db.conn.query("INSERT INTO node_keys (machine_id, pub_key) VALUES (?, ?)").run(bot.machineId, key);
  enroll("original");
  const r = await k.a.gatedRun(bot, { ...cmd, timeoutSec: 60 });
  const replace = () => {
    k.hub.auth.nodes.revokeNode(bot.machineId);
    store(k.hub).machineRemove(bot.machineId);
    enroll("replacement");
    project(k.hub, bot);
  };
  if (when === "before approval") replace();
  else {
    const send = k.a.deps.nodes.runGated;
    k.a.deps.nodes.runGated = async () => {
      k.a.deps.nodes.runGated = send;
      throw new ApprovalNodeError("offline", "reconnecting");
    };
    k.a.deps.sleep = async () => replace();
  }
  await k.ok(human, "approval_answer", { requestId: r.requestId, decision: "approve" });
  expect(await k.wake).toMatchObject({ state: "failed", evidence: expect.stringContaining("home") });
  expect(k.delivered).toEqual([]);
});

test("the target survives a clipped summary and a change of lead computer", async () => {
  const k = setup("hosted");
  const r = await k.a.gatedRun(bot, { ...cmd, argv: ["echo", "x".repeat(500)], timeoutSec: 60 });
  expect(r.text).not.toContain("on home");
  const records = new LeadRecords(k.hub.db);
  records.leadPut({ ...records.leadGet(bot)!, threadMachine: "other" });
  await k.ok(human, "approval_answer", { requestId: r.requestId, decision: "approve" });
  expect((await k.wake).state).toBe("ran");
  expect(k.delivered).toEqual(["home:gated_run"]);
});

test.each(["home", "hosted"])("an older approval naming %s only runs if it already targeted the bot's computer", async (machine) => {
  const k = setup("hosted");
  const r = await k.a.gatedRun(bot, { ...cmd, timeoutSec: 60 });
  k.hub.db.conn.run("UPDATE requests SET data = json_set(json_remove(data, '$.gatedMachine'), '$.text', ?)", [r.text.replace("on home in", `on ${machine} in`)]);
  await k.ok(human, "approval_answer", { requestId: r.requestId, decision: "approve" });
  expect(await k.wake).toMatchObject({ state: machine === "home" ? "ran" : "failed", evidence: expect.stringContaining("home") });
  expect(k.delivered).toEqual(machine === "home" ? ["home:gated_run"] : []);
});

test.each(["running", "between turns", "finished"])("a hosted lead can target a linked writer (%s) in its managed worktree", async (state) => {
  const k = setup("hosted");
  if (state === "between turns") k.endSession();
  if (state === "finished") k.finish();
  const { input } = await k.pending();
  await k.ok(human, "approval_answer", input);
  expect((await k.wake).state).toBe("ran");
  expect(k.delivered).toEqual(["devbox:gated_task_target", "devbox:gated_task_run"]);
  expect(k.ran[0]?.cwd).toBe(k.cwd);
});
