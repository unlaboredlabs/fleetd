// names_get: many agents' and orders' titles in one read, each as its own read gives it (task_get, order_get), nothing
// of what the caller may not read, and one statement that finds each by its table's key however busy the team is.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { NamesGetOutput, OrderGetOutput, ProjectRef, TaskGetOutput } from "fleetd/contracts";
import type { Caller, Tx } from "../../src/area.ts";
import type { Instance } from "../../src/instance.ts";
import { namesGet } from "../../src/orders/names.ts";
import { starts } from "../../src/tasks/launch.ts";
import { database, instance, key, mcpClient, project, type TestDb, team, stopCluster } from "../harness.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => NOW };
type Refused = { refused: { code: string; message: string } };
type Client = Awaited<ReturnType<typeof mcpClient>>;

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
/** Team a: a person's device and a reader of m2 only. Team b: its person. */
let person: Client;
let onM2: Client;
let other: Client;
let M1: ProjectRef;
let M2: ProjectRef;
const names = async (who: Client, ids: string[]) => (await who.call<NamesGetOutput>("names_get", { ids })).names;

beforeAll(async () => {
  db = await database();
  a = await team(db, "a");
  const b = await team(db, "b");
  one = await instance(db, "one", { clock });
  two = await instance(db, "two", { clock });
  const ports = [one.httpPort, two.httpPort];
  person = await mcpClient(ports, "a", await key(db, a, "desk", { role: "admin", human: true }));
  onM2 = await mcpClient(ports, "a", await key(db, a, "m2", { role: "operate", machines: ["m2"] }));
  other = await mcpClient(ports, "b", await key(db, b, "desk", { role: "admin", human: true }));
  // Team a: W1 (briefed below), W2 and W3 (closed), T1 to T3. Team b: its own W1, W2 and T1, with other titles.
  M1 = (await project(db, a, "m1", "p1", "fix: the phone's list. Then more")).projectRef;
  M2 = (await project(db, a, "m2", "p2", "@site The site\nand its words")).projectRef;
  await project(db, a, "m1", "p1", "An old order");
  await db.admin`update workstreams set data = data || ${{ brief: { goal: "The list keeps its place. Always" } }}::jsonb where team_id = ${a} and n = 1`;
  await db.admin`update workstreams set state = 'done', data = data || '{"state":"done"}'::jsonb where team_id = ${a} and n = 3`;
  await starts(one.service).create(a, { projectRef: M1, workstreamId: "W1", title: "Write the list", kind: "write", prompt: "Write it" });
  await starts(one.service).create(a, { projectRef: M2, workstreamId: "W2", title: "Review the site", kind: "review", prompt: "Review it" });
  await starts(one.service).create(a, { projectRef: M1, workstreamId: "W3", title: "Look it up: \"why\"", kind: "read", prompt: "Look" });
  await db.admin`update tasks set state = 'done', data = data || '{"state":"done"}'::jsonb where team_id = ${a} and n = 3`;
  const theirs = (await project(db, b, "m1", "p1", "Theirs")).projectRef;
  await project(db, b, "m1", "p1", "Theirs too");
  await starts(one.service).create(b, { projectRef: theirs, workstreamId: "W1", title: "Their agent", kind: "write", prompt: "x" });
});
afterAll(() => stopCluster(db, one, two));

test("agents and orders, open or ended, are named as their own reads name them, once each, in the order asked", async () => {
  const got = await names(person, ["T3", "W2", "T1", "W1", "W2", "T2", "W3"]);
  expect(got).toEqual([
    { id: "T3", projectRef: M1, title: 'Look it up: "why"' },
    { id: "W2", projectRef: M2, title: "The site" },
    { id: "T1", projectRef: M1, title: "Write the list" },
    { id: "W1", projectRef: M1, title: "The list keeps its place" },
    { id: "T2", projectRef: M2, title: "Review the site" },
    { id: "W3", projectRef: M1, title: "An old order" },
  ]);
  for (const { id, projectRef, title } of got) {
    const own = id.startsWith("T") ? (await person.call<TaskGetOutput>("task_get", { taskId: id })).task : (await person.call<OrderGetOutput>("order_get", { workstreamId: id })).order;
    expect({ projectRef: own.projectRef, title: own.title }).toEqual({ projectRef, title });
  }
  expect(await names(person, [])).toEqual([]);
});

test("an id of no one's, of another team or on a machine the caller can't read is left out, as if it didn't exist", async () => {
  // T2, T3 and W3 are team a's alone; T1 and W1 are each team's own.
  expect(await names(other, ["T1", "T2", "T3", "W1", "W3"])).toEqual([
    { id: "T1", projectRef: { machineId: "m1", projectId: "p1" }, title: "Their agent" },
    { id: "W1", projectRef: { machineId: "m1", projectId: "p1" }, title: "Theirs" },
  ]);
  expect((await names(onM2, ["T1", "T2", "W1", "W2", "W3"])).map((n) => n.id)).toEqual(["T2", "W2"]);
  // Never made, and numbers past what a row can have.
  expect(await names(person, ["T999999", "W999999", "T99999999999999999999", `W${"9".repeat(40)}`])).toEqual([]);
});

test("at most 500 ids, and only agents and orders", async () => {
  const many = Array.from({ length: 500 }, (_, i) => `T${i + 1}`);
  expect((await names(person, many)).map((n) => n.id)).toEqual(["T1", "T2", "T3"]);
  for (const ids of [[...many, "T501"], ["D1"], ["T0"], ["T1,2"], ["w1"]]) {
    expect((await person.call<Refused>("names_get", { ids })).refused).toMatchObject({ code: "invalid" });
  }
});

test("a full call on a busy team is one statement that finds each name by its table's key", async () => {
  const busy = await team(db, "busy");
  await project(db, busy, "m1", "p1");
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${busy}, true)`;
    // Rows as wide as real ones: a prompt and a result, stored out of line.
    await tx`insert into tasks (n, machine_id, project_id, workstream_id, state, data)
      select n, 'm1', 'p1', 'W1', 'done', jsonb_build_object('taskId', 'T' || n, 'title', 'Agent ' || n, 'prompt', n || wide)
      from generate_series(1, 20000) n, (select string_agg(md5(i::text), '') as wide from generate_series(1, 200) i) w`;
    await tx`insert into workstreams (n, machine_id, project_id, state, data)
      select n, 'm1', 'p1', 'done', jsonb_build_object('workstreamId', 'W' || n, 'title', 'Order ' || n, 'brief', jsonb_build_object('goal', 'Goal ' || n)) from generate_series(2, 5000) n`;
  });
  await db.admin.unsafe("analyze tasks, workstreams");
  const ids = Array.from({ length: 500 }, (_, i) => (i % 2 === 0 ? `T${i * 39 + 1}` : `W${i * 9 + 1}`));
  const caller: Caller = { keyId: "K-busy", name: "busy", prefix: "", grants: [{ role: "read", machines: "*" }], createdAt: new Date(NOW).toISOString() };
  await one.service.db.transaction(busy, async (tx: Tx) => {
    const sent: { text: string; values: unknown[] }[] = [];
    const watched = new Proxy(tx, {
      apply(target, self, [strings, ...values]: [TemplateStringsArray, ...unknown[]]) {
        sent.push({ text: strings.reduce((text, part, i) => `${text}$${i}${part}`), values });
        return Reflect.apply(target, self, [strings, ...values]);
      },
    });
    const { names: got } = await namesGet(watched, caller, { ids });
    expect(got.map((n) => n.title)).toEqual(ids.map((id) => (id.startsWith("T") ? `Agent ${id.slice(1)}` : `Goal ${id.slice(1)}`)));
    expect(sent).toHaveLength(1);
    const { text, values } = sent[0] as (typeof sent)[number];
    const plan = async (explain: string, of: unknown[] = []) => (await tx.unsafe(`explain (${explain}) ${text}`, of)).map((r: Record<string, string>) => r["QUERY PLAN"]).join("\n");
    // As run now, and as Postgres plans it for any ids once it has run a few times.
    for (const shown of [await plan("analyze, costs off", values), await plan("generic_plan, costs off")]) {
      expect(shown).toContain("tasks_pkey");
      expect(shown).toContain("workstreams_pkey");
      expect(shown).not.toMatch(/Seq Scan|Rows Removed/);
    }
  });
}, 30_000);
