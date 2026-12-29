// A lead's `decide` and `decisions_search` on two instances: each call goes to the other instance than the one
// before, so what one wrote the other reads. And another person's project's decisions, which every person's search
// finds and another project's lead's doesn't.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Decision, DecisionsRecordOutput } from "fleetd/contracts";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { LEAD_CALLS } from "../../src/decisions/lead_calls.ts";
import type { Instance } from "../../src/instance.ts";
import { instance, key, mcpClient, project, type TestDb, stopCluster, startTeamPair } from "../harness.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => NOW };
const GLOBAL = { kind: "global" } as const;

type Client = Awaited<ReturnType<typeof mcpClient>>;
type Op = keyof typeof LEAD_CALLS;

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let agent: Client;
let m1: Awaited<ReturnType<typeof project>>;
let m2: Awaited<ReturnType<typeof project>>;
let turn = 0;

const lead = (r: { machineId: string; projectId: string }): LeadCaller => ({ projectRef: r, by: `lead:${r.machineId}/${r.projectId}`, agent: { kind: "lead" } });

/** A lead call through the next instance in turn, as the leads area hands it over; a refusal comes back as its JSON. */
async function call(teamId: string, caller: LeadCaller, op: Op, fields: Record<string, unknown>): Promise<Record<string, unknown>> {
  const service = (turn++ % 2 === 0 ? one : two).service;
  try {
    return await LEAD_CALLS[op](service, teamId, caller, { op, ...fields });
  } catch (error) {
    return { refused: (error as { toJSON(): unknown }).toJSON() };
  }
}
const decide = async (teamId: string, caller: LeadCaller, fields: Record<string, unknown>) => (await call(teamId, caller, "decide", fields)).decision as Decision;
const searched = async (teamId: string, caller: LeadCaller, query: string) => ((await call(teamId, caller, "decisions_search", { query })).decisions as Decision[]).map((d) => d.decisionId);

beforeAll(async () => {
  ({ db, a, one, two } = await startTeamPair({ clock }));
  agent = await mcpClient([one.httpPort, two.httpPort], "a", await key(db, a, "agent", { role: "operate" }));
  m1 = await project(db, a, "m1", "p1", "Ship the cloud");
  m2 = await project(db, a, "m2", "p2");
});
afterAll(() => stopCluster(db, one, two));

test("a lead reads the global decisions and its own project's, and is refused another project's", async () => {
  const global = (await agent.call<DecisionsRecordOutput>("decisions_record", { key: "deploy.day", scope: GLOBAL, value: "Deploys go out on Tuesdays" })).decision;
  const theirs = await decide(a, lead(m2.projectRef), { key: "deploy.time", value: "Deploys go out at nine" });
  expect(await searched(a, lead(m2.projectRef), "deploys")).toEqual(expect.arrayContaining([global.decisionId, theirs.decisionId]));
  expect(await searched(a, lead(m1.projectRef), "deploys")).toEqual([global.decisionId]);
  expect((await call(a, lead(m1.projectRef), "decisions_search", { query: global.decisionId })).decisions).toEqual([global]);
  expect((await call(a, lead(m1.projectRef), "decisions_search", { query: theirs.decisionId })).refused).toEqual({
    code: "forbidden",
    message: `${theirs.decisionId} is another bot's decision.`,
    fix: "Search this bot's decisions; ask your lead about another bot's.",
  });
  expect((await call(a, lead(m1.projectRef), "decisions_search", { query: "D999" })).refused).toEqual({ code: "not_found", message: "No decision D999." });
  expect(await call(a, lead(m1.projectRef), "decisions_search", { query: "the and a" })).toEqual({ decisions: [] });
});
