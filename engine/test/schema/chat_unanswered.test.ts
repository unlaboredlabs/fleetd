import { afterAll, beforeAll, expect, test } from "bun:test";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { connect, type Db } from "../../src/db.ts";
import { forget } from "../../src/machines/forget.ts";
import { moveBots } from "../../src/machines/move.ts";
import { erase } from "../../src/projects/erase.ts";
import { STAND_INS } from "../../src/projects/seams.ts";
import { database, project, team, type TestDb } from "../harness.ts";

let db: TestDb;
let one: Db;
let two: Db;

beforeAll(async () => {
  db = await database();
  one = connect(db.pooledUrl, { max: 1, prepare: true });
  two = connect(db.pooledUrl, { max: 1, prepare: true });
});
afterAll(async () => {
  await Promise.all([one.close(), two.close()]);
  await db.drop();
});

test("an unanswered fact belongs to one team's message, moves with its bot and goes with its erase", async () => {
  const first = await team(db, "first");
  const other = await team(db, "other");
  const clock = { now: () => 1_900_000_000_000 };
  await project(db, first, "desk", "shop");
  const queue = (id: string) => one.one(id, (tx) => tx`insert into chat_unanswered (machine_id, project_id, message_id, state, at_ms)
    values ('desk', 'shop', 'm1', 'queued', ${clock.now()})`);
  const facts = (id: string) => two.one(id, (tx) => tx`select machine_id, state, run_id, at_ms from chat_unanswered`);
  await queue(first);
  expect(await facts(other)).toEqual([]);
  await queue(other);
  await two.transaction(first, async (tx) => {
    await tx`insert into chat_unanswered (machine_id, project_id, message_id, state, run_id, at_ms)
      values ('desk', 'shop', 'm1', 'asked', 'run', ${clock.now()}), ('desk', 'gone', 'm1', 'checked', null, 1)
      on conflict (team_id, machine_id, project_id, message_id) do update set state = excluded.state, run_id = excluded.run_id`;
    await moveBots(tx, clock, "desk");
    await forget(tx, "desk");
  });
  expect(await facts(first)).toEqual([{ machine_id: RUNNER_ID, state: "asked", run_id: "run", at_ms: String(clock.now()) }]);
  await one.transaction(first, (tx) => erase(tx, STAND_INS.erasing, { machineId: RUNNER_ID, projectId: "shop" }));
  expect(await facts(first)).toEqual([]);
  expect(await facts(other)).toEqual([{ machine_id: "desk", state: "queued", run_id: null, at_ms: String(clock.now()) }]);
});
