// /node/link as a node meets it, with fleetd's fake node: joining with a code, the handshake and
// its refusals, what a linked machine's frames write, and a team's machines kept from another team. Two instances
// on one database; what crosses between them is in ./instances.test.ts.
import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { PROTOCOL_VERSION } from "fleetd/contracts";
import { FakeNode } from "fleetd/fakes/node";
import type { Instance } from "../../src/instance.ts";
import { eligibleOwnMachines } from "../../src/leads/place.ts";
import { links, machineLink } from "../../src/link/area.ts";
import { loginFile } from "../../src/link/rows.ts";
import { cantRunAgents } from "../../src/machines/own_runners.ts";
import { connectedCompanies } from "../../src/projects/picks.ts";
import { send } from "../../src/tasks/queue/index.ts";
import { putHubApi, putOpenaiKey } from "../../src/vault/claude_accounts.ts";
import { putSubscription } from "../../src/vault/model_accounts.ts";
import { BASE_DOMAIN, database, instance, type TestDb, stopTeamsCluster, startPair, whole } from "../harness.ts";
import { clock, fresh, NOW, runnerReply, type TestTeam, until } from "./fixtures.ts";

let db: TestDb;
let one: Instance;
let two: Instance;
const teams: TestTeam[] = [];
const HB = { t: "hb", at: "2031-05-06T07:08:09.000Z" };

beforeAll(async () => {
  ({ db, one, two } = await startPair({ clock }));
});
beforeEach(async () => {
  clock.at = NOW;
  // No timers in a test's instance: each stays alive to the other by the test's own beat.
  await Promise.all([one.beat(), two.beat()]);
});
afterAll(() => stopTeamsCluster(teams, db, one, two));

async function a(name: string): Promise<TestTeam> {
  const t = await fresh(db, name, [one.httpPort, two.httpPort], one);
  teams.push(t);
  return t;
}

/** A node of the team linked to the first instance and online, enrolled with a code of its own. */
async function online(t: TestTeam, machineId = "devbox", options: ConstructorParameters<typeof FakeNode>[1] = {}): Promise<FakeNode> {
  const node = new FakeNode(t.at(0).link, { machineId, enrollToken: await t.code(machineId), ...options });
  await node.tag("welcome");
  await until(async () => (await t.machine(machineId))?.status === "online", `${machineId} online`);
  return node;
}

test("a machine joins with its code: welcomed, Starting… until its runner answers, then online; the code works once", async () => {
  const t = await a("join");
  const token = await t.code("devbox");
  const node = new FakeNode(t.at(0).link, { enrollToken: token, runner: false });
  expect(await node.tag("welcome")).toMatchObject({ hubId: `fleetd-join.${BASE_DOMAIN}`, machineId: "devbox", protocol: PROTOCOL_VERSION, capabilities: ["session_route", "link_deflate", "lead_call_once", "link_bulk", "browser_gone", "own_machines_only", "task_placement"], binary: false });
  expect(await t.machine("devbox")).toEqual({
    machineId: "devbox",
    name: "devbox",
    tags: [],
    status: "degraded",
    lastSeenAt: "2031-05-06T07:08:09.000Z",
    nodeVersion: "0.0.0-test",
    degradedReason: "Starting…",
    degradedCause: "starting",
    boxPubKey: "Ym94",
  });
  expect(await t.events()).toEqual([]);
  expect(await t.holder("devbox")).toBe("one");
  expect(await whole(one.service.db, t.id, (tx) => machineLink(tx, "devbox"))).toMatchObject({ linked: true, ready: false, capabilities: [], nodeVersion: "0.0.0-test" });

  node.send(runnerReply(await node.next((f) => f.t === "session_call" && (f.call as { op: string }).op === "runner_info")));
  await until(async () => (await t.machine("devbox"))?.status === "online");
  expect((await t.machine("devbox"))?.degradedReason).toBeUndefined();
  expect((await t.machine("devbox"))?.degradedCause).toBeUndefined();
  expect(await t.events()).toEqual(["machine.claude_login: Claude is logged in on devbox", "machine.online: devbox is online"]);
  expect(await whole(two.service.db, t.id, (tx) => machineLink(tx, "devbox"))).toMatchObject({ linked: true, ready: true });

  // Another computer with the same line: the code is spent, and the machine stays the first one's.
  const second = new FakeNode(t.at(1).link, { enrollToken: token });
  expect(await second.closed).toEqual({ code: 4001, reason: "this code was already used. Fix: on the workspace's machine, run fleetd pair --worker devbox for a new code" });
  expect(await t.holder("devbox")).toBe("one");
  node.close();
  await until(async () => (await t.link("devbox"))?.connection_id === null);
  expect((await db.admin`select 1 from connections where team_id = ${t.id}`).length).toBe(0);
});

test("an OpenAI-only machine takes leads and agents without a Claude login, until the workspace connects Claude", async () => {
  const team = await a("openai-only");
  const key = { sealedOn: [{ machineId: "devbox", fingerprint: "ab12cd34" }], updatedAt: HB.at };
  await whole(two.service.db, team.id, (tx) => putOpenaiKey(tx, key));
  const node = new FakeNode(team.at(0).link, { enrollToken: await team.code("devbox"), runner: "logged_out" });
  const eligible = async () => {
    expect(await team.machine("devbox")).toMatchObject({ status: "online" });
    await whole(two.service.db, team.id, async (tx) => {
      expect((await machineLink(tx, "devbox"))?.ready).toBe(true);
      expect((await cantRunAgents(tx)).has("devbox")).toBe(false);
      expect(await eligibleOwnMachines(tx)).toEqual(["devbox"]);
      expect(await connectedCompanies(tx)).toEqual(["openai"]);
    });
  };
  await node.tag("welcome");
  await until(async () => (await team.link("devbox"))?.runner);
  await eligible();

  const file = "~/.fleetd/claude.env";
  node.send({ t: "machine_event", seq: 1, at: HB.at, event: { type: "runner_info", problem: "claude is not installed", loginFile: file } });
  await until(async () => (await whole(two.service.db, team.id, (tx) => loginFile(tx, "devbox"))) === file);
  await eligible();

  await whole(two.service.db, team.id, (tx) => putHubApi(tx, key));
  for (let beat = 0; beat < 4; beat++) node.send(HB);
  await until(async () => (await team.machine("devbox"))?.status === "degraded");
  expect(await team.machine("devbox")).toMatchObject({ degradedReason: "claude is logged out", degradedCause: "claude_login" });
  expect(await whole(two.service.db, team.id, (tx) => eligibleOwnMachines(tx))).toEqual([]);
  expect((await whole(two.service.db, team.id, cantRunAgents)).get("devbox")).toBe("claude is logged out");
  node.close();
});

test("a machine without Claude Code takes its first agent when its node installs it on first use", async () => {
  const team = await a("installs-on-use");
  await whole(two.service.db, team.id, (tx) => putHubApi(tx, { sealedOn: [{ machineId: "devbox", fingerprint: "ab12cd34" }], updatedAt: HB.at }));
  const node = new FakeNode(team.at(0).link, { enrollToken: await team.code("devbox"), runner: false });
  const missing = { problem: "claude is not installed" };
  const call = await node.next((frame) => frame.t === "session_call" && (frame.call as { op: string }).op === "runner_info");
  node.send({ t: "session_reply", id: call.id, result: { ok: { kind: "runner_info", runner: "claude", supported: "*", versionOk: false, ...missing } } });
  await until(async () => (await team.machine("devbox"))?.degradedReason === missing.problem);
  expect(await whole(two.service.db, team.id, (tx) => eligibleOwnMachines(tx))).toEqual([]);

  // The workspace's key reached the node, so it can: nothing would ever ask it to while the machine counts as unusable.
  node.send({ t: "machine_event", seq: 1, at: HB.at, event: { type: "runner_info", ...missing, installsOnUse: true } });
  await until(async () => (await team.machine("devbox"))?.status === "online");
  expect(await whole(two.service.db, team.id, (tx) => eligibleOwnMachines(tx))).toEqual(["devbox"]);
  expect((await whole(two.service.db, team.id, cantRunAgents)).has("devbox")).toBe(false);
  node.close();
});

test("a machine's own Claude login is kept with it, and an event says each change while it stays online", async () => {
  const team = await a("own-login");
  // Another company alone: nothing there needs a Claude login, so a machine without one is online.
  await whole(two.service.db, team.id, (tx) => putOpenaiKey(tx, { sealedOn: [{ machineId: "devbox", fingerprint: "ab12cd34" }], updatedAt: HB.at }));
  const node = await online(team, "devbox", { runner: "logged_out" });
  const login = async () => (await team.machine("devbox"))?.claudeLogin;
  const said = async () => (await team.events()).filter((e) => e.startsWith("machine.claude_login"));
  expect(await login()).toBe("logged_out");
  let seq = 0;
  // An answer without a login, twice: it couldn't tell, said once.
  for (const says of ["logged_in", "logged_out", undefined, undefined, "logged_out"] as const) {
    node.send({ t: "machine_event", seq: ++seq, at: HB.at, event: { type: "runner_info", ...(says ? { login: says } : { problem: "claude is not installed" }) } });
    await until(async () => (await login()) === (says ?? "unknown"));
    expect((await team.machine("devbox"))?.status).toBe("online");
  }
  const told = ["Claude is logged out on devbox", "Claude is logged in on devbox", "Claude is logged out on devbox", "fleetd couldn't tell whether Claude is logged in on devbox", "Claude is logged out on devbox"].map((e) => `machine.claude_login: ${e}`);
  expect(await said()).toEqual(told);
  // Linked again: kept before its runner answers, and nothing to say once it answers the same.
  const back = new FakeNode(team.at(1).link, { machineId: "devbox", key: node.key, runner: false });
  await back.tag("welcome");
  expect(await login()).toBe("logged_out");
  back.send(runnerReply(await back.next((f) => f.t === "session_call" && (f.call as { op: string }).op === "runner_info"), "logged_out"));
  await until(async () => (await team.link("devbox"))?.runner);
  expect(await login()).toBe("logged_out");
  expect(await said()).toEqual(told);
  back.close();
  node.close();

  // The first answer of a machine, one that couldn't tell: a change from none.
  const first = new FakeNode(team.at(0).link, { machineId: "laptop", enrollToken: await team.code("laptop"), runner: false });
  await first.tag("welcome");
  expect((await team.machine("laptop"))?.claudeLogin).toBeUndefined();
  first.send({ t: "machine_event", seq: 1, at: HB.at, event: { type: "runner_info", problem: "claude is not installed" } });
  await until(async () => (await team.machine("laptop"))?.claudeLogin === "unknown");
  expect((await said()).at(-1)).toBe("machine.claude_login: fleetd couldn't tell whether Claude is logged in on laptop");
  first.close();
});

test("a slow runner check leaves devbox eligible for starts and accepts a steer from the other instance", async () => {
  const team = await a("slow-check");
  const node = await online(team);
  const timings = links(one.service).timings;
  const normal = timings.runnerMs;
  const checks = () => node.frames.filter((frame) => frame.t === "session_call" && (frame.call as { op: string }).op === "runner_info");
  const warnings = spyOn(console, "warn");
  try {
    node.options.runner = false;
    timings.runnerMs = 50;
    for (let beat = 0; beat < 4; beat++) node.send(HB);
    await until(async () => checks().length === 3 || (await team.machine("devbox"))?.status === "degraded", "the missed runner check");
    await whole(two.service.db, team.id, async (tx) => {
      const target = { machineId: "devbox", threadId: "agent" };
      expect(await send({ tx, clock }, target, "carry on", "message", undefined, { steer: "steer" })).toMatchObject({ queued: false });
      expect((await cantRunAgents(tx)).has("devbox")).toBe(false);
      expect(await eligibleOwnMachines(tx)).toEqual(["devbox"]);
    });
    await until(() => warnings.mock.calls.some(([line]) => String(line).includes("runner check on devbox failed")), "the unanswered retry");
    expect(checks()).toHaveLength(3);
    expect(await whole(two.service.db, team.id, (tx) => machineLink(tx, "devbox"))).toMatchObject({ linked: true, ready: true });
    expect(await team.events()).toEqual(["machine.claude_login: Claude is logged in on devbox", "machine.online: devbox is online"]);
  } finally {
    warnings.mockRestore();
    timings.runnerMs = normal;
    node.close();
  }
});

test("Claude is the default until a different provider is connected, but an explicit runner refusal always blocks work", async () => {
  const team = await a("default-claude");
  const node = new FakeNode(team.at(0).link, { enrollToken: await team.code("devbox"), runner: false });
  const check = (previous?: unknown) => node.next((frame) => frame.t === "session_call" && (frame.call as { op: string }).op === "runner_info" && frame.id !== previous);
  await node.tag("welcome");
  const first = await check();
  node.send(runnerReply(first, "logged_out"));
  await until(async () => (await team.machine("devbox"))?.degradedCause === "claude_login");
  await whole(two.service.db, team.id, (tx) => putSubscription(tx, "google", "p_adaaaaaa" as never, { connectedAt: HB.at, sealedOn: [] }));
  node.send({ t: "machine_event", seq: 1, at: HB.at, event: { type: "runner_info", login: "logged_out" } });
  await until(async () => (await team.machine("devbox"))?.status === "online");
  expect((await team.machine("devbox"))?.degradedCause).toBeUndefined();
  for (let beat = 0; beat < 4; beat++) node.send(HB);
  node.send({ t: "session_reply", id: (await check(first.id)).id, result: { err: { message: "unavailable" } } });
  await until(async () => (await team.machine("devbox"))?.status === "degraded");
  expect((await team.machine("devbox"))?.degradedReason).toContain("unavailable");
  node.close();
});

test("a nameless code never takes over an enrolled machine on its fingerprint alone; a code that names it does", async () => {
  const t = await a("reinstalled");
  const first = new FakeNode(t.at(0).link, { machineId: "laptop", enrollToken: await t.code(), fingerprint: "fp-laptop" });
  expect(await first.tag("welcome")).toMatchObject({ machineId: "laptop" });
  first.close();
  const [enrolled] = await db.admin<{ pub_key: string }[]>`select pub_key from node_keys where team_id = ${t.id} and machine_id = 'laptop'`;

  // A new key that says it is the same computer: the fingerprint is the node's own word, so it gets an id of its own.
  const claimed = new FakeNode(t.at(1).link, { machineId: "laptop", enrollToken: await t.code(), fingerprint: "fp-laptop" });
  expect(await claimed.tag("welcome")).toMatchObject({ machineId: "laptop-2" });
  expect(await db.admin`select pub_key from node_keys where team_id = ${t.id} and machine_id = 'laptop'`).toEqual([enrolled]);
  claimed.close();

  // The computer reinstalled for real comes back with a code that names it (machine_join rejoin: true).
  const rejoined = new FakeNode(t.at(0).link, { machineId: "laptop", enrollToken: await t.code("laptop"), fingerprint: "fp-laptop" });
  expect(await rejoined.tag("welcome")).toMatchObject({ machineId: "laptop" });
  expect(await db.admin`select pub_key from node_keys where team_id = ${t.id} and machine_id = 'laptop'`).not.toEqual([enrolled]);
  rejoined.close();
});

test("a team's machines are its own: the same machine id in two teams, and neither's code, key or commands reach the other", async () => {
  const acme = await a("acme");
  const globex = await a("globex");
  const ours = await online(acme, "devbox");
  const theirs = await online(globex, "devbox");
  // Two machines, both linked: neither replaced the other.
  expect([await acme.holder("devbox"), await globex.holder("devbox")]).toEqual(["one", "one"]);
  const keys = await db.admin<{ team_id: string; pub_key: string }[]>`select team_id, pub_key from node_keys where machine_id = 'devbox' and team_id in (${acme.id}, ${globex.id})`;
  expect(new Map(keys.map((row) => [row.team_id, row.pub_key]))).toEqual(new Map([[acme.id, ours.key.pubKey], [globex.id, theirs.key.pubKey]]));

  // Acme's key and acme's code are nothing at globex's address.
  expect(await new FakeNode(globex.at(1).link, { key: ours.key }).closed).toEqual({ code: 4001, reason: "key does not match the key enrolled for devbox" });
  expect((await new FakeNode(globex.at(0).link, { machineId: "m2", enrollToken: await acme.code("m2") }).closed).reason).toBe(
    "this code is unknown: a newer one replaced it or it was taken back. Fix: fleetd pair --worker m2 on the workspace's machine",
  );
  expect((await db.admin`select 1 from node_keys where team_id = ${globex.id} and machine_id = 'm2'`).length).toBe(0);

  // A command for a team's devbox reaches that team's node only, from either instance.
  const asked = links(two.service).request(globex.id, "devbox", { t: "node_action", id: "", action: "probe" });
  const call = await theirs.next((f) => f.t === "node_action");
  theirs.send({ t: "node_action_result", id: call.id, ok: true });
  expect(await asked).toMatchObject({ t: "node_action_result", ok: true });
  expect(ours.frames.filter((f) => f.t === "node_action")).toEqual([]);
  // And a team with no such machine has nothing to reach.
  const empty = await a("empty");
  await expect(links(one.service).request(empty.id, "devbox", { t: "node_action", id: "", action: "probe" })).rejects.toMatchObject({ reason: "offline", message: "devbox's node is not linked to the workspace" });
  expect(await whole(one.service.db, empty.id, (tx) => machineLink(tx, "devbox"))).toBeUndefined();
  ours.close();
  theirs.close();
});
