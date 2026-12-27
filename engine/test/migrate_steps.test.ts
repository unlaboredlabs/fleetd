// A migration in steps (src/migrate_apply.ts `stepsOf`): what Postgres refuses inside a transaction, an index made
// CONCURRENTLY or a backfill that commits as it goes, each step alone, recorded as applied once the last one ended,
// and every step run again after a try that stopped midway.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { SQL } from "bun";
import { FRAME_MIGRATIONS } from "../src/frame_migrations.ts";
import { applyMigrations, stepsOf } from "../src/migrate_apply.ts";
import { database, type TestDb } from "./harness.ts";

let db: TestDb;
beforeAll(async () => {
  db = await database();
}, 120_000);
afterAll(() => db.drop());

test("a migration's steps are what follows each `-- step` line; one without the first line has none", () => {
  expect(stepsOf("CREATE TABLE a (n int);\n-- step\nCREATE TABLE b (n int);")).toBeUndefined();
  expect(stepsOf("-- fleetd-migrate: steps\n-- why it runs in steps\n-- step\nCREATE TABLE a (n int);\n-- step\n-- b's\nCREATE TABLE b (n int);\n-- step\n")).toEqual([
    "CREATE TABLE a (n int);",
    "-- b's\nCREATE TABLE b (n int);",
  ]);
  // A `-- steps` line is no step's start.
  expect(stepsOf("-- fleetd-migrate: steps\n-- step\nSELECT 1; -- steps\n-- steps here\nSELECT 2;")).toEqual(["SELECT 1; -- steps\n-- steps here\nSELECT 2;"]);
  expect(() => stepsOf("-- fleetd-migrate: steps\nCREATE TABLE a (n int);\n-- step\nSELECT 1;")).toThrow("before its first");
  expect(() => stepsOf("-- fleetd-migrate: steps\n-- nothing\n")).toThrow("no step");
});

const STEPS = `-- fleetd-migrate: steps
-- step
CREATE TABLE IF NOT EXISTS steps_rows (n int PRIMARY KEY, filled int);
-- step
INSERT INTO steps_rows (n) SELECT g FROM generate_series(1, 50) g ON CONFLICT DO NOTHING;
-- step
DO $$
DECLARE lo int := 0;
BEGIN
  LOOP
    UPDATE steps_rows SET filled = n * 2 WHERE n > lo AND n <= lo + 20 AND filled IS NULL;
    EXIT WHEN NOT EXISTS (SELECT 1 FROM steps_rows WHERE n > lo + 20);
    COMMIT;
    lo := lo + 20;
  END LOOP;
END $$;
-- step
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM steps_go) THEN RAISE EXCEPTION 'not yet'; END IF; END $$;
-- step
DROP INDEX CONCURRENTLY IF EXISTS steps_rows_filled;
-- step
CREATE INDEX CONCURRENTLY steps_rows_filled ON steps_rows (filled);
`;

test("its steps run outside a transaction, again after a try that stopped, and it is recorded once they all ended", async () => {
  await db.admin`create table steps_go (n int)`;
  const migration = { name: "209901010000_frame_steps", sql: STEPS };
  await expect(applyMigrations(db.adminUrl, [migration])).rejects.toThrow("not yet");
  // What the steps before the failed one did stays: each ended on its own. The migration isn't applied.
  expect(await db.admin`select count(*)::int as n, count(filled)::int as filled from steps_rows`).toEqual([{ n: 50, filled: 50 }]);
  expect(await db.admin`select name from schema_migrations where name = ${migration.name}`).toEqual([]);
  await db.admin`insert into steps_go values (1)`;
  expect(await applyMigrations(db.adminUrl, [migration])).toEqual([migration.name]);
  const [index] = await db.admin<{ valid: boolean }[]>`select i.indisvalid as valid from pg_index i join pg_class c on c.oid = i.indexrelid where c.relname = 'steps_rows_filled'`;
  expect(index?.valid).toBe(true);
  expect(await db.admin`select sum(filled)::int as s from steps_rows`).toEqual([{ s: 2550 }]);
  // Applied: nothing runs again.
  expect(await applyMigrations(db.adminUrl, [migration])).toEqual([]);
});

test("a migration sees every bot's rows, in one transaction or in steps", async () => {
  const says = "CREATE TABLE says_NAME AS SELECT current_setting('fleetd.hidden') AS hidden;";
  await applyMigrations(db.adminUrl, [
    { name: "209901010001_frame_says", sql: says.replace("NAME", "once") },
    { name: "209901010002_frame_says_steps", sql: `-- fleetd-migrate: steps\n-- step\n${says.replace("NAME", "steps")}\n` },
  ]);
  expect(await db.admin`select hidden from says_once union all select hidden from says_steps`).toEqual([{ hidden: "{}" }, { hidden: "{}" }]);
});

test("a step may take longer than the database lets a statement take", async () => {
  await db.admin.unsafe(`alter database ${new URL(db.adminUrl).pathname.slice(1)} set statement_timeout = '300ms'`);
  const slow = { name: "209901010003_frame_slow", sql: "-- fleetd-migrate: steps\n-- step\nDO $$ BEGIN FOR i IN 1..3 LOOP PERFORM pg_sleep(0.2); COMMIT; END LOOP; END $$;\n" };
  expect(await applyMigrations(db.adminUrl, [slow])).toEqual([slow.name]);
});

test("the row rules' migration, stopped midway, runs again: over an index of no use, and past a table that is busy for a while", async () => {
  const rows = FRAME_MIGRATIONS.find((migration) => migration.name.endsWith("_frame_bot_rows"))!;
  const other = await database();
  const reader = new SQL({ url: other.adminUrl, max: 1 });
  try {
    const { admin } = other;
    // As a try leaves it that was cut off as it built the first index, with one table's rule still the old one.
    await admin`delete from schema_migrations where name = ${rows.name}`;
    await admin`update pg_index set indisvalid = false where indexrelid = 'time_spans_commands_seen'::regclass`;
    await admin`create index time_spans_commands on time_spans (team_id)`;
    await admin`alter policy team on tasks using (false) with check (false)`;
    const held = Promise.withResolvers<void>();
    const reading = reader.begin(async (tx) => {
      await tx`select count(*) from tasks`;
      held.resolve();
      await Bun.sleep(1_500);
    });
    await held.promise;
    expect(await applyMigrations(other.adminUrl, [rows])).toEqual([rows.name]);
    await reading;
    const indexes = await admin<{ name: string; valid: boolean }[]>`
      select indexrelid::regclass::text as name, indisvalid as valid from pg_index where indexrelid::regclass::text like 'time_spans%commands%' order by 1`;
    expect(indexes).toEqual([{ name: "time_spans_commands_seen", valid: true }, { name: "time_spans_project_commands_seen", valid: true }]);
    const [policy] = await admin<{ rule: string }[]>`select qual as rule from pg_policies where tablename = 'tasks'`;
    expect(policy!.rule).toContain("fleetd_none_hidden");
  } finally {
    await reader.close();
    await other.drop();
  }
}, 60_000);
