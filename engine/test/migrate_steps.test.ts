// A migration in steps (src/migrate_apply.ts `stepsOf`): what Postgres refuses inside a transaction, an index made
// CONCURRENTLY or a backfill that commits as it goes, each step alone, recorded as applied once the last one ended,
// and every step run again after a try that stopped midway.
import { afterAll, beforeAll, expect, test } from "bun:test";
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
