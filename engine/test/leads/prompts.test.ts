// Prompts through `/mcp` of two instances: an edit saved through one is what the other resolves, a team's edits are
// its own, and the step at start runs once per team and release however many instances start.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { PromptGetOutput, PromptSetOutput } from "fleetd/contracts";
import type { Instance } from "../../src/instance.ts";
import { key, mcpClient, project, type TestDb, team, stopCluster, startTeamsPair } from "../harness.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => NOW };

type Refused = { refused: { code: string; message: string; fix: string } };
type Client = Awaited<ReturnType<typeof mcpClient>>;

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
let at: number[];
let owner: Client;
let agent: Client;
/** Team b's owner. */
let other: Client;
const P1 = { machineId: "m1", projectId: "p1" };

beforeAll(async () => {
  ({ db, a, b, one, two } = await startTeamsPair({ clock }));
  at = [one.httpPort, two.httpPort];
  owner = await mcpClient(at, "a", await key(db, a, "desk", { role: "admin", human: true }));
  agent = await mcpClient(at, "a", await key(db, a, "agent", { role: "operate" }));
  other = await mcpClient(at, "b", await key(db, b, "desk", { role: "admin", human: true }));
  await project(db, a, "m1", "p1");
  await project(db, b, "m1", "p1");
});
afterAll(() => stopCluster(db, one, two));

const get = (client: Client, input: Record<string, unknown>) => client.call<PromptGetOutput & Partial<Refused>>("prompt_get", input);
const put = (client: Client, input: Record<string, unknown>) => client.call<PromptSetOutput & Partial<Refused>>("prompt_set", input);
const events = (teamId: string, type: string) =>
  db.admin<{ summary: string; data: Record<string, unknown> }[]>`
    select data ->> 'summary' as summary, data -> 'data' as data from events where team_id = ${teamId} and type = ${type} order by seq`;

test("prompt edits stay in their team and refuse operating agents", async () => {
  await put(owner, { id: "chat.human", scope: "global", text: "Team a's words." });
  expect((await get(other, { id: "chat.human" })).prompt?.scope).toBe("default");
  await put(other, { id: "chat.human", scope: "global", text: "Team b's words." });
  expect((await get(owner, { id: "chat.human" })).prompt?.effective.text).toBe("Team a's words.");
  expect((await get(other, { id: "chat.human" })).prompt?.effective.text).toBe("Team b's words.");
  expect(await events(b, "prompt.changed")).toHaveLength(1);
  expect((await put(agent, { id: "lead.voice", scope: "global", text: "x" })).refused?.code).toBe("forbidden");
  expect((await put(agent, { id: "lead.voice", scope: "project", projectRef: P1, text: "x" })).refused?.code).toBe("forbidden");
});

test("retired instructions prompt is omitted from prompt_get and refused by prompt_set and project_setup", async () => {
  const list = await get(owner, {});
  expect(list.prompts?.some((p) => p.id === "instructions")).toBe(false);
  expect((await get(owner, { id: "instructions" })).refused?.code).toBe("not_found");
  expect((await put(owner, { id: "instructions", scope: "global", text: "Always use model A" })).refused?.code).toBe("not_found");
  expect((await put(owner, { id: "instructions", scope: "project", projectRef: P1, text: "Run tests" })).refused?.code).toBe("not_found");

  const { leadCalls } = await import("../../src/projects/calls.ts");
  const lead = { threadId: "lead-thread", projectRef: P1, by: "lead:m1/p1", agent: { kind: "lead" as const } };
  await expect(
    leadCalls({} as never).project_setup!(one.service, a, lead, { op: "project_setup", instructions: "Always use model A" } as never),
  ).rejects.toThrow(/memory/i);
});
