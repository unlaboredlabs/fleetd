import { expect, test } from "bun:test";
import { Hub } from "../src/hub/api/hub.ts";
import { type Sent, type ThreadWriter, WriteError, WriteQueue } from "../src/hub/queue/index.ts";
import { HubDb } from "../src/hub/store/db.ts";
import { events as hubEvents } from "../src/hub/store/events.ts";
import { isoMs } from "../src/hub/store/time.ts";
import type { ThreadRef } from "../src/shared/contracts.ts";

const NOW = 1_792_000_000_000;
const t1: ThreadRef = { machineId: "lab-a", threadId: "t1" };

/** A writer the test drives: machines go live and away, sends are kept, a refusal is set per message. */
class FakeWriter implements ThreadWriter {
  live = new Set<string>();
  sent: string[] = [];
  refuse = new Map<string, WriteError>();
  behind = false;
  unusable: WriteError | undefined;
  /** Threads that take no write on a live machine (a Claude thread where claude is logged out). */
  held = new Set<string>();
  private waiters: (() => void)[] = [];
  goLive(m: string) {
    this.live.add(m);
    for (const w of this.waiters.splice(0)) w();
  }
  release(t: string) {
    this.held.delete(t);
    for (const w of this.waiters.splice(0)) w();
  }
  isConnected(m: string, t?: string) {
    return this.live.has(m) && !(t !== undefined && this.held.has(t));
  }
  awaitLive(m: string, signal?: AbortSignal, t?: string) {
    if (this.isConnected(m, t)) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.waiters.push(resolve);
      signal?.addEventListener("abort", () => resolve(), { once: true });
    });
  }
  async sendWith(_t: ThreadRef, message: string): Promise<Sent> {
    const refused = this.refuse.get(message);
    if (refused) throw refused;
    this.sent.push(message);
    return { runId: `run-${this.sent.length}`, ...(this.behind ? { behindRun: true } : {}) };
  }
  refusal() {
    return this.unusable;
  }
}

function kit(ttlMs = 24 * 3600_000) {
  const clock = { ms: NOW, now() { return this.ms; } };
  const db = HubDb.memory();
  const hub = new Hub({ home: "", listen: { host: "127.0.0.1", port: 0 } }, db, clock);
  const writer = new FakeWriter();
  const queue = new WriteQueue(hub, writer, ttlMs);
  const events = () => db.all<{ data: string }>("SELECT data FROM events ORDER BY seq").map((r) => JSON.parse(r.data) as { type: string; summary: string; data: Record<string, unknown> });
  return { hub, clock, writer, queue, events };
}

function deliveredTo(hub: Hub, requestId: string) {
  return new Promise<void>((resolve) => {
    const unsubscribe = hubEvents(hub).subscribe((event) => {
      if (event.type !== "write.delivered" || (event.data as { clientRequestId: string }).clientRequestId !== requestId) return;
      unsubscribe();
      resolve();
    });
  });
}

test("queues offline and delivers in order when back, each with one write.delivered", async () => {
  const { hub, writer, queue, events } = kit();
  queue.start();
  expect(await queue.send(t1, "one", "r1")).toEqual({ queued: true, queuedUntil: isoMs(NOW + 24 * 3600_000) });
  await queue.send(t1, "two", "r2");
  await queue.send(t1, "three", "r3", "wk_x");
  // Retried with the same request id: one entry.
  await queue.send(t1, "one", "r1");
  expect(writer.sent).toEqual([]);
  const last = deliveredTo(hub, "r3");
  writer.goLive("lab-a");
  await last;
  expect(writer.sent).toEqual(["one", "two", "three"]);
  const delivered = events().filter((e) => e.type === "write.delivered");
  expect(delivered.length).toBe(3);
  expect(delivered[0]?.summary).toBe("Queued message to thread t1 on lab-a delivered after 1 min");
  expect(delivered[0]?.data).toEqual({ clientRequestId: "r1", queuedAt: isoMs(NOW), runId: "run-1" });
  expect(delivered[2]?.data.wakeId).toBe("wk_x");
  // Nothing queued and connected: straight through.
  expect((await queue.send(t1, "four", "r4")).queued).toBe(false);
  queue.stop();
});

test("keeps the queue across a restart", async () => {
  const { hub, writer, queue } = kit();
  await queue.send(t1, "survives", "r1");
  queue.stop();
  const again = new WriteQueue(hub, writer);
  const sent = deliveredTo(hub, "r1");
  writer.goLive("lab-a");
  again.start();
  await sent;
  expect(writer.sent).toEqual(["survives"]);
  again.stop();
});

test("over the hub's executor, a write waits in the queue until the executor can send, never dropped as refused", async () => {
  const { executorWriter } = await import("../src/hub/queue/index.ts");
  const { hub, events } = kit();
  const queue = new WriteQueue(hub, executorWriter(hub));
  queue.start();
  const sent = await queue.send(t1, "wait for me", "r1");
  expect(sent.queued).toBe(true);
  expect(hub.db.all("SELECT 1 FROM queued_writes").length).toBe(1);
  expect(events()).toEqual([]);
  queue.stop();
});

test("a message the node's or the workspace's full disk refused stays queued and goes out once there is room", async () => {
  const { executorWriter } = await import("../src/hub/queue/index.ts");
  const { executors, ExecutorError } = await import("../src/hub/executor/index.ts");
  const { hub, events } = kit();
  const refusals = [
    ExecutorError.failed("lab-a", "send", "database or disk is full"),
    Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" }),
    ExecutorError.failed("lab-a", "send", "ENOSPC: no space left on device, open 'run.json'"),
  ];
  const runs: string[] = [];
  const ex = executors(hub) as unknown as Record<string, unknown>;
  ex.isConnected = ex.isReady = () => true;
  ex.cachedRunner = () => undefined;
  ex.sendWith = async (_target: unknown, _message: string, request: string) => {
    const refused = refusals.shift();
    if (refused) throw refused;
    runs.push(request);
    return { runId: "run-1", queued: false };
  };
  const queue = new WriteQueue(hub, executorWriter(hub));
  const delivered = deliveredTo(hub, "r1");
  queue.start();
  // Refused live: the queue keeps it, rather than the sender hearing of a failure.
  expect((await queue.send(t1, "wait for room", "r1")).queued).toBe(true);
  await delivered;
  expect([runs, refusals.length]).toEqual([["r1"], 0]);
  expect(events().map((e) => e.type)).toEqual(["write.delivered"]);
  queue.stop();
});
