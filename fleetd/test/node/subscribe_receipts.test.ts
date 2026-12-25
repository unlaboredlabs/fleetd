// A restarted hub's first subscribe asks for a snapshot, which carries no steer receipts: the node sends the receipts
// it stored past the hub's cursor (`receiptsAfter`) before it, so a turn that took a steer while the hub was down is
// told (the delivery property's counterexample, test/property/delivery-regressions.test.ts).
import { expect, test } from "bun:test";
import { join } from "node:path";
import { type SessionConfig, SessionService } from "../../src/node/sessions/index.ts";
import type { MachineEvent } from "../../src/shared/sessions.ts";
import { tempHome } from "../helpers.ts";
import { until } from "./session-kit.ts";

test("a snapshot subscribe gets the steer receipts stored past the hub's cursor, before the snapshot", async () => {
  const home = tempHome();
  const config: SessionConfig = {
    home: join(home.dir, "node"),
    claudeEnv: join(home.dir, "claude.env"),
    baseEnv: { HOME: home.dir, PATH: process.env.PATH ?? "/usr/bin:/bin", BUN_BIN: process.execPath },
    claudeBin: "/bin/true",
    fleetd: ["/bin/true"],
    retryScheduleMs: [50],
    idleReapMs: 60_000,
  };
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
