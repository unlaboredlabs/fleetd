// How a bot's PRs merge, through `/mcp` of two instances: a bot is "Test, then merge"
// until a person's key picks "Merge, then verify" through project_settings_set or project_set; the summary says it and
// every app is told; the default is kept as none. While it merges, then verifies, the settings say which of its train
// repos require branches up to date, as last read: never waiting on GitHub, whose read goes beside the answer.
// An admin's `upToDateOff` turns off that one flag through the team's App.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { ProjectGetOutput, ProjectSetOutput, ProjectSettingsGetOutput, ProjectSettingsSetOutput } from "fleetd/contracts";
import type { Instance } from "../../src/instance.ts";
import { key, mcpClient, project, type TestDb, team, stopCluster, startTeamPair } from "../harness.ts";

const clock = { now: () => Date.UTC(2031, 4, 6, 7, 8, 9) };

type Refused = { refused?: { code: string; message: string; fix?: string } };
type Client = Awaited<ReturnType<typeof mcpClient>>;

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let person: Client;
let member: Client;
let agent: Client;
const r = { machineId: "m1", projectId: "p1" };

beforeAll(async () => {
  ({ db, a, one, two } = await startTeamPair({ clock }));
  const ports = [one.httpPort, two.httpPort];
  person = await mcpClient(ports, "a", await key(db, a, "desk", { role: "admin", human: true }));
  member = await mcpClient(ports, "a", await key(db, a, "phone", { role: "operate", human: true }));
  agent = await mcpClient(ports, "a", await key(db, a, "lead", { role: "admin" }));
  await project(db, a, "m1", "p1");
});
afterAll(() => stopCluster(db, one, two));

const summary = async () => (await person.call<ProjectGetOutput>("project_get", {})).projects?.find((p) => p.projectId === r.projectId);
const kept = async () => (await db.admin<{ merge_mode: string | null }[]>`select merge_mode from project_settings where team_id = ${a} and project_id = 'p1'`)[0]?.merge_mode;

test("a bot tests, then merges until a person's key picks merge, then verify; the summary says it, and an agent is refused", async () => {
  expect((await summary())?.mergeMode).toBeUndefined();
  const refused = await agent.call<Refused>("project_settings_set", { ...r, mergeMode: "verify_after" });
  expect(refused.refused).toMatchObject({ code: "forbidden", message: "Only a person picks how a bot's PRs merge." });
  expect((await agent.call<Refused>("project_set", { ...r, mergeMode: "verify_after" })).refused?.code).toBe("forbidden");
  expect((await person.call<Refused>("project_settings_set", { ...r, mergeMode: "yolo" })).refused?.code).toBe("invalid");
  const set = await person.call<ProjectSettingsSetOutput>("project_settings_set", { ...r, mergeMode: "verify_after" });
  expect(set.next).toStartWith("Each reviewed PR merges once its own CI passes on a fresh rebase, side by side");
  expect((await summary())?.mergeMode).toBe("verify_after");
  expect(await kept()).toBe("verify_after");
  // No train repo yet: nothing requires branches up to date.
  expect(set.settings.upToDate).toBeUndefined();
  const back = await person.call<ProjectSetOutput>("project_set", { ...r, mergeMode: "test_first" });
  expect(back.next).toContain("Ready PRs merge in batches whose combined tree passed CI first.");
  expect((await summary())?.mergeMode).toBeUndefined();
  expect(await kept()).toBeNull();
  const told = await db.admin<{ summary: string }[]>`select data ->> 'summary' as summary from events where team_id = ${a} and type = 'project.settings' order by seq`;
  expect(told.map((e) => e.summary)).toEqual(["p1's PRs merge, then verify now", "p1's PRs are tested, then merged now"]);
});

test("only an admin turns off up-to-date branches, and only on one of the bot's train repos", async () => {
  expect((await member.call<Refused>("project_settings_set", { ...r, upToDateOff: "acme/web" })).refused?.code).toBe("forbidden");
  const none = await person.call<Refused>("project_settings_set", { ...r, upToDateOff: "acme/web" });
  expect(none.refused).toMatchObject({ code: "invalid", message: "acme/web is not one of this bot's repos on its merge train." });
});

