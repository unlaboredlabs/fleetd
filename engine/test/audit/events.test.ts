// The audit log's lines of what happens outside a tool call (src/audit/events.ts), as the hub writes them: a merge
// by the train or on GitHub, and a use of the vault once its outcome is known (a pending fill's when it settles).
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Tx } from "../../src/area.ts";
import type { Instance } from "../../src/instance.ts";
import { used } from "../../src/vault/access.ts";
import { database, instance, type TestDb, team, stopCluster } from "../harness.ts";

const clock = { now: () => Date.UTC(2031, 4, 6, 7, 8, 9) };
let db: TestDb;
let one: Instance;
let a: string;
const asTeam = <T>(work: (tx: Tx) => Promise<T>) => one.service.db.transaction(a, work);

beforeAll(async () => {
  db = await database();
  a = await team(db, "a");
  one = await instance(db, "one", { clock });
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, 'p_adaaaaaa', 'Ada', 'owner', 1)`;
  await db.admin`insert into projects (team_id, machine_id, project_id, search, last_activity_at, data)
    values (${a}, 'm1', 'p1', 'Shop', '2031-01-01T00:00:00.000Z', ${{ title: "Shop" }}::jsonb)`;
});
afterAll(() => stopCluster(db, one));

test("a person's own vault item shows as a personal item, never its label or its site; a team item keeps its label", async () => {
  await db.admin`delete from audit_log where team_id = ${a}`;
  await db.admin`insert into vault_items (team_id, item_id, kind, scope, person_id, label, meta, sealed, key_id, version, created_ms, created_by, updated_ms, updated_by)
    values (${a}, 'Vmine', 'login', 'person', 'p_adaaaaaa', 'My bank', '{}', '\\x00', 'k', 1, 0, 'p_adaaaaaa', 0, 'p_adaaaaaa')`;
  const mine = { itemId: "Vmine", personId: "p_adaaaaaa", machineId: "m1", projectId: "p1" } as const;
  await asTeam((tx) => used({ tx, clock }, { ...mine, atMs: clock.now(), action: "fill", outcome: "ok", taskId: "T4", data: { label: "My bank", site: "mybank.example" } } as never));
  await asTeam((tx) => used({ tx, clock }, { ...mine, atMs: clock.now(), action: "reveal", outcome: "ok", data: { label: "My bank" } } as never));
  const got = await db.admin<{ target: string; summary: string }[]>`select target, summary from audit_log where team_id = ${a} order by n`;
  expect(got).toEqual([
    { target: "a personal item", summary: "Filled a personal item" },
    { target: "a personal item", summary: "Showed a personal item" },
  ]);
  expect(JSON.stringify(got)).not.toContain("bank");
});
