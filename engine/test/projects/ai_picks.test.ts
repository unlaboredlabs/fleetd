import { afterAll, beforeAll, expect, test } from "bun:test";
import type { AiPicksGetOutput, AiPicksSetOutput } from "fleetd/contracts";
import { pickProfile } from "../../src/projects/picks.ts";
import type { Instance } from "../../src/instance.ts";
import { instance, key, mcpClient, project, type TestDb, stopCluster, startTeamPair } from "../harness.ts";

const clock = { now: () => Date.UTC(2031, 4, 6, 7, 8, 9) };

type Refused = { refused?: { code: string; message: string } };
type Client = Awaited<ReturnType<typeof mcpClient>>;

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let ada: Client;
let adaTwo: Client;
let member: Client;
let reader: Client;

beforeAll(async () => {
  ({ db, a, one, two } = await startTeamPair({ clock }));
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, 'p_aaaaaaaa', 'Ada', 'owner', 0), (${a}, 'p_bbbbbbbb', 'Bob', 'member', 0)`;
  ada = await mcpClient([one.httpPort], "a", await key(db, a, "desk", { role: "admin", human: true, person: "p_aaaaaaaa" }));
  adaTwo = await mcpClient([two.httpPort], "a", await key(db, a, "laptop", { role: "admin", human: true, person: "p_aaaaaaaa" }));
  member = await mcpClient([one.httpPort, two.httpPort], "a", await key(db, a, "phone", { role: "operate", human: true, person: "p_bbbbbbbb" }));
  reader = await mcpClient([one.httpPort], "a", await key(db, a, "screen", { role: "read", human: true }));
  await ada.call("ai_model_set", { model: "claude-sonnet-5-5", enabled: true });
  await project(db, a, "m1", "p1");
});
afterAll(() => stopCluster(db, one, two));

const ref = (projectId: string) => ({ machineId: "m1", projectId });
const get = (client: Client, projectId?: string) => client.call<AiPicksGetOutput & Refused>("ai_picks_get", projectId === undefined ? {} : ref(projectId));
const pick = (client: Client, input: Record<string, unknown>, projectId?: string) =>
  client.call<AiPicksSetOutput & Refused>("ai_picks_set", { ...input, ...(projectId === undefined ? {} : ref(projectId)) });
/** The profile `part` of the bot runs on now, as a spawn or a lead's start reads it. */
const runsOn = (projectId: string | undefined, part: "leads" | "agents") =>
  one.service.db.transaction(a, (tx) => pickProfile(tx, one.service.clock, projectId === undefined ? undefined : ref(projectId), part));

test("both picks start on Auto; only owners and admins pin the workspace's, read on every instance, and a pick names a model fleetd offers", async () => {
  const first = await get(reader);
  expect([first.leads, first.agents, first.bot]).toEqual([{ auto: true }, { auto: true }, undefined]);
  // Nothing connected: Auto runs on Opus 5.6, never a fast mode.
  expect(first.autoLead).toEqual({ model: "claude-opus-5-6" });
  expect(await runsOn(undefined, "agents")).toBe("high");

  const refused = await pick(member, { part: "agents", pick: { model: "claude-sonnet-5-5", reasoning: "medium" } });
  expect(refused.refused?.code).toBe("forbidden");
  const set = await pick(ada, { part: "agents", pick: { model: "claude-sonnet-5-5", reasoning: "medium" } });
  expect(set.agents).toEqual({ model: "claude-sonnet-5-5", reasoning: "medium" });
  expect((await get(adaTwo)).agents).toEqual({ model: "claude-sonnet-5-5", reasoning: "medium" });
  // Its profile is made as it is first needed, named after the model and level.
  expect(await runsOn(undefined, "agents")).toBe("claude-sonnet-5-5-medium");
  expect(await runsOn("p1", "agents")).toBe("claude-sonnet-5-5-medium");

  expect((await pick(ada, { part: "agents", pick: { model: "claude-turbo-9", reasoning: "high" } })).refused?.code).toBe("invalid");
  // Auto again: the row goes.
  expect((await pick(ada, { part: "agents", pick: { auto: true } })).agents).toEqual({ auto: true });
  expect(await db.admin`select part from ai_picks where team_id = ${a} and project_id = ''`).toEqual([]);
});
