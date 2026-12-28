import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { AuditListOutput } from "fleetd/contracts";
import type { Instance } from "../../src/instance.ts";
import { database, instance, key, mcpClient, type TestDb, team, stopCluster } from "../harness.ts";

const clock = { now: () => Date.UTC(2031, 4, 6, 12) };
type Client = Awaited<ReturnType<typeof mcpClient>>;
type Refused = { refused?: { code: string; message: string; fix: string } };

let db: TestDb;
let one: Instance;
let a: string;
let member: Client;

async function personWith(id: string, name: string, role: string): Promise<Client> {
  const secret = `fld_${randomBytes(16).toString("hex")}`;
  const hash = createHash("sha256").update(secret).digest("hex");
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, ${id}, ${name}, ${role}, 1)`;
  await db.admin`insert into agent_keys (team_id, key_id, hash, prefix, name, grants, created_ms, kind, person_id)
    values (${a}, ${`K-${id}`}, ${hash}, ${secret.slice(0, 8)}, ${`${name}'s laptop`}, ${JSON.stringify([{ role: "admin", machines: "*" }])}, 0, 'human', ${id})`;
  return await mcpClient([one.httpPort], "a", secret);
}

beforeAll(async () => {
  db = await database();
  a = await team(db, "a");
  one = await instance(db, "one", { clock });
  member = await personWith("p_miaaaaaa", "Mia", "member");
});
afterAll(() => stopCluster(db, one));

test("a member's device and an agent's key are refused, in the hub's words", async () => {
  const words = { code: "forbidden", message: "Only the workspace's owners and admins see its audit log.", fix: "Ask an owner or admin of the workspace: it is in the app's Settings › Audit log." };
  expect((await member.call<Refused>("audit_list", {})).refused).toEqual(words);
  const agent = await mcpClient([one.httpPort], "a", await key(db, a, "agent", { role: "admin" }));
  expect((await agent.call<Refused>("audit_list", {})).refused).toEqual(words);
});

test("archiving a bot, and bringing it back, each leave a line with the person's name; one that was so already leaves none", async () => {
  await db.admin`insert into projects (team_id, machine_id, project_id, search, last_activity_at, data)
    values (${a}, 'm1', 'p1', 'Shop', '2031-01-01T00:00:00.000Z', ${{ title: "Shop" }}::jsonb)`;
  const owner = await personWith("p_adaaaaaa", "Ada", "owner");
  const bot = { machineId: "m1", projectId: "p1" };
  await member.call("project_archive", { ...bot, archived: true });
  await member.call("project_archive", { ...bot, archived: true });
  await owner.call("project_archive", { ...bot, archived: false });
  await owner.call("project_archive", { ...bot, archived: false });
  const { events } = await owner.call<AuditListOutput>("audit_list", { kind: "bot" });
  expect(events.map((e) => [e.actor.name, e.summary, e.outcome, e.kind, e.bot?.name])).toEqual([
    ["Ada", 'Brought back the bot "Shop"', "ok", "bot.settings", "Shop"],
    ["Mia", 'Archived the bot "Shop"', "ok", "bot.settings", "Shop"],
  ]);
});
