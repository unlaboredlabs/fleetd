// The tables as the start file makes them (../migrations/start/shared_start.sql): every one keeps teams apart by the
// rules of ../src/schema_check.ts, and none is named in its lists that isn't there.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { SQL } from "bun";
import { SERVICE_ROLE } from "../src/migrate.ts";
import { schemaProblems, SHARED } from "../src/schema_check.ts";
import { database, type TestDb } from "./harness.ts";

let db: TestDb;
beforeAll(async () => {
  db = await database();
});
afterAll(() => db.drop());

test("every table keeps teams apart, and the lists of exceptions name nothing that isn't there", async () => {
  expect(await schemaProblems(db.admin, SERVICE_ROLE, SHARED)).toEqual([]);
});

test("the service reads and writes the rows of the team it names, and none without one", async () => {
  const service = new SQL({ url: db.directUrl, max: 1 });
  try {
    const [team] = await db.admin<{ id: string }[]>`insert into teams (name) values ('a') returning team_id as id`;
    const project = (tx: SQL) => tx`insert into projects (machine_id, project_id, search, last_activity_at, data) values ('m1', 'p1', 'p1', now(), '{}')`;
    await expect(service.begin(project)).rejects.toThrow();
    await service.begin(async (tx) => {
      await tx`select set_config('fleetd.team', ${team!.id}, true), set_config('fleetd.hidden', '{}', true)`;
      await project(tx);
      expect((await tx`select 1 from projects`).length).toBe(1);
    });
    expect((await service`select 1 from projects`).length).toBe(0);
  } finally {
    await service.close();
  }
});
