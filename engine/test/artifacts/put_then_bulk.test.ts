// Bulk `putThen` reservations and commits keep SQL round trips constant across batch size while matching row-by-row
// totals, deduplication, `same` skips, storage cap refusals, and active delete leases.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { ToolError } from "fleetd/shared/errors";
import type { Service, Tx } from "../../src/area.ts";
import { putThen, storedBytes, type UsageRow, usageColumns } from "../../src/artifacts/objects.ts";
import type { Instance } from "../../src/instance.ts";
import * as machines from "../../src/plugs/machines.ts";
import { database, envPatch, instance, stopCluster, team, type TestDb, whole } from "../harness.ts";
import { standIn } from "../stand_in.ts";
import { s3StandIn } from "./s3.ts";

const s3 = s3StandIn();
const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
let now = NOW;
const clock = { now: () => now };

let db: TestDb;
let one: Instance;
let restoreEnv: () => void = () => {};

beforeAll(async () => {
  restoreEnv = envPatch(s3.env());
  db = await database();
  one = await instance(db, "bulk", { clock });
});
afterAll(async () => {
  await stopCluster(db, one);
  restoreEnv();
  s3.stop();
});

/** Wraps `service.db.transaction` to count every tagged SQL query executed inside transactions. */
function countingService(base: Service): { service: Service; queries: () => number; reset: () => void } {
  let count = 0;
  const wrapTx = (tx: Tx): Tx =>
    new Proxy(tx, {
      apply(target, thisArg, args) {
        count++;
        return Reflect.apply(target as (...a: unknown[]) => unknown, thisArg, args);
      },
      get(target, prop, receiver) {
        if (prop === "unsafe") {
          return (...args: unknown[]) => {
            count++;
            return (target.unsafe as (...a: unknown[]) => unknown)(...args);
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
  const dbProxy = {
    ...base.db,
    transaction: <T>(teamId: string, fn: (tx: Tx) => Promise<T>) => base.db.transaction(teamId, (tx) => fn(wrapTx(tx))),
  };
  return {
    service: { ...base, db: dbProxy as Service["db"] },
    queries: () => count,
    reset: () => {
      count = 0;
    },
  };
}

const totals = (teamId: string) =>
  whole(one.service.db, teamId, async (tx) => {
    const [kept] = await tx.unsafe<UsageRow[]>(`select ${usageColumns()}`);
    return { used: Number(kept?.used ?? 0), rows: await storedBytes(tx) };
  });

test("putThen executes a constant number of SQL queries regardless of batch size", async () => {
  const t = await team(db, "bulk-queries");
  const { service, queries, reset } = countingService(one.service);
  const make = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => ({ path: ["attachments", `${prefix}-${i}`], data: new Uint8Array(100 + i) }));

  // Warm the jobs table so moveLater takes the same path in both runs.
  await putThen(service, t, [{ path: ["attachments", "warm"], data: "w" }], async () => undefined);

  reset();
  await putThen(service, t, make("small", 2), async () => undefined);
  const smallQueries = queries();

  reset();
  await putThen(service, t, make("large", 25), async () => undefined);
  const largeQueries = queries();

  expect(largeQueries).toBe(smallQueries);
  expect(largeQueries).toBeLessThanOrEqual(12);
  const moves = await one.service.db.transaction(t, (tx) => tx`select id from object_moves`);
  expect(moves).toEqual([]);
});

test("bulk reserve and commit match row-by-row totals, duplicate paths, same skips, and updates", async () => {
  const t = await team(db, "bulk-semantics");
  let uploads = 0;
  const countPut = () => {
    uploads++;
  };

  // Duplicate path in one batch: last write wins in stored_objects and totals stay exact.
  await putThen(
    one.service,
    t,
    [
      { path: ["attachments", "dup"], data: new Uint8Array(100), before: countPut },
      { path: ["attachments", "dup"], data: new Uint8Array(250), before: countPut },
      { path: ["attachments", "other"], data: new Uint8Array(50), before: countPut },
      { path: ["previews", "p1", "720"], data: new Uint8Array(400), before: countPut },
    ],
    async () => undefined,
  );
  expect(uploads).toBe(4);
  expect(await totals(t)).toEqual({ used: 300, rows: 300 });

  // `same: true` skips uploading unchanged objects and updates changed ones accurately.
  uploads = 0;
  await putThen(
    one.service,
    t,
    [
      { path: ["attachments", "dup"], data: new Uint8Array(250), same: true, before: countPut },
      { path: ["attachments", "other"], data: new Uint8Array(120), same: true, before: countPut },
      { path: ["attachments", "added"], data: new Uint8Array(80), before: countPut },
    ],
    async () => undefined,
  );
  expect(uploads).toBe(2);
  expect(await totals(t)).toEqual({ used: 450, rows: 450 });
});

test("bulk reserve refuses when total growth exceeds storage cap and cleans up nothing written", async () => {
  const t = await team(db, "bulk-cap");
  using _ = standIn(machines, "keepOf", async () => ({ capBytes: 500, recordingsDays: 30 }));
  let uploaded = false;
  await expect(
    putThen(
      one.service,
      t,
      [
        { path: ["attachments", "a"], data: new Uint8Array(300), before: () => (uploaded = true) },
        { path: ["attachments", "b"], data: new Uint8Array(300), before: () => (uploaded = true) },
      ],
      async () => undefined,
    ),
  ).rejects.toThrow(ToolError);
  expect(uploaded).toBe(false);
  expect(await totals(t)).toEqual({ used: 0, rows: 0 });
  const moves = await one.service.db.transaction(t, (tx) => tx`select id from object_moves where kind = 'write'`);
  expect(moves).toEqual([]);
});

test("bulk reserve waits on an active delete lease and clears expired delete moves", async () => {
  const t = await team(db, "bulk-delete-lease");
  await one.service.db.transaction(t, async (tx) => {
    await tx`insert into object_moves (kind, path, at_ms, flushing_until_ms) values
      ('delete', 'attachments/stale', ${now - 1000}, ${now - 1}),
      ('delete', 'attachments/active', ${now - 500}, ${now + 5000})`;
  });

  let finished = false;
  const writing = putThen(
    one.service,
    t,
    [
      { path: ["attachments", "stale"], data: new Uint8Array(40) },
      { path: ["attachments", "active"], data: new Uint8Array(60) },
    ],
    async () => undefined,
  ).then(() => {
    finished = true;
  });

  await Bun.sleep(150);
  expect(finished).toBe(false);

  // Advance clock past the active lease so reserve clears both delete moves and completes.
  now += 6000;
  await writing;
  expect(finished).toBe(true);
  expect(await totals(t)).toEqual({ used: 100, rows: 100 });
});
