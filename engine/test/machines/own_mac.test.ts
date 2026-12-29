// A Mac that runs agents lends them its own `mac` tool (the hub's machine_roles/mac.ts `macFor`), across
// two instances: an agent there uses that Mac, whatever else joined, and agents elsewhere use the agents' Mac as
// before; no machine's agents reach another's own Mac. Its screens settings say how many simulators it runs at once
// (`maxSims`, default 2), served in machine_roles and carried in each `mac_call`.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { FakeNode, type Frame } from "fleetd/fakes/node";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { CAP_OWN_MAC } from "fleetd/shared/screens_wire";
import type { Instance } from "../../src/instance.ts";
import { LEAD_CALLS } from "../../src/machines/area.ts";
import { keepTelling, MAC_ENDED, macEndedJob, toTell } from "../../src/machines/mac_ended.ts";
import * as plugs from "../../src/plugs.ts";
import { follower } from "../../src/tasks/follow.ts";
import { answerLater, HELPER_ANSWER } from "../../src/tasks/helper_answer.ts";
import { tasks, write } from "../../src/tasks/tasks.ts";
import { instance, key, mcpClient, project, type TestDb, startPair, stopNodesCluster } from "../harness.ts";
import { standIn } from "../stand_in.ts";
import { clock, fresh, NOW, type TestTeam, until, resetBeat } from "../link/fixtures.ts";

let db: TestDb;
let one: Instance;
let two: Instance;
const teams: TestTeam[] = [];
const nodes: FakeNode[] = [];

beforeAll(async () => {
  ({ db, one, two } = await startPair({ clock }));
});
beforeEach(() => resetBeat(one, two));
afterAll(() => stopNodesCluster(nodes, teams, db, one, two));

async function a(name: string) {
  const t = await fresh(db, name, [one.httpPort, two.httpPort], one);
  teams.push(t);
  /** A node of the team linked to instance `n` and online, named `shown` as people know it. */
  const online = async (machineId: string, capabilities: string[], shown = machineId, n = 0) => {
    // A node that offers to be the agents' Mac joins with a code made for that, as Add machine › A Mac for agents gives.
    const node = new FakeNode(t.at(n).link, { machineId, enrollToken: await t.code(machineId, capabilities.includes("agents_mac")), capabilities });
    nodes.push(node);
    await node.tag("welcome");
    await until(async () => (await t.machine(machineId))?.status === "online", `${machineId} online`);
    await db.admin`update machines set data = data || jsonb_build_object('name', ${shown}::text) where team_id = ${t.id} and machine_id = ${machineId}`;
    return node;
  };
  const admin = async (n: number) => mcpClient([[one, two][n]!.httpPort], name, await key(db, t.id, "k", { role: "admin", human: true }));
  return { t, online, admin };
}

const agent = (machineId: string, taskId: string): LeadCaller => ({
  projectRef: { machineId, projectId: "site" },
  by: `lead:${machineId}/site`,
  agent: { kind: "task", taskId } as never,
});

test("mac_ended keeps a turn-done agent's folder while it waits and sends only checked ends", async () => {
  const { t, online } = await a("macended");
  const mac = await online("laptop", [CAP_OWN_MAC]);
  // T5's agent is live on a computer of the service's.
  using _live = standIn(plugs, "computerSessions", (tx) => tx`(select ${t.id}::uuid as team_id, 's5' as session_id, 'live' as state)`);
  using _box = standIn(plugs, "computerBoxes", (tx) => tx`(select ${t.id}::uuid as team_id, 's5' as session_id, null::bigint as unreached_ms)`);
  const endedAt = new Date(NOW - 15 * 60_000).toISOString();
  const helper = {
    taskId: "T12", helperOf: "T8", kind: "read", state: "running", title: "Check build", prompt: "", attempt: 1,
    projectRef: { machineId: "devbox", projectId: "site" }, workstreamId: "W1", createdAt: endedAt,
  } as const;
  await one.service.db.transaction(t.id, async (tx) => {
    const states = ["done", "done", "done", "failed", "done", "cancelled", "done", "done", "done", "done", "done"];
    for (const [index, state] of states.entries()) {
      const number = index + 1;
      const threadRef = { machineId: number === 7 ? "laptop" : "hosted", threadId: `s${number}` };
      await tx`insert into tasks (n, machine_id, project_id, workstream_id, state, thread_id, ended_at, data)
        values (${number}, 'devbox', 'site', 'W1', ${state}, ${threadRef.threadId}, ${endedAt}, ${{ taskId: `T${number}`, kind: "write", state, threadRef }}::jsonb)`;
    }
    const watching = { watchingUntil: new Date(NOW + 60_000).toISOString(), watching: ["Mac build"] };
    await tx`insert into threads (machine_id, thread_id, project_id, last_progress_at, data) values
      ('hosted', 's1', 'site', '', ${watching}::jsonb), ('hosted', 's2', 'site', '', '{}'),
      ('hosted', 's4', 'site', '', ${watching}::jsonb), ('laptop', 's7', 'site', '', ${{ backgroundUntil: watching.watchingUntil }}::jsonb)`;
    await tx`insert into tasks (n, machine_id, project_id, workstream_id, state, data)
      values (12, 'devbox', 'site', 'W1', 'running', ${helper}::jsonb)`;
    await tx`update tasks set asked_ms = ${NOW} where n = 9`;
    await tx`insert into ci_waits (task_id, url, created_ms) values ('T3', 'https://github.com/acme/site/pull/3', ${NOW})`;
    await keepTelling(tx);
  });
  const [loop] = await db.admin<{ job_id: string }[]>`select job_id from task_loops where team_id = ${t.id} and kind = ${MAC_ENDED}`;
  const run = macEndedJob.outside({ team: t.id, clock, service: two.service }, { jobId: loop!.job_id, kind: MAC_ENDED, data: {}, attempts: 1 });
  const frame = await mac.next((frame) => frame.t === "node_action" && frame.action === "mac_ended");
  expect(frame.tasks).toEqual(["T2", "T6", "T10", "T11"]);
  expect(frame.waitsChecked).toBe(true);
  // The helper finishes while the Mac checks its folders. Its answer hasn't woken the writer yet.
  await one.service.db.transaction(t.id, async (tx) => {
    const finished = { ...helper, state: "done", endedAt: new Date(NOW).toISOString() } as const;
    await write(tx, finished);
    await answerLater(tx, finished, true);
  });
  await db.admin`update tasks set state = 'running', data = data || '{"state":"running"}'::jsonb where team_id = ${t.id} and n = 10`;
  mac.send({ t: "node_action_result", id: frame.id, ok: true, message: "ready", readyTasks: ["T8", "T10", "T2", "T11", "T2"] });
  const confirm = await mac.next((reply) => reply.t === "node_action" && reply.action === "mac_ended" && reply.id !== frame.id);
  expect(confirm).toMatchObject({ tasks: ["T2"], waitsChecked: true, confirmed: true });
  const held = () => db.admin`select 1 from mac_removals where team_id = ${t.id} and task_id = 'T2' and machine_id = 'laptop'`;
  expect(await held()).toHaveLength(1);
  await db.admin`update tasks set asked_ms = ${NOW} where team_id = ${t.id} and n = 11`;
  mac.send({ t: "node_action_result", id: confirm.id, ok: true, message: "done" });
  await run;
  expect(await held()).toHaveLength(0);
  expect(mac.frames.filter((reply) => reply.action === "mac_ended")).toHaveLength(2);
  const later = await one.service.db.transaction(t.id, async (tx) => {
    await tx`delete from jobs where kind = ${HELPER_ANSWER}`;
    await tx`update tasks set asked_ms = null where n = 9`;
    const expired = await toTell(tx, endedAt.slice(0, 10), NOW + 61_000);
    expect(expired.tasks).toEqual(["T2", "T6", "T7", "T8", "T9", "T12"]);
    await tx`update threads set data = data - 'watchingUntil' - 'watching' where thread_id in ('s1', 's4')`;
    return toTell(tx, endedAt.slice(0, 10), NOW + 61_000);
  });
  expect(later.tasks).toEqual(["T1", "T2", "T4", "T6", "T7", "T8", "T9", "T12"]);
});

test("the Mac can report a task that ended 15 days ago, but only this workspace's ended tasks are confirmed", async () => {
  const { t, online } = await a("macolder");
  const { t: other } = await a("macother");
  const mac = await online("laptop", [CAP_OWN_MAC]);
  const old = new Date(NOW - 15 * 86_400_000).toISOString();
  for (const [team, n, state, endedAt] of [
    [t.id, 1, "done", new Date(NOW - 60_000).toISOString()],
    [t.id, 2, "done", old],
    [t.id, 3, "running", null],
    [t.id, 4, "done", old],
    [other.id, 5, "done", old],
    [t.id, 6, "done", old],
    [t.id, 7, "done", old],
  ] as const) {
    await db.admin`insert into tasks (team_id, n, machine_id, project_id, workstream_id, state, ended_at, data)
      values (${team}, ${n}, 'devbox', 'site', 'W1', ${state}, ${endedAt}, ${{ taskId: `T${n}`, kind: "write", state }}::jsonb)`;
  }
  await one.service.db.transaction(t.id, async (tx) => {
    await tx`insert into ci_waits (task_id, url, created_ms) values ('T4', 'https://github.com/acme/site/pull/4', ${NOW})`;
    await tx`update tasks set pending_message = 'Continue', wake_due_ms = ${NOW + 15_000} where n = 6`;
    await tx`update tasks set monitor_wakes = '[{"runId":"r7","text":"Build finished"}]' where n = 7`;
    await keepTelling(tx);
  });
  const [loop] = await db.admin<{ job_id: string }[]>`select job_id from task_loops where team_id = ${t.id} and kind = ${MAC_ENDED}`;
  const run = macEndedJob.outside({ team: t.id, clock, service: one.service }, { jobId: loop!.job_id, kind: MAC_ENDED, data: {}, attempts: 1 });
  const offer = await mac.next((frame) => frame.action === "mac_ended");
  expect(offer).toMatchObject({ tasks: ["T1"], leftBehind: true });
  mac.send({ t: "node_action_result", id: offer.id, ok: true, message: "ready", readyTasks: ["T3", "T4", "T5", "T6", "T7", "T99", "T02", "T2", "T1"] });
  let previous = offer.id;
  for (const task of ["T2", "T1"]) {
    const confirm = await mac.next((frame) => frame.confirmed === true && frame.id !== previous);
    previous = confirm.id;
    mac.send({ t: "node_action_result", id: confirm.id, ok: true, message: "done" });
    expect(confirm.tasks).toEqual([task]);
  }
  await run;
});

test("a lost Mac confirmation blocks continuation past lease expiry until a reconnect drains pending removals", async () => {
  const { t, online } = await a("maclost");
  const mac = await online("laptop", [CAP_OWN_MAC]);
  const order = await project(db, t.id, "devbox", "site");
  const writer = { ...order, taskId: "T1", state: "done", title: "Build", kind: "write", attempt: 1, threadRef: { machineId: "devbox", threadId: "s1" } };
  await one.service.db.transaction(t.id, async (tx) => {
    await tx`insert into tasks (n, machine_id, project_id, workstream_id, state, thread_id, ended_at, data)
      values (1, 'devbox', 'site', ${order.workstreamId}, 'done', 's1', ${new Date(NOW - 15 * 86_400_000).toISOString()}, ${writer}::jsonb)`;
    await keepTelling(tx);
  });
  const [loop] = await db.admin<{ job_id: string }[]>`select job_id from task_loops where team_id = ${t.id} and kind = ${MAC_ENDED}`;
  const run = macEndedJob.outside({ team: t.id, clock, service: one.service }, { jobId: loop!.job_id, kind: MAC_ENDED, data: {}, attempts: 1 });
  const offer = await mac.next((frame) => frame.action === "mac_ended");
  expect(offer).toMatchObject({ tasks: [], leftBehind: true });
  mac.send({ t: "node_action_result", id: offer.id, ok: true, message: "ready", readyTasks: ["T1"] });
  await mac.next((frame) => frame.action === "mac_ended" && frame.confirmed === true);
  mac.close();
  await run;
  await db.admin`update tasks set state = 'queued', data = data || '{"state":"queued"}'::jsonb, pending_message = 'Continue' where team_id = ${t.id} and n = 1`;
  const queue = tasks(two.service.db, clock, {
    connected: async () => true,
    launch: async () => { throw new Error("expected a continuation"); },
    resume: { run: () => "continued", send: async () => {} },
  }, { follower: follower(clock) });
  expect((await queue.start(t.id, "T1"))?.state).toBe("queued");
  clock.at += 61_000;
  await db.admin`update leases set expires_at = expires_at - interval '61 seconds' where team_id = ${t.id} and name like 'stop:T1:%'`;
  expect(await queue.start(t.id, "T1")).toMatchObject({ state: "queued", queuedReason: "waiting for Mac folder cleanup" });
  const back = new FakeNode(t.at(1).link, { machineId: "laptop", key: mac.key, capabilities: [CAP_OWN_MAC] });
  nodes.push(back);
  const barrier = await back.next((frame) => frame.action === "mac_ended");
  expect(barrier).toMatchObject({ tasks: [], waitsChecked: true });
  expect(barrier.leftBehind).toBeUndefined();
  expect(barrier.confirmed).toBeUndefined();
  expect((await queue.start(t.id, "T1"))?.state).toBe("queued");
  back.send({ t: "node_action_result", id: barrier.id, ok: true, message: "drained", readyTasks: [] });
  await until(async () => (await db.admin`select 1 from mac_removals where team_id = ${t.id}`).length === 0, "removal released");
  expect((await queue.start(t.id, "T1"))?.state).toBe("running");
});

test("a bot pinned to a linked machine cannot send a command to the shared Mac", async () => {
  const { t, online } = await a("pinnedmac");
  await online("mac", ["agents_mac", "mac_tool"], "Mac mini");
  const caller = agent("devbox", "T1");
  await db.admin`insert into project_settings (team_id, machine_id, project_id, own_machines_only) values (${t.id}, 'devbox', 'site', true)`;
  await expect(LEAD_CALLS.mac_where(one.service, t.id, caller, {})).rejects.toThrow(/only run agents.*devbox/);
  await expect(LEAD_CALLS.mac_send(two.service, t.id, caller, { machineId: "mac", threadId: "t1", sealed: "step" })).rejects.toThrow(/only run agents.*devbox/);
});

test("an agent on a Mac that runs agents uses that Mac; agents elsewhere use the agents' Mac, as before", async () => {
  const { t, online, admin } = await a("ownmac");
  const mac = await online("mac", ["agents_mac", "mac_tool"], "Mac mini");
  const onLaptop = agent("laptop", "T5");
  const onDevbox = agent("devbox", "T4");
  // A Mac whose node doesn't lend its tool (an older one) sends its agents to the agents' Mac.
  const laptop = await online("laptop", ["browser"], "Ada's MacBook", 1);
  expect(await LEAD_CALLS.mac_where(two.service, t.id, onLaptop, {})).toMatchObject({ machineId: "mac", name: "Mac mini" });
  // Lending it: its own agents get it, even with the agents' Mac online; everyone else's go on to the agents' Mac.
  await db.admin`update machine_links set capabilities = ${["browser", CAP_OWN_MAC]}::jsonb where team_id = ${t.id} and machine_id = 'laptop'`;
  expect(await LEAD_CALLS.mac_where(one.service, t.id, onLaptop, {})).toEqual({ machineId: "laptop", boxPubKey: expect.any(String), name: "Ada's MacBook", here: true });
  expect(await LEAD_CALLS.mac_where(one.service, t.id, onDevbox, {})).toEqual({ machineId: "mac", boxPubKey: expect.any(String), name: "Mac mini" });
  // The admin's switch for the agents' Mac leaves a Mac's own agents alone.
  await (await admin(0)).call("machine_roles_set", { machineId: "mac", macTool: false });
  expect(await LEAD_CALLS.mac_where(two.service, t.id, onLaptop, {})).toMatchObject({ machineId: "laptop", here: true });
  expect(await LEAD_CALLS.mac_where(two.service, t.id, onDevbox, {}).catch((e: Error) => e.message)).toStartWith("No agents' Mac is online");
  await (await admin(0)).call("machine_roles_set", { machineId: "mac", macTool: true });

  // A step goes back to the agent's own machine, through the instance that doesn't hold its link, with a screen there
  // for a simulator start; never to another's Mac.
  const sending = LEAD_CALLS.mac_send(one.service, t.id, onLaptop, { machineId: "laptop", threadId: "t1", sealed: "step", sim: true });
  const call = await laptop.next((f: Frame) => f.t === "mac_call");
  expect(call).toMatchObject({ caller: { machineId: "laptop", projectId: "site", taskId: "T5", threadId: "t1" }, sealed: "step", sims: null });
  const screen = call.screen as { hostKey: string; sessionId: string };
  laptop.send({ t: "mac_result", id: call.id, sealed: "answer" });
  expect(await sending).toEqual({ sealed: "answer" });
  expect(await db.admin`select runner_id, origin_machine, task_id, sim from session_places where team_id = ${t.id} and place_id = ${screen.hostKey}`).toEqual([
    { runner_id: "laptop", origin_machine: "laptop", task_id: "T5", sim: "1" },
  ]);
  expect(await LEAD_CALLS.mac_send(two.service, t.id, onLaptop, { machineId: "mac", threadId: "t1", sealed: "x" }).catch((e: Error) => e.message)).toBe(
    "mac is not the Mac your mac commands use any more; laptop is.",
  );
  expect(await LEAD_CALLS.mac_send(two.service, t.id, onDevbox, { machineId: "laptop", threadId: "t1", sealed: "x" }).catch((e: Error) => e.message)).toBe(
    "laptop is not the Mac your mac commands use any more; mac is.",
  );
  await Bun.sleep(50);
  expect(laptop.frames.filter((f) => f.t === "mac_call")).toHaveLength(1);
  expect(mac.frames.filter((f) => f.t === "mac_call")).toHaveLength(0);
  // Offline, it's no Mac for anyone: the agents' Mac answers its agents as it answers others.
  await db.admin`update machines set data = jsonb_set(data, '{status}', '"offline"') where team_id = ${t.id} and machine_id = 'laptop'`;
  expect(await LEAD_CALLS.mac_where(two.service, t.id, onLaptop, {})).toMatchObject({ machineId: "mac" });
});

test("a node that offers to be the agents' Mac is it by a code made for that or an admin's word, never by its hello, and the one in use stays it", async () => {
  const { t, admin } = await a("offers");
  const app = await admin(0);
  const onDevbox = agent("devbox", "T1");
  const caps = ["agents_mac", "mac_tool"];
  const join = async (machineId: string, with_: { enrollToken: string } | { key: FakeNode["key"] }, capabilities = caps) => {
    const node = new FakeNode(t.at(0).link, { machineId, capabilities, ...with_ });
    nodes.push(node);
    await node.tag("welcome");
    await until(async () => (await t.machine(machineId))?.status === "online", `${machineId} online`);
    return node;
  };
  const where = () => LEAD_CALLS.mac_where(one.service, t.id, onDevbox, {}).catch((e: Error & { fix?: string }) => ({ message: e.message, fix: e.fix }));
  const set = (client: typeof app, machineId: string) => client.call<{ next?: string; refused?: { code: string; message: string; fix?: string } }>("machine_roles_set", { machineId, macTool: true });
  const SAYS = `mini offers to be the agents' Mac and isn't yet: an owner or admin makes it that with machine_roles_set {"machineId": "mini", "macTool": true}.`;

  // An ordinary code: what its hello lists makes it no agents' Mac, joining or linking again, and no bot's mac call
  // goes there. It runs no agents either, and a person and a bot are told the one step that makes it the Mac.
  let mini = await join("mini", { enrollToken: await t.code("mini") });
  mini.close();
  mini = await join("mini", { key: mini.key });
  expect(await t.machine("mini")).not.toHaveProperty("agentsMac");
  expect(await db.admin`select agents::int as agents from machine_roles where team_id = ${t.id} and machine_id = 'mini'`).toEqual([{ agents: 0 }]);
  // Its node hosts no session and would refuse a subscription: it is asked for none, and its link is live as it is up.
  await until(async () => (await db.admin`select 1 from machine_links where team_id = ${t.id} and machine_id = 'mini' and live_link = link_id`).length > 0, "mini's link live");
  expect(mini.frames.some((f) => f.t === "session_call" && (f.call as { op?: string }).op === "subscribe")).toBe(false);
  expect(await where()).toEqual({ message: expect.stringMatching(/^No agents' Mac is online/), fix: `do without the Mac and say so in your result. ${SAYS}` });
  expect((await app.call<{ next?: string }>("machine_roles")).next).toBe(SAYS);
  expect((await app.call<{ refused?: { code: string } }>("machine_roles_set", { machineId: "mini", roles: ["agents", "sessions"] })).refused?.code).toBe("invalid");

  // The word is an owner's or an admin's of every machine: an admin of this machine alone is refused.
  const local = await mcpClient([one.httpPort], "offers", await key(db, t.id, "local", { role: "admin", machines: ["mini"], human: true }));
  expect((await set(local, "mini")).refused).toMatchObject({ code: "forbidden", message: "Making mini the agents' Mac is for the workspace's owners and admins." });
  expect(await t.machine("mini")).not.toHaveProperty("agentsMac");
  expect((await set(app, "mini")).next).toBe("mini is the agents' Mac now: agents' mac commands run there.");
  expect(await where()).toMatchObject({ machineId: "mini" });

  // A second one never takes over, not with a code made for the agents' Mac, nor by an admin's word.
  const made = await app.call<{ code: string; next: string }>("machine_join", { machineId: "a-studio", mac: true });
  expect(made.next).toEndWith("remove the old one, then machine_roles_set with macTool: true makes this one it.");
  await join("a-studio", { enrollToken: made.code });
  expect(await t.machine("a-studio")).not.toHaveProperty("agentsMac");
  expect((await set(app, "a-studio")).refused).toMatchObject({ code: "invalid", message: "This workspace has an agents' Mac already, so a-studio doesn't become one." });
  expect(await where()).toMatchObject({ machineId: "mini" });

  // The Mac in use stays it when it joins again, whatever code it joins with.
  mini.close();
  await join("mini", { enrollToken: await t.code("mini") });
  expect(await t.machine("mini")).toMatchObject({ agentsMac: true });
  expect(await where()).toMatchObject({ machineId: "mini" });
});

test("a Mac joined with machine_join's code for the agents' Mac is it at once", async () => {
  const { t, admin } = await a("joinsmac");
  const made = await (await admin(1)).call<{ code: string; next: string }>("machine_join", { machineId: "mac", mac: true });
  expect(made.next).toEndWith("and needs no claude.");
  const mac = new FakeNode(t.at(1).link, { machineId: "mac", enrollToken: made.code, capabilities: ["agents_mac", "mac_tool"] });
  nodes.push(mac);
  await mac.tag("welcome");
  await until(async () => (await t.machine("mac"))?.status === "online", "mac online");
  expect(await t.machine("mac")).toMatchObject({ agentsMac: true });
  expect(await LEAD_CALLS.mac_where(one.service, t.id, agent("devbox", "T1"), {})).toMatchObject({ machineId: "mac" });
});
