// A lead's run window (src/leads/requested.ts `runWindow`, behind `runHuman`, the chat's turn orders and reply stamps)
// reads the two newest run ends of the lead's threads on its machine and fleetd's computers. Each (machine, thread)
// walks `events_by_thread_id` backward, under row security as the service reads it. One read across the threads took
// every run end the lead ever had from `chat_run_ends` and sorted them, on every follow.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Tx } from "../../src/db.ts";
import type { Instance } from "../../src/instance.ts";
import { runHuman, runWindow } from "../../src/leads/requested.ts";
import { database, instance, type TestDb, team, stopCluster } from "../harness.ts";

let db: TestDb;
let one: Instance;
let a: string;
const NOW = Date.UTC(2031, 4, 1);
const DAY = 24 * 60 * 60 * 1000;

beforeAll(async () => {
  db = await database();
  a = await team(db, "a");
  one = await instance(db, "one", { clock: { now: () => NOW } });
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${a}, true)`;
    const event = (at: number, type: string, machine: string, data: Record<string, string>) =>
      tx`insert into events (created_ms, type, machine_id, data) values (${at}, ${type}, ${machine}, ${{ type, ...data }}::jsonb)`;
    // p1's lead on devbox: an old thread it started before, then its current one, part of it run on fleetd's computers.
    await event(NOW - 50_000, "lead.started", "devbox", { projectId: "p1", threadId: "lead-old" });
    for (let n = 0; n < 40; n++) await event(NOW - 100_000 + n, "thread.completed", "devbox", { threadId: "lead-1" });
    await event(NOW - 9_000, "thread.completed", "devbox", { threadId: "lead-1" });
    await event(NOW - 8_000, "thread.failed", "devbox", { threadId: "lead-old" });
    await event(NOW - 7_000, "thread.started", "devbox", { threadId: "lead-1" });
    await event(NOW - 6_000, "thread.completed", "mac", { threadId: "lead-1" }); // another machine's thread of the same id
    await event(NOW - 5_000, "thread.interrupted", "hosted", { threadId: "lead-1" });
    await event(NOW + 5_000, "thread.completed", "devbox", { threadId: "lead-1" }); // after `now`
    // p2's lead runs on fleetd's computers itself: its machine is `hosted`, and each end counts once.
    await event(NOW - 4_000, "thread.completed", "hosted", { threadId: "lead-2" });
    await event(NOW - 3_000, "thread.failed", "hosted", { threadId: "lead-2" });
    await event(NOW - 2_000, "thread.started", "hosted", { threadId: "lead-2" });
  });
});

afterAll(() => stopCluster(db, one));

const window = (machineId: string, projectId: string, thread: string, now = NOW) =>
  one.service.db.transaction(a, (tx) => runWindow(tx, { machineId, projectId }, thread, now));

test("the run window is the two newest ends across the lead's threads, on its machine and fleetd's computers", async () => {
  expect(await window("devbox", "p1", "lead-1")).toEqual({ floor: NOW - 8_000, since: NOW - 5_000, interrupted: true });
  expect(await window("devbox", "p1", "lead-1", NOW - 5_500)).toEqual({ floor: NOW - 9_000, since: NOW - 8_000, interrupted: false });
  expect(await window("hosted", "p2", "lead-2")).toEqual({ floor: NOW - 4_000, since: NOW - 3_000, interrupted: false });
  expect(await window("devbox", "p3", "lead-3")).toEqual({ floor: NOW - 30 * DAY, since: NOW - 30 * DAY, interrupted: false });
});

test("under row security runHuman reads each thread's ends backward and seeks messages by time", async () => {
  const plan = await one.service.db.transaction(a, async (tx) => {
    await tx`set local enable_seqscan = off`;
    const lines: string[] = [];
    // Explain both queries with their values still bound.
    const explaining = new Proxy(tx, {
      apply(target, self, [strings, ...values]: [TemplateStringsArray, ...unknown[]]) {
        const parts = Object.assign([`explain (costs off) ${strings[0]}`, ...strings.slice(1)], {
          raw: [`explain (costs off) ${strings.raw[0]}`, ...strings.raw.slice(1)],
        });
        return Reflect.apply(target, self, [parts, ...values]).then((rows: Record<string, string>[]) => {
          lines.push(...rows.map((row) => row["QUERY PLAN"] ?? ""));
          return [];
        });
      },
    }) as Tx;
    await runHuman(explaining, { machineId: "devbox", projectId: "p1" }, "lead-1", NOW);
    return lines.join("\n");
  });
  expect(plan).toContain("Index Scan Backward using events_by_thread_id");
  expect(plan).toMatch(/events_by_thread_id on events \w+\n\s+Index Cond: \(\(team_id = .*\) AND \(machine_id = .*\) AND \(thread_id = .*\)\)\n/);
  expect(plan).not.toContain("chat_run_ends");
  expect(plan).toMatch(/chat_usage_sender on chat_messages\n\s+Index Cond: .*created_ms > .*created_ms <= /);
  expect(plan).not.toContain("chat_messages_human");
});

test("the first eligible human message wins in sequence order, including an interruption", async () => {
  const ref = { machineId: "devbox", projectId: "p1" };
  await one.service.db.transaction(a, async (tx) => {
    for (const [seq, offset, delivery, held] of [
      [1, -8_000, "now", 0], [2, -7_000, "queued", 0], [3, -6_900, "now", 1],
      [4, -6_000, "now", 0], [5, -6_500, "now", 0], [6, -1_000, "queued", 0],
    ] as const) {
      const data = { author: "human", delivery, person: { personId: "p" + seq, name: "Reader" } };
      await tx`insert into chat_messages (machine_id, project_id, seq, created_ms, held, data)
        values ('devbox', 'p1', ${seq}, ${NOW + offset}, ${held}, ${data}::jsonb)`;
    }
    expect(await runHuman(tx, ref, "lead-1", NOW)).toMatchObject({ atMs: NOW - 6_000, person: { personId: "p4" } });
    await tx`delete from chat_messages where seq in (4, 5)`;
    expect(await runHuman(tx, ref, "lead-1", NOW)).toMatchObject({ atMs: NOW - 1_000 });
    expect(await runHuman(tx, ref, "lead-1", NOW - 2_000)).toBeUndefined();
  });
});

test("late messages and long pauses use the original time bounds and the earliest eligible sequence", async () => {
  const ref = { machineId: "devbox", projectId: "late" };
  const id = await team(db, "late");
  await one.service.db.transaction(id, async (tx) => {
    // The lead's clock lags behind the reader's. Even an old completed run sets the lower bound.
    for (const days of [55, 45]) {
      await tx`insert into events (machine_id, created_ms, type, data)
        values ('devbox', ${NOW - days * DAY}, 'thread.completed', '{"projectId":"late","threadId":"paused"}')`;
    }
    const add = (seq: number, at: number) => tx`insert into chat_messages (machine_id, project_id, seq, created_ms, data)
      values ('devbox', 'late', ${seq}, ${at}, '{"author":"human","delivery":"delivered"}')`;
    const read = () => runHuman(tx, ref, "paused", NOW);
    await add(1, NOW - 45 * DAY);
    await add(2, NOW + 1);
    expect(await read()).toBeUndefined();
    await add(3, NOW - 40 * DAY);
    await add(4, NOW - 42 * DAY);
    await add(5, NOW);
    expect(await read()).toEqual({ atMs: NOW - 40 * DAY });
    await tx`delete from chat_messages where seq in (3, 4)`;
    expect(await read()).toEqual({ atMs: NOW });
  });
});
