// A project's lead starting on two instances: two lead_start calls at once launch one thread, a fresh start launches
// the next session, and what the lead started with is pinned. The launch is a fake that records it (no node, no
// `claude`); on the executor's own launch, a machine that isn't linked answers as the hub's offline machine.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { LeadStartInput, LeadStartOutput, SessionPromptGetOutput } from "fleetd/contracts";
import type { Instance } from "../../src/instance.ts";
import { type LaunchInput, ports, STARTS } from "../../src/leads/ports.ts";
import { instance, key, mcpClient, project, type TestDb, team, stopCluster, startTeamsPair } from "../harness.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => NOW };

type Refused = { refused: { code: string; message: string; fix?: string } };
type Client = Awaited<ReturnType<typeof mcpClient>>;

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
let agent: Client;
let reader: Client;
let other: Client;
const launched: { team: string; machineId: string; input: LaunchInput; role: string }[] = [];
const P1 = { machineId: "m1", projectId: "p1" };

async function describeProject(teamId: string, projectId: string, extra: Record<string, unknown> = {}): Promise<void> {
  await db.admin`update projects set data = ${{ machineId: "m1", projectId, title: `Project ${projectId}`, workspaceRoot: `/work/${projectId}`, kind: "project", repos: [], ...extra }}::jsonb
    where team_id = ${teamId} and machine_id = 'm1' and project_id = ${projectId}`;
}

beforeAll(async () => {
  ({ db, a, b, one, two } = await startTeamsPair({ clock }));
  for (const inst of [one, two]) {
    ports(inst.service).starts = {
      ...STARTS,
      launch: async (_service, teamId, machineId, input, role) => {
        launched.push({ team: teamId, machineId, input, role });
        // Long enough for a second start to arrive while this one launches.
        await Bun.sleep(150);
        return `th-${launched.length}`;
      },
    };
  }
  const at = [one.httpPort, two.httpPort];
  agent = await mcpClient(at, "a", await key(db, a, "agent", { role: "operate" }));
  reader = await mcpClient(at, "a", await key(db, a, "reader", { role: "read" }));
  other = await mcpClient(at, "b", await key(db, b, "agent", { role: "operate" }));
  for (const [teamId, p] of [
    [a, "p1"],
    [a, "kept"],
    [a, "new"],
    [b, "p1"],
  ] as const) {
    await project(db, teamId, "m1", p, `Order of ${p}`);
    await describeProject(teamId, p);
  }
  // Archived as the projects area keeps it: in the bot's settings, not its row.
  await db.admin`insert into project_settings (team_id, machine_id, project_id, archived_ms) values (${a}, 'm1', 'kept', ${Date.parse("2031-01-01T00:00:00.000Z")})`;
});
afterAll(() => stopCluster(db, one, two));

const startLead = (client: Client, input: LeadStartInput) => client.call<LeadStartOutput & Partial<Refused>>("lead_start", input);

test("two lead_start calls at once, on two instances, launch one lead; the second finds it", async () => {
  const [first, second] = await Promise.all([startLead(agent, P1), startLead(agent, P1)]);
  expect(launched).toHaveLength(1);
  expect(first?.threadId).toBe("th-1");
  expect(second?.threadId).toBe("th-1");
  expect(first).toMatchObject({ projectRef: P1, sessionGeneration: 0, startedAt: "2031-05-06T07:08:09.000Z", state: "starting" });
  const [launch] = launched;
  expect(launch).toMatchObject({ team: a, machineId: "m1", role: "lead", input: { projectId: "p1", runtimeMode: "full-access", profile: "high", title: "fleetd lead: Project p1" } });
  expect(launch?.input.prompt).toStartWith("# bot Project p1, 2031-05-06T07:08:09.000Z");
  expect(launch?.input.systemPrompt).toContain("## Automations");
  expect(launch?.input.clientRequestId).toBe(`fleetd-lead:${a}:m1/p1:0:${NOW}`);
  // What it started with is pinned, and either instance answers it.
  const { session } = await reader.call<SessionPromptGetOutput>("session_prompt_get", { machineId: "m1", threadId: "th-1" });
  expect(session.text).toBe(`${launch?.input.systemPrompt?.trimEnd()}\n\n${launch?.input.prompt}`);
  const [event] = await db.admin<{ summary: string; data: Record<string, unknown> }[]>`
    select data ->> 'summary' as summary, data -> 'data' as data from events where team_id = ${a} and type = 'lead.started'`;
  expect(event).toEqual({ summary: "Lead of Project p1 started (session 0)", data: { sessionGeneration: 0, profile: "high", promptRef: expect.stringMatching(/^lead\.start@/), textSha: expect.any(String) } });
  // Started again, it is the lead it has.
  expect((await startLead(agent, P1)).threadId).toBe("th-1");
  expect(launched).toHaveLength(1);
});

test("refusals are the hub's: a role, an archived project, an unknown one, a restart with no lead", async () => {
  expect((await startLead(reader, P1)).refused).toMatchObject({ code: "forbidden", message: "This key lacks the operate role." });
  expect((await startLead(agent, { machineId: "m1", projectId: "kept" })).refused).toEqual({
    code: "invalid",
    message: "Project kept is archived: its lead doesn't start.",
    fix: "Bring it back with project_archive (archived false) or in the app; a message waits until then.",
  });
  expect((await startLead(agent, { machineId: "m1", projectId: "gone" })).refused).toMatchObject({ code: "not_found", message: "No bot gone on m1." });
  expect((await startLead(agent, { machineId: "m1", projectId: "new", fresh: true })).refused).toEqual({
    code: "not_found",
    message: "Bot new on m1 has no lead to restart.",
    fix: "Call lead_start first.",
  });
});

test("another team's project of the same name has its own lead; on the executor's launch, a machine not linked is offline", async () => {
  const theirs = await startLead(other, P1);
  expect(theirs.threadId).toStartWith("th-");
  expect(launched.at(-1)?.team).toBe(b);
  ports(one.service).starts = STARTS;
  ports(two.service).starts = STARTS;
  await project(db, b, "m1", "p2");
  await describeProject(b, "p2");
  expect((await startLead(other, { machineId: "m1", projectId: "p2" })).refused).toEqual({
    code: "machine_offline",
    message: "Machine m1 is offline.",
    fix: expect.any(String),
  });
});
