// A restarted hub's first subscribe asks for a snapshot, which carries no steer receipts: the node sends the receipts
// it stored past the hub's cursor (`receiptsAfter`) before it, so a turn that took a steer while the hub was down is
// told (the delivery property's counterexample, test/property/delivery-regressions.test.ts).
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { copyFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type SessionConfig, SessionService } from "../../src/node/sessions/index.ts";
import type { MachineEvent } from "../../src/shared/sessions.ts";
import { tempHome } from "../helpers.ts";
import { until } from "./session-kit.ts";

const configOf = (home: ReturnType<typeof tempHome>): SessionConfig => ({
  home: join(home.dir, "node"),
  claudeEnv: join(home.dir, "claude.env"),
  baseEnv: { HOME: home.dir, PATH: process.env.PATH ?? "/usr/bin:/bin", BUN_BIN: process.execPath },
  claudeBin: "/bin/true",
  fleetd: ["/bin/true"],
  retryScheduleMs: [50],
  idleReapMs: 60_000,
});

test("a snapshot subscribe gets the steer receipts stored past the hub's cursor, before the snapshot", async () => {
  const home = tempHome();
  const config = configOf(home);
  const service = await SessionService.start(config);
  try {
    const receipt = (steerId: string, stage: string) =>
      service.store.appendEvent({ type: "steer", sessionId: "s1", runId: `r-${steerId}`, steerId, stage, at: "2026-11-08T10:00:00.000Z" } as MachineEvent);
    // What the hub saw before it went down, then what happened while it was.
    const seen = receipt("S1", "delivered").seq;
    receipt("S2", "delivered");
    receipt("S1", "acknowledged");

    const subscribe = async (call: Record<string, unknown>) => {
      const got: { seq: number; event: { type: string; steerId?: string; stage?: string } }[] = [];
      const detach = service.attach((f) => {
        if (f.t === "machine_event") got.push(f as never);
      });
      await service.handle({ id: "sub", call: { op: "subscribe", ...call } as never });
      await until("the snapshot", () => got.some((f) => f.event.type === "snapshot"));
      detach();
      // Another event may have come after the snapshot by now.
      return got.slice(0, got.findIndex((f) => f.event.type === "snapshot") + 1).map((f) => (f.event.type === "steer" ? `${f.event.steerId} ${f.event.stage}` : f.event.type));
    };
    expect(await subscribe({ receiptsAfter: seen })).toEqual(["S2 delivered", "S1 acknowledged", "snapshot"]);
    // An older hub (no cursor) gets the snapshot alone, as before.
    expect(await subscribe({})).toEqual(["snapshot"]);
  } finally {
    await service.stopAll();
    home.done();
  }
}, 20_000);

test("a hub that goes on from its cursor has every event before the answer, and a snapshot when the last it has were lost with the computer's power", async () => {
  const home = tempHome();
  const config = configOf(home);
  const file = join(config.home, "sessions.sqlite");
  let service = await SessionService.start(config);
  const add = (projectId: string) => service.store.upsertProject({ projectId, title: projectId, workspaceRoot: `/w/${projectId}`, updatedAt: "2026-11-08T10:00:00.000Z" }).seq;
  /** What the hub gets, in order, its answer among it. */
  const subscribe = async (after: number, last: string) => {
    const got: string[] = [];
    const detach = service.attach((f) => {
      if (f.t !== "machine_event") return;
      const event = f.event as { type: string; projectId?: string };
      got.push(event.projectId ?? event.type);
    });
    await service.handle({ id: "sub", call: { op: "subscribe", after, caughtUp: true } as never });
    got.push("the answer");
    await until("what it is told", () => got.includes(last));
    detach();
    return got.slice(0, got.indexOf(last) + 1).filter((type) => type !== "runner_info");
  };
  try {
    const cursor = add("one");
    expect(await subscribe(0, "the answer")).toEqual(["one", "caught_up", "the answer"]);
    add("two");
    expect(await subscribe(cursor, "the answer")).toEqual(["two", "caught_up", "the answer"]);
    // What the disk had as the power went, the hub having been told of one more.
    await service.store.flushed();
    const kept = join(home.dir, "kept.sqlite");
    const db = new Database(file);
    db.run(`VACUUM INTO '${kept}'`);
    db.close();
    const told = add("lost");
    await service.stopAll();
    for (const end of ["-wal", "-shm"]) rmSync(`${file}${end}`, { force: true });
    copyFileSync(kept, file);
    service = await SessionService.start(config);
    expect(add("three")).toBeGreaterThan(told);
    // It starts once more before the hub is there.
    await service.stopAll();
    service = await SessionService.start(config);
    add("four");
    expect(await subscribe(told, "snapshot")).toEqual(["the answer", "snapshot"]);
    // Still so when the link went before the hub had it; from what the disk had, the events do.
    expect(await subscribe(told, "snapshot")).toEqual(["the answer", "snapshot"]);
    expect(await subscribe(told - 1, "the answer")).toEqual(["three", "four", "caught_up", "the answer"]);
  } finally {
    await service.stopAll();
    home.done();
  }
}, 20_000);
