import { afterAll, beforeAll, expect, test } from "bun:test";
import { afterCommit, apart, connect, CONFLICT_TRIES, type Db, triedAgain } from "../src/db.ts";
import { acquireLease, addJob, claimJobs, finishJob, releaseLease } from "../src/jobs.ts";
import { database, type TestDb, team, waitUntil as until } from "./harness.ts";

let db: TestDb;
let service: Db;
let a: string;
let b: string;

beforeAll(async () => {
  db = await database();
  [a, b] = [await team(db, "a"), await team(db, "b")];
  service = connect(db.pooledUrl, { max: 4, prepare: true });
});
afterAll(async () => {
  await service.close();
  await db.drop();
});

const note = (db: Db, teamId: string, key: string) =>
  db.one(teamId, (tx) => tx<{ n: string }[]>`insert into decisions (key, scope_kind, scope_id, state, source, at_ms, data) values (${key}, 'hub', '', 'active', 'person', 0, ${{ value: key }}::jsonb) returning n`);

test("two teams never see, change or delete each other's rows", async () => {
  await note(service, a, "a's");
  await note(service, b, "b's");
  const keys = (teamId: string) => service.one(teamId, (tx) => tx<{ key: string }[]>`select key from decisions order by key`).then((rows) => rows.map((r) => r.key));
  expect(await keys(a)).toEqual(["a's"]);
  expect(await keys(b)).toEqual(["b's"]);
  // Asking for the other team's rows by name finds nothing, and neither does a write.
  expect((await service.one(a, (tx) => tx`select 1 from decisions where team_id = ${b}`)).length).toBe(0);
  expect((await service.one(a, (tx) => tx`update decisions set key = 'taken' where key = ${"b's"} returning 1`)).length).toBe(0);
  expect((await service.one(a, (tx) => tx`delete from decisions where team_id = ${b} returning 1`)).length).toBe(0);
  expect(await keys(b)).toEqual(["b's"]);
  // A row can't be written into another team, nor moved there.
  await expect(service.one(a, (tx) => tx`insert into decisions (team_id, key, scope_kind, scope_id, state, source, at_ms, data) values (${b}, 'planted', 'hub', '', 'active', 'person', 0, '{}')`)).rejects.toThrow(/row-level security/);
  await expect(service.one(a, (tx) => tx`update decisions set team_id = ${b}`)).rejects.toThrow(/row-level security/);
  expect(await keys(b)).toEqual(["b's"]);
});

test("with no team set a query sees nothing and writes nothing", async () => {
  expect((await service.sql`select 1 from decisions`).length).toBe(0);
  expect((await service.sql`delete from decisions returning 1`).length).toBe(0);
  // (A query starts when it is awaited, and expect doesn't await it: execute() does.)
  await expect(service.sql`insert into decisions (key, scope_kind, scope_id, state, source, at_ms, data) values ('x', 'hub', '', 'active', 'person', 0, '{}')`.execute()).rejects.toThrow(/row-level security/);
  // Nor does a team outlast its transaction on a connection: after hundreds as a and b, none is left set.
  await Promise.all(Array.from({ length: 200 }, (_, i) => service.one(i % 2 ? a : b, (tx) => tx`select count(*) from decisions`)));
  const after = await Promise.all(Array.from({ length: 20 }, () => service.sql<{ team: string; n: number }[]>`select coalesce(current_setting('fleetd.team', true), '') as team, (select count(*)::int from decisions) as n`));
  expect(after.flat()).toEqual(Array.from({ length: 20 }, () => ({ team: "", n: 0 })));
  await expect(service.one("a", (tx) => tx`select 1`)).rejects.toThrow("not a team's id");
});

test("work after a commit runs once the transaction has committed, with its team, and never after a rollback", async () => {
  const told: string[] = [];
  const seen = async (db: Db, teamId: string) => (await db.one(teamId, (tx) => tx<{ n: string }[]>`select count(*) as n from decisions where key = 'after'`))[0]?.n;
  await service.transaction(a, async (tx) => {
    await tx`insert into decisions (key, scope_kind, scope_id, state, source, at_ms, data) values ('after', 'hub', '', 'active', 'person', 0, '{}')`;
    // Another connection sees the row by the time it runs.
    afterCommit(tx, (db, teamId) => void seen(db, teamId).then((n) => told.push(`${teamId === a ? "a" : "other"} ${db === service} ${n}`)));
    expect(told).toEqual([]);
  });
  await until(() => told.length === 1);
  expect(told).toEqual(["a true 1"]);
  await expect(
    service.transaction(a, async (tx) => {
      afterCommit(tx, () => told.push("rolled back"));
      throw new Error("refused");
    }),
  ).rejects.toThrow("refused");
  // The connection goes back to the pool with nothing left to run: the next transaction on it runs only its own.
  await service.transaction(a, async (tx) => afterCommit(tx, () => told.push("next")));
  expect(told).toEqual(["a true 1", "next"]);
});

test("a transaction that keeps losing a deadlock runs again inside `triedAgain`, and only once in what a commit or `apart` starts there", async () => {
  /** How often a transaction that loses each time ran. */
  const tries = async (): Promise<number> => {
    let n = 0;
    await service.transaction(a, async () => Promise.reject(Object.assign(new Error("deadlock detected"), { code: "40P01", n: ++n }))).catch(() => {});
    return n;
  };
  let started: Promise<number> | undefined;
  const [own, aside] = await triedAgain(async () => {
    await service.transaction(a, async (tx) => afterCommit(tx, () => void (started = tries())));
    return [await tries(), await apart(tries)];
  });
  expect({ own, aside, started: await started }).toEqual({ own: CONFLICT_TRIES, aside: 1, started: 1 });
});

test("a job is claimed once, without one claimer waiting for the other", async () => {
  const other = connect(db.pooledUrl, { max: 2, prepare: true });
  try {
    await service.transaction(a, async (tx) => {
      for (let i = 0; i < 6; i++) await addJob(tx, "tick", { i });
    });
    await service.one(b, (tx) => tx`insert into jobs (kind) values ('b-only')`);
    // The first claimer still holds its transaction open when the second claims: SKIP LOCKED passes its rows by.
    let second: Promise<{ jobId: string }[]> | undefined;
    const first = await service.transaction(a, async (tx) => {
      const mine = await claimJobs(tx, 4, 60);
      second = other.transaction(a, (tx2) => claimJobs(tx2, 10, 60));
      const theirs = await second;
      expect(theirs.length).toBe(2);
      return mine;
    });
    const claimed = [...first, ...(await (second as Promise<{ jobId: string }[]>))].map((job) => job.jobId);
    expect(first.length).toBe(4);
    expect(new Set(claimed).size).toBe(6);
    // Nothing is left to claim, and team b's job was never a's to take.
    expect(await service.transaction(a, (tx) => claimJobs(tx, 10, 60))).toEqual([]);
    expect((await other.transaction(b, (tx) => claimJobs(tx, 10, 60))).map((job) => job.kind)).toEqual(["b-only"]);
    // A claimer that died leaves a lease that runs out: the job is claimed again, its claim no try (a try counts once
    // its run begins). A finished one is gone.
    await service.transaction(a, (tx) => finishJob(tx, claimed[0] as string));
    await db.admin`update jobs set leased_until = now() - interval '1 second' where job_id = ${claimed[1] as string}`;
    const again = await service.transaction(a, (tx) => claimJobs(tx, 10, 60));
    expect(again.map((job) => [job.jobId, job.kind, job.attempts])).toEqual([[claimed[1] as string, "tick", 0]]);
    // A job due later waits.
    await service.transaction(a, (tx) => addJob(tx, "later", {}, 3600));
    expect(await service.transaction(a, (tx) => claimJobs(tx, 10, 60))).toEqual([]);
  } finally {
    await other.close();
  }
});

test("a lease has one holder until it is released or runs out", async () => {
  const take = (teamId: string, holder: string) => service.transaction(teamId, (tx) => acquireLease(tx, "merge", holder, 30));
  expect(await take(a, "one")).toBe(true);
  expect(await take(a, "two")).toBe(false);
  // The holder renews; another team's lease of the same name is its own.
  expect(await take(a, "one")).toBe(true);
  expect(await take(b, "two")).toBe(true);
  await db.admin`update leases set expires_at = now() - interval '1 second' where team_id = ${a}`;
  expect(await take(a, "two")).toBe(true);
  expect(await take(a, "one")).toBe(false);
  await service.transaction(a, (tx) => releaseLease(tx, "merge", "one"));
  expect(await take(a, "one")).toBe(false);
  await service.transaction(a, (tx) => releaseLease(tx, "merge", "two"));
  expect(await take(a, "one")).toBe(true);
});

test("a transaction that waits on something outside the database is ended, its connection given back, and said", async () => {
  // Left idle between statements, transactions would hold a small shared pool's connections, and leases and jobs would
  // wait behind them.
  const short = connect(db.pooledUrl, { max: 1, prepare: true, idleInTransactionMs: 100, heldLongMs: 50 });
  const said: string[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => void said.push(args.join(" "));
  try {
    const stuck = short.transaction(a, async (tx) => {
      await tx`select 1`;
      await Bun.sleep(250);
      return await tx`select 1`;
    });
    await expect(stuck).rejects.toThrow();
    // The one connection works again, and the timeout was the transaction's alone: none stays on the connection.
    expect(await short.one(a, (tx) => tx<{ n: number }[]>`select 1 as n`)).toEqual([{ n: 1 }]);
    const [left] = await short.sql<{ timeout: string }[]>`select current_setting('idle_in_transaction_session_timeout') as timeout`;
    expect(left?.timeout).toBe("0");
    expect(said.some((line) => /^db: a transaction of team \S+ held its connection for 0\.\d s, opened at .*test\/db\.test\.ts/.test(line))).toBe(true);
  } finally {
    console.warn = warn;
    await short.close();
  }
});
