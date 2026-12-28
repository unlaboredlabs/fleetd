import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Instance } from "../src/instance.ts";
import { database, event, instance, key, streaming, type TestDb, team, waitUntil } from "./harness.ts";

let db: TestDb;
let only: Instance;
let a: { id: string; key: string };
const clock = { at: 1_000_000, now: () => clock.at };

beforeAll(async () => {
  db = await database();
  const id = await team(db, "a");
  // A key that reads every machine: the events below name one.
  a = { id, key: await key(db, id, "test", { role: "read" }) };
  only = await instance(db, "only", { clock });
});
afterAll(async () => {
  await only.stop();
  await db.drop();
});

/** The instance's connections to Postgres itself. */
const direct = async () => (await db.admin<{ pid: number }[]>`select pid from pg_stat_activity where datname = current_database() and application_name = 'listen-only'`).map((row) => row.pid);

test("after a failover the instance listens again and reads what it missed", async () => {
  // No event here says it was written, so nothing but its stream's first read and the read on reconnecting finds one.
  await db.admin.unsafe("ALTER TABLE events DISABLE TRIGGER events_notify");
  // That first read is over before the missed event is written: it brought this one.
  const seen = await event(db, a.id, "before the failover");
  const app = await streaming(only.httpPort, "a", a.key, seen - 1);
  expect((await app.ws.tag("event")).seq).toBe(seen);
  // Written before the connection ends, so the read on reconnecting never comes too early for it.
  const missed = await event(db, a.id, "during the failover");
  const [before] = await direct();
  await db.admin`select pg_terminate_backend(${before as number})`;
  expect((await app.ws.tag("event", 15_000)).seq).toBe(missed);
  await db.admin.unsafe("ALTER TABLE events ENABLE TRIGGER events_notify");
  // The ended one may still be listed: Postgres ends it in its own time.
  await waitUntil(async () => (await direct()).some((pid) => pid !== before), "the instance's new connection");
  const next = await event(db, a.id, "after the failover");
  expect((await app.ws.tag("event")).seq).toBe(next);
  app.ws.close();
  await app.ws.closed;
}, 20_000);
