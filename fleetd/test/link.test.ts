import { afterAll, expect, spyOn, test } from "bun:test";
import { ClaudeAccountStore } from "../src/hub/claude_accounts/index.ts";
import { ConnectionStore } from "../src/hub/connections/store.ts";
import { executors } from "../src/hub/executor/index.ts";
import { serve, stop } from "../src/hub/http/index.ts";
import { link, NodeCommandError } from "../src/hub/link/index.ts";
import { build } from "../src/hub/serve/index.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { FakeNode, nodeKey } from "../fakes/node.ts";
import { NodeIdentity } from "../src/node/identity.ts";
import { runNode, type LinkContext } from "../src/node/link/index.ts";
import { deflateBomb, hubHome, waitFor } from "./helpers.ts";
import { key, kit } from "./work-kit.ts";

const home = hubHome();
const { hub, tools } = build(home.dir, { host: "127.0.0.1", port: 0 });
const server = serve(hub, tools, 0);
const url = `ws://127.0.0.1:${server.port}/node/link`;
const links = link(hub);
afterAll(async () => {
  hub.shutdown.abort();
  await stop(server);
  hub.db.close();
  home.done();
});

const types = () => events(hub).page(0).events.map((e) => `${e.type} ${e.machineId ?? ""}`.trim());

/** Enrolls `machineId` with a fresh code and links it; resolves once the hub announced it. */
async function linked(machineId: string, options: ConstructorParameters<typeof FakeNode>[1] = {}) {
  const { token } = hub.auth.nodes.createEnrollToken(machineId, "test");
  const node = new FakeNode(url, { machineId, enrollToken: token, ...options });
  await node.tag("welcome");
  return node;
}

const until = (check: () => boolean, ms = 3000) => waitFor(check, ms, "condition", 5);

test("a node that isn't enrolled is refused with the fix in the close reason", async () => {
  const node = new FakeNode(url, { machineId: "stranger" });
  const closed = await node.closed;
  expect(closed).toEqual({ code: 4001, reason: "stranger is not enrolled: run fleetd pair --worker stranger on the workspace's machine" });
});

test("a node on another protocol is told which side to update", async () => {
  const node = new FakeNode(url, { machineId: "old", protocol: 99 });
  const closed = await node.closed;
  expect(closed.code).toBe(4002);
  expect(closed.reason).toContain("the workspace runs an older fleetd than this machine");
});

test("an enroll token links once; the machine is online once its runner answers", async () => {
  const node = await linked("worker-1", { capabilities: ["browser", "session_host"], fingerprint: "fp1" });
  const welcome = await node.tag("welcome");
  expect(welcome).toMatchObject({ hubId: links.hubId, protocol: 1, capabilities: ["session_route", "link_deflate", "lead_call_once", "link_bulk", "machine_leave", "browser_gone", "task_placement", "task_size"] });
  await until(() => types().includes("machine.online worker-1"));
  expect(links.can("worker-1", "browser")).toBe(true);
  expect(links.can("worker-1", "mac_tool")).toBe(false);
  expect(links.lacks("worker-1", "mac_tool")).toBe(true);
  expect(links.linkId("worker-1")).toBeNumber();
  expect(links.ready("worker-1")).toBe(true);
  const machine = store(hub).machineGet("worker-1");
  expect(machine).toMatchObject({ machineId: "worker-1", status: "online", nodeVersion: "0.0.0-test", boxPubKey: "Ym94" });
  expect(machine?.degradedReason).toBeUndefined();
  expect(hub.auth.nodes.nodeFingerprint("worker-1")).toBe("fp1");

  // The same key links again with no token; the old link is replaced.
  const again = new FakeNode(url, { machineId: "worker-1", key: node.key, capabilities: ["browser"] });
  await again.tag("welcome");
  expect(await node.closed).toEqual({ code: 4003, reason: "a newer link for this machine took over" });
  expect(links.can("worker-1", "session_host")).toBe(false);
  await until(() => types().includes("machine.linked worker-1"));

  // A used token is refused, after the signature checked out.
  const { token } = hub.auth.nodes.createEnrollToken("worker-2", "test");
  hub.auth.nodes.enrollNode(token, "worker-2", nodeKey().pubKey);
  const late = new FakeNode(url, { machineId: "worker-2", enrollToken: token });
  expect(await late.closed).toEqual({
    code: 4001,
    reason: "this code was already used. Fix: on the workspace's machine, run fleetd pair --worker worker-2 for a new code",
  });
  again.close();
  await again.closed;
});

test("a slow runner read retries without taking a healthy machine out of service", async () => {
  const saved = links.timings;
  const node = await linked("devbox");
  try {
    await until(() => links.ready(node.machineId));
    node.options.runner = false;
    node.frames.length = 0;
    links.timings = { ...saved, runnerMs: 200 };
    links.recheckRunners();
    const check = (previous?: unknown) => node.next(frame => frame.t === "session_call" && (frame.call as { op: string }).op === "runner_info" && frame.id !== previous);
    const first = await check();
    const retry = await check(first.id);
    expect(links.ready(node.machineId)).toBe(true);
    expect(store(hub).machineGet(node.machineId)?.status).toBe("online");
    node.send({ t: "session_reply", id: retry.id, result: { ok: { kind: "runner_info", login: "logged_out", problem: "signed out" } } });
    await until(() => !links.ready(node.machineId));
    expect(store(hub).machineGet(node.machineId)?.degradedReason).toBe("signed out");
    expect(store(hub).machineGet(node.machineId)?.claudeLogin).toBe("logged_out");
  } finally {
    links.timings = saved;
    node.close();
  }
});

test("a machine's own Claude login is kept with it, and an event says each change while it stays online", async () => {
  const workspace = kit();
  const at = "2026-12-09T10:00:00.000Z";
  // Only an added endpoint: nothing there needs a Claude login, so a machine without one is online.
  new ConnectionStore(workspace.hub.db.conn).put(
    { id: "a1b2c3d4", name: "Acme", address: "https://models.example.com/v1", kinds: ["chat"], keyHeader: "bearer", hasKey: false, sealedOn: [], testedAt: at, updatedAt: at },
    { personId: "p_aaaaaaaa", name: "Ann" },
  );
  const local = serve(workspace.hub, workspace.tools, 0);
  const machineId = "devbox";
  const { token } = workspace.hub.auth.nodes.createEnrollToken(machineId, "test");
  const join = { machineId, enrollToken: token, runner: "unknown" } as const;
  const node = new FakeNode(`ws://127.0.0.1:${local.port}/node/link`, join);
  const machine = () => store(workspace.hub).machineGet(machineId);
  const said = () => events(workspace.hub).page(0).events.filter((e) => e.type === "machine.claude_login").map((e) => (e.data as { claudeLogin: string }).claudeLogin);
  let back: FakeNode | undefined;
  try {
    await until(() => machine()?.status === "online");
    // Checked, and its Claude didn't start: said as that, not left out as if nothing had checked.
    expect(machine()?.claudeLogin).toBe("unknown");
    for (const login of ["logged_in", "logged_out", "logged_in", "unknown"] as const) {
      node.options.runner = login;
      link(workspace.hub).recheckRunners();
      await until(() => machine()?.claudeLogin === login);
      expect(machine()?.status).toBe("online");
    }
    expect(said()).toEqual(["unknown", "logged_in", "logged_out", "logged_in", "unknown"]);
    // Linked again with the same login: kept, and nothing to say.
    back = new FakeNode(`ws://127.0.0.1:${local.port}/node/link`, { machineId, key: node.key, runner: "unknown" });
    await back.tag("welcome");
    expect(machine()?.claudeLogin).toBe("unknown");
    await until(() => machine()?.status === "online");
    expect(said()).toHaveLength(5);
  } finally {
    back?.close();
    node.close();
    workspace.hub.shutdown.abort();
    await stop(local);
    workspace.hub.db.close();
  }
});

test("the first held turn can use the workspace key when the node reports logged in before acknowledging the save", async () => {
  const workspace = kit();
  const local = serve(workspace.hub, workspace.tools, 0);
  const machineId = "devbox";
  const { token } = workspace.hub.auth.nodes.createEnrollToken(machineId, "test");
  const node = new FakeNode(`ws://127.0.0.1:${local.port}/node/link`, { machineId, enrollToken: token, capabilities: ["claude_accounts"], runner: "logged_out" });
  try {
    const request = (op: string) => node.next((frame) => frame.t === "session_call" && (frame.call as { op: string }).op === op);
    node.send({ t: "session_reply", id: (await request("subscribe")).id, result: { ok: { kind: "done" } } });
    await executors(workspace.hub).awaitLive(machineId);
    await until(() => store(workspace.hub).machineGet(machineId)?.status === "degraded");
    workspace.hub.db.conn.run("INSERT INTO people (person_id, name, role, created_ms) VALUES ('p_aaaaaaaa', 'Ann', 'owner', 0)");
    const owner = key("admin", { human: true, person: { personId: "p_aaaaaaaa", name: "Ann" } });
    const accounts = new ClaudeAccountStore(workspace.hub.db);
    const firstReady = Promise.withResolvers<unknown>();
    link(workspace.hub).onReady((id, ready) => {
      if (ready) firstReady.resolve(accounts.setup().runsOn({ hub: true }, id));
    });
    const saving = workspace.ok(owner, "claude_hub_api_set", { sealed: [{ machineId, sealed: Buffer.alloc(60, 1).toString("base64") }] });
    const save = await request("claude_account_secret");
    node.options.runner = "logged_in";
    node.send({ t: "machine_event", seq: 1, at: new Date().toISOString(), event: { type: "runner_info", runner: "claude", supported: "*", versionOk: true, login: "logged_in" } });
    node.send({ t: "session_reply", id: save.id, result: { ok: { kind: "claude_account_saved", fingerprint: "ab12cd34" } } });
    await saving;
    expect(await firstReady.promise).toEqual({ kind: "account", account: { kind: "hub" } });
  } finally {
    node.close();
    workspace.hub.shutdown.abort();
    await stop(local);
    workspace.hub.db.close();
  }
});

test("request() resolves with the reply its id names, and fails as lost when the link drops", async () => {
  const node = await linked("worker-4", { cmdCheck: false });
  const seen: string[] = [];
  const off = links.on("thread_event", (machineId, frame) => {
    seen.push(`${machineId} ${frame.t}`);
  });
  const action = links.request("worker-4", { t: "node_action", action: "probe" });
  const asked = await node.next((f) => f.t === "node_action");
  // Another machine's answer, or a wrong tag, isn't this request's.
  node.send({ t: "cmd_result", id: asked.id, exitCode: 0 });
  node.send({ t: "node_action_result", id: asked.id, ok: true, message: "probed" });
  expect(await action).toMatchObject({ t: "node_action_result", ok: true, message: "probed", id: asked.id as string });

  node.send({ t: "thread_event", seq: 1, at: "x", threadId: "t1", event: {} });
  await until(() => seen.length === 1);
  expect(seen).toEqual(["worker-4 thread_event"]);
  off();

  const pending = links.request("worker-4", { t: "cmd_check", cwd: "/", argv: ["sleep", "9"], timeoutSec: 60 });
  await node.next((f) => f.t === "cmd_check");
  node.close();
  const error = await pending.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(NodeCommandError);
  expect((error as NodeCommandError).reason).toBe("lost");
  expect(links.linkId("worker-4")).toBeUndefined();
});

test("a link_deflate node's frame that inflates past the cap, or isn't DEFLATE, ends its link as a bad frame", async () => {
  for (const [machineId, frame, why] of [
    ["worker-bomb", await deflateBomb(65), `a compressed frame inflates past ${64 << 20} bytes`],
    ["worker-junk", new Uint8Array(16).fill(0xff), "invalid block type"],
  ] as const) {
    const node = await linked(machineId, { capabilities: ["link_deflate"] });
    node.ws.send(frame);
    expect(await node.closed).toEqual({ code: 4000, reason: why });
  }
});

test("a heartbeat keeps the status; a low disk pauses new agents; silence takes the machine offline", async () => {
  const saved = links.timings;
  links.timings = { ...saved, silenceMs: 150 };
  const node = await linked("worker-7");
  await until(() => types().includes("machine.online worker-7"));
  const disk = (free: number) => ({ cpus: 8, load1: 1, disk: { freeBytes: free, totalBytes: 1e12, minFreeBytes: 100e9 } });
  node.send({ t: "hb", at: new Date().toISOString(), load: disk(14e9), busy: { threads: 1, screens: 0, uploads: 0, hosted: 0 } });
  await until(() => links.paused("worker-7") !== undefined);
  expect(links.paused("worker-7")).toBe("Paused new agents: 14 GB free on worker-7");
  expect(links.busy("worker-7")).toEqual({ threads: 1, screens: 0, uploads: 0, hosted: 0 });
  node.send({ t: "hb", at: new Date().toISOString(), load: disk(500e9) });
  await until(() => links.paused("worker-7") === undefined);
  const guard = events(hub)
    .page(0)
    .events.filter((e) => e.type === "machine.guard")
    .map((e) => [e.summary, e.data]);
  expect(guard).toEqual([
    ["Paused new agents: 14 GB free on worker-7", { paused: true }],
    ["New agents start again on worker-7", { paused: false }],
  ]);
  const closed = await node.closed;
  expect(closed).toEqual({ code: 4008, reason: "no frame for 0 s" });
  expect(store(hub).machineGet("worker-7")?.status).toBe("offline");
  expect(types()).toContain("machine.offline worker-7");
  // The apps hold the machine from their last read: its offline event says since when, its last heartbeat (S5).
  const offline = events(hub).page(0).events.find((e) => e.type === "machine.offline" && e.machineId === "worker-7");
  expect((offline?.data as { lastSeenAt?: string } | undefined)?.lastSeenAt).toBe(store(hub).machineGet("worker-7")?.lastSeenAt);
  links.timings = saved;
});

test("a node removed from the workspace is ended at its next heartbeat", async () => {
  const node = await linked("worker-8");
  hub.auth.nodes.revokeNode("worker-8");
  node.send({ t: "hb", at: new Date().toISOString() });
  expect(await node.closed).toEqual({ code: 4001, reason: "worker-8 was removed from this hub: its node key is revoked" });
});

test("a removed machine's node, back with its key, is told it was removed; another key under that name isn't enrolled", async () => {
  const node = await linked("worker-12");
  node.close();
  await node.closed;
  hub.auth.nodes.revokeNode("worker-12");
  const back = new FakeNode(url, { machineId: "worker-12", key: node.key });
  expect(await back.closed).toEqual({ code: 4001, reason: "worker-12 was removed from this hub: its node key is revoked" });
  const other = new FakeNode(url, { machineId: "worker-12" });
  expect(await other.closed).toEqual({ code: 4001, reason: "worker-12 is not enrolled: run fleetd pair --worker worker-12 on the workspace's machine" });
  // Enrolled again with a new code, the same key links.
  const again = await linked("worker-12", { key: node.key });
  again.close();
  await again.closed;
});

test("a line that names no machine joins a computer under a free name; its own key, or a code that names it, keeps its name", async () => {
  const any = () => hub.auth.nodes.createEnrollToken(undefined, "test").token;
  const join = async (options: ConstructorParameters<typeof FakeNode>[1]) => {
    const node = new FakeNode(url, { machineId: "laptop", fingerprint: "fp-laptop", ...options });
    const { machineId } = await node.tag("welcome");
    node.close();
    await node.closed;
    return { node, machineId };
  };
  const first = await join({ enrollToken: any() });
  expect(first.machineId).toBe("laptop");
  const enrolled = hub.auth.nodes.nodePubKey("laptop");
  // Its own key joins again as laptop.
  expect((await join({ enrollToken: any(), key: first.node.key })).machineId).toBe("laptop");
  // Another key gets a name of its own, whichever computer its hello says it is.
  expect((await join({ enrollToken: any() })).machineId).toBe("laptop-2");
  expect(hub.auth.nodes.nodePubKey("laptop")).toBe(enrolled);
  // Reinstalled, the computer has a new key: a code that names laptop (machine_join with rejoin) enrolls it as laptop.
  const back = await join({ enrollToken: hub.auth.nodes.createEnrollToken("laptop", "test").token });
  expect(back.machineId).toBe("laptop");
  expect(hub.auth.nodes.nodePubKey("laptop")).toBe(back.node.key.pubKey);
});

test("a frame that doesn't decode is refused alone; a broken lead call is answered; a flood closes the link", async () => {
  const node = await linked("worker-14");
  const quiet = console.warn;
  const warned: string[] = [];
  console.warn = (line: string) => warned.push(line);
  try {
    node.send("not json");
    node.send({ t: "from_the_future", id: "f1", secret: "s3cret" });
    node.send({ t: "lead_call", id: "c9", call: { op: "factory_status" } });
    const answer = await node.next((f) => f.t === "lead_result" && f.id === "c9");
    expect(answer.error).toMatchObject({ code: "invalid", message: "the workspace could not read this call: missing field `cwd`" });
    // The link carries on: a request still gets its reply.
    const action = links.request("worker-14", { t: "node_action", action: "probe" });
    const asked = await node.next((f) => f.t === "node_action");
    node.send({ t: "node_action_result", id: asked.id, ok: true, message: "fine" });
    expect((await action).message).toBe("fine");
    expect(warned.some((w) => w.includes("tag=from_the_future") && w.includes("refused it alone"))).toBe(true);
    expect(warned.some((w) => w.includes("s3cret"))).toBe(false);
    for (let i = 0; i < 18; i++) node.send({ t: "nope" });
    expect(await node.closed).toEqual({ code: 4000, reason: "too many frames that do not decode" });
  } finally {
    console.warn = quiet;
  }
});

test("the workspace links a node that proves itself in its upgrade, a stale proof alike, and an upgrade with none", async () => {
  const machineId = "worker-proof";
  const identity = new NodeIdentity(new Uint8Array(32).fill(3));
  const { token } = hub.auth.nodes.createEnrollToken(machineId, "test");
  const welcomed: LinkContext[] = [];
  const stopNode = new AbortController();
  // The first join carries its code and no proof; the dial after it, enrolled, carries a proof the hub ignores: this
  // one's clock is years behind, so its proof is stale too.
  void runNode({
    settings: { hub: `http://127.0.0.1:${server.port}`, machineId, name: machineId, nodeVersion: "0.0.0-test" },
    identity,
    enrollToken: token,
    clock: { now: () => 0 },
    capabilities: () => [],
    heartbeat: async () => ({}),
    attach: (l) => (welcomed.push(l), () => {}),
    handle: () => {},
    log: () => {},
    signal: stopNode.signal,
  });
  await until(() => welcomed.length === 1);
  welcomed[0]!.relink("the test dials again");
  await until(() => welcomed.length === 2);
  stopNode.abort();
  // The same machine as a node from before the proof: no headers on its upgrade.
  const old = new FakeNode(url, { machineId, key: { pubKey: identity.pubKey(), sign: (n) => identity.sign(n) } });
  expect(await old.tag("welcome")).toMatchObject({ hubId: links.hubId });
  old.ws.close();
});

test("only the agents' Mac leaves by itself: a worker's leave is refused and it stays", async () => {
  const node = await linked("worker-stays");
  node.send({ t: "leave" });
  expect((await node.closed).code).toBe(4000);
  expect(hub.auth.nodes.nodePubKey("worker-stays")).toBeDefined();
});

test("a machine that holds bots doesn't leave by itself, whatever its hello says: its key and bots stay", async () => {
  const node = await linked("worker-claims-mac", { capabilities: ["agents_mac"] });
  const at = new Date().toISOString();
  store(hub).projectsUpsertMany("worker-claims-mac", [
    { machineId: "worker-claims-mac", projectId: "shop", title: "Shop", workspaceRoot: "/w/shop", lastActivityAt: at, threads: { running: 0, total: 0 } } as never,
  ]);
  node.send({ t: "leave" });
  expect((await node.closed).code).toBe(4000);
  expect(hub.auth.nodes.nodePubKey("worker-claims-mac")).toBeDefined();
  expect(store(hub).projectsList("worker-claims-mac")).toHaveLength(1);
});

test("a machine has ten minutes to give Claude's sign-in page, as it may install Claude Code first, and 90 s for the code", async () => {
  const node = await linked("signs-in");
  const timers = spyOn(globalThis, "setTimeout");
  try {
    for (const [code, ms] of [[undefined, 600_000], ["the-code", 90_000]] as const) {
      const asked = link(hub).commands.claudeLogin("signs-in", code);
      expect(timers.mock.calls.map(([, wait]) => wait)).toContain(ms);
      const frame = await node.next((f) => f.t === "node_action" && f.action === (code === undefined ? "claude_login" : "claude_login_code"));
      node.send({ t: "node_action_result", id: frame.id, ok: true, message: "" });
      await asked;
    }
  } finally {
    timers.mockRestore();
    node.ws.close();
  }
});
