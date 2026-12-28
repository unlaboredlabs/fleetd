// The kinds of job an instance runs (src/jobs.ts): instances of two versions on one database each run their own, once
// each, and the names of the kinds don't travel with every claim.
import { expect, test } from "bun:test";
import { type Area, outsideJob } from "../src/area.ts";
import { start } from "../src/instance.ts";
import { addJob } from "../src/jobs.ts";
import { config, database, instance, MIGRATIONS, team, waitUntil } from "./harness.ts";
import { recorder } from "./recorder.ts";

/** An area of the job kinds `inline` and `outside`, telling `ran` each run. */
const area = (ran: (kind: string, n: number) => void, inline: string[], outside: string[]): Area => ({
  name: "work",
  jobs: {
    ...Object.fromEntries(inline.map((kind) => [kind, async (_run: unknown, job: { data: unknown }) => ran(kind, (job.data as { n: number }).n)])),
    ...Object.fromEntries(outside.map((kind) => [kind, outsideJob(async (_run, job) => {
      await Bun.sleep(5);
      ran(kind, (job.data as { n: number }).n);
    })])),
  },
});

/** As many kinds as the real areas have. */
const many = Array.from({ length: 150 }, (_, i) => `work.a_kind_of_some_length_${String.fromCharCode(97 + (i % 26), 97 + Math.floor(i / 26))}`);

test("an older and a newer instance side by side: every job runs once, on one that knows its kind, and one nobody knows waits untouched", async () => {
  const db = await database();
  const teams = [await team(db, "a"), await team(db, "b"), await team(db, "c")];
  const runs: { on: string; kind: string; n: number }[] = [];
  const on = (name: string) => (kind: string, n: number) => void runs.push({ on: name, kind, n });
  const [both, late] = [["work.near", "work.far"], ["work.near_later", "work.far_later"]] as const;
  const options = { migrations: MIGRATIONS };
  const older = await start(config(db, "older"), { ...options, areas: [area(on("older"), [both[0]], [both[1]])] });
  const newer = await start(config(db, "newer"), { ...options, areas: [area(on("newer"), [both[0], late[0]], [both[1], late[1]])] });
  try {
    const kinds = [...both, ...late];
    const N = 120;
    await Promise.all(Array.from({ length: N }, async (_, n) => {
      const by = n % 2 ? older : newer;
      await by.service.db.transaction(teams[n % 3] as string, (tx) => addJob(tx, kinds[n % 4] as string, { n }));
    }));
    await older.service.db.transaction(teams[0] as string, (tx) => addJob(tx, "work.unknown", { n: -1 }));
    await waitUntil(async () => Number((await db.admin<{ n: string }[]>`select count(*) as n from jobs where kind <> 'work.unknown'`)[0]?.n) === 0, "every known job to have run", { tries: 1500 });
    expect(runs.map((run) => run.n).sort((x, y) => x - y)).toEqual(Array.from({ length: N }, (_, n) => n));
    expect(runs.filter((run) => run.on === "older" && (late as readonly string[]).includes(run.kind))).toEqual([]);
    const [left, ...others] = await db.admin`select attempts, claim, started_at, leased_until, error_kind from jobs`;
    expect(others).toEqual([]);
    expect({ ...left }).toEqual({ attempts: 0, claim: null, started_at: null, leased_until: null, error_kind: null });
  } finally {
    await Promise.all([older.stop(), newer.stop()]);
    await db.drop();
  }
}, 60_000);

test("a claim's values name no kinds but its own job's, and the lists are written once per connection", async () => {
  const db = await database();
  const between = recorder(db.pooledUrl);
  const a = await team(db, "a");
  let ran = 0;
  const one = await instance({ ...db, pooledUrl: between.url }, "one", { areas: [area(() => void ran++, ["work.near", ...many], ["work.far"])] });
  try {
    const round = async () => {
      await one.service.db.transaction(a, async (tx) => {
        await addJob(tx, "work.near", { n: 1 });
        await addJob(tx, "work.far", { n: 2 });
      });
      await one.jobs();
    };
    for (let i = 0; i < 10; i++) await round();
    [between.said.length, between.values.length] = [0, 0];
    for (let i = 0; i < 20; i++) await round();
    expect(ran).toBe(60);
    expect(between.values.length).toBeGreaterThan(200);
    expect(between.values.filter((values) => values.includes(many[0] as string))).toEqual([]);
    expect(between.said.filter((text) => text.includes(many[0] as string)).length).toBeLessThan(10);
    // Twenty rounds of two jobs: the lists alone were some 12 KB a job.
    expect(between.values.reduce((sum, values) => sum + values.length, 0) / 40).toBeLessThan(4_000);
  } finally {
    await one.stop();
    between.stop();
    await db.drop();
  }
}, 60_000);

test("tied jobs competing for the last outside slot go in the order they were added, whatever their kinds are called", async () => {
  const db = await database();
  const a = await team(db, "a");
  let ran: string[] = [];
  const one = await instance(db, "one", { config: { poolMax: 1 }, areas: [area((kind) => void ran.push(kind), many, ["work.first", "work.a_poll", "work.the_launch"])] });
  const add = (...kinds: string[]) => one.service.db.transaction(a, async (tx) => {
    for (const kind of kinds) await addJob(tx, kind, { n: 0 });
  });
  try {
    for (let i = 0; i < 15; i++) {
      ran = [];
      await add("work.first");
      await add("work.the_launch", "work.a_poll");
      // A team has two outside places a round.
      await one.jobs();
      expect([i, ...ran.sort()]).toEqual([i, "work.first", "work.the_launch"]);
      await one.jobs();
      expect(ran).toContain("work.a_poll");
    }
  } finally {
    await one.stop();
    await db.drop();
  }
}, 60_000);
