// What a self-hosted team gets where private code answers for fleetd's computers (src/plugs/tasks.ts): its agents
// run on its own computers, and nothing holds or stops them.
import { expect, test } from "bun:test";
import type { Task } from "fleetd/contracts";
import type { Service, Tx } from "../../src/area.ts";
import type * as Plugs from "../../src/plugs/tasks.ts";

test("with no fleetd computers, agents run on the team's own and no limit holds them, asked without a query", async () => {
  const file = "../../src/plugs/tasks.ts?unfilled"; // a copy the cloud hasn't filled
  const plugs = (await import(file)) as typeof Plugs;
  expect(plugs.pickOf.filled()).toBe(false);
  const tx = (() => {
    throw new Error("a query was sent");
  }) as unknown as Tx;
  expect(await plugs.pickOf(tx)).toBe("own_only");
  expect(await plugs.spills(tx)).toBe(false);
  expect(await plugs.profileUnfit(tx, {} as Task)).toBeUndefined();
  expect(await plugs.stoppedFor(tx, { projectId: "p", personId: "u" })).toBeUndefined();
  expect(await plugs.heldSaid(tx)).toBeUndefined();
  expect(await plugs.heldNow(tx, 0, { cpu: 1, memGb: 2 })).toBeUndefined();
});

test("with no fleetd computers, a start is the board's own: no room there, no word but the board's", async () => {
  const file = "../../src/plugs/tasks.ts?unfilled";
  const plugs = (await import(file)) as typeof Plugs;
  const tx = (() => {
    throw new Error("a query was sent");
  }) as unknown as Tx;
  const task = { taskId: "T1" } as Task;
  const service = {} as Service;
  expect(await plugs.hostedRoom(tx, 0)).toEqual({ limits: [], pick: "own_only", spill: false, unable: new Map() });
  expect(await plugs.sentOn(tx, task)).toBeUndefined();
  expect(await plugs.takesTask(tx, service, task, "devbox")).toBeUndefined();
  expect(await plugs.fitsThere(tx, task, "devbox")).toBe(false);
  expect(await plugs.hostedRefusal(tx, task)).toBe("Fleetd's computers aren't available in this workspace.");
  expect(await plugs.goesThere(tx, task, { machineId: "devbox", threadId: "t" })).toBeUndefined();
  expect(await plugs.waitWords(tx, task, "devbox", "devbox is full")).toBe("devbox is full");
  expect(await plugs.sealRefused(tx, task)).toBeUndefined();
  expect(plugs.computerSoon(service, "team", "bot", { cpu: 2, memGb: 4 }, { orderId: "W1" })).toBeUndefined();
  expect(await plugs.slotWait(tx, 0, task, "devbox is full: 4 of 4")).toBeUndefined();
  expect(await plugs.sizeRefused(tx, 0, { cpu: 64, memGb: 256 })).toBeUndefined();
});

test("with no fleetd computers, no agent waits, starts or is held there", async () => {
  const file = "../../src/plugs/tasks.ts?unfilled";
  const plugs = (await import(file)) as typeof Plugs;
  const tx = (() => {
    throw new Error("a query was sent");
  }) as unknown as Tx;
  const task = { taskId: "T1" } as Task;
  const service = {} as Service;
  expect(await plugs.wholeReply(tx, "s", "the end")).toBeUndefined();
  expect(await plugs.startsOf(tx, ["s"])).toEqual(new Map());
  expect(await plugs.wakesItself(tx, 0, "s")).toBe(false);
  expect(await plugs.signinThere(tx, "claude", "u")).toBe(false);
  expect(await plugs.unfitStart(tx, task, "its computer can't reach Claude's API at a.example")).toBeUndefined();
  expect(await plugs.goHome(tx, service)).toBe(false);
  expect(await plugs.spawnedInLine(service, "team", task)).toBeUndefined();
  expect(await plugs.heldEnd(tx, task)).toBeUndefined();
});
