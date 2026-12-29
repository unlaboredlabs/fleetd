// Task profiles through `/mcp` of two instances: what one wrote, the other reads. A team's first profiles are made
// once however many instances ask at once, and another team never sees them.
import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Profile, ProfileCreateOutput, ProfilesListOutput } from "fleetd/contracts";
import type { Instance } from "../../src/instance.ts";
import { projectsArea } from "../../src/projects/area.ts";
import { STAND_INS } from "../../src/projects/seams.ts";
import { database, instance, key, mcpClient, type TestDb, team, stopCluster, personKey as makePersonKey } from "../harness.ts";

const clock = { now: () => Date.UTC(2031, 4, 6, 7, 8, 9) };

type Refused = { refused: { code: string; message: string; fix: string } };
type Client = Awaited<ReturnType<typeof mcpClient>>;

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
let admin: Client;
let member: Client;
let agent: Client;
let other: Client;

/** A person of `teamId` in `role`, and a device of theirs with `grant` on every machine. */
const person = async (teamId: string, teamName: string, name: string, role: string, grant: "operate" | "admin"): Promise<Client> => mcpClient([one.httpPort, two.httpPort], teamName, await makePersonKey(db, teamId, name, name, { role, grant, createdMs: 1 }));

beforeAll(async () => {
  db = await database();
  [a, b] = [await team(db, "a"), await team(db, "b")];
  one = await instance(db, "one", { clock, areas: [projectsArea(STAND_INS)] });
  two = await instance(db, "two", { clock, areas: [projectsArea(STAND_INS)] });
  admin = await person(a, "a", "alice", "owner", "admin");
  member = await person(a, "a", "bob", "member", "operate");
  agent = await mcpClient([one.httpPort, two.httpPort], "a", await key(db, a, "agent", { role: "admin" }));
  other = await person(b, "b", "carol", "owner", "admin");
});
afterAll(() => stopCluster(db, one, two));

const list = async (client: Client, input: Record<string, unknown> = {}) => client.call<ProfilesListOutput & Partial<Refused>>("profiles_list", input);
const names = (ps: Profile[]) => ps.map((p) => [p.name, p.default, p.lead ?? false]);

test("a team's first profiles are made once, however many instances ask at once, and the other team's are its own", async () => {
  const lists = await Promise.all([list(admin), list(member), list(admin), list(member)]);
  // Leads and agents on Auto run on the shipped high: an older app's list marks it both.
  for (const listed of lists) expect(names(listed.profiles)).toEqual([["high", true, true], ["medium", false, false]]);
  expect(lists[0]?.modelsFrom).toBe("builtin");
  expect(lists[0]?.models.find((m) => m.id === "claude-opus-5-6")?.fast).toBe(false);
  expect(lists[0]?.models.find((m) => m.id === "claude-sonnet-5-6")?.fast).toBe(false);
  expect(lists[0]?.models.find((m) => m.id === "claude-opus-5-5")?.fast).toBe(true);
  const rows = await db.admin<{ team_id: string; id: string }[]>`select team_id, id from profiles order by team_id, id`;
  expect(rows.filter((r) => r.team_id === a).map((r) => r.id)).toEqual(["1", "2"]);
  expect(rows.filter((r) => r.team_id === b)).toEqual([]);
  // Team b's numbers start at 1 of its own.
  expect((await list(other)).profiles.map((p) => p.id)).toEqual([1, 2]);
});

test("a profile made on one instance is the other's; only an owner or admin's own device changes them", async () => {
  const made = await admin.call<ProfileCreateOutput & Partial<Refused>>("profile_create", { name: "fast", model: "claude-opus-5-5", effort: "low", fast: true, lead: true });
  expect(made.refused).toBeUndefined();
  expect([made.profile.id, made.profile.lead, made.profile.fast]).toEqual([3, true, true]);
  // A member's device holds no admin role; an agent's key may, but speaks for no owner or admin.
  const asMember = await member.call<Refused>("profile_create", { name: "x", model: "claude-opus-5-5", effort: "low" });
  expect(asMember.refused).toMatchObject({ code: "forbidden", message: "This key lacks the admin role." });
  const asAgent = await agent.call<Refused>("profile_create", { name: "x", model: "claude-opus-5-5", effort: "low" });
  expect(asAgent.refused).toMatchObject({ code: "forbidden", message: "Only the workspace's owners and admins change which models leads and agents run on." });
  expect((await admin.call<Refused>("profile_create", { name: "odd", model: "gpt-9", effort: "low" })).refused.message).toBe("gpt-9 is not among the models this workspace offers.");
  expect((await admin.call<Refused>("profile_create", { name: "slow", model: "claude-sonnet-5-5", effort: "low", fast: true })).refused.message).toBe("claude-sonnet-5-5 has no fast mode.");
  // Team b knows nothing of it.
  expect((await other.call<Refused>("profile_update", { id: 3, effort: "low" })).refused).toMatchObject({ code: "not_found", message: "No profile has id 3." });
});

test("an existing team seeded on Opus 5.5 moves its stored default to Auto's Opus 5.6 profile", async () => {
  const legacy = await team(db, "legacy");
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${legacy}, true)`;
    await tx`insert into profiles (name, model, effort, is_default, set_at) values ('high', 'claude-opus-5-5', 'high', 1, '2031-05-06T00:00:00Z'), ('medium', 'claude-opus-5-5', 'medium', 0, '2031-05-06T00:00:00Z')`;
  });
  const owner = await person(legacy, "legacy", "dana", "owner", "admin");
  const listed = await list(owner);
  expect(names(listed.profiles)).toEqual([
    ["claude-opus-5-6-high", true, true],
    ["high", false, false],
    ["medium", false, false],
  ]);
  const opus56 = listed.profiles[0]!;
  const oldHigh = listed.profiles[1]!;
  expect(oldHigh.id).toBe(1);
  expect((await owner.call<Refused>("profile_delete", { id: opus56.id })).refused?.code).toBe("invalid");
  expect((await owner.call<Partial<Refused>>("profile_delete", { id: oldHigh.id })).refused).toBeUndefined();
});
