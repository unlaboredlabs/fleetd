// Only the workspace's owners and admins change a bot's safety settings or delete it (src/projects/admin_only.ts): a
// member's device, whatever its own grant, is refused each one in the
// workspace's words, its refusal in the audit log; an admin's change goes through, in the log with their name; what
// members keep stays theirs.
import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Instance } from "../../src/instance.ts";
import { mcpClient, project, type TestDb, team, stopCluster, startTeamPair } from "../harness.ts";

const clock = { now: () => Date.UTC(2031, 4, 6, 7, 8, 9) };
type Refused = { refused?: { code: string; message: string; fix?: string } };
type Client = Awaited<ReturnType<typeof mcpClient>>;

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let member: Client;
let admin: Client;
const r = { machineId: "m1", projectId: "p1" };
const FIX = "Ask one of them to do it, or to make you an admin in Settings › Workspace › People.";

/** A person of team a in `role`, and a device of theirs with admin on every machine. */
async function personWith(id: string, name: string, role: string): Promise<Client> {
  const secret = `fld_${randomBytes(16).toString("hex")}`;
  const hash = createHash("sha256").update(secret).digest("hex");
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, ${id}, ${name}, ${role}, 1)`;
  await db.admin`insert into agent_keys (team_id, key_id, hash, prefix, name, grants, created_ms, kind, person_id)
    values (${a}, ${`K-${id}`}, ${hash}, ${secret.slice(0, 8)}, ${`${name}'s laptop`}, ${JSON.stringify([{ role: "admin", machines: "*" }])}, 0, 'human', ${id})`;
  return await mcpClient([one.httpPort, two.httpPort], "a", secret);
}
const lines = () => db.admin<{ kind: string; actor_name: string; bot_name: string | null; target: string | null; outcome: string; summary: string }[]>`
  select kind, actor_name, bot_name, target, outcome, summary from audit_log where team_id = ${a} order by n`;

beforeAll(async () => {
  ({ db, a, one, two } = await startTeamPair({ clock }));
  await project(db, a, "m1", "p1");
  member = await personWith("p_mia", "Mia", "member");
  admin = await personWith("p_ada", "Ada", "admin");
});
afterAll(() => stopCluster(db, one, two));

test("a member is refused each safety setting and deleting a bot, in plain words, and each refusal is logged", async () => {
  const made = await admin.call<{ automation: { automationId: string } }>("automation_create", { projectRef: r, name: "Nightly", prompt: "Check the build.", clientRequestId: "c-1" });
  const id = made.automation.automationId;
  await db.admin`delete from audit_log where team_id = ${a}`;
  const refusals: [string, unknown, string][] = [
    ["project_approvals_set", { ...r, mode: "yolo" }, "Only the workspace's owners and admins can change a bot's approvals."],
    ["project_settings_set", { ...r, merges: "fleetd" }, "Only the workspace's owners and admins can change who merges a bot's PRs."],
    ["project_settings_set", { ...r, mergeMode: "verify_after" }, "Only the workspace's owners and admins can change who merges a bot's PRs."],
    ["project_settings_set", { ...r, ownMachinesOnly: true }, "Only the workspace's owners and admins can change where a bot's agents can run."],
    ["project_set", { ...r, merges: "fleetd" }, "Only the workspace's owners and admins can change who merges a bot's PRs."],
    ["cap_set", { project: { projectRef: r, maxAgents: 2 } }, "Only the workspace's owners and admins can change a bot's max agents."],
    ["project_card_set", { ...r }, "Only the workspace's owners and admins can change the card a bot pays with."],
    ["automation_create", { projectRef: r, name: "Daily", prompt: "Say hi.", clientRequestId: "c-2" }, "Only the workspace's owners and admins can change a bot's automations."],
    ["project_remove", { ...r }, "Only the workspace's owners and admins can delete a bot."],
  ];
  for (const [tool, input, message] of refusals) {
    expect({ tool, refused: (await member.call<Refused>(tool, input)).refused }).toEqual({ tool, refused: { code: "forbidden", message, fix: FIX } });
  }
  for (const [tool, input] of [
    ["automation_update", { automationId: id, name: "Nightly build" }],
    ["automation_pause", { automationId: id, paused: true }],
    ["automation_rotate", { automationId: id }],
    ["automation_delete", { automationId: id }],
  ] as const) {
    expect({ tool, refused: (await member.call<Refused>(tool, input)).refused?.message }).toEqual({ tool, refused: "Only the workspace's owners and admins can change a bot's automations." });
  }
  // Running it now stays a member's.
  expect((await member.call<Refused>("automation_run", { automationId: id })).refused).toBeUndefined();
  // Nothing changed, and each refusal is in the log, with who tried and on which bot.
  expect((await db.admin`select merges from project_settings where team_id = ${a} and project_id = 'p1'`)[0]?.merges ?? null).toBeNull();
  expect(await db.admin`select 1 from projects where team_id = ${a} and project_id = 'p1'`).toHaveLength(1);
  const got = await lines();
  expect(got).toHaveLength(refusals.length + 4);
  expect(new Set(got.map((l) => `${l.kind} ${l.actor_name} ${l.bot_name} ${l.outcome}`))).toEqual(new Set(["bot.settings Mia p1 refused", "bot.erased Mia p1 refused"]));
  expect(got.map((l) => l.summary)).toEqual([
    "Tried to set Ask me before it acts to Never",
    "Tried to set who merges to fleetd",
    "Tried to set how it merges to Merge, then verify",
    "Tried to change the bot's own machines only",
    "Tried to set who merges to fleetd",
    "Tried to set max agents to 2",
    "Tried to remove the bot's card",
    'Tried to add the automation "Daily"',
    'Tried to delete the bot "p1"',
    'Tried to change the automation "Nightly"',
    'Tried to pause the automation "Nightly"',
    'Tried to make a new webhook address for the automation "Nightly"',
    'Tried to delete the automation "Nightly"',
  ]);
  expect((await member.call<Refused>("project_settings_set", { ...r, avatarColor: "red" })).refused).toBeUndefined();
});
