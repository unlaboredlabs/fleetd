// Orders, the checklist and the asks between projects, through `/mcp` of two instances (each request to the next
// instance in turn) and through the functions the lead's channel, a person's stop and automations call, run by
// both instances at once. Two teams hold projects with the same machine, ids and titles, and never see each other's.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { ChecklistRemoveOutput, OrdersBoardOutput, ProjectRef } from "fleetd/contracts";
import type { Tx } from "../../src/area.ts";
import type { Instance } from "../../src/instance.ts";
import { checklistCall } from "../../src/orders/checklist.ts";
import { intake, workstreamGet } from "../../src/orders/workstreams.ts";
import { starts } from "../../src/tasks/launch.ts";
import { instance, key, mcpClient, type TestDb, team, stopCluster, startTeamsPair } from "../harness.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
const AT = "2031-05-06T07:08:09.000Z";
const time = { now: NOW };
const clock = { now: () => time.now };

type Refused = { refused: { code: string; message: string; fix: string } };
type Client = Awaited<ReturnType<typeof mcpClient>>;

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
/** Team a: a person's device, an agent that operates everywhere, a reader of m2 only. Team b: its person. */
let person: Client;
let agent: Client;
let onM2: Client;
let other: Client;

const P1: ProjectRef = { machineId: "m1", projectId: "p1" };
const P2: ProjectRef = { machineId: "m1", projectId: "p2" };
const P3: ProjectRef = { machineId: "m3", projectId: "p3" };

/** A project row as the projects area keeps it; the same machine, ids and titles in both teams. */
async function addProject(teamId: string, r: ProjectRef, title: string): Promise<void> {
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${teamId}, true)`;
    await tx`insert into projects (machine_id, project_id, search, last_activity_at, data) values (${r.machineId}, ${r.projectId}, ${title}, '', ${{ ...r, title }}::jsonb)`;
  });
}

/** Work as the team, on one instance's own pool: what an area's handler runs in. */
const on = <T>(where: Instance, teamId: string, work: (tx: Tx) => Promise<T>) => where.service.db.transaction(teamId, work);
const events = async (teamId: string) =>
  (await db.admin<{ type: string; summary: string }[]>`select type, data ->> 'summary' as summary from events where team_id = ${teamId} order by seq`).map((e) => `${e.type}: ${e.summary}`);
const lead = (r: ProjectRef) => `lead:${r.machineId}/${r.projectId}`;
const order = (r: ProjectRef, text: string, clientRequestId: string, by = lead(r)) => ({ projectRef: r, text, clientRequestId, channel: "lead", by });

beforeAll(async () => {
  ({ db, a, b, one, two } = await startTeamsPair({ clock }));
  const ports = [one.httpPort, two.httpPort];
  person = await mcpClient(ports, "a", await key(db, a, "desk", { role: "admin", human: true }));
  agent = await mcpClient(ports, "a", await key(db, a, "agent", { role: "operate" }));
  onM2 = await mcpClient(ports, "a", await key(db, a, "m2", { role: "operate", machines: ["m2"] }));
  other = await mcpClient(ports, "b", await key(db, b, "desk", { role: "admin", human: true }));
  for (const t of [a, b]) {
    await addProject(t, P1, "Cloud");
    await addProject(t, P2, "Site");
  }
  await addProject(a, P3, "Phone");
});
afterAll(() => stopCluster(db, one, two));

test("two instances opening one request at once open one order, and the next order takes the next number", async () => {
  const [x, y] = await Promise.all([on(one, a, (tx) => intake(tx, clock, order(P1, "Ship the board.\nMore words", "r1"))), on(two, a, (tx) => intake(tx, clock, order(P1, "Ship the board.\nMore words", "r1")))]);
  expect([x.workstreamId, y.workstreamId]).toEqual(["W1", "W1"]);
  expect([x.created, y.created].sort()).toEqual([false, true]);
  expect(await on(two, a, (tx) => intake(tx, clock, order(P1, "Again", "r1")))).toEqual({ workstreamId: "W1", created: false });
  // The same request id in another project is another order; the counter gave nothing away to the race.
  expect(await on(one, a, (tx) => intake(tx, clock, order(P2, "The site", "r1")))).toEqual({ workstreamId: "W2", created: true });
  expect(await on(one, a, (tx) => workstreamGet(tx, "W1"))).toEqual({
    workstreamId: "W1",
    projectRef: P1,
    title: "Ship the board.",
    source: { text: "Ship the board.\nMore words", channel: "lead", by: lead(P1), at: AT },
    state: "open",
    createdAt: AT,
    updatedAt: AT,
  });
  expect(await events(a)).toEqual(["workstream.created: New intent W1: Ship the board.", "workstream.created: New intent W2: The site"]);
  // Each new order wakes its project's lead once, with the intent, and a flush job takes it there.
  const intents = await db.admin<{ project_id: string; workstream: string }[]>`
    select project_id, trigger ->> 'workstreamId' as workstream from lead_triggers where team_id = ${a} and trigger ->> 'kind' = 'intent' order by n`;
  expect(intents.map((i) => `${i.project_id} ${i.workstream}`)).toEqual(["p1 W1", "p2 W2"]);
  expect(await db.admin`select 1 from jobs where team_id = ${a} and kind = 'leads.wake_flush'`).toHaveLength(2);
  // Team b's first order is its own W1.
  expect(await on(two, b, (tx) => intake(tx, clock, order(P1, "B's own", "r1")))).toEqual({ workstreamId: "W1", created: true });
  expect((await on(one, b, (tx) => workstreamGet(tx, "W1")))?.title).toBe("B's own");
  expect(await on(one, a, (tx) => intake(tx, clock, order({ machineId: "m1", projectId: "gone" }, "x", "r2"))).catch((e) => e.message)).toBe("No bot gone on m1.");
});

test("the board shows the orders a key may read, joined with their tasks, from either instance; the other team's are not there", async () => {
  await on(one, a, (tx) => intake(tx, clock, order(P3, "fix: the phone's list. Then more", "r3")));
  await starts(one.service).create(a, { projectRef: P1, workstreamId: "W1", title: "Write the board", kind: "write", prompt: "Write it" });
  await starts(two.service).create(a, { projectRef: P1, workstreamId: "W1", title: "Review it", kind: "review", prompt: "Review it" });
  const board = await agent.call<OrdersBoardOutput>("orders_board", {});
  expect(board.at).toBe(AT);
  expect(board.trains).toEqual([]);
  const lanes = (id: string) => board.orders.find((c) => c.workstreamId === id)?.lanes.map((l) => `${l.role} ${l.status} ${l.title}`);
  expect([lanes("W1"), lanes("W3")]).toEqual([["reviewer queued Review it", "implementer queued Write the board"], []]);
  expect((await person.call<OrdersBoardOutput>("orders_board", { includeDoneSince: "2031-01-01T00:00:00.000Z" })).orders.map((c) => c.workstreamId).sort()).toEqual(["W1", "W2", "W3"]);
  expect((await agent.call<OrdersBoardOutput>("orders_board", { projectRef: P3 })).orders.map((c) => c.workstreamId)).toEqual(["W3"]);
  expect((await onM2.call<OrdersBoardOutput>("orders_board", {})).orders).toEqual([]);
  expect(((await onM2.call<Refused>("orders_board", { projectRef: P1 })) as Refused).refused.code).toBe("forbidden");
  expect((await other.call<OrdersBoardOutput>("orders_board", {})).orders.map((c) => [c.workstreamId, c.title])).toEqual([["W1", "B's own"]]);
});

test("a person takes items off; an agent can't, a gone item is skipped, and another team's ids touch nothing", async () => {
  await on(one, a, (tx) => checklistCall(tx, clock, P1, lead(P1), { items: [{ text: "Merge the board" }, { text: "Tell the person" }] }));
  expect(((await agent.call<Refused>("checklist_remove", { projectRef: P1, ids: [1] })) as Refused).refused.code).toBe("forbidden");
  expect(((await other.call<Refused>("checklist_remove", { projectRef: { machineId: "m3", projectId: "p3" }, ids: [1] })) as Refused).refused.code).toBe("not_found");
  // Team b's own P1 has no item 2: nothing is written there, and team a's list stays.
  expect(await other.call<ChecklistRemoveOutput>("checklist_remove", { projectRef: P1, ids: [2] })).toEqual({ projectRef: P1, items: [] });
  expect(await db.admin`select 1 from checklists where team_id = ${b}`).toHaveLength(0);
  const before = (await events(a)).length;
  const removed = await person.call<ChecklistRemoveOutput>("checklist_remove", { projectRef: P1, ids: [2, 7] });
  expect(removed.items.map((i) => i.id)).toEqual([1]);
  expect((await events(a)).slice(before)).toEqual(["checklist.changed: checklist: 0 of 1 done"]);
  // The lead hears of it at its next wake: a quiet line, through the leads area's wakeLead.
  const lines = await db.admin<{ team_id: string; quiet: boolean; text: string }[]>`
    select team_id, quiet, trigger ->> 'text' as text from lead_triggers where project_id = 'p1' and trigger ->> 'line' = 'quiet'`;
  expect(lines.map((l) => [l.team_id === a, l.quiet])).toEqual([[true, true]]);
  expect(lines[0]?.text).toStartWith("- the human took 1 item off the checklist: 2 ");
  expect((await person.call<ChecklistRemoveOutput>("checklist_remove", { projectRef: P1, ids: [2] })).items.map((i) => i.id)).toEqual([1]);
  expect((await events(a)).length).toBe(before + 1);
  // Ids are never handed out again.
  expect((await on(one, a, (tx) => checklistCall(tx, clock, P1, lead(P1), { items: [{ text: "Next" }] }))).items?.map((i) => i.id)).toEqual([1, 3]);
});
