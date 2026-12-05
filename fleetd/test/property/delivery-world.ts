// The world the delivery property runs in (delivery.test.ts): a hub on a file of its own, with its real write queue,
// wakes, steers and executor, on bun's fake timers and clock, linked to a stand-in node (delivery-node.ts). A restart
// kills the hub (its database dies at once, or at a chosen write) and opens a new one on the same file, as a hub
// process that crashed and was started again.
import { jest } from "bun:test";
import { Hub } from "../../src/hub/api/hub.ts";
import { executors } from "../../src/hub/executor/index.ts";
import { leads } from "../../src/hub/leads/index.ts";
import { queuePorts } from "../../src/hub/leads/seams.ts";
import { executorWriter, WriteQueue } from "../../src/hub/queue/index.ts";
import { start as startQueue } from "../../src/hub/queue/loops.ts";
import { send as steerSend } from "../../src/hub/steer/index.ts";
import { start as startSteers } from "../../src/hub/steer/loops.ts";
import { HubDb } from "../../src/hub/store/db.ts";
import { store } from "../../src/hub/store/hub_store.ts";
import { isoMs } from "../../src/hub/store/time.ts";
import { TaskRecords } from "../../src/hub/tasks/records.ts";
import { wakes } from "../../src/hub/wakes/index.ts";
import type { Task } from "../../src/shared/contracts.ts";
import { seedHubDb, tempHome } from "../helpers.ts";
import { type CrashSwitch, crashable } from "./crash-db.ts";
import { StandInNode } from "./delivery-node.ts";

export const MACHINE = "devbox";
export const PROJECT = { machineId: MACHINE, projectId: "p1" };
export const LEAD = "lead-1";
export const TASK_A = "task-a";
export const TASK_B = "task-b";
export const THREADS = [LEAD, TASK_A, TASK_B] as const;
/** The write queue's limit here: short, so a run reaches it. */
export const TTL_MS = 10 * 60_000;
export const START = Date.parse("2026-11-08T10:00:00Z");

/** Lets every promise and immediate that can run, run. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

export class World {
  readonly home = tempHome();
  readonly node: StandInNode;
  hub!: Hub;
  crash!: CrashSwitch;
  private db!: HubDb;
  /** Whether the model has the node's link down (dropped, until a relink). */
  linkDown = false;
  hubs = 0;
  /** The tasks: A writes to B. */
  from!: Task;
  to!: Task;

  constructor() {
    this.node = new StandInNode(MACHINE, PROJECT.projectId, [...THREADS], () => Date.now());
    seedHubDb(this.home.dir);
  }

  /** A hub process starting on the home's file: its loops, then the node links (unless its link is down). */
  boot(): void {
    const db = HubDb.open(this.home.dir);
    db.conn.run("PRAGMA synchronous = OFF");
    let hub: Hub | undefined;
    // The process is gone: its loops stop, its node link with it.
    const wrapped = crashable(db.conn, () => {
      hub?.shutdown.abort();
      if (this.hub === hub) this.node.drop();
    });
    (db as unknown as { conn: unknown }).conn = wrapped.conn;
    this.db = db;
    this.crash = wrapped.crash;
    hub = new Hub({ home: this.home.dir, listen: { host: "127.0.0.1", port: 0 } }, db, { now: () => Date.now() });
    this.hub = hub;
    hub.area("write_queue", (h) => new WriteQueue(h, executorWriter(h), TTL_MS));
    if (this.hubs++ === 0) this.seed();
    else {
      this.from = TaskRecords.get(db.conn, this.from.taskId)!.task;
      this.to = TaskRecords.get(db.conn, this.to.taskId)!.task;
    }
    startQueue(hub);
    startSteers(hub);
    wakes(hub).start();
    if (!this.linkDown) this.node.connect(executors(hub));
  }

  private seed(): void {
    const hub = this.hub;
    const at = isoMs(START);
    store(hub).machineUpsert({ machineId: MACHINE, name: MACHINE, nodeVersion: "1", status: "online", lastSeenAt: at });
    store(hub).projectsUpsertMany(MACHINE, [
      { machineId: MACHINE, projectId: PROJECT.projectId, title: "Shop", workspaceRoot: "/srv/shop", lastActivityAt: at, threads: { failed: 0, idle: 0, running: 0, waiting: 0 } } as never,
    ]);
    const { workstream } = leads(hub).records.workstreamCreate({ projectRef: PROJECT, title: "Dark mode", text: "add dark mode", channel: "app", by: "human", at });
    leads(hub).records.leadPut({ projectRef: PROJECT, threadId: LEAD, startedAt: at, sessionGeneration: 1 });
    const task = (threadId: string, title: string) =>
      TaskRecords.create(hub.db.conn, {
        taskId: "T0",
        projectRef: PROJECT,
        workstreamId: workstream.workstreamId,
        title,
        kind: "write",
        prompt: title,
        state: "running",
        attempt: 1,
        createdAt: at,
        threadRef: { machineId: MACHINE, threadId },
      } as Task);
    this.from = task(TASK_A, "writer A");
    this.to = task(TASK_B, "writer B");
  }

  /** The hub process dies here: its file keeps what it committed, its loops stop, the node's link goes with it. */
  kill(): void {
    this.crash.kill();
    this.node.drop();
    this.hub.shutdown.abort();
    this.db.close();
  }

  restart(): void {
    this.kill();
    this.boot();
  }

  /** A person's message to a thread (a lead's chat, a task's), through the queue as the hub sends it. */
  say(threadId: string, text: string, crid: string) {
    return queuePorts(this.hub).send({ machineId: MACHINE, threadId }, text, crid);
  }

  /** Agent A's message to agent B (`agent_message`): a steer, with its receipt. */
  peer(text: string, crid: string) {
    return steerSend(this.hub, { kind: "agent", from: this.from, message: `M-${crid}` }, { target: { taskId: this.to.taskId }, text, mode: "queue", refs: [], attached: [], clientRequestId: crid });
  }

  wake(threadId: string, text: string, crid: string, inSec: number, everySec?: number) {
    return wakes(this.hub).set({
      target: { machineId: MACHINE, threadId } as never,
      schedule: everySec ? { kind: "every", everySec } : ({ kind: "at", at: isoMs(Date.now() + inSec * 1000), tz: "UTC" } as never),
      message: text,
      once: !everySec,
      catchUp: "fire_once",
      clientRequestId: crid,
      createdBy: "key_person",
    });
  }

  relink(): void {
    this.linkDown = false;
    this.node.connect(executors(this.hub));
  }

  drop(): void {
    this.linkDown = true;
    this.node.drop();
  }

  /** On the real clock (a nightly run's): waits are real. */
  real = false;

  /** Moves the fake clock on `ms`, a second at a time, letting what each second wakes run; on the real clock, waits. */
  async wait(ms: number): Promise<void> {
    if (this.real) {
      await Bun.sleep(ms);
      return settle();
    }
    for (let left = ms; left > 0; left -= 1000) {
      jest.advanceTimersByTime(Math.min(left, 1000));
      await settle();
    }
  }

  rows<T>(sql: string, params: unknown[] = []): T[] {
    return this.hub.db.all<T>(sql, params as never);
  }

  done(): void {
    try {
      this.kill();
    } catch {}
    this.home.done();
  }
}
