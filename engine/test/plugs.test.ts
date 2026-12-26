// What a self-hosted fleetd gets from the frame's plugs (src/plugs.ts, src/plugs/frame.ts): their answers before anything
// fills them. The cloud's own are filled for every other test, so this reads a copy of each file.
import { expect, test } from "bun:test";
import type { Clock } from "fleetd/shared/clock";
import type { Caller, Service, Tx } from "../src/area.ts";
import type * as Plugs from "../src/plugs.ts";
import type * as Frame from "../src/plugs/frame.ts";

const file = "../src/plugs.ts?unfilled";
const plugs = (await import(file)) as typeof Plugs;
const frameFile = "../src/plugs/frame.ts?unfilled";
const frame = (await import(frameFile)) as typeof Frame;

test("what fleetd says goes out as written", () => {
  const refusal = { code: "failed", message: "A machine isn't answering", next: "Try again." };
  expect(plugs.words().line(refusal.message)).toBe(refusal.message);
  expect(plugs.words().answer(refusal)).toBe(refusal);
  expect(plugs.words().frame(JSON.stringify(refusal))).toBe(JSON.stringify(refusal));
  expect(frame.serviceName()).toBe("fleetd");
});

test("no traffic and no firsts are counted, and the database is asked nothing for them", async () => {
  expect(plugs.noteTraffic({} as Service, "screens", 10)).toBeUndefined();
  expect(await plugs.noteFirst({} as Tx, {} as Service, "message", { atMs: 1 })).toBeUndefined();
});

/** A transaction that runs nothing: a statement asked of it is a failure, a piece of one comes back as its text. */
const piece = ((text: TemplateStringsArray) => text.join("?")) as unknown as Tx;
const unasked = (() => {
  throw new Error("the database was asked");
}) as unknown as Tx;

test("no person has an account beyond the team nor needs one for a personal computer, and nothing is kept, moved or taken away for one", async () => {
  expect(String(plugs.hasAccount(piece, "person_1"))).toBe("false");
  expect(String(frame.mayUsePersonalComputer(piece, "person_1"))).toBe("true");
  await frame.personUsed(unasked, "person_1", 1, 1);
  await frame.personRemoved(unasked, "person_1", 1);
  await frame.personErased(unasked, "person_1", "Deleted person");
  await frame.accountMoved(unasked, "person_1", "person_2");
  await frame.strayAccounts(unasked);
});

test("fleetd has no computers of its own: none runs, none takes time to start", () => {
  expect(String(frame.computersRunning(piece))).toBe("false");
  expect(frame.computerReadyMs()).toBe(0);
});

test("a machine that joins and links is told nothing more, and the team's tailnet is off", async () => {
  await frame.machineJoins(unasked);
  await frame.machineCame(unasked, {} as Clock, "machine_1");
  expect(frame.machineLinked({} as Service, "team", "machine_1")).toBeUndefined();
  expect(await frame.tailnetSeen(unasked)).toEqual({ state: { status: "off" }, suffix: undefined });
});

test("the app sends no counts of its own", async () => {
  expect(await frame.appCounts({} as Service, "team", {} as Caller)).toBeUndefined();
});

test("the operator has no host, no page on every host and no deploy that waits, and no team was deleted", async () => {
  const asked = { remote: "", idle: () => {}, probe: () => undefined };
  const answer = await frame.operatorHost({} as Service, new Request("https://ops.fleetd.test/"), asked);
  expect([answer?.status, await answer?.text()]).toEqual([404, "not found"]);
  expect(frame.everyHost("/model-fault/down")).toBeUndefined();
  expect(await frame.deployHeld({} as Service)).toBeUndefined();
  expect(await frame.wasDeleted({} as Service, "acme")).toBe(false);
});

test("the frame adds nothing to what it does itself: no abilities, no reports of errors, no wait when it stops", async () => {
  expect(frame.abilities()).toEqual([]);
  expect(frame.noteError({} as Service, new Error("no"), { in: "http" })).toBeUndefined();
  await frame.answersDone({} as Service);
});

test("no team's computers run or are held here", () => {
  const none = "select null::uuid where false";
  expect(String(frame.teamsRunning(piece))).toBe(none);
  expect(String(frame.teamsHeld(piece, "instance_1"))).toBe(none);
});

test("every key sees the workspace's tools", async () => {
  expect(await frame.ownTools({} as Service, "team", {} as Caller)).toBeUndefined();
});
