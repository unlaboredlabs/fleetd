// A lead's run window (src/leads/requested.ts `runWindow`, behind `runHuman`, the chat's turn orders and reply stamps)
// reads the two newest run ends of the lead's threads on its machine and fleetd's computers. Each (machine, thread)
// walks `events_by_thread_id` backward, under row security as the service reads it. One read across the threads took
// every run end the lead ever had from `chat_run_ends` and sorted them, on every follow.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Tx } from "../../src/db.ts";
import type { Instance } from "../../src/instance.ts";
import { runWindow } from "../../src/leads/requested.ts";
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

test("under row security each thread's ends are read backward on events_by_thread_id, not every run end sorted", async () => {
  const plan = await one.service.db.transaction(a, async (tx) => {
    await tx`set local enable_seqscan = off`;
    let lines: string[] = [];
    // The same query, explained: the first piece of the template gets the prefix, the values stay bound.
    const explaining = new Proxy(tx, {
      apply(target, self, [strings, ...values]: [TemplateStringsArray, ...unknown[]]) {
        const parts = Object.assign([`explain (costs off) ${strings[0]}`, ...strings.slice(1)], {
          raw: [`explain (costs off) ${strings.raw[0]}`, ...strings.raw.slice(1)],
        });
        return Reflect.apply(target, self, [parts, ...values]).then((rows: Record<string, string>[]) => {
          lines = rows.map((row) => row["QUERY PLAN"] ?? "");
          return [];
        });
      },
    }) as Tx;
    await runWindow(explaining, { machineId: "devbox", projectId: "p1" }, "lead-1", NOW);
    return lines.join("\n");
  });
  expect(plan).toContain("Index Scan Backward using events_by_thread_id");
  expect(plan).toMatch(/events_by_thread_id on events \w+\n\s+Index Cond: \(\(team_id = .*\) AND \(machine_id = .*\) AND \(thread_id = .*\)\)\n/);
  expect(plan).not.toContain("chat_run_ends");
});
