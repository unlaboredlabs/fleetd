// The event log (its event log tests).
import { expect, test } from "bun:test";
import { EventLog, type NewEvent } from "../src/hub/store/events.ts";
import { HubDb } from "../src/hub/store/db.ts";
import type { KnownHubEventType } from "../src/shared/contracts.ts";

const DAY = 86_400_000;

function manual(at = 0) {
  const clock = { ms: at, now: () => clock.ms };
  return clock;
}

const event = (type: KnownHubEventType, machine: string, extra: Partial<NewEvent> = {}): NewEvent => ({
  at: "2026-10-17T10:00:00.000Z",
  type,
  machineId: machine,
  summary: `${type} on ${machine}`,
  ...extra,
});

const waitNow = (log: EventLog, cursor?: number) => log.wait({ timeoutSec: 0, ...(cursor === undefined ? {} : { cursor }) });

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
