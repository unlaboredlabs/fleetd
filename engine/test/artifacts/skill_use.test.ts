// A skill's last use: a lead or an agent finishes a Skill call on its machine, whose socket instance one holds, and the
// bot's skills_list on the other instance says when, as on a self-hosted hub.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { SkillsListOutput } from "fleetd/contracts";
import type { Instance } from "../../src/instance.ts";
import { executors } from "../../src/tasks/executor/index.ts";
import { database, instance, key, mcpClient, project, type TestDb } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";
import { type Machine, online, session, snapshot } from "../tasks/machine.ts";

let db: TestDb;
let one: Instance;
let two: Instance;
let t: TestTeam;
let m: Machine;
let desk: Awaited<ReturnType<typeof mcpClient>>;
const P1 = { machineId: "devbox", projectId: "p1" };

beforeAll(async () => {
  clock.at = NOW;
  db = await database();
  one = await instance(db, "one", { clock });
  two = await instance(db, "two", { clock });
  t = await fresh(db, "used", [one.httpPort, two.httpPort], one);
  const { workstreamId } = await project(db, t.id, "devbox", "p1");
  // A bot whose home is another computer: its lead moved to this one.
  await project(db, t.id, "laptop", "p2");
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${t.id}, true)`;
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values ('devbox', 'p1', 'th-lead', '2031-01-01T00:00:00.000Z', 1)`;
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation, thread_machine) values ('laptop', 'p2', 'th-moved', '2031-01-01T00:00:00.000Z', 1, 'devbox')`;
    const task = { taskId: "T5", kind: "write", state: "running", title: "Billing", attempt: 1, projectRef: P1, workstreamId, threadRef: { machineId: "devbox", threadId: "t5" } };
    await tx`insert into tasks (n, machine_id, project_id, workstream_id, state, thread_id, data) values (5, 'devbox', 'p1', ${workstreamId}, 'running', 't5', ${task}::jsonb)`;
  });
  desk = await mcpClient([two.httpPort], "used", await key(db, t.id, "desk", { role: "admin", human: true }));
  for (const name of ["by-lead", "by-agent", "by-moved", "by-other", "never"]) {
    await desk.call("skill_set", { scope: "global", name, text: `---\nname: ${name}\ndescription: Does it.\n---\n\n# It\n` });
  }
  m = await online(t, 0, snapshot(1, [session("th-other")]));
  await until(() => executors(one.service).liveHere(t.id, "devbox"), "devbox followed on one");
  await until(async () => (await db.admin`select 1 from threads where team_id = ${t.id} and thread_id = 'th-other'`).length > 0, "the plain session stored");
});
afterAll(async () => {
  m.node.close();
  await t.stop();
  await Promise.all([one.stop(), two.stop()]);
  await db.drop();
});

/** The session's Skill call of `skill`, ended as `status`. */
const ran = (sessionId: string, skill: string, status = "completed") =>
  m.tell(sessionId, { type: "item", id: `${sessionId}-${skill}`, status, startedAt: "2031-05-06T07:08:09.000Z", kind: { type: "tool", toolName: "Skill", input: { skill } } } as never);
/** When the bot last used each skill, as the app reads it. */
async function used(projectRef: { machineId: string; projectId: string }) {
  const { skills } = await desk.call<SkillsListOutput>("skills_list", { projectRef });
  return Object.fromEntries(skills.flatMap((s) => (s.lastUsedAt === undefined ? [] : [[s.name, s.lastUsedAt]])));
}

test("a skill's last use is kept for the bot whose lead or agent ran it, and moves with each use", async () => {
  const at = new Date(NOW).toISOString();
  // A call still running, and a skill of the session's own that fleetd doesn't list, count for nothing.
  ran("th-lead", "fleetd:never", "running");
  ran("th-lead", "never");
  ran("th-lead", "fleetd:by-lead");
  ran("t5", "fleetd:by-agent");
  ran("th-other", "fleetd:by-other");
  // A lead that runs on another computer than its bot's: the use is its bot's, on the bot's own.
  ran("th-moved", "fleetd:by-moved");
  await until(async () => (await db.admin`select 1 from skill_uses where team_id = ${t.id}`).length === 4, "the four uses kept");
  expect(await used(P1)).toEqual({ "by-lead": at, "by-agent": at, "by-other": at });
  expect(await used({ machineId: "laptop", projectId: "p2" })).toEqual({ "by-moved": at });

  clock.at = NOW + 60_000;
  ran("t5", "fleetd:by-lead");
  const later = new Date(NOW + 60_000).toISOString();
  await until(async () => (await used(P1))["by-lead"] === later, "the later use kept");
  expect(await used(P1)).toEqual({ "by-lead": later, "by-agent": at, "by-other": at });
});
