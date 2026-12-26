// A service process killed and started again on its host: its workspaces wait for it (it is still their owner), so it
// serves at once: it waits neither for its own old row to go stale nor for its first beat.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Area } from "../src/area.ts";
import { type Instance, start } from "../src/instance.ts";
import { AREAS, config, database, MIGRATIONS, type TestDb } from "./harness.ts";

let db: TestDb;
beforeAll(async () => {
  db = await database();
});
afterAll(() => db.drop());

/** The row a process wrote `ago` seconds ago. */
const left = (name: string, address: string, ago = 0) =>
  db.admin`insert into instances (instance_id, name, address, version, abilities, seen_at) values (${crypto.randomUUID()}, ${name}, ${address}, 'v', '{}', now() - make_interval(secs => ${ago}))`;
const named = async (name: string) => (await db.admin<{ id: string }[]>`select instance_id::text as id from instances where name = ${name}`).map((r) => r.id);

test("a process started again takes its killed one's place at once, and its first beat comes with it", async () => {
  const first = await start(config(db, "again"), { areas: AREAS, migrations: MIGRATIONS, timers: false });
  const port = Number(first.peerAddress.split(":").at(-1));
  await first.stop();
  await left("again", first.peerAddress);
  let leased = 0;
  const area: Area = { name: "counted", lease: async () => void leased++ };
  const again: Instance = await start(config(db, "again", { peer: { hostname: "127.0.0.1", port } }), { areas: [area], migrations: MIGRATIONS, nameHeldMs: 60_000 });
  try {
    expect(await named("again")).toEqual([again.id]);
    expect(leased).toBe(1);
  } finally {
    await again.stop();
  }
});

test("a running instance elsewhere keeps its name", async () => {
  // Still fresh once the wait is over, as a running one's is by its beats.
  await left("taken", "10.0.0.9:9443", -60);
  const before = await named("taken");
  await expect(start(config(db, "taken"), { areas: AREAS, migrations: MIGRATIONS, timers: false, nameHeldMs: 200 })).rejects.toThrow("another running instance is named taken");
  expect(await named("taken")).toEqual(before);
});
