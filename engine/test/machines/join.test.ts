// Adding a machine from the app: machine_join's line and code, with which fleetd's fake node then links, and
// machine_claude_login and machine_antigravity_login through whichever instance holds the machine's link. Two
// instances on one database.
import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { FakeNode } from "fleetd/fakes/node";
import type { MachineClaudeLoginOutput, MachineJoinOutput } from "fleetd/contracts";
import type { Instance } from "../../src/instance.ts";
import { database, instance, key, mcpClient, type TestDb, stopTeamsCluster, startPair } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until, resetBeat } from "../link/fixtures.ts";

let db: TestDb;
let one: Instance;
let two: Instance;
const teams: TestTeam[] = [];

beforeAll(async () => {
  ({ db, one, two } = await startPair({ clock }));
});
beforeEach(() => resetBeat(one, two));
afterAll(() => stopTeamsCluster(teams, db, one, two));

type Refused = { refused: { code: string; message: string; fix?: string } };

/** A team, and its `/mcp` on instance `n` as one of its keys calls it. */
async function a(name: string) {
  const t = await fresh(db, name, [one.httpPort, two.httpPort], one);
  teams.push(t);
  const as = async (n: number, allowed: Parameters<typeof key>[3]) => mcpClient([[one, two][n]!.httpPort], name, await key(db, t.id, "k", allowed));
  return { t, as, admin: (n: number) => as(n, { role: "admin", human: true }) };
}

test("a join line is an admin's own device's to ask for, and one team's code enrolls nothing in another", async () => {
  const { t, as, admin } = await a("guarded");
  const refusal = { code: "forbidden", message: "Adding and removing machines is for the workspace's owners and admins, from their own device." };
  // An agent's key, whatever it holds.
  expect(await (await as(0, { role: "admin" })).call<Refused>("machine_join", { machineId: "devbox" })).toEqual({
    refused: { ...refusal, fix: "Use an Admin key for all machines (`--machines '*'`)." },
  });
  // A person's device with admin on some machines only.
  expect(await (await as(0, { role: "admin", machines: ["devbox"], human: true })).call<Refused>("machine_join", { machineId: "devbox" })).toEqual({
    refused: { ...refusal, fix: "Ask an owner of the workspace to make you an admin, then sign in again." },
  });
  expect((await (await as(0, { role: "operate", human: true })).call<Refused>("machine_join", { machineId: "devbox" })).refused.code).toBe("forbidden");
  expect((await (await admin(0)).call<Refused>("machine_join", { machineId: "Not A Name" })).refused.code).toBe("invalid");
  expect(await db.admin`select 1 from enroll_tokens where team_id = ${t.id}`).toEqual([]);

  const other = await a("other");
  const join = await (await admin(0)).call<MachineJoinOutput>("machine_join", { machineId: "devbox" });
  const stray = new FakeNode(other.t.at(0).link, { machineId: "devbox", enrollToken: join.code });
  expect((await stray.closed).code).toBe(4001);
  expect(await other.t.machine("devbox")).toBeUndefined();
  // And it still works where it was made.
  const node = new FakeNode(t.at(0).link, { machineId: "devbox", enrollToken: join.code });
  expect(await node.tag("welcome")).toMatchObject({ machineId: "devbox" });
  node.close();
});

test("claude on a machine is logged in from the app, through whichever instance holds its link", async () => {
  const { t, admin } = await a("claude-login");
  const app = await admin(1);
  const login = (args: Record<string, unknown>) => app.call<MachineClaudeLoginOutput & Partial<Refused>>("machine_claude_login", args);
  expect((await login({ machineId: "devbox" })).refused).toEqual({ code: "not_found", message: "devbox is not one of this workspace's machines." });

  // A node too old to log claude in from here.
  const old = new FakeNode(t.at(0).link, { machineId: "devbox", enrollToken: await t.code("devbox") });
  await until(async () => (await t.machine("devbox"))?.status === "online");
  const tooOld = { code: "failed", message: "devbox isn't connected, or its fleetd is too old to log claude in from here.", fix: "update its fleetd, or run claude auth login on devbox" };
  expect((await login({ machineId: "devbox" })).refused).toEqual(tooOld);
  old.close();
  await until(async () => (await t.link("devbox"))?.connection_id === null);

  // Linked to instance one; the app asks instance two.
  const node = new FakeNode(t.at(0).link, { machineId: "devbox", key: old.key, capabilities: ["claude_login"] });
  await until(async () => (await t.holder("devbox")) === "one");
  const timers = spyOn(globalThis, "setTimeout");
  const starting = login({ machineId: "devbox" });
  const start = await node.next((f) => f.t === "node_action");
  // The machine may install Claude Code before it has a page.
  expect(timers.mock.calls.map(([, ms]) => ms)).toContain(600_000);
  timers.mockRestore();
  expect(start).toMatchObject({ action: "claude_login" });
  node.send({ t: "node_action_result", id: start.id, ok: true, message: "open the page", login_url: "https://claude.example/login" });
  expect(await starting).toEqual({
    next: "Open loginUrl and sign in; then call machine_claude_login again with machineId devbox and the code the page shows. The login waits 10 minutes.",
    machineId: "devbox",
    loginUrl: "https://claude.example/login",
    message: "open the page",
  });

  expect((await login({ machineId: "devbox", code: "  " })).refused).toEqual({ code: "invalid", message: "The code is empty: paste the one the sign-in page shows." });
  const ending = login({ machineId: "devbox", code: " the-code " });
  const end = await node.next((f) => f.t === "node_action" && f.action === "claude_login_code");
  expect(end.code).toBe("the-code");
  node.send({ t: "node_action_result", id: end.id, ok: true, message: "logged in" });
  expect(await ending).toEqual({ next: "claude on devbox is logged in: its sessions can start.", machineId: "devbox", loggedIn: true, message: "logged in" });

  // The node's no, with what to do about it; and a link that drops while the login waits.
  const wrong = login({ machineId: "devbox", code: "stale" });
  const third = await node.next((f) => f.t === "node_action" && f.code === "stale");
  node.send({ t: "node_action_result", id: third.id, ok: false, message: "that code was used" });
  expect((await wrong).refused).toEqual({ code: "failed", message: "that code was used", fix: "Start the login again: each sign-in page's code works once." });
  // A machine that couldn't install Claude Code first says what to do itself.
  const without = login({ machineId: "devbox" });
  const fourth = await node.next((f) => f.t === "node_action" && f.action === "claude_login" && f.id !== start.id);
  node.send({ t: "node_action_result", id: fourth.id, ok: false, message: "fleetd couldn't install Claude Code: no network. Fix: check that this machine reaches https://claude.ai" });
  expect((await without).refused).toEqual({ code: "failed", message: "fleetd couldn't install Claude Code: no network.", fix: "check that this machine reaches https://claude.ai" });
  const dropped = login({ machineId: "devbox" });
  await node.next((f) => f.t === "node_action" && f.action === "claude_login" && f.id !== start.id && f.id !== fourth.id);
  node.close();
  expect((await dropped).refused).toEqual({ code: "failed", message: expect.any(String) });
  await until(async () => (await t.link("devbox"))?.connection_id === null);
  expect((await login({ machineId: "devbox" })).refused).toEqual(tooOld);
  // The code is in no event.
  expect((await t.events()).join("\n")).not.toContain("the-code");
});
