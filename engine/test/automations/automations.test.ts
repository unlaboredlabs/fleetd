// Automations through `/mcp` and their webhook on two instances: every call goes to the next instance in turn, so
// what one wrote the other reads. Schedules are jobs any instance may claim: with both instances running their jobs
// on one injected clock, a schedule runs once per time it comes due, and once when the instance that claimed it dies.
//
// The clock is a fixed day in 2025: the jobs table's due times are the database's, so a schedule's job is due at
// once in database time, and the injected clock alone says whether the schedule is.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Automation, AutomationCreateOutput, AutomationListOutput, AutomationRun, AutomationRunOutput, AutomationRunsOutput } from "fleetd/contracts";
import type { Instance } from "../../src/instance.ts";
import { closeOrder } from "../../src/orders/workstreams.ts";
import { BASE_DOMAIN, CALLER_HEADER, database, instance, key, mcpClient, project, type TestDb, team, stopCluster } from "../harness.ts";
import { area, type Seen } from "./stand_ins.ts";

/** Monday 6 January 2025, 08:59 in Berlin. */
let now = Date.UTC(2025, 0, 6, 7, 59);
const clock = { now: () => now };

type Refused = { refused: { code: string; message: string } };
type Client = Awaited<ReturnType<typeof mcpClient>>;

const seen: Seen = { orders: [], started: [] };
let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
let ports: number[];
let person: Client;
let agent: Client;
let reader: Client;
let other: Client;
const ref = { machineId: "m1", projectId: "p1" };

beforeAll(async () => {
  db = await database();
  [a, b] = [await team(db, "a"), await team(db, "b")];
  one = await instance(db, "one", { clock, areas: [area(seen)] });
  two = await instance(db, "two", { clock, areas: [area(seen)] });
  ports = [one.httpPort, two.httpPort];
  person = await mcpClient(ports, "a", await key(db, a, "desk", { role: "admin", human: true }));
  agent = await mcpClient(ports, "a", await key(db, a, "agent", { role: "operate" }));
  reader = await mcpClient(ports, "a", await key(db, a, "reader", { role: "read" }));
  other = await mcpClient(ports, "b", await key(db, b, "desk", { role: "admin", human: true }));
  await project(db, a, "m1", "p1", "Ship the cloud");
  await project(db, b, "m1", "p1", "Theirs");
});
afterAll(() => stopCluster(db, one, two));

const create = (client: Client, input: Record<string, unknown>) => client.call<AutomationCreateOutput>("automation_create", { projectRef: ref, ...input });
const runsOf = async (client: Client, automationId: string) => (await client.call<AutomationRunsOutput>("automation_runs", { automationId, limit: 100 })).runs;
const hook = (port: number, url: string, body: string, from = "198.51.100.7", host = `a.${BASE_DOMAIN}`) =>
  fetch(`http://127.0.0.1:${port}${new URL(url).pathname}`, { method: "POST", headers: { Host: host, [CALLER_HEADER]: from }, body });
/** Both instances run their due jobs at the same moment, twice: what one claims the other doesn't. */
const tick = async () => {
  await Promise.all([one.jobs(), two.jobs()]);
  await Promise.all([one.jobs(), two.jobs()]);
};
/** The project's lead closes the order, through the orders area: what waited for it goes in a job. */
const endOrder = (teamId: string, workstreamId: string) =>
  one.service.db.transaction(teamId, (tx) => closeOrder(tx, clock, ref, workstreamId, "done here", "lead:m1/p1"));

test("another team sees none of it: its ids are as unknown as ids nobody holds, and its webhook doesn't open on another address", async () => {
  const mine = await create(agent, { name: "Ours", prompt: "p", webhook: true, clientRequestId: "iso" });
  expect((await other.call<AutomationListOutput>("automation_list", { projectRef: ref })).automations).toEqual([]);
  for (const tool of ["automation_run", "automation_rotate", "automation_delete"]) {
    const theirs = await other.call<Refused>(tool, { automationId: mine.automation.automationId });
    const nobodys = await other.call<Refused>(tool, { automationId: "au_nobodyhasthis" });
    expect(theirs.refused.code).toBe("not_found");
    expect(theirs.refused.message.replace(mine.automation.automationId, "X")).toBe(nobodys.refused.message.replace("au_nobodyhasthis", "X"));
  }
  const onB = await hook(one.httpPort, mine.webhookUrl as string, "{}", "203.0.113.1", `b.${BASE_DOMAIN}`);
  expect(onB.status).toBe(404);
  expect(await db.admin`select 1 from automation_runs where team_id = ${b}`).toEqual([]);
  await agent.call("automation_delete", { automationId: mine.automation.automationId });
});

test("Run now opens an order once, though two instances are asked at the same moment, and the lead is started after", async () => {
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, 'p_aaaaaaaa', 'Ada', 'admin', 1)`;
  const creator = await mcpClient(ports, "a", await key(db, a, "creator", { role: "admin", human: true, person: "p_aaaaaaaa" }));
  const made = await create(creator, { name: "Release notes", prompt: "Write them.", clientRequestId: "c2" });
  const id = made.automation.automationId;
  const second = await mcpClient([...ports].reverse(), "a", await key(db, a, "second", { role: "operate" }));
  const [x, y] = await Promise.all([agent.call<AutomationRunOutput>("automation_run", { automationId: id }), second.call<AutomationRunOutput>("automation_run", { automationId: id })]);
  const states = [x.run.state, y.run.state].sort();
  expect(states).toEqual(["running", "skipped"]);
  const ran = [x, y].find((o) => o.run.state === "running")?.run as AutomationRun;
  expect(ran.workstreamId).toMatch(/^W\d+$/);
  const [opened] = await db.admin`select data from workstreams where team_id = ${a} and 'W' || n = ${ran.workstreamId}`;
  expect(opened.data.startedBy).toEqual({ personId: "p_aaaaaaaa", name: "Ada" });
  expect(seen.orders.filter((o) => o.by === `automation:${id}`).length).toBe(1);
  expect(seen.orders.at(-1)?.text).toContain(`Release notes\nFrom automation ${id} (run ${ran.runId}, started by Run now).`);
  expect(seen.started.length).toBe(0);
  await tick();
  // The job hands the lead's start over and tells its answer once it has one.
  const told = async () =>
    (await db.admin<{ summary: string }[]>`select data ->> 'summary' as summary from events where team_id = ${a} and type = 'automation.run' order by seq`).map((e) => e.summary);
  for (let i = 0; i < 100 && !(await told()).some((s) => s.includes("the lead started with it")); i++) await Bun.sleep(20);
  expect(seen.started).toEqual([ref]);
  expect(await told()).toContain(`Automation “Release notes” ran by Run now: opened ${ran.workstreamId}; the lead started with it`);
  // Once its order ends, the run is done.
  await endOrder(a, ran.workstreamId as string);
  expect((await runsOf(reader, id)).find((r) => r.runId === ran.runId)?.state).toBe("done");
});

test("a schedule fires once per time it comes due, in its zone, whichever instance claims it", async () => {
  const made = await create(agent, { name: "Standup", prompt: "Collect updates.", schedule: { cron: "0 9 * * 1-5", tz: "Europe/Berlin" }, clientRequestId: "c3" });
  const id = made.automation.automationId;
  expect(made.automation.nextRunAt).toBe("2025-01-06T08:00:00.000Z");
  await tick();
  expect(await runsOf(reader, id)).toEqual([]);
  now = Date.UTC(2025, 0, 6, 8, 0, 20);
  await tick();
  const first = await runsOf(reader, id);
  expect(first.map((r) => [r.trigger, r.state, r.scheduledAt])).toEqual([["schedule", "running", "2025-01-06T08:00:00.000Z"]]);
  const listed = (await reader.call<AutomationListOutput>("automation_list", { projectRef: ref })).automations.find((x) => x.automationId === id) as Automation;
  expect(listed.nextRunAt).toBe("2025-01-07T08:00:00.000Z");
  await endOrder(a, first[0]?.workstreamId as string);
  // The next day's, and only that one, however often both instances look.
  now = Date.UTC(2025, 0, 7, 8, 1);
  await tick();
  await tick();
  expect((await runsOf(reader, id)).map((r) => r.scheduledAt)).toEqual(["2025-01-07T08:00:00.000Z", "2025-01-06T08:00:00.000Z"]);
  await agent.call("automation_pause", { automationId: id, paused: true });
});

test("a wrong id and a wrong secret answer the same, too many from one address are refused, and a rotated URL stops at once", async () => {
  const made = await create(person, { name: "Guarded", prompt: "p", webhook: true, clientRequestId: "c6" });
  const id = made.automation.automationId;
  const url = made.webhookUrl as string;
  const wrongSecret = url.replace(/[^/]+$/, "x".repeat(43));
  const wrongId = url.replace(id, "au_nobodyhasthis");
  const answers = await Promise.all([hook(one.httpPort, wrongSecret, "{}", "192.0.2.10"), hook(two.httpPort, wrongId, "{}", "192.0.2.11")]);
  expect(answers.map((r) => r.status)).toEqual([404, 404]);
  expect(await answers[0]?.text()).toBe(await answers[1]?.text());
  // Five wrong from one address, on either instance, and the sixth wrong one is refused; the right URL, checked
  // first, still starts its run from there.
  for (let i = 0; i < 4; i++) expect((await hook(ports[i % 2] as number, wrongSecret, "{}", "192.0.2.10")).status).toBe(404);
  expect((await hook(two.httpPort, wrongId, "{}", "192.0.2.10")).status).toBe(429);
  expect((await hook(two.httpPort, url, "{}", "192.0.2.10")).status).toBe(202);
  expect((await hook(one.httpPort, url, "{}", "192.0.2.12")).status).toBe(202);
  // Rotated on one instance: the old URL is refused by the other at once.
  const rotated = await person.call<{ webhookUrl: string }>("automation_rotate", { automationId: id });
  expect((await hook(ports[1] as number, url, "{}", "192.0.2.13")).status).toBe(404);
  // A body past 16 KiB is refused.
  expect((await hook(one.httpPort, rotated.webhookUrl, "x".repeat(16 * 1024 + 1), "192.0.2.14")).status).toBe(413);
});
