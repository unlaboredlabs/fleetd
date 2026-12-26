// Decisions through `/mcp` of two instances: every call goes to the next instance in turn, so what one wrote the
// other reads, and nothing can sit in an instance's memory.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Decision, DecisionsRecordOutput, DecisionsSearchOutput } from "fleetd/contracts";
import type { Instance } from "../../src/instance.ts";
import { instance, key, mcpClient, project, type TestDb, stopCluster, startTeamPair } from "../harness.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => NOW };
const GLOBAL = { kind: "global" } as const;

type Refused = { refused: { code: string; message: string; fix: string } };
type Client = Awaited<ReturnType<typeof mcpClient>>;

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let ports: number[];
let agent: Client;
let onM1: Client;
let reader: Client;
let m1: Awaited<ReturnType<typeof project>>;
let m2: Awaited<ReturnType<typeof project>>;

beforeAll(async () => {
  ({ db, a, one, two } = await startTeamPair({ clock }));
  ports = [one.httpPort, two.httpPort];
  agent = await mcpClient(ports, "a", await key(db, a, "agent", { role: "operate" }));
  onM1 = await mcpClient(ports, "a", await key(db, a, "m1", { role: "operate", machines: ["m1"] }));
  reader = await mcpClient(ports, "a", await key(db, a, "reader", { role: "read" }));
  m1 = await project(db, a, "m1", "p1", "Ship the cloud");
  m2 = await project(db, a, "m2", "p2");
});
afterAll(() => stopCluster(db, one, two));

const record = async (client: Client, input: { key: string; scope: unknown; value: string; why?: string }) => (await client.call<DecisionsRecordOutput>("decisions_record", input)).decision;
const search = async (client: Client, query: string, more: Record<string, unknown> = {}) => (await client.call<DecisionsSearchOutput>("decisions_search", { query, ...more })).decisions;
const ids = (decisions: Decision[]) => decisions.map((d) => d.decisionId);
const events = (teamId: string, type: string) =>
  db.admin<{ summary: string; machine_id: string | null; project_id: string | null; data: Record<string, unknown> }[]>`
    select data ->> 'summary' as summary, machine_id, data ->> 'projectId' as project_id, data -> 'data' as data from events where team_id = ${teamId} and type = ${type} order by seq`;

test("writes of one key from both instances at once leave one active decision, each superseding the one before", async () => {
  const scope = { kind: "workstream", workstreamId: m1.workstreamId };
  const clients = await Promise.all([0, 1, 2, 3, 4, 5].map(async (i) => await mcpClient(i % 2 ? ports : [...ports].reverse(), "a", await key(db, a, `racer${i}`, { role: "operate" }))));
  const written = await Promise.all(clients.map((client, i) => record(client, { key: "race.winner", scope, value: `racer ${i}` })));
  const rows = await db.admin<{ n: string; state: string; supersedes: string | null }[]>`
    select n, state, data ->> 'supersedes' as supersedes from decisions where team_id = ${a} and key = 'race.winner' order by n`;
  expect(rows.filter((row) => row.state === "active").length).toBe(1);
  expect(rows.at(-1)?.state).toBe("active");
  // A chain: each but the first replaced the one written just before it.
  expect(rows.map((row) => row.supersedes)).toEqual([null, ...rows.slice(0, -1).map((row) => `D${row.n}`)]);
  expect(new Set(ids(written)).size).toBe(6);
  expect((await search(reader, "racer", { scope })).length).toBe(1);
  const told = await events(a, "decision.recorded");
  expect(told.filter((e) => e.data.key === "race.winner").map((e) => [e.machine_id, e.project_id])).toEqual(Array(6).fill(["m1", "p1"]));
});

test("who may write is the hub's rule, and a refused write leaves nothing", async () => {
  const before = await db.admin<{ n: string }[]>`select count(*) as n from decisions where team_id = ${a}`;
  const input = { key: "who.writes", value: "Anyone who operates" };
  expect((await reader.call<Refused>("decisions_record", { ...input, scope: GLOBAL })).refused).toMatchObject({ code: "forbidden", message: "This key lacks the operate role." });
  expect((await onM1.call<Refused>("decisions_record", { ...input, scope: GLOBAL })).refused).toMatchObject({
    code: "forbidden",
    message: "A global decision applies to every machine; this key has no operate grant on all of them.",
  });
  expect((await onM1.call<Refused>("decisions_record", { ...input, scope: { kind: "project", projectRef: m2.projectRef } })).refused.message).toBe("This key has no operate grant on machine m2.");
  expect((await agent.call<Refused>("decisions_record", { ...input, scope: { kind: "project", projectRef: { machineId: "m1", projectId: "nope" } } })).refused).toMatchObject({
    code: "not_found",
    message: "No bot nope on m1.",
  });
  expect((await agent.call<Refused>("decisions_record", { ...input, scope: { kind: "workstream", workstreamId: "W999" } })).refused.code).toBe("not_found");
  expect((await agent.call<Refused>("decisions_record", { key: "Not A Key", scope: GLOBAL, value: "x" })).refused.code).toBe("invalid");
  expect(await db.admin<{ n: string }[]>`select count(*) as n from decisions where team_id = ${a}`).toEqual(before);
});

test("a search keeps to a scope when asked, and to what the key may read", async () => {
  const elsewhere = await record(agent, { key: "deploy.window", scope: { kind: "project", projectRef: m2.projectRef }, value: "Deploys go out on weekday mornings" });
  const here = await record(onM1, { key: "deploy.window", scope: { kind: "project", projectRef: m1.projectRef }, value: "Deploys go out any weekday" });
  expect(ids(await search(agent, "deploys weekday")).sort()).toEqual([elsewhere.decisionId, here.decisionId].sort());
  expect(ids(await search(agent, "deploys weekday", { scope: { kind: "project", projectRef: m2.projectRef } }))).toEqual([elsewhere.decisionId]);
  // A key of m1 only reads m1's projects and the global ones.
  expect(ids(await search(onM1, "deploys weekday"))).toEqual([here.decisionId]);
  expect((await onM1.call<Refused>("decisions_search", { query: "deploys", scope: { kind: "project", projectRef: m2.projectRef } })).refused).toMatchObject({
    code: "forbidden",
    message: "This key has no read grant on machine m2.",
  });
  expect((await agent.call<Refused>("decisions_search", { query: "deploys", scope: { kind: "workstream", workstreamId: "W999" } })).refused).toMatchObject({ code: "not_found", message: "No workstream W999." });
  expect((await search(agent, "deploys weekday", { limit: 1 })).length).toBe(1);
});
