// A deleted bot's rows, table by table: every table with a `machine_id` and a `project_id` is one the delete clears
// of the bot or one it keeps, named with why. Deleting a bot clears each of those tables of that bot alone: another bot
// on its machine, the bot of the same id on another machine and another team's bot of the same ids keep every row.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Instance } from "../../src/instance.ts";
import { BOT_KEEPS, erase } from "../../src/projects/erase.ts";
import { STAND_INS } from "../../src/projects/seams.ts";
import { projectForget } from "../../src/projects/store.ts";
import { DELIVER_JOB } from "../../src/vault/deliver.ts";
import { hostTable, startOne, stopCluster, team, type TestDb } from "../harness.ts";
import { botsBeside, botTables, CLEARED, fillAll, wrongAfter } from "./bot_tables.ts";

let db: TestDb;
let one: Instance;

beforeAll(async () => {
  ({ db, one } = await startOne());
});
afterAll(() => stopCluster(db, one));

/** Those a self-hosted fleetd has too: a host service checks its own beside them. */
const tables = async () => (await botTables(db)).filter((table) => !hostTable(table));

test("every table with a machine_id and a project_id is one a bot's delete clears or keeps", async () => {
  const known = new Set<string>([...CLEARED, ...BOT_KEEPS]);
  expect((await tables()).filter((table) => !known.has(table))).toEqual([]);
  // No table is in both: a kept one is never cleared.
  expect(BOT_KEEPS.filter((table) => CLEARED.has(table))).toEqual([]);
});

test("a deleted bot's rows go from every table its delete clears; another bot on its machine, its id on another machine and another team keep theirs", async () => {
  const gone = { machineId: "m1", projectId: "p1" };
  const bots = botsBeside(await team(db, "a"), await team(db, "b"), gone);
  const filled = await fillAll(db, (await tables()).filter((table) => CLEARED.has(table)), bots);
  await one.service.db.transaction(bots[0].teamId, async (tx) => {
    await erase(tx, STAND_INS.erasing, gone);
    await projectForget(tx, gone);
  });
  expect(await wrongAfter(db, filled, bots)).toEqual([]);
});

test("a deleted bot's variables go, the trash too, with what its files held of them; each machine that holds one elsewhere gets a delivery pass", async () => {
  const a = await team(db, "vars");
  const gone = { machineId: "m1", projectId: "p1" };
  const item = async (id: string, machineId: string, projectId: string, more: { meta?: object; deleted?: number; scope?: string; order?: string } = {}) => {
    await db.admin`insert into vault_items (team_id, item_id, kind, scope, machine_id, project_id, workstream_id, env_name, label, meta, sealed, key_id, version, created_ms, created_by, updated_ms, updated_by, deleted_ms)
      values (${a}, ${id}, 'env', ${more.scope ?? "project"}, ${machineId}, ${projectId}, ${more.order ?? null}, ${id.toUpperCase()}, ${id}, ${JSON.stringify(more.meta ?? {})}, ${Buffer.from("sealed")}, 'k1', 1, 1, 'p_aaaaaaaa', 1, 'p_aaaaaaaa', ${more.deleted ?? null})`;
  };
  await item("own", "m1", "p1");
  await item("ordered", "m1", "p1", { scope: "order", order: "W1" });
  await item("trashed", "m1", "p1", { deleted: 5 });
  await item("shared", "m1", "p1", { meta: { usedBy: [{ machineId: "m2", projectId: "p9" }] } });
  // Another bot's on its machine, shared with the bot deleted: its owner keeps it.
  await item("theirs", "m1", "p2", { meta: { usedBy: [gone] } });
  await item("elsewhere", "m2", "p1");
  // Its own files hold its variables; so do the file of a bot one is shared with, a repo's checkout it holds with another
  // bot (`repo`), for its order too, and a machine that never took the trashed one back.
  const held = [
    ["own", "m1", "project:p1"], ["shared", "m1", "project:p1"], ["ordered", "m1", "order:p1/W1"], ["shared", "m2", "project:p9"], ["own", "m1", "project:repo"],
    ["ordered", "m1", "order:repo/W1"], ["trashed", "m3", "project:p9"], ["theirs", "m1", "project:p2"], ["elsewhere", "m2", "project:p1"],
  ] as const;
  for (const [itemId, machineId, target] of held) {
    await db.admin`insert into vault_deliveries (team_id, item_id, machine_id, target, version, at_ms) values (${a}, ${itemId}, ${machineId}, ${target}, 1, 1)`;
  }

  const passes = await one.service.db.transaction(a, async (tx) => {
    await erase(tx, STAND_INS.erasing, gone);
    await projectForget(tx, gone);
    return await tx<{ machine: string }[]>`select data ->> 'machineId' as machine from jobs where kind = ${DELIVER_JOB} order by 1`;
  });

  const items = await db.admin<{ item_id: string }[]>`select item_id from vault_items where team_id = ${a} order by item_id`;
  expect(items.map((row) => row.item_id)).toEqual(["elsewhere", "theirs"]);
  const left = await db.admin<{ item_id: string; machine_id: string; target: string }[]>`select item_id, machine_id, target from vault_deliveries where team_id = ${a} order by item_id, machine_id, target`;
  // What other bots' files and orders hold of them is on record by name, for each machine's pass to take back.
  expect(left.map((row) => `${row.item_id} on ${row.machine_id} in ${row.target}`)).toEqual([
    "elsewhere on m2 in project:p1",
    "gone:ORDERED on m1 in order:repo/W1",
    "gone:OWN on m1 in project:repo",
    "gone:SHARED on m2 in project:p9",
    "gone:TRASHED on m3 in project:p9",
    "theirs on m1 in project:p2",
  ]);
  // Each machine that holds one gets a pass.
  expect([...new Set(passes.map((row) => row.machine))]).toEqual(["m1", "m2", "m3"]);
});
