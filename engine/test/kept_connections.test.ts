import { afterAll, beforeAll, expect, test } from "bun:test";
import { SQL } from "bun";
import { connect, FRONT_MAX, type Tx, upFront } from "../src/db.ts";
import { KeptConnections } from "../src/kept_connections.ts";
import { database, team, type TestDb, waitUntil as until } from "./harness.ts";

let db: TestDb;
beforeAll(async () => {
  db = await database();
});
afterAll(() => db.drop());

const kept = (max: number, pingMs = 60_000, staleMs = 60_000) => new KeptConnections((closed) => new SQL({ url: db.directUrl, max: 1, prepare: true, onclose: closed }), max, { pingMs, staleMs });
const pid = async (on: KeptConnections): Promise<number> => {
  const { tx, release } = await on.reserve();
  try {
    return (await tx<{ pid: number }[]>`select pg_backend_pid() as pid`)[0]!.pid;
  } finally {
    release();
  }
};

test("calls one after another stay on one connection, and those at once each get their own, in turn when none is free", async () => {
  const on = kept(2);
  try {
    const first = await pid(on);
    expect(await pid(on)).toBe(first);
    const [a, b] = [await on.reserve(), await on.reserve()];
    const order: string[] = [];
    const third = on.reserve().then((r) => (order.push("third"), r));
    const fourth = on.reserve().then((r) => (order.push("fourth"), r));
    await Bun.sleep(20);
    expect(order).toEqual([]);
    b.release();
    const c = await third;
    expect(order).toEqual(["third"]);
    a.release();
    c.release();
    (await fourth).release();
    // The second is open too; the first is still the one that is picked.
    expect(await pid(on)).toBe(first);
  } finally {
    await on.close();
  }
});

test("a connection dropped while idle is replaced before the next request gets one", async () => {
  const on = kept(1, 50);
  const admin = new SQL({ url: db.adminUrl, max: 1 });
  try {
    const first = await pid(on);
    await admin`select pg_terminate_backend(${first})`;
    await until(async () => (await admin`select 1 from pg_stat_activity where pid = ${first}`).length === 0);
    await Bun.sleep(100);
    const second = await pid(on);
    expect(second).not.toBe(first);
    expect(await pid(on)).toBe(second);
  } finally {
    await admin.close();
    await on.close();
  }
});

test("one that hasn't answered for too long is not used, and one that is asked in time is", async () => {
  const [silent, asked] = [kept(1, 60_000, 100), kept(1, 30, 1_000)];
  try {
    const [a, b] = [await pid(silent), await pid(asked)];
    await Bun.sleep(1_300);
    expect(await pid(silent)).not.toBe(a);
    expect(await pid(asked)).toBe(b);
  } finally {
    await Promise.all([silent.close(), asked.close()]);
  }
});

test("a request that failed to get a connection leaves its turn to the next", async () => {
  let refuse = true;
  const on = new KeptConnections((closed) => new SQL({ url: refuse ? "postgres://nobody:none@127.0.0.1:1/none" : db.directUrl, max: 1, prepare: true, connectionTimeout: 2, onclose: closed }), 1);
  try {
    await expect(on.reserve()).rejects.toThrow();
    refuse = false;
    expect(await pid(on)).toBeGreaterThan(0);
  } finally {
    await on.close();
  }
});

test("what was asked on one connection is run once on each idle one, and again on one that was replaced", async () => {
  const on = kept(3);
  const ran: number[] = [];
  const run = async (tx: Tx) => void ran.push((await tx<{ pid: number }[]>`select pg_backend_pid() as pid`)[0]!.pid);
  const admin = new SQL({ url: db.adminUrl, max: 1 });
  try {
    const held = await on.reserve();
    on.warm("a", run);
    on.warm("b", () => Promise.reject(new Error("no")));
    await until(() => ran.length === 2);
    held.release();
    // The one that was busy has it after the next call; nothing is run twice.
    on.warm("a", run);
    await until(() => ran.length === 3);
    on.warm("a", run);
    await Bun.sleep(50);
    expect(ran.length).toBe(3);
    expect(new Set(ran).size).toBe(3);
    await admin`select pg_terminate_backend(${ran[0]!})`;
    await until(async () => (await admin`select 1 from pg_stat_activity where pid = ${ran[0]!}`).length === 0);
    await Bun.sleep(50);
    on.warm("a", run);
    await until(() => ran.length === 4);
    expect(ran.slice(0, 3)).not.toContain(ran[3]);
    expect(await pid(on)).toBeGreaterThan(0);
  } finally {
    await admin.close();
    await on.close();
  }
});

test("a read is warmed as its caller's team on the connections people's requests get, its transactions one after another on one", async () => {
  const t = await team(db, "warm");
  const own = connect(db.directUrl, { max: 2, prepare: true });
  const at = (tx: Tx) => tx<{ pid: number; team: string }[]>`select pg_backend_pid() as pid, current_setting('fleetd.team') as team`.then((rows) => rows[0]!);
  try {
    const warmed: number[] = [];
    own.warm("read", async () => {
      const [a, b] = [await own.transaction(t, at), await own.transaction(t, at)];
      expect(a).toEqual({ pid: b.pid, team: t });
      warmed.push(a.pid);
    });
    await until(() => warmed.length === FRONT_MAX);
    await Bun.sleep(20);
    const asked = await Promise.all(Array.from({ length: FRONT_MAX }, () => upFront(() => own.transaction(t, at))));
    expect(asked.map((a) => a.pid).sort()).toEqual(warmed.sort());
  } finally {
    await own.close();
  }
});
