import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { FakeNode } from "fleetd/fakes/node";
import type { Machine, MachineRolesOutput } from "fleetd/contracts";
import type { Caller } from "../../src/area.ts";
import type { Instance } from "../../src/instance.ts";
import { phoneOf } from "../../src/machines/iphone.ts";
import { bySystem, viewing } from "../../src/viewer.ts";
import { instance, key, limitBot, mcpClient, project, type TestDb, startPair, stopNodesCluster } from "../harness.ts";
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

type Refused = { refused: { code: string; message: string; fix?: string } };

async function a(name: string) {
  const t = await fresh(db, name, [one.httpPort, two.httpPort], one);
  teams.push(t);
  const as = async (n: number, allowed: Parameters<typeof key>[3]) => mcpClient([[one, two][n]!.httpPort], name, await key(db, t.id, "k", allowed));
  /** A node of the team linked to instance one and online. */
  const online = async (machineId: string, capabilities: string[] = []) => {
    const node = new FakeNode(t.at(0).link, { machineId, enrollToken: await t.code(machineId), capabilities });
    nodes.push(node);
    await node.tag("welcome");
    await until(async () => (await t.machine(machineId))?.status === "online", `${machineId} online`);
    return node;
  };
  return { t, as, online, admin: (n: number) => as(n, { role: "admin", human: true }) };
}

test("a read-only key sees only its allowed machine and cannot change roles", async () => {
  const { as, online } = await a("roles");
  await online("devbox", ["repos"]);
  await online("laptop");
  const reader = await as(1, { role: "read", machines: ["laptop"] });
  const seen = await reader.call<MachineRolesOutput>("machine_roles");
  expect(seen.machines.map((m) => [m.machineId, m.operates])).toEqual([["laptop", false]]);
  expect((await reader.call<Refused>("machine_roles_set", { machineId: "laptop", roles: ["sessions"] })).refused.code).toBe("forbidden");
});

test("the best machine for a new bot is one of those its reader reads", async () => {
  const { as, admin, online } = await a("best");
  await online("devbox", ["repos"]);
  await online("laptop");
  const best = async (client: Awaited<ReturnType<typeof as>>) => (await client.call<MachineRolesOutput>("machine_roles")).best;
  expect(await best(await as(0, { role: "read", machines: ["laptop"] }))).toBeUndefined();
  expect(await best(await as(1, { role: "read", machines: ["devbox"] }))).toBe("devbox");
  expect(await best(await admin(0))).toBe("devbox");
});

test("a workspace with no computer is told it needs none, a key that sees none of its computers isn't told so", async () => {
  const { as, admin, online } = await a("none");
  expect((await (await admin(0)).call<MachineRolesOutput>("machine_roles")).next).toBe(
    "The workspace has no computer of its own, and needs none: its bots run on fleetd's computers. An owner or admin can add one in Settings › Workspace › Machines.",
  );
  await online("devbox");
  const seen = await (await as(0, { role: "read", machines: ["laptop"] })).call<MachineRolesOutput>("machine_roles");
  expect([seen.machines, seen.next]).toEqual([[], undefined]);
});

test("a team never sees or sets another team's machine", async () => {
  const mine = await a("mine");
  await mine.online("devbox");
  const theirs = await a("theirs");
  const them = await theirs.admin(1);
  expect((await them.call<MachineRolesOutput>("machine_roles")).machines).toEqual([]);
  expect((await them.call<Refused>("machine_roles_set", { machineId: "devbox", roles: ["sessions"] })).refused.code).toBe("not_found");
  expect((await (await mine.admin(0)).call<MachineRolesOutput>("machine_roles")).machines.map((m) => m.roles)).toEqual([["agents", "sessions"]]);
});

test("who holds a Mac's iPhone is named to those who see the agent's bot, and is another bot's agent to the rest", async () => {
  const { t } = await a("phone");
  const { projectRef, workstreamId } = await project(db, t.id, "mac", "payroll", "Pay run");
  await db.admin`insert into tasks (team_id, n, machine_id, project_id, workstream_id, state, data) values (${t.id}, 7, 'mac', 'payroll', ${workstreamId}, 'running', '{"title":"Reads the payslips"}')`;
  const link = { linked: true, load: { phone: { connection: "usb", checks: [], line: [], holder: { agent: "T7", sessionId: "S1", app: "Payroll", since: "2031-01-01T00:00:00.000Z" } } } };
  const holder = (personId: string, machines: "*" | string[] = "*") => {
    const caller = { keyId: personId, name: personId, kind: "human", grants: [{ role: "read", machines }], person: { personId, name: personId } } as unknown as Caller;
    return viewing(bySystem("as machine_roles reads"), () =>
      one.service.db.transaction(t.id, async (tx) => (await phoneOf(tx, caller, "mac", true, { status: "online" } as Machine, link as never)).holder),
    );
  };
  const named = { title: "Reads the payslips", sessionId: "S1", app: "Payroll", since: "2031-01-01T00:00:00.000Z" };
  expect(await holder("p_off")).toMatchObject(named);
  expect(await holder("p_off", ["mac"])).toMatchObject(named);
  // Its title, its screen and its app are for who reads the agent's machine.
  expect(await holder("p_off", ["laptop"])).toEqual({ title: "An agent of another bot", since: named.since as never });
  await limitBot(db, t.id, projectRef, ["p_on"]);
  expect(await holder("p_on")).toMatchObject(named);
  expect(await holder("p_off")).toEqual({ title: "An agent of another bot", since: named.since as never });
});
