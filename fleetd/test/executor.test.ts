// The executor against a fake node link (crates/fleetd/src/hub/executor/fake_node_tests.rs's link side), and the
// tools on its caches (executor/tools.rs), and fleetd_status's quiet hours (hub/attention).
import { expect, jest, spyOn, test } from "bun:test";
import { ClaudeAccountStore } from "../src/hub/claude_accounts/index.ts";
import { Hub } from "../src/hub/api/hub.ts";
import { executorHooks } from "../src/hub/executor/hooks.ts";
import { executors, type HubToNodeSession } from "../src/hub/executor/index.ts";
import { ensureOwnerOn, refOf } from "../src/hub/people/store.ts";
import { pruneOrphans } from "../src/hub/project_lead/erase.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import type { Machine, WorkspaceUsageOutput } from "../src/shared/contracts.ts";
import type { SessionSummary } from "../src/shared/sessions.ts";
import { crashable } from "./property/crash-db.ts";
import { AT, key, kit } from "./work-kit.ts";

const machine = (status: Machine["status"] = "online"): Machine => ({
  machineId: "devbox",
  name: "devbox",
  nodeVersion: "1",
  status,
  lastSeenAt: AT,
});

const session = (id: string, extra: Partial<SessionSummary> = {}): SessionSummary => ({
  sessionId: id,
  projectId: "app",
  title: `work ${id}`,
  status: "idle",
  model: "claude-haiku-5-5",
  effort: "low",
  runtimeMode: "full-access",
  createdAt: AT,
  updatedAt: AT,
  ...extra,
});

/** A node that answers the hub's calls with `answer`, and records what it was sent. */
function fakeNode(k: ReturnType<typeof kit>, linkId = 1) {
  const sent: HubToNodeSession[] = [];
  const ex = executors(k.hub);
  ex.attach("devbox", {
    linkId,
    send(frame) {
      sent.push(frame);
      queueMicrotask(() => ex.handleFrame("devbox", { t: "session_reply", id: frame.id, result: { ok: { kind: "done" } } }));
    },
  });
  let seq = 0;
  const event = (e: Parameters<typeof ex.handleMachineEvent>[2]) =>
    ex.handleFrame("devbox", { t: "machine_event", seq: ++seq, at: AT, event: e });
  return { sent, ex, event };
}

const settle = () => Bun.sleep(5);

test("a node's sessions of a removed project leave no rows, so each start erases nothing", async () => {
  const k = kit();
  store(k.hub).machineUpsert(machine());
  const node = fakeNode(k);
  await node.ex.awaitLive("devbox");
  // The node still has a session of "gone", a project it no longer lists: before, its row came back with every
  // snapshot, and every start's erase found the project again, for 20 s on the devbox.
  node.event({
    type: "snapshot",
    projects: [{ projectId: "app", title: "App", workspaceRoot: "/w/app", updatedAt: AT }],
    sessions: [session("s1"), session("s2", { projectId: "gone" })],
  });
  node.event({ type: "session_updated", ...session("s2", { projectId: "gone", status: "running" }) });
  await settle();
  expect(store(k.hub).threadGet({ machineId: "devbox", threadId: "s1" })).toBeDefined();
  expect(store(k.hub).threadGet({ machineId: "devbox", threadId: "s2" })).toBeUndefined();
  expect(pruneOrphans(k.hub)).toBe(0);
});

test("a run that ends while the disk is full is heard of once there is room, before what came after it", async () => {
  const k = kit();
  const wrapped = crashable(k.hub.db.conn);
  (k.hub.db as unknown as { conn: unknown }).conn = wrapped.conn;
  store(k.hub).machineUpsert(machine());
  const node = fakeNode(k);
  await node.ex.awaitLive("devbox");
  const busy = (id: string) => session(id, { status: "running", activeRunId: `run-${id}`, latestRun: { id: `run-${id}`, status: "running", ordinal: 1 } });
  const done = (id: string) => session(id, { latestRun: { id: `run-${id}`, status: "completed", ordinal: 1 } });
  node.event({ type: "snapshot", projects: [{ projectId: "app", title: "App", workspaceRoot: "/w/app", updatedAt: AT }], sessions: [busy("s1"), busy("s2")] });
  await settle();
  const log = events(k.hub);
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  jest.useFakeTimers();
  try {
    const pass = async () => {
      for (let i = 0; i < 6; i++) await new Promise<void>((resolve) => setImmediate(resolve));
    };
    const heard = () => log.page(0, ["thread.completed"]).events.map((e) => e.threadId);
    wrapped.crash.full = true;
    node.event({ type: "session_updated", ...done("s1") });
    node.event({ type: "session_updated", ...done("s2") });
    await pass();
    expect(heard()).toEqual([]);
    // The link drops and comes back meanwhile: the new one starts from what is stored.
    const again = fakeNode(k, 2);
    await pass();
    expect(again.sent).toEqual([]);
    wrapped.crash.full = false;
    jest.advanceTimersByTime(1000);
    await pass();
    expect(heard()).toEqual(["s1"]);
    expect(store(k.hub).threadGet({ machineId: "devbox", threadId: "s1" })?.thread.status).toBe("completed");
    // s2's end comes again with the subscription, as it is past the cursor.
    expect(again.sent.find((f) => f.call.op === "subscribe")?.call).toMatchObject({ after: 2 });
  } finally {
    jest.useRealTimers();
    quiet.mockRestore();
  }
});

test("a session left running by a power loss, its end lost under a number the hub had seen, is told as interrupted once an update restarts the hub", async () => {
  const k = kit();
  store(k.hub).machineUpsert(machine());
  const node = fakeNode(k);
  await node.ex.awaitLive("devbox");
  const projects = [{ projectId: "app", title: "App", workspaceRoot: "/w/app", updatedAt: AT }];
  const run = (id: string, extra: Partial<SessionSummary>) => session(id, { latestRun: { id: `run-${id}`, status: "running", ordinal: 1 }, ...extra });
  const running = (id: string) => run(id, { status: "running", activeRunId: `run-${id}` });
  const interrupted = run("s1", { status: "interrupted", latestRun: { id: "run-s1", status: "interrupted", ordinal: 1, end: "node_restarted" } });
  node.event({ type: "snapshot", projects, sessions: [running("s1"), running("s2")] });
  for (const title of ["one", "two", "three"]) node.event({ type: "session_updated", ...running("s2"), title });
  await settle();
  const status = () => store(k.hub).threadGet({ machineId: "devbox", threadId: "s1" })?.thread.status;
  const heard = () => events(k.hub).page(0, ["thread.interrupted"]).events.map((e) => [e.threadId, (e.data as { late?: boolean }).late]);
  // The computer lost its power and the last two events with it, and gave their numbers out again: s1's end was one.
  // The link that comes back goes on from the hub's cursor, so nothing tells of it.
  const back = fakeNode(k, 2);
  await settle();
  expect(back.sent.find((f) => f.call.op === "subscribe")?.call).toMatchObject({ after: 4 });
  expect([status(), heard()]).toEqual(["running", []]);
  // The update: a new process on the same database. It asks for every session, whatever its cursor says.
  const hub = new Hub({ home: "", listen: { host: "127.0.0.1", port: 0 } }, k.hub.db, k.clock);
  const updated = fakeNode({ ...k, hub });
  await updated.ex.awaitLive("devbox");
  const asked = updated.sent.find((f) => f.call.op === "subscribe")?.call;
  expect(asked).toMatchObject({ receiptsAfter: 4 });
  expect(asked).not.toHaveProperty("after");
  updated.event({ type: "snapshot", projects, sessions: [interrupted, running("s2")] });
  await settle();
  expect([status(), heard()]).toEqual(["interrupted", [["s1", true]]]);
});

test("an older link never takes over, and a dropped one leaves the machine stale", async () => {
  const k = kit();
  store(k.hub).machineUpsert(machine());
  const node = fakeNode(k, 2);
  await node.ex.awaitLive("devbox");
  const late: HubToNodeSession[] = [];
  node.ex.attach("devbox", { linkId: 1, send: (f) => void late.push(f) });
  expect(late).toEqual([]);
  node.ex.detachLink("devbox", 1);
  expect(node.ex.isConnected("devbox")).toBe(true);
  node.ex.detachLink("devbox", 2);
  expect(node.ex.isConnected("devbox")).toBe(false);
});

test("project_get offline is the cache as of the last sighting; hooks add their fields; another's bot is refused", async () => {
  const k = kit();
  store(k.hub).machineUpsert(machine("offline"));
  store(k.hub).projectsUpsertMany("devbox", [
    { machineId: "devbox", projectId: "app", title: "App", workspaceRoot: "/w", threads: { running: 0, waiting: 0, idle: 1, failed: 0 } as never, lastActivityAt: AT },
  ]);
  store(k.hub).threadUpsert({
    thread: { ...session("s1"), threadId: "s1", machineId: "devbox", headline: "", latestMessageTail: "the end", lastProgressAt: AT, stale: false, asOf: AT } as never,
  });
  executorHooks(k.hub).extendProjectGet(() => ({ fields: { lead: { state: "idle" } }, excludeThreads: new Set(["s2"]) }));
  const got = await k.ok(key("read"), "project_get", { machineId: "devbox", projectId: "app" });
  expect(got).toMatchObject({ stale: true, asOf: AT, next: "Cached as of 2026-10-17T10:00:00.000Z: devbox is offline.", lead: { state: "idle" } });
  expect(got.threads[0]).toMatchObject({ threadId: "s1", stale: true, asOf: AT });
  const tail = await k.ok(key("read"), "thread_tail", { machineId: "devbox", threadId: "s1" });
  expect(tail.items).toEqual([{ kind: "message", at: AT, role: "assistant", text: "the end" }]);
  expect(await k.refused(key("read"), "actions_list", { machineId: "devbox", threadId: "s1" })).toBe("machine_offline");
  expect(await k.refused(key("read"), "project_get", { machineId: "nope", projectId: "app" })).toBe("not_found");
  expect(await k.refused(key("read", { machines: ["laptop"] }), "project_get", { machineId: "devbox", projectId: "app" })).toBe("forbidden");
  // A project that was another person's Only me one is listed and read by anyone who reads its machine (D491).
  k.hub.db.conn.run("INSERT INTO people (person_id, name, role, created_ms) VALUES ('p-owner', 'Owner', 'owner', 0), ('p-ada', 'Ada', 'member', 1)");
  k.hub.db.conn.run("INSERT INTO project_settings (machine_id, project_id, only_me, owner_person) VALUES ('devbox', 'app', 1, 'p-ada')");
  const bo = key("read", { human: true, person: { personId: "p-bo", name: "Bo" } });
  for (const reader of [key("read"), bo]) {
    expect((await k.ok(reader, "project_get", {})).projects.map((p: { projectId: string }) => p.projectId)).toEqual(["app"]);
    expect((await k.ok(reader, "project_get", { machineId: "devbox", projectId: "app" })).project).toMatchObject({ projectId: "app" });
  }
});


test("a session whose person's sign-in was removed moves its thread to the workspace's key, with a line in Usage that says so", async () => {
  const k = kit();
  const bob = ensureOwnerOn(k.hub.db.conn, "Bob", k.clock.now());
  store(k.hub).machineUpsert(machine());
  const node = fakeNode(k);
  await node.ex.awaitLive("devbox");
  node.event({ type: "snapshot", projects: [{ projectId: "app", title: "App", workspaceRoot: "/w/app", updatedAt: AT }], sessions: [session("s1")] });
  await settle();
  const accounts = new ClaudeAccountStore(k.hub.db);
  accounts.setThreadAccountKey("devbox", "s1", `google:${bob.personId}`);
  node.event({ type: "session_updated", ...session("s1", { status: "running", keyFallback: { provider: "google", personId: bob.personId, at: AT, why: "signed_out" } }) });
  await settle();
  expect(accounts.threadAccountKey("devbox", "s1")).toBe("google:hub");
  expect(events(k.hub).page(0, ["usage.key_fallback"]).events.map((e) => [e.threadId, e.data])).toEqual([
    ["s1", { personId: bob.personId, provider: "google", text: "Ran on the workspace key: Bob's Google sign-in was removed.", why: "signed_out" }],
  ]);
});

test("a session that went on on the workspace's key at its plan's limit moves its thread there once, with a line in Usage", async () => {
  const k = kit();
  const bob = ensureOwnerOn(k.hub.db.conn, "Bob", k.clock.now());
  store(k.hub).machineUpsert(machine());
  const node = fakeNode(k);
  await node.ex.awaitLive("devbox");
  node.event({ type: "snapshot", projects: [{ projectId: "app", title: "App", workspaceRoot: "/w/app", updatedAt: AT }], sessions: [session("s1")] });
  await settle();
  const accounts = new ClaudeAccountStore(k.hub.db);
  accounts.setThreadAccount("devbox", "s1", { kind: "person", personId: bob.personId });
  const moved = session("s1", { status: "running", keyFallback: { provider: "claude", personId: bob.personId, at: AT } });
  node.event({ type: "session_updated", ...moved });
  // The node says so in each summary from then on: recorded once.
  node.event({ type: "session_updated", ...moved, status: "idle" });
  await settle();
  expect(accounts.threadAccountKey("devbox", "s1")).toBe("hub");
  expect(events(k.hub).page(0, ["usage.key_fallback"]).events.map((e) => [e.threadId, e.data])).toEqual([
    ["s1", { personId: bob.personId, provider: "claude", text: "Ran on the workspace key: Bob's Claude plan hit its limit." }],
  ]);

  k.clock.ms += 1000;
  const usage = await k.ok<WorkspaceUsageOutput>(key("admin", { human: true, person: refOf(bob) }), "workspace_usage", { days: 7, tz: "UTC" });
  expect(usage.keyFallbacks).toEqual([
    {
      at: AT,
      person: { personId: bob.personId, name: "Bob" },
      projectRef: { machineId: "devbox", projectId: "app" },
      provider: "claude",
      text: "Ran on the workspace key: Bob's Claude plan hit its limit.",
    },
  ]);
});
