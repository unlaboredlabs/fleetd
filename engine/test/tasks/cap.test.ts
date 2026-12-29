// `cap_set` through /mcp with two instances: a cap set on one is the board the other starts by; lowered under what
// runs, it stops nothing and new tasks wait; raised, the queue's next start once, after the write, from either
// instance's job; two calls at once end with one cap and their lines in order; another team's board is untouched.
// The machines are a stand-in (no node link, no `claude`), as in ./tasks.test.ts.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { CapSetOutput } from "fleetd/contracts";
import type { Caller } from "../../src/area.ts";
import type { Instance } from "../../src/instance.ts";
import { machineRolesSet } from "../../src/machines/roles.ts";
import { retriesSettled } from "../../src/tasks/retry.ts";
import { type Launched, type Machines, RETRY, retryDue } from "../../src/tasks/tasks.ts";
import { starts } from "../../src/tasks/launch.ts";
import { database, instance, jobsUntil, key, mcpClient, project, type TestDb, team, stopCluster } from "../harness.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => NOW };

let db: TestDb;
let one: Instance;
let two: Instance;

const launched: string[] = [];
const machines: Machines = {
  connected: async (_tx, machineId) => machineId === "m1",
  launch: async (teamId, task): Promise<Launched> => {
    launched.push(`${teamId} ${task.taskId}`);
    return { threadId: `thread-${task.taskId}` };
  },
};

beforeAll(async () => {
  db = await database();
  one = await instance(db, "one", { clock, machines });
  two = await instance(db, "two", { clock, machines });
});
afterAll(() => stopCluster(db, one, two));

type Refused = { refused: { code: string; message: string; fix: string } };

/** A team of its own with project p1 on m1, a fleet cap of 10, and an admin's client on `ports`. */
async function fresh(name: string, ports = [one.httpPort]) {
  const id = await team(db, name);
  const order = await project(db, id, "m1", "p1");
  await db.admin`insert into slot_settings (team_id, key, value) values (${id}, 'cap', 10)`;
  const admin = await mcpClient(ports, name, await key(db, id, "admin", { role: "admin" }));
  const p1 = order.projectRef;
  return {
    id,
    ...order,
    admin,
    set: (maxAgents: number, via = admin) => via.call<CapSetOutput>("cap_set", { project: { projectRef: p1, maxAgents } }),
    add: (title: string, on: Instance = one) => starts(on.service).create(id, { ...order, title, kind: "write", prompt: `Do this: ${title}` }),
    launches: () => launched.filter((l) => l.startsWith(`${id} `)).map((l) => l.slice(id.length + 1)),
    states: async () => (await db.admin<{ state: string }[]>`select state from tasks where team_id = ${id} order by n`).map((row) => row.state),
    shares: () => db.admin<{ project_id: string; share: string }[]>`select project_id, share from slot_shares where team_id = ${id}`,
    capEvents: async () => (await db.admin<{ summary: string; data: unknown }[]>`select data ->> 'summary' as summary, data -> 'data' as data from events where team_id = ${id} and type = 'agents.cap' order by seq`),
    chat: async () => (await db.admin<{ text: string; source: string }[]>`select data ->> 'text' as text, source from chat_messages where team_id = ${id} and data ->> 'author' = 'system' order by seq`),
    wakes: async () => (await db.admin<{ trigger: { line: string; text: string } }[]>`select trigger from lead_triggers where team_id = ${id} order by n`).map((row) => row.trigger),
  };
}

/** The due jobs on both instances at once, and every start they set off. */
async function jobs(): Promise<void> {
  await Promise.all([one.jobs(), two.jobs()]);
  await Promise.all([retriesSettled(one.service), retriesSettled(two.service)]);
}

test("allowing agents again wakes the queue on another instance without waiting for the periodic retry", async () => {
  const t = await fresh("roles");
  const machine = { machineId: "m1", name: "devbox", status: "online", lastSeenAt: new Date(NOW).toISOString() };
  await db.admin`insert into machines (team_id, machine_id, data) values (${t.id}, 'm1', ${machine}::jsonb)`;
  await t.admin.call("machine_roles_set", { machineId: "m1", roles: ["sessions"] });
  const task = await t.add("waiting");
  await starts(two.service).start(t.id, task.taskId);
  expect(await t.states()).toEqual(["queued"]);

  // Another worker can consume an already due retry while it still sees the old role.
  const drain = () => jobsUntil(db, two, [RETRY], () => retriesSettled(two.service));
  const caller: Caller = { keyId: "admin", name: "admin", prefix: "", grants: [{ role: "admin", machines: "*" }], createdAt: machine.lastSeenAt };
  await two.service.db.transaction(t.id, (tx) => retryDue(tx));
  await one.service.db.transaction(t.id, async (tx) => {
    await machineRolesSet({ tx, team: t.id, clock, service: one.service, caller }, { machineId: "m1", roles: ["agents", "sessions"] });
    await drain();
    expect(t.launches()).toEqual([]);
  });
  await drain();
  expect(t.launches()).toEqual([task.taskId]);
  expect(await t.states()).toEqual(["running"]);
});

test("raised, the queued tasks start once, after the write, from whichever instance takes the job; the lead hears", async () => {
  const t = await fresh("raised", [one.httpPort, two.httpPort]);
  await t.set(1);
  const tasks = [await t.add("A"), await t.add("B"), await t.add("C")];
  for (const task of tasks) await starts(two.service).start(t.id, task.taskId);
  expect(await t.states()).toEqual(["running", "queued", "queued"]);

  const out = await t.set(3);
  expect(out.next).toBe("Max agents 1 → 3: 2 queued agents start now, 0 slots free.");
  expect(out.slots.perProject).toEqual([{ projectRef: t.projectRef, maxAgents: 3, own: true, running: 3, queued: 0 }]);
  // Nothing started inside the call: the starts are the queue's, after its commit.
  expect(t.launches()).toEqual(["T1"]);
  await jobs();
  await jobs();
  expect(t.launches()).toEqual(["T1", "T2", "T3"]);
  expect(await t.states()).toEqual(["running", "running", "running"]);
  expect((await t.wakes()).filter((w) => w.line === "cap_raised")).toEqual([{ kind: "line", line: "cap_raised", text: "- cap raised to 3: 0 slots free; queued agents already started" } as never]);
});

test("the fleet cap and a machine's max need an admin key; the hub's refusals, in its words", async () => {
  const t = await fresh("refusals");
  const operator = await mcpClient([one.httpPort], "refusals", await key(db, t.id, "operator", { role: "operate" }));
  const elsewhere = await mcpClient([one.httpPort], "refusals", await key(db, t.id, "elsewhere", { role: "operate", machines: ["m2"] }));
  const refused = async (via: typeof operator, args: unknown) => ((await via.call<Refused>("cap_set", args)).refused ?? {}) as Refused["refused"];

  expect(await refused(operator, {})).toMatchObject({ code: "invalid", message: "expected cap, machine, project or more" });
  expect(await refused(operator, { project: { projectRef: t.projectRef } })).toMatchObject({ message: "expected project.maxAgents or project.followDefault: true" });
  expect(await refused(t.admin, { machine: { machineId: "m1", maxAgents: 2, auto: true } })).toMatchObject({ message: "expected machine.maxAgents or machine.auto: true" });
  expect(await refused(operator, { cap: 5 })).toMatchObject({ code: "forbidden", message: "This key lacks the admin role." });
  expect(await refused(operator, { machine: { machineId: "m1", maxAgents: 2 } })).toMatchObject({ code: "forbidden" });
  expect(await refused(elsewhere, { project: { projectRef: t.projectRef, maxAgents: 2 } })).toMatchObject({ code: "forbidden", message: "This key has no operate grant on machine m1." });
  expect(await refused(t.admin, { machine: { machineId: "m9", maxAgents: 2 } })).toMatchObject({ code: "not_found", message: "No machine m9." });
  expect(await refused(operator, { project: { projectRef: { machineId: "m1", projectId: "p9" }, maxAgents: 2 } })).toMatchObject({ code: "not_found", message: "No bot p9 on m1." });
  expect(await refused(t.admin, { project: { projectRef: t.projectRef, maxAgents: 11 } })).toMatchObject({
    code: "invalid",
  });
  // A refusal writes nothing.
  expect([await t.shares(), await t.capEvents()]).toEqual([[], []]);
  // A bot's max is an admin's: an operator is refused in the workspace's words, and the refusal is in the audit log.
  expect(await refused(operator, { project: { projectRef: t.projectRef, maxAgents: 2 } })).toEqual({
    code: "forbidden",
    message: "Only the workspace's owners and admins can change a bot's max agents.",
    fix: "Ask one of them to do it, or to make you an admin in Settings › Workspace › People.",
  });
  expect([await t.shares(), await t.capEvents()]).toEqual([[], []]);
  // Every refused change is in the audit log, as the change it tried.
  expect(await db.admin`select actor_name, kind, outcome, summary from audit_log where team_id = ${t.id} order by n`).toEqual([
    { actor_name: "operator", kind: "workspace.settings", outcome: "refused", summary: "Tried to set the workspace's max agents to 5" },
    { actor_name: "operator", kind: "workspace.settings", outcome: "refused", summary: "Tried to set max agents on m1 to 2" },
    { actor_name: "elsewhere", kind: "bot.settings", outcome: "refused", summary: "Tried to set max agents to 2" },
    { actor_name: "operator", kind: "bot.settings", outcome: "refused", summary: "Tried to set max agents to 2" },
  ]);
  expect((await t.admin.call<CapSetOutput>("cap_set", { project: { projectRef: t.projectRef, maxAgents: 2 } })).next).toBe("Max agents 4 → 2.");
  expect((await db.admin`select kind, target, summary from audit_log where team_id = ${t.id} order by n`).at(-1)).toEqual({ kind: "bot.settings", target: "Max agents", summary: "Set max agents to 2" });
});
