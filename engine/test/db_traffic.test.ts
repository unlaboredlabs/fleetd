// What src/db_traffic.ts counts of the statements a Db runs (src/db.ts), on a real database, held against what passes on
// the wire.
import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import type { Socket } from "bun";
import { connect, type Db, forJob } from "../src/db.ts";
import { dbTraffic, named, SAMPLE } from "../src/db_traffic.ts";
import { upsertTouches } from "../src/status/metrics/store.ts";
import { database, type TestDb, team } from "./harness.ts";

let db: TestDb;
let service: Db;
let a: string;
let between: ReturnType<typeof meter>;
const random = spyOn(Math, "random");

/** Stands between a client and Postgres on `url`, and counts the bytes each way. */
function meter(url: string) {
  const to = new URL(url);
  const passed = { sent: 0, received: 0 };
  type Side = { other: Promise<Socket<undefined>> };
  const server = Bun.listen<Side>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(client) {
        client.data = {
          other: Bun.connect({
            hostname: to.hostname,
            port: Number(to.port),
            socket: {
              data(_, chunk) {
                passed.received += chunk.length;
                client.write(chunk);
              },
            },
          }),
        };
      },
      data(client, chunk) {
        passed.sent += chunk.length;
        const own = Buffer.from(chunk);
        void client.data.other.then((other) => other.write(own));
      },
      close: (client) => void client.data.other.then((other) => other.end()),
    },
  });
  const here = new URL(url);
  here.port = String(server.port);
  return { url: here.href, passed, stop: () => server.stop(true) };
}

beforeAll(async () => {
  db = await database();
  a = await team(db, "a");
  between = meter(db.pooledUrl);
  service = connect(between.url, { max: 1, prepare: true });
});
beforeEach(() => void random.mockReturnValue(0));
afterAll(async () => {
  random.mockRestore();
  await service.close();
  between.stop();
  await db.drop();
});

const counted = (name: string) => dbTraffic(1_000).top.find((count) => count.name === name);

/** What `run` is counted as, and what passed, once its statements are prepared. */
async function both(run: () => Promise<unknown>) {
  await run();
  const was = dbTraffic();
  Object.assign(between.passed, { sent: 0, received: 0 });
  await run();
  const now = dbTraffic();
  return { counted: { sent: (now.sent - was.sent) / SAMPLE, received: (now.received - was.received) / SAMPLE }, passed: { ...between.passed } };
}

/** Within `share` of what passed, or the few bytes a short statement's name and answer differ by. */
function near(seen: Awaited<ReturnType<typeof both>>, statements = 1, share = 0.05) {
  for (const way of ["sent", "received"] as const) {
    const [is, was] = [seen.counted[way], seen.passed[way]];
    if (Math.abs(is - was) > Math.max(was * share, 40 * statements)) throw new Error(`${way}: counted ${is}, passed ${was}`);
  }
}

test("a statement's name is its verb and its table, never a value of its own", () => {
  expect(named("select a, b from only changes where x = 'secret'")).toBe("from changes");
  expect(named(" insert into\n jobs (kind) values ('secret')")).toBe("insert into jobs");
  expect(named("with was as (select 1 from instances) update instances set a = 1")).toBe("from instances");
  expect(named("COMMIT")).toBe("commit");
});

test("a measured transaction counts what its statements send and get back, by the job it runs for", async () => {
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
  expect(wrote?.n).toBe(SAMPLE);
  expect(wrote?.sent).toBeGreaterThan(SAMPLE * 10_000);
  expect(wrote?.sent).toBeLessThan(SAMPLE * 10_300);
  expect(wrote?.received).toBeLessThan(SAMPLE * 100);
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
});

test("rows written through the client's helper count as their values, not as JSON", async () => {
  const touches = Array.from({ length: 100 }, (_, i) => ({ src: "chat" as const, srcKey: `message-${i}`, kind: "chat" as const, atMs: 1_700_000_000_000 + i, creditMs: 1000, estimated: false, outside: false }));
  near(await both(() => service.transaction(a, (tx) => upsertTouches(tx, touches))), 5);
});

test("whole numbers and jsonb come back as Postgres writes them", async () => {
  near(await both(() => service.sql`select i::int as day_idx, 1::int as n from generate_series(0, 29) as i`), 0.5);
  near(await both(() => service.sql`select i::int as a, 1::int as b, 2::int as c, 3::int as d from generate_series(1, 1000) as i`));
  near(await both(() => service.sql`select jsonb_agg(b) as data from (select i as kind, 5 as n, 123 as ms, 0 as live from generate_series(1, 300) i) b`));
  near(await both(() => service.sql`select i::int8 as big, i * 1.5::float8 as part, now() as at, i % 2 = 0 as even, null as none, 'word' as word from generate_series(1, 1000) as i`));
});

test("a statement of no team is counted by the line that made it, whichever way it goes", async () => {
  expect((await service.sql<{ n: number }[]>`select 1 as n from teams limit 1`)[0]?.n).toBe(1);
  expect(dbTraffic(1_000).top.some((count) => /^\S+:\d+ · from teams$|^unknown · from teams$/.test(count.name))).toBe(true);
  near(await both(() => service.plain((tx) => tx`select team_id, name, title from teams`)));
  near(await both(() => service.live((sql) => sql`delete from instances where seen_at < now() - make_interval(secs => ${35})`)));
  // A fragment counts in the statement it is put into, and what the client offers beside a statement works as on the pool.
  near(await both(() => service.live((sql) => sql`select ${sql`${"y".repeat(5_000)}::text`} as n`)));
  expect(await service.sql.begin(async (tx) => (await tx<{ n: number }[]>`select 2 as n`)[0]?.n)).toBe(2);
  expect((await service.sql<{ n: number }[]>`select cardinality(${service.sql.array(["a", "b"], "text")}::text[]) as n`)[0]?.n).toBe(2);
  expect((await service.sql.unsafe<{ n: number }[]>("select $1::int as n", [3]))[0]?.n).toBe(3);
});

test("a transaction of no team is measured, by the job it runs for, also when it waited for the connection", async () => {
  const words = "z".repeat(5_000);
  const write = () => forJob("test.begin", () => service.sql.begin(async (tx) => {
    await tx`select ${words}::text as words from teams limit 1`;
    await tx.unsafe("select $1::text as words from instances", [words]);
  }));
  near(await both(write), 4);
  const n = () => counted("job test.begin · from teams")?.n ?? 0;
  const was = n();
  await Promise.all([service.sql`select pg_sleep(0.1)`, write(), write()]);
  expect(n() - was).toBe(2 * SAMPLE);
  // What it is opened with goes on, and a throw still undoes it.
  await expect(service.sql.begin("read only", (tx) => tx`delete from teams`)).rejects.toThrow("read-only");
  await expect(service.sql.begin(async (tx) => {
    await tx`delete from teams`;
    throw new Error("undone");
  })).rejects.toThrow("undone");
  expect(await service.sql`select 1 from teams where team_id = ${a}`).toHaveLength(1);
});

test("a statement that isn't prepared sends its text each time, and its answer its columns", async () => {
  const long = `select 1 as n from teams where title <> '${"t".repeat(3_000)}'`;
  await service.transaction(a, async (tx) => {
    for (const text of [long, "select team_id, title from teams where false", "select team_id, name, title from teams", "delete from decisions where key = 'none'"]) {
      near(await both(() => tx.unsafe(text)), 0.25, 0.1);
    }
    // Its rows come as text: a bytea takes twice its bytes.
    near(await both(() => tx.unsafe("select 'word' as id, decode(repeat('ab', 2000), 'hex') as sealed")), 0.25);
    near(await both(() => tx.unsafe("select i as n, i * 1234567::int8 as big, i / 7.0::float8 as part, clock_timestamp() as at, i % 2 = 0 as even, array[i, 2, 3] as list, jsonb_build_object('a', i) as data from generate_series(1, 1000) as i")));
  });
});

test("a statement Postgres refuses was sent, and counts as sent", async () => {
  const refused = () =>
    service.one(a, (tx) => tx`insert into decisions (team_id, key, scope_kind, scope_id, state, source, at_ms, data)
      values (${"00000000-0000-0000-0000-000000000001"}, 'a', 'hub', '', 'active', 'person', 0, ${{ text: "x".repeat(10_000) }}::jsonb)`).then(
      () => { throw new Error("it was taken"); },
      (error: { errno?: string }) => expect(error.errno).toBe("42501"),
    );
  const seen = await both(refused);
  expect(seen.counted.sent).toBeGreaterThan(10_000);
  near(seen, 5);
});
