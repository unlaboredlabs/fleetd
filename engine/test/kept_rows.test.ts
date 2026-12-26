// Rows kept between calls (../src/kept_rows.ts): a call has each row as the database has it at that moment, is sent only
// the rows it lacks, and never one its own team's statement didn't pick.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Tx } from "../src/area.ts";
import type { Instance } from "../src/instance.ts";
import { type KeptRow, keptRows } from "../src/kept_rows.ts";
import { database, instance, project, type TestDb, team, stopCluster, startTeamsPair } from "./harness.ts";

type Row = { title: string; big?: string; list?: { n: number }[] };

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let b: string;

beforeAll(async () => {
  ({ db, a, b, one, two } = await startTeamsPair());
  for (const t of [a, b]) await project(db, t, "m1", "p1");
});
afterAll(() => stopCluster(db, one, two));

const put = (teamId: string, n: number, data: Row, at = two) =>
  at.service.db.transaction(teamId, (tx) => tx`insert into tasks (n, machine_id, project_id, workstream_id, state, data) values (${n}, 'm1', 'p1', 'W1', 'done', ${data}::jsonb)
    on conflict (team_id, n) do update set data = excluded.data`);

/** The tasks as the view has them, and the numbers of those the database sent whole. */
async function read(tx: Tx, view: string, limits?: { view: number; all: number }): Promise<{ rows: Record<string, Row>; sent: string[] }> {
  const kept = keptRows<Row>(tx, view, limits);
  const picked = await tx<KeptRow[]>`select t.key, t.version, ${kept.body(tx`t.key`, tx`t.version`, tx`t.data::text`)} as body
    from (select n::text as key, ${kept.version} as version, n, data from tasks) t order by t.n`;
  return { rows: Object.fromEntries(picked.map((r) => [r.key, kept.take(r)])), sent: picked.flatMap((r) => (r.body === null ? [] : [r.key])) };
}
const on = (teamId: string, view: string, limits?: { view: number; all: number }) => one.service.db.transaction(teamId, (tx) => read(tx, view, limits));

test("only rows that changed are sent again, whichever instance changed them, and one deleted is gone", async () => {
  await put(a, 1, { title: "one" });
  await put(a, 2, { title: "two" });
  expect(await on(a, "v")).toEqual({ rows: { 1: { title: "one" }, 2: { title: "two" } }, sent: ["1", "2"] });
  expect(await on(a, "v")).toEqual({ rows: { 1: { title: "one" }, 2: { title: "two" } }, sent: [] });
  await put(a, 2, { title: "two again" });
  expect(await on(a, "v")).toEqual({ rows: { 1: { title: "one" }, 2: { title: "two again" } }, sent: ["2"] });
  await two.service.db.transaction(a, (tx) => tx`delete from tasks where n = 1`);
  expect(await on(a, "v")).toEqual({ rows: { 2: { title: "two again" } }, sent: [] });
  // The same number again is another row.
  await put(a, 1, { title: "one, new" });
  expect(await on(a, "v")).toEqual({ rows: { 1: { title: "one, new" }, 2: { title: "two again" } }, sent: ["1"] });
});

test("another team's rows of the same numbers are its own, and another view has kept nothing", async () => {
  await put(b, 1, { title: "b's" });
  expect(await on(b, "v")).toEqual({ rows: { 1: { title: "b's" } }, sent: ["1"] });
  expect((await on(a, "v")).rows["1"]).toEqual({ title: "one, new" });
  expect((await on(a, "w")).sent).toEqual(["1", "2"]);
});

test("a row read inside a transaction that rolls back is not kept, and one it wrote is never shown after", async () => {
  await expect(
    one.service.db.transaction(a, async (tx) => {
      await tx`update tasks set data = '{"title":"never"}'::jsonb where n = 1`;
      expect((await read(tx, "v")).rows["1"]).toEqual({ title: "never" });
      throw new Error("back");
    }),
  ).rejects.toThrow("back");
  expect(await on(a, "v")).toEqual({ rows: { 1: { title: "one, new" }, 2: { title: "two again" } }, sent: [] });
});

test("calls at once, some while a row changes, each have one of its states, and the last one the last", async () => {
  await Promise.all(
    Array.from({ length: 12 }, async (_, i) => {
      if (i % 3 === 0) await put(a, 2, { title: `state ${i}` });
      const { rows } = await on(a, "v");
      expect(rows["2"]?.title).toMatch(/^(two again|state \d+)$/);
    }),
  );
  await put(a, 2, { title: "last" });
  expect((await on(a, "v")).rows["2"]).toEqual({ title: "last" });
});

test("a kept row can't be changed by the call that has it", async () => {
  await put(a, 3, { title: "three", list: [{ n: 1 }] });
  const { rows } = await on(a, "v");
  expect(() => rows["3"]!.list!.push({ n: 2 })).toThrow();
  expect(() => ((rows["3"]!.list![0] as { n: number }).n = 2)).toThrow();
});

test("past its size a view drops what it used longest ago, and past all views' the oldest view; the answer stays whole", async () => {
  const big = "x".repeat(1000);
  for (const n of [1, 2, 3]) await put(b, n, { title: `b${n}`, big });
  const limits = { view: 2500, all: 3500 };
  const whole = { 1: { title: "b1", big }, 2: { title: "b2", big }, 3: { title: "b3", big } };
  expect((await on(b, "small", limits)).rows).toEqual(whole);
  const again = await on(b, "small", limits);
  expect(again.rows).toEqual(whole);
  // Two of the three fit.
  expect(again.sent.length).toBe(1);
  await on(b, "small2", limits);
  expect((await on(b, "small", limits)).sent.length).toBe(3);
});
