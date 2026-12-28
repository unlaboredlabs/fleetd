// What src/db_traffic.ts counts of the statements a Db runs (src/db.ts), on a real database.
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { connect, type Db, forJob } from "../src/db.ts";
import { dbTraffic, named, SAMPLE } from "../src/db_traffic.ts";
import { database, type TestDb, team } from "./harness.ts";

let db: TestDb;
let service: Db;
let a: string;
const random = spyOn(Math, "random");

beforeAll(async () => {
  db = await database();
  a = await team(db, "a");
  service = connect(db.pooledUrl, { max: 2, prepare: true });
});
afterAll(async () => {
  random.mockRestore();
  await service.close();
  await db.drop();
});

const counted = (name: string) => dbTraffic(1_000).top.find((count) => count.name === name);

test("a statement's name is its verb and its table, never a value of its own", () => {
  expect(named("select a, b from only changes where x = 'secret'")).toBe("from changes");
  expect(named(" insert into\n jobs (kind) values ('secret')")).toBe("insert into jobs");
  expect(named("with was as (select 1 from instances) update instances set a = 1")).toBe("from instances");
  expect(named("COMMIT")).toBe("commit");
});

test("a measured transaction counts what its statements send and get back, by the job it runs for", async () => {
  random.mockReturnValue(0);
  const value = "x".repeat(10_000);
  const write = (kind: string) =>
    forJob(kind, () =>
      service.transaction(a, async (tx) => {
        const scope = tx`${"hub"}`;
        await tx`insert into decisions (key, scope_kind, scope_id, state, source, at_ms, data) values (${kind}, ${scope}, '', 'active', 'person', 0, ${{ value }}::jsonb)`;
        await tx`select data from decisions where key = ${kind}`;
      }));
  await write("test.big");
  const wrote = counted("job test.big · insert into decisions");
  expect(wrote).toMatchObject({ n: SAMPLE, received: 0 });
  expect(wrote?.sent).toBeGreaterThan(SAMPLE * 10_000);
  expect(wrote?.sent).toBeLessThan(SAMPLE * 10_300);
  const read = counted("job test.big · from decisions");
  expect(read?.sent).toBeLessThan(SAMPLE * 200);
  expect(read?.received).toBeGreaterThan(SAMPLE * 10_000);
  expect(read?.received).toBeLessThan(SAMPLE * 10_300);
  // A statement put into another is part of it, not one of its own.
  expect(dbTraffic(1_000).top.filter((count) => count.name.startsWith("job test.big ·")).map((count) => count.name).sort()).toEqual([
    "job test.big · begin", "job test.big · commit", "job test.big · from decisions", "job test.big · insert into decisions", "job test.big · select",
  ]);

  // One not in the sample leaves no count.
  random.mockReturnValue(0.99);
  await write("test.unseen");
  expect(dbTraffic(1_000).top.some((count) => count.name.includes("test.unseen"))).toBe(false);
  random.mockReturnValue(0);
});

test("a statement of no team is counted by the line that made it", async () => {
  expect((await service.sql<{ n: number }[]>`select 1 as n from teams limit 1`)[0]?.n).toBe(1);
  expect(dbTraffic(1_000).top.some((count) => /^\S+:\d+ · from teams$|^unknown · from teams$/.test(count.name))).toBe(true);
  // What the client offers beside a statement works as on the pool itself.
  expect(await service.sql.begin(async (tx) => (await tx<{ n: number }[]>`select 2 as n`)[0]?.n)).toBe(2);
  expect((await service.sql<{ n: number }[]>`select cardinality(${service.sql.array(["a", "b"], "text")}::text[]) as n`)[0]?.n).toBe(2);
});
