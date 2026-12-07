// The event log (its event log tests).
import { expect, test } from "bun:test";
import { EventLog, type NewEvent } from "../src/hub/store/events.ts";
import { HubDb } from "../src/hub/store/db.ts";
import type { HubEventType } from "../src/shared/contracts.ts";

const DAY = 86_400_000;

function manual(at = 0) {
  const clock = { ms: at, now: () => clock.ms };
  return clock;
}

const event = (type: HubEventType, machine: string, extra: Partial<NewEvent> = {}): NewEvent => ({
  at: "2026-10-17T10:00:00.000Z",
  type,
  machineId: machine,
  summary: `${type} on ${machine}`,
  ...extra,
});

function newLog() {
  const clock = manual();
  return { log: new EventLog(HubDb.memory(), clock), clock };
}

const waitNow = (log: EventLog, cursor?: number) => log.wait({ timeoutSec: 0, ...(cursor === undefined ? {} : { cursor }) });

test("returns events after the cursor at once and nothing at head", async () => {
  const { log } = newLog();
  const appended = ["thread.started", "thread.completed"].map((t) => log.append(event(t, "lab-a")));
  expect(appended.map((e) => e.seq)).toEqual([1, 2]);
  expect(await waitNow(log, 0)).toEqual({ events: appended, cursor: 2, more: false });
  expect(await waitNow(log, 1)).toEqual({ events: [appended[1]!], cursor: 2, more: false });
  expect(await waitNow(log)).toEqual({ events: [], cursor: 2, more: false });
});

test("without a cursor, waits from the end and wakes on the next append", async () => {
  const { log } = newLog();
  log.append(event("thread.started", "lab-a"));
  const waiting = log.wait({ timeoutSec: 30 });
  await Bun.sleep(5);
  const next = log.append(event("thread.failed", "lab-a"));
  expect(await waiting).toEqual({ events: [next], cursor: 2, more: false });
});

test("drops events older than 30 days without reusing their seq, even across a restart", async () => {
  const db = HubDb.memory();
  const clock = manual();
  const log = new EventLog(db, clock);
  log.append(event("thread.started", "lab-a"));
  log.append(event("thread.completed", "lab-a"));
  clock.ms += 29 * DAY;
  log.append(event("thread.failed", "lab-a"));
  expect((await waitNow(log, 0)).events.length).toBe(3);
  clock.ms += 2 * DAY;
  expect(log.append(event("thread.interrupted", "lab-a")).seq).toBe(4);
  expect((await waitNow(log, 0)).events.map((e) => e.seq)).toEqual([3, 4]);

  // A restarted hub prunes on start and keeps counting from the database's sequence.
  clock.ms += 31 * DAY;
  const restarted = new EventLog(db, clock);
  expect([restarted.head(), (await waitNow(restarted, 0)).events.length]).toEqual([4, 0]);
  expect(restarted.append(event("thread.started", "lab-a")).seq).toBe(5);
});

test("a row's data is the event without its seq, as the Rust hub stores it", () => {
  const { log } = newLog();
  log.append(event("decision.recorded", "devbox", { projectId: "app", data: { decisionId: "D1" } }));
  const row = log.db.conn.query<{ type: string; machine_id: string; data: string }, []>("SELECT type, machine_id, data FROM events").get();
  expect(row?.type).toBe("decision.recorded");
  expect(row?.machine_id).toBe("devbox");
  expect(JSON.parse(row?.data ?? "")).toEqual({
    at: "2026-10-17T10:00:00.000Z",
    type: "decision.recorded",
    machineId: "devbox",
    projectId: "app",
    summary: "decision.recorded on devbox",
    data: { decisionId: "D1" },
  });
});
