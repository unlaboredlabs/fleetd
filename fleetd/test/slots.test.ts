// The slot board (crates/fleetd/src/hub/slots/{board,sizing,mod}.rs tests) and cap_set (hub/tasks/cap.rs).
import { describe, expect, test } from "bun:test";
import { Hub } from "../src/hub/api/hub.ts";
import { why } from "../src/hub/link/guard.ts";
import { Board, GRANTED, LOCAL, type Machine, type SlotPriority, SETTLE_MS, slotState, WHY_MAX } from "../src/hub/slots/board.ts";
import { capSet } from "../src/hub/slots/cap.ts";
import { Slots } from "../src/hub/slots/index.ts";
import { diskRoom, HARD_TOP } from "../src/hub/slots/sizing.ts";
import { HubDb } from "../src/hub/store/db.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { minFreeBytes } from "../src/node/load/index.ts";
import type { MachineId, ProjectRef } from "../src/shared/contracts.ts";
import { computerSize, RUNNER_ID } from "../src/shared/sandbox.ts";
import { key, kit, project } from "./work-kit.ts";


describe("sizing", () => {
  test("a large disk with 195 GB free admits new agents even after a pause", () => {
    const totalBytes = 1_965_172_678_656;
    const load = (freeBytes: number) => ({ cpus: 64, load1: 0, disk: { totalBytes, freeBytes, minFreeBytes: minFreeBytes(totalBytes) } });
    const sample = load(195_183_529_984);
    expect(why(sample, true)).toBeUndefined();
    expect(diskRoom(sample)).toBe(19);
    expect(why(load(99e9), false)).toBe("99 GB free");
    expect(why(load(109e9), true)).toBe("109 GB free");
  });

  test("the disk ceiling changes neither smaller volumes nor explicit reserves", () => {
    expect(minFreeBytes(100e9)).toBe(20e9);
    expect(minFreeBytes(500e9)).toBe(50e9);
    expect(minFreeBytes(2e12, 150)).toBe(150e9);
    expect(minFreeBytes(2e12, 0)).toBe(0);
  });
});

const project_ = (p: string, m = "lab-a"): ProjectRef => ({ machineId: m, projectId: p });

/** A machine that fits `cap`, with room on its disk for `diskRoom` new agents if known. */
function machine(m: string, cap: number, disk?: number): Machine {
  return { machineId: m, name: `${m}-box`, auto: { cap, why: "memory 18 GB" }, ...(disk !== undefined ? { diskRoom: disk } : {}) };
}

const queued = (reason: string) => ({ granted: false, reason });

/** The board plus what the tasks area's release listener would see: holders granted other than by their own acquire. */
class Kit {
  seen: string[] = [];
  grants: string[] = [];
  constructor(public board: Board) {}
  static fleet(cap: number) {
    return Kit.on(cap, [machine("lab-a", HARD_TOP)]);
  }
  static on(cap: number | undefined, machines: Machine[]) {
    return new Kit(new Board(cap, [], machines, []));
  }
  held(): string[] {
    return this.board
      .claims()
      .filter((c) => c.state === "held")
      .sort((a, b) => a.order - b.order)
      .map((c) => c.holder);
  }
  freed() {
    this.board.evaluate();
    for (const h of this.held()) {
      if (!this.seen.includes(h)) {
        this.grants.push(h);
        this.seen.push(h);
      }
    }
  }
  acquire(holder: string, r: ProjectRef, p: SlotPriority = "work") {
    const g = this.board.acquire(holder, r, p);
    if (g.granted && !this.seen.includes(holder)) this.seen.push(holder);
    return g;
  }
  work(holder: string) {
    return this.acquire(holder, project_("pa"));
  }
  release(holder: string) {
    if (this.board.release(holder)) this.freed();
  }
  thread(t: string, running: boolean) {
    if (this.board.observe("lab-a", t, running)) this.freed();
  }
  setCap(cap: number | undefined, max?: [ProjectRef, number]) {
    this.board.setCap(cap, max && { projectRef: max[0], maxAgents: max[1] });
    this.freed();
    return this.board.state();
  }
}

describe("board", () => {

  test("a fresh disk sample after checkout and setup admits only the measured room, before the ten-minute fallback", () => {
    const r = project_("pa");
    const totalBytes = 1_965_172_678_656;
    const minFreeBytes = Math.floor(totalBytes / 10);
    const room = (copies: number) => diskRoom({ cpus: 64, load1: 0, disk: { totalBytes, minFreeBytes, freeBytes: 229 * 2 ** 30 - copies * 3_000_000_000 } });
    expect([room(0), room(9)]).toEqual([9, 4]);
    const m = machine(r.machineId, 64, room(0));
    const b = new Board(undefined, [], [m], []);
    b.tick(0);
    const places: Record<string, string> = {};
    for (let i = 0; i < 16; i++) {
      const id = `T${i}`;
      if (b.acquire(id, r, "work").granted) {
        b.bind(id, m.machineId, id);
        places[id] = LOCAL;
      }
    }
    expect(b.agents(r)).toEqual([9, 7]);
    // The node reads disk before gathering places. Its first sight of a live thread might still predate setup.
    b.tick(15_000);
    expect(b.observeMachine(m.machineId, m.name, m.auto, room(0), [], places, [], 15_000)).toBe(false);
    expect(b.room(r)).toBe(0);
    b.tick(30_000);
    expect(b.observeMachine(m.machineId, m.name, m.auto, room(9), [], places, [], 30_000)).toBe(true);
    b.evaluate();
    expect(b.agents(r)).toEqual([13, 3]);
    expect(b.room(r)).toBe(0);
    b.tick(45_000);
    b.observeMachine(m.machineId, m.name, m.auto, room(9), [], places, [], 45_000);
    b.evaluate();
    expect(b.agents(r)).toEqual([13, 3]);
  });

  test("only the bound thread on the right machine settles, never a stale, missing or replayed disk report", () => {
    const r = project_("pa");
    const m = machine(r.machineId, 12, 3);
    const b = new Board(undefined, [], [m], []);
    b.tick(0);
    for (const id of ["active", "setting-up", "unbound"]) expect(b.acquire(id, r, "work")).toEqual(GRANTED);
    b.bind("active", m.machineId, "s1");
    b.bind("setting-up", m.machineId, "s2");
    const beat = (at: number, disk: number | undefined, machineId = m.machineId) =>
      b.observeMachine(machineId, m.name, m.auto, disk, [], { s1: LOCAL, s2: "boat", unbound: LOCAL }, [], at);
    b.tick(10_000);
    beat(10_000, 3);
    beat(10_000, 20);
    beat(9_000, 20);
    beat(10_000, 20, "other");
    expect(b.room(r)).toBe(0);
    b.tick(90_000);
    beat(20_000, 20);
    beat(90_000, undefined);
    expect(b.room(r)).toBe(0);
    b.tick(105_000);
    beat(105_000, 3);
    expect(b.room(r)).toBe(1);
    expect(b.release("unbound")).toBe(true);
    expect(b.room(r)).toBe(2);
    expect(b.tick(SETTLE_MS - 1)).toBe(false);
    expect(b.tick(SETTLE_MS)).toBe(true);
    expect(b.room(r)).toBe(3);
  });

  test("a skewed node recovers raw disk room but cannot settle reservations early", () => {
    const ref = project_("pa");
    const board = new Board(undefined, [], [], []);
    const beat = (now: number, room: number) => {
      board.tick(now);
      if (board.observeMachine(ref.machineId, "devbox", { cap: 8, why: "memory" }, room, [], { session: LOCAL }, [], now - 120_000)) board.evaluate();
    };
    beat(1_000_000, 0);
    expect(board.acquire("agent", ref, "work").granted).toBe(false);
    beat(1_030_000, 5);
    expect(board.placeOf("agent")).toBe(LOCAL);
    board.bind("agent", ref.machineId, "session");
    beat(1_200_000, 5);
    beat(1_215_000, 5);
    expect(board.room(ref)).toBe(4);
    beat(5_000_000, 5);
    expect(board.room(ref)).toBe(5);
  });

  test("a new or renewed live place wakes a disk-blocked continuation once", () => {
    for (const renewed of [false, true]) {
      const ref = project_("pa");
      const board = new Board(undefined, [], [], []);
      const beat = (now: number, places: Record<string, string>) => {
        board.tick(now);
        const wake = board.observeMachine(ref.machineId, "devbox", { cap: 4, why: "memory" }, 0, [], places, [], now);
        if (wake) board.evaluate();
        return wake;
      };
      beat(0, renewed ? { session: LOCAL } : {});
      board.tick(60_000);
      expect(board.acquire("again", ref, "work", false, undefined, "session").granted).toBe(false);
      expect(beat(75_000, { session: LOCAL })).toBe(true);
      expect(board.placeOf("again")).toBe(LOCAL);
      expect(beat(90_000, { session: LOCAL })).toBe(false);
    }
  });

  test("a queued continuation waits for its own slot and rechecks liveness when it frees", () => {
    const r = project_("pa");
    for (const live of [true, false]) {
      const m = machine(r.machineId, 1, 1);
      const b = new Board(undefined, [], [m], []);
      b.tick(0);
      expect(b.acquire("busy", r, "work")).toEqual(GRANTED);
      b.tick(15_000);
      b.observeMachine(m.machineId, m.name, m.auto, 0, ["boat"], { s: LOCAL }, [], 15_000);
      b.setHosted([{ provider: "boat", max: 1 }]);
      expect(b.acquire("again", r, "work", true, undefined, "s").granted).toBe(false);
      if (!live) b.tick(90_000);
      b.release("busy");
      b.evaluate();
      expect(b.placeOf("again")).toBe(live ? LOCAL : undefined);
    }
  });

  test("queues past the cap and grants the next on release", () => {
    const k = Kit.fleet(2);
    expect(k.work("T1")).toEqual(GRANTED);
    expect(k.work("T2")).toEqual(GRANTED);
    expect(k.work("T3")).toEqual(queued("fleet cap: 2 of 2 running"));
    expect(k.work("T1")).toEqual(GRANTED);
    const s = k.board.state();
    expect([s.cap, s.fleetCap, s.used, s.queued]).toEqual([2, 2, 2, 1]);
    k.release("T1");
    expect(k.grants).toEqual(["T3"]);
    k.work("T4");
    expect(k.board.release("T4")).toBe(false);
    k.release("T2");
    expect(k.grants).toEqual(["T3"]);
    const s2 = k.board.state();
    expect([s2.used, s2.queued]).toEqual([1, 0]);
  });

  test("the fleet cap and each bot's max agents both hold", () => {
    const [a, b] = [project_("pa"), project_("pb")];
    const k = Kit.fleet(3);
    k.setCap(undefined, [a, 1]);
    expect(k.acquire("T1", a)).toEqual(GRANTED);
    expect(k.acquire("T2", a)).toEqual(queued("Max agents: 1 of 1 running"));
    expect(k.acquire("T3", b)).toEqual(GRANTED);
    expect(k.acquire("T4", b)).toEqual(GRANTED);
    expect(k.acquire("T5", b)).toEqual(queued("fleet cap: 3 of 3 running"));
    expect(k.board.state().perProject).toEqual([
      { projectRef: b, maxAgents: 3, own: false, running: 2, queued: 1 },
      { projectRef: a, maxAgents: 1, own: true, running: 1, queued: 1 },
    ]);
    k.release("T1");
    expect(k.grants).toEqual(["T2"]);
    k.release("T3");
    expect(k.grants).toEqual(["T2", "T5"]);
    expect([k.board.agents(a), k.board.agents(b)]).toEqual([
      [1, 0],
      [2, 0],
    ]);
  });

  test("serves reviews, then work, FIFO within each", () => {
    const a = project_("pa");
    const k = Kit.fleet(1);
    k.work("T1");
    k.work("T2");
    k.work("T3");
    k.acquire("R1", a, "review");
    k.acquire("R2", a, "review");
    expect(k.board.position("R1")).toBe(1);
    expect(k.board.position("T2")).toBe(3);
    for (const h of ["T1", "R1", "R2", "T2"]) k.release(h);
    expect(k.grants).toEqual(["R1", "R2", "T2", "T3"]);
  });

  test("holds a slot only while the bound thread runs; a lead's thread takes none", () => {
    const a = project_("pa");
    const k = Kit.fleet(1);
    k.thread("lead1", true);
    expect(k.board.state().used).toBe(0);
    k.work("T1");
    k.board.bind("T1", a.machineId, "t1");
    k.work("T2");
    k.thread("t1", true);
    expect([k.board.state().used, k.board.state().queued]).toEqual([1, 1]);
    k.thread("t1", false);
    expect(k.grants).toEqual(["T2"]);
    k.thread("t1", true);
    expect([k.board.state().cap, k.board.state().used]).toEqual([1, 2]);
    expect(k.work("T1")).toEqual(GRANTED);
    k.thread("t1", false);
    expect(k.board.state().used).toBe(1);
    k.work("T3");
    expect(k.work("T1")).toEqual(queued("fleet cap: 1 of 1 running"));
    k.release("T2");
    expect(k.grants).toEqual(["T2", "T3"]);
  });

  test("only remote checkouts can spill past local disk room; a node making its own boxes still needs disk", () => {
    const r = project_("pa");
    const board = (remote: boolean, cap = 1) => {
      const b = new Board(undefined, [], [{ ...machine(r.machineId, cap, 9), sandboxes: ["boat"] }], []);
      b.setHosted([{ provider: "boat", max: 100 }]);
      if (remote) b.setRemoteCheckouts(true);
      return b;
    };
    for (const remote of [false, true]) {
      const b = board(remote);
      for (let i = 0; i < 16; i++) expect(b.acquire(`T${i}`, r, "work", true).granted).toBe(remote || i < 9);
      expect(b.placeOf("T0")).toBe(LOCAL);
      expect(b.hostedState()[0]?.running).toBe(remote ? 15 : 8);
      expect(b.state().perMachine[0]?.diskRoom).toBe(remote ? 8 : 0);
      expect(b.room(r)).toBe(remote ? 85 : 0);
    }
    const b = board(true, 16);
    for (let i = 0; i < 9; i++) expect(b.acquire(`T${i}`, r, "work", true)).toEqual(GRANTED);
    expect(b.acquire("local", r, "work", false)).toMatchObject({ granted: false, reason: expect.stringMatching(/^disk:/) });
    expect(b.acquire("spill", r, "work", true)).toEqual(GRANTED);
    expect(b.placeOf("spill")).toBe("boat");
    expect(b.room(r)).toBe(99);
    b.setHosted([{ provider: "boat", max: 1 }]);
    expect(b.room(r)).toBe(0);
    expect(b.acquire("queued", r, "work", true).granted).toBe(false);
    b.release("spill");
    b.evaluate();
    expect(b.placeOf("local")).toBeUndefined();
    expect(b.placeOf("queued")).toBe("boat");
  });

  test("at 14 of 100 a remote-only continuation and fresh grant leave local disk room unchanged", () => {
    const ref = project_("pa");
    const places = Object.fromEntries(Array.from({ length: 14 }, (_, index) => [`box${index}`, "boat"]));
    for (const room of [0, 1]) {
      const board = new Board(undefined, [], [
        { ...machine(ref.machineId, 1, room), sandboxes: ["boat"] },
        { ...machine(RUNNER_ID, 0), sandboxes: ["boat"], places, placesAt: 1000 },
      ], []);
      board.tick(1000);
      board.setHosted([{ provider: "boat", max: 100 }], "boat");
      board.setRemoteCheckouts(true);
      expect(board.hostedState()[0]?.running).toBe(14);
      expect(board.acquire("again", ref, "work", true, undefined, "prior")).toEqual(GRANTED);
      expect(board.acquire("new", ref, "work", true)).toEqual(GRANTED);
      expect(board.hostedState()[0]?.running).toBe(16);
      expect(board.state().perMachine.find((entry) => entry.machineId === ref.machineId)?.diskRoom).toBe(room);
    }
  });

  test("own machines only queues every role at cap while another bot spills", () => {
    const bot = project_("bench", "devbox");
    const other = project_("other", "devbox");
    const board = new Board(undefined, [], [{ ...machine("devbox", 10), sandboxes: ["boat"] }, machine("second", 2)], []);
    board.setHosted([{ provider: "boat", max: 5 }]);
    for (let index = 0; index < 10; index++) expect(board.acquire(`busy-${index}`, other, "work", true)).toEqual(GRANTED);
    board.setOwnMachinesOnly(bot, true);
    expect(board.room(bot)).toBe(0);
    expect(board.maxAgentsOf(bot)).toBe(10);
    for (const role of ["writer", "screen", "review"]) {
      expect(board.acquire(role, bot, role === "review" ? "review" : "work", true)).toMatchObject({ granted: false, reason: expect.stringContaining("10 of 10 running on devbox") });
    }
    expect(board.acquire("away", bot, "work", true, "second").granted).toBe(false);
    expect(board.acquire("overflow", other, "work", true)).toEqual(GRANTED);
    expect(board.placeOf("overflow")).toBe("boat");
    board.release("busy-0");
    board.evaluate();
    expect(board.placeOf("review")).toBe(LOCAL);
    expect(board.agents(bot)).toEqual([1, 3]);
    board.setOwnMachinesOnly(bot, false);
    board.evaluate();
    expect(board.placeOf("writer")).toBe("boat");
    expect(board.placeOf("screen")).toBe("boat");
  });

  test("own machines only rechecks a hosted grant made before the queued writer retries", () => {
    const bot = project_("bench", "devbox");
    const other = project_("other", "devbox");
    const board = new Board(undefined, [], [{ ...machine("devbox", 1, 3), sandboxes: ["boat"] }], []);
    board.setHosted([{ provider: "boat", max: 1 }]);
    board.acquire("local", other, "work", true);
    board.acquire("remote", other, "work", true);
    expect(board.acquire("waiting", bot, "work", true).granted).toBe(false);
    board.release("remote");
    board.evaluate();
    expect(board.placeOf("waiting")).toBe("boat");
    board.setOwnMachinesOnly(bot, true);
    expect(board.acquire("waiting", bot, "work", true).granted).toBe(false);
    expect(board.placeOf("waiting")).toBeUndefined();
    expect(board.hostedState()[0]?.running).toBe(0);
    board.release("local");
    board.evaluate();
    expect(board.placeOf("waiting")).toBe(LOCAL);
    expect(board.state().perMachine[0]?.diskRoom).toBe(2);
  });

  test("own machines only rechecks a continuation granted before retry, even after its box disappears", () => {
    const bot = project_("bench", "devbox");
    for (const live of [true, false]) {
      const board = new Board(1, [], [], []);
      board.setHosted([{ provider: "boat", max: 1 }]);
      const beat = (now: number, places: Record<string, string>) => {
        board.tick(now);
        board.observeMachine("devbox", "devbox", { cap: 2, why: "test" }, 2, ["boat"], places, [], now);
      };
      beat(100_000, { previous: "boat" });
      board.acquire("busy", bot, "work", true);
      const retry = () => board.acquire("resume", bot, "work", true, undefined, "previous");
      expect(retry().granted).toBe(false);
      board.release("busy");
      board.evaluate();
      expect(board.placeOfThread("devbox", "previous")).toBe("boat");
      board.setOwnMachinesOnly(bot, true);
      if (!live) beat(110_000, {});
      expect(retry().granted).toBe(!live);
      expect(board.placeOf("resume")).toBe(live ? undefined : LOCAL);
      expect(board.placeOfThread("devbox", "previous")).toBeUndefined();
      if (live) {
        beat(110_000, {});
        board.evaluate();
      }
      board.bind("resume", "devbox", "previous");
      expect(board.placeOfThread("devbox", "previous")).toBe(LOCAL);
      expect(board.state().perMachine[0]?.diskRoom).toBe(1);
    }
  });

  test("own machines only waits for a live hosted continuation even with a skewed node clock", () => {
    const bot = project_("bench", "devbox");
    const board = new Board(undefined, [], [], []);
    board.tick(100_000);
    board.setHosted([{ provider: "boat", max: 1 }]);
    const beat = (places: Record<string, string>) => board.observeMachine("devbox", "devbox", { cap: 2, why: "test" }, 2, ["boat"], places, [], 50_000);
    beat({ previous: "boat" });
    board.setOwnMachinesOnly(bot, true);
    expect(board.acquire("resume", bot, "work", true, undefined, "previous").granted).toBe(false);
    board.evaluate();
    expect(board.placeOf("resume")).toBeUndefined();
    beat({});
    board.evaluate();
    expect(board.placeOf("resume")).toBe(LOCAL);
    expect(board.state().perMachine[0]?.diskRoom).toBe(1);
  });

  test("hosted sizes follow individual claims through the queue, never a sibling on a local slot", () => {
    const bot = project_("bench", "devbox");
    const board = new Board(undefined, [], [{ ...machine("devbox", 3), sandboxes: ["boat"] }], []);
    board.setHosted([{ provider: "boat", max: 1 }]);
    expect(board.acquire("large", bot, "work", true, undefined, undefined, { provider: "boat", size: computerSize("8/16") })).toEqual(GRANTED);
    expect(board.sizeOf("large")).toEqual({ cpu: 8, memGb: 16 });
    expect(board.acquire("small", bot, "work", true, undefined, undefined, { provider: "boat", size: computerSize() }).granted).toBe(false);
    expect(board.acquire("local", bot, "work", true, undefined, undefined, { size: computerSize("4/8") })).toEqual(GRANTED);
    expect(board.placeOf("local")).toBe(LOCAL);
    expect(board.sizeOf("local")).toBeUndefined();
    board.release("large");
    board.evaluate();
    expect(board.sizeOf("small")).toEqual({ cpu: 2, memGb: 4 });
  });

  test("own machines only overrides hosted picks, disk spill and live hosted continuations", () => {
    const bot = project_("bench", "devbox");
    const board = new Board(undefined, [], [{ ...machine("devbox", 2, 0), sandboxes: ["boat"] }], []);
    board.setRemoteCheckouts(true);
    board.setHosted([{ provider: "boat", max: 4 }], "boat");
    expect(board.acquire("existing", bot, "work", true, undefined, undefined, { provider: "boat", size: computerSize() })).toEqual(GRANTED);
    board.bind("existing", "devbox", "thread");
    board.setOwnMachinesOnly(bot, true);
    expect(board.acquire("existing", bot, "work", true)).toEqual(GRANTED);
    expect(board.placeOf("existing")).toBe("boat");
    expect(board.acquire("fresh", bot, "work", true).granted).toBe(false);
    board.observe("devbox", "thread", false);
    board.observeMachine("devbox", "devbox", { cap: 2, why: "test" }, 2, ["boat"], { thread: "boat" });
    expect(board.acquire("existing", bot, "work", true).granted).toBe(false);
    expect(board.placeOf("fresh")).toBe(LOCAL);
    expect(board.room(bot)).toBe(1);
    board.observeMachine("devbox", "devbox", { cap: 2, why: "test" }, 2, ["boat"], {});
    board.evaluate();
    expect(board.placeOf("existing")).toBe(LOCAL);
    expect(board.sizeOf("existing")).toBeUndefined();
  });

  test("disk spill respects the Linux pick, the agent's computer, fleet and project limits", () => {
    const r = project_("pa");
    const b = new Board(undefined, [], [{ ...machine(r.machineId, 8, 0), sandboxes: ["boat"] }], []);
    b.setRemoteCheckouts(true);
    const limits = [{ provider: "boat" as const, max: 2 }];
    b.setHosted(limits, "ours_only");
    expect(b.acquire("T1", r, "work", true).granted).toBe(false);
    b.setHosted(limits, "boat");
    expect(b.acquire("T1", r, "work", true)).toEqual(GRANTED);
    b.setHosted(limits);
    b.setCap(1);
    expect(b.acquire("T2", r, "work", true, undefined, undefined, { size: computerSize() })).toEqual(queued("fleet cap: 1 of 1 running"));
    b.setCap(3, { projectRef: r, maxAgents: 1 });
    expect(b.acquire("T2", r, "work", true)).toEqual(queued("Max agents: 1 of 1 running"));
    b.setCap(3, { projectRef: r, maxAgents: 2 });
    b.evaluate();
    expect(b.placeOf("T2")).toBe("boat");
    expect(b.sizeOf("T2")).toEqual({ cpu: 2, memGb: 4 });
    expect(b.state().perMachine[0]?.diskRoom).toBe(0);
  });

  test("hosted: own slots first, then each provider in order up to its limit across machines, then the queue", () => {
    const [air, big] = [project_("pa", "air"), project_("pb", "big")];
    const k = Kit.on(undefined, [{ ...machine("air", 2), sandboxes: ["boat", "acme"] }, { ...machine("big", 1), sandboxes: ["boat"] }]);
    k.board.setHosted([{ provider: "boat", max: 2 }, { provider: "acme" as never, max: 1 }]);
    const acquire = (h: string, r: ProjectRef, hostable = true) => k.board.acquire(h, r, "work", hostable);
    expect(acquire("T1", air)).toEqual(GRANTED);
    expect(acquire("T2", air)).toEqual(GRANTED);
    // Its own slots full: fleetd's computers, then the next.
    expect(acquire("T3", air)).toEqual(GRANTED);
    expect(acquire("T4", big)).toEqual(GRANTED);
    expect(acquire("T5", big)).toEqual(GRANTED);
    expect(acquire("T6", air)).toEqual(GRANTED);
    expect(["T1", "T2", "T3", "T4", "T5", "T6"].map((h) => k.board.placeOf(h))).toEqual([LOCAL, LOCAL, "boat", LOCAL, "boat", "acme"]);
    // fleetd's computers' limit is the team's: big, which makes only fleetd's computers' boxes, waits; so does air.
    expect(acquire("T7", big)).toEqual(queued("machine cap: 1 of 1 running on big-box (memory 18 GB), and hosted sandboxes are full: fleetd's computers 2 of 2"));
    expect(acquire("T8", air)).toEqual(queued("machine cap: 2 of 2 running on air-box (memory 18 GB), and hosted sandboxes are full: fleetd's computers 2 of 2, acme 1 of 1"));
    // A fleetd's computers box freed goes to the first in line that can use it.
    k.release("T3");
    expect(k.board.placeOf("T7")).toBe("boat");
    expect(k.board.placeOf("T8")).toBeUndefined();
    // A machine shows its own slots and what runs in them; the hosted limits are the team's, named, never added to
    // each machine's cap. The total counts each once.
    expect(k.board.state().perMachine.map((m) => [m.cap, m.running, m.why])).toEqual([
      [2, 2, "memory 18 GB; then the team's hosted sandboxes (fleetd's computers 2, acme 1)"],
      [1, 1, "memory 18 GB; then the team's hosted sandboxes (fleetd's computers 2)"],
    ]);
    expect(k.board.total()).toBe(6);
    // A person's number for a machine counts its own slots.
    k.board.setMachine("air", 1);
    expect(k.board.state().perMachine[0]!.cap).toBe(1);
  });

  test("hosted: a box counts against its provider while it lives, held or idle, until its node says it is gone", () => {
    const air = project_("pa", "air");
    const k = Kit.on(undefined, [{ ...machine("air", 1), sandboxes: ["boat"] }]);
    k.board.setHosted([{ provider: "boat", max: 1 }]);
    const auto = { cap: 1, why: "memory 18 GB" };
    expect(k.board.acquire("T1", air, "work", true)).toEqual(GRANTED);
    expect(k.board.acquire("T2", air, "work", true)).toEqual(GRANTED);
    expect(k.board.placeOf("T2")).toBe("boat");
    k.board.bind("T2", "air", "th2");
    k.board.observeMachine("air", "air-box", auto, undefined, ["boat"], { th2: "boat" });
    // T2's turn ends; its box stays until its claude idles out, and still counts.
    k.board.observe("air", "th2", false);
    expect(k.board.acquire("T3", air, "work", true)).toEqual(queued("machine cap: 1 of 1 running on air-box (memory 18 GB), and hosted sandboxes are full: fleetd's computers 1 of 1"));
    // T2's next turn goes back to its box, whatever else is free.
    k.release("T1");
    expect(k.board.acquire("T2", air, "work", true)).toEqual(GRANTED);
    expect(k.board.placeOf("T2")).toBe("boat");
    expect(k.board.placeOf("T3")).toBe(LOCAL);
    // Once the node says the box is gone, its room is free again.
    k.board.observe("air", "th2", false);
    expect(k.board.acquire("T4", air, "work", true)).toEqual(queued("machine cap: 1 of 1 running on air-box (memory 18 GB), and hosted sandboxes are full: fleetd's computers 1 of 1"));
    expect(k.board.observeMachine("air", "air-box", auto, undefined, ["boat"], {})).toBe(true);
    k.board.evaluate();
    expect(k.board.placeOf("T4")).toBe("boat");
  });

  test("fresh eligibility: a new agent starts only where it suits, competing or queued; a bound one keeps its place", () => {
    const air = project_("pa", "air");
    const k = Kit.on(undefined, [{ ...machine("air", 1), sandboxes: ["boat"] }]);
    k.board.setHosted([{ provider: "boat", max: 1 }]);
    // Reviews (R*) can't run on the machine's own slots; every other agent may run anywhere.
    k.board.setFreshEligibility((holder, place) => !(holder.startsWith("R") && place === LOCAL));
    const acquire = (h: string, p: SlotPriority = "work") => k.board.acquire(h, air, p, true);
    // Its own slot is free but doesn't suit R1: it goes to the provider, and leaves the slot to W1.
    expect(acquire("R1", "review")).toEqual(GRANTED);
    expect(k.board.placeOf("R1")).toBe("boat");
    expect(acquire("W1")).toEqual(GRANTED);
    expect(k.board.placeOf("W1")).toBe(LOCAL);
    k.release("W1");
    // Competing: with only the machine's slot free, R2 waits, saying why, and W2 behind it takes the slot.
    expect(acquire("R2", "review")).toEqual(
      queued("machine cap: 0 of 1 running on air-box (memory 18 GB), and hosted sandboxes are full: fleetd's computers 1 of 1; a slot on air-box is free but doesn't suit this task"),
    );
    expect(acquire("W2")).toEqual(GRANTED);
    expect(k.board.placeOf("W2")).toBe(LOCAL);
    k.release("W2");
    k.board.evaluate();
    expect(k.board.placeOf("R2")).toBeUndefined();
    // Queued: once the provider frees, re-evaluation places R2 there, never on the machine.
    k.release("R1");
    expect(k.board.placeOf("R2")).toBe("boat");
    // A bound claim isn't new: back from idle with only the machine's slot free, it runs there.
    k.board.bind("R2", "air", "th2");
    k.board.observe("air", "th2", false);
    k.board.observeMachine("air", "air-box", { cap: 1, why: "memory 18 GB" }, undefined, ["boat"], { th9: "boat" });
    expect(acquire("R2", "review")).toEqual(GRANTED);
    expect(k.board.placeOf("R2")).toBe(LOCAL);
    // Back to the default: anywhere.
    k.release("R2");
    k.board.observeMachine("air", "air-box", { cap: 1, why: "memory 18 GB" }, undefined, ["boat"], {});
    k.board.setFreshEligibility(undefined);
    expect(acquire("R3", "review")).toEqual(GRANTED);
    expect(k.board.placeOf("R3")).toBe(LOCAL);
  });
});

describe("the service", () => {
  const fresh = (now = () => 1_792_000_000_000) => {
    const clock = { now };
    const db = HubDb.memory();
    const hub = new Hub({ home: "", listen: { host: "127.0.0.1", port: 0 } }, db, clock);
    const open = () => new Slots(db, clock, store(hub), events(hub));
    return { hub, db, open };
  };

  test("the measured room wakes the queue exactly once; a diskless heartbeat cannot free it", () => {
    let now = 0;
    const s = fresh(() => now).open();
    const r = project_("pa");
    const observe = (at: number, disk = true) => {
      now = at;
      s.observeMachine(r.machineId, "lab", {
        cpus: 8, load1: 0, ...(at > 0 ? { places: { s1: LOCAL } } : {}),
        ...(disk ? { disk: { totalBytes: 200e9, freeBytes: 26e9, minFreeBytes: 20e9 } } : {}),
      }, now);
    };
    observe(0);
    const ask = (holder: string) => s.acquire({ holder, projectRef: r, priority: "work" });
    expect(ask("first")).toEqual(GRANTED);
    s.bind("first", { machineId: r.machineId, threadId: "s1" });
    expect(ask("next").granted).toBe(false);
    const wakes: (string | undefined)[] = [];
    s.onRelease(() => wakes.push(s.placeOf("next")));
    observe(15_000);
    observe(20_000, false);
    expect(wakes).toEqual([undefined]);
    observe(30_000);
    observe(30_000);
    expect(wakes).toEqual([undefined, LOCAL]);
    expect(ask("last").granted).toBe(false);
  });

  test("spawns never overshoot max agents", () => {
    const { open } = fresh();
    const s = open();
    const r = project_("p1");
    s.setCap({ maxAgents: { projectRef: r, maxAgents: 2 } });
    const granted = Array.from({ length: 24 }, (_, i) => s.acquire({ holder: `T${i + 1}`, projectRef: r, priority: "work" }));
    expect(granted.filter((g) => g.granted).length).toBe(2);
    expect({ ...s.agents(r), movedMs: 0 }).toEqual({
      running: 2,
      maxAgents: 2,
      queued: 22,
      source: { kind: "project" },
      movedMs: 0,
    });
  });
});

describe("cap_set", () => {

  test("the fleet cap needs admin everywhere, and a bot max above it is refused", async () => {
    const { hub, tools, ok, refused } = kit();
    // The tasks area wires it; until then the test does.
    tools.add("cap_set", capSet);
    const r = project_("p1");
    project(hub, r);
    expect(await refused(key("operate"), "cap_set", { cap: 4 })).toBe("forbidden");
    const out = await ok(key("admin"), "cap_set", { cap: 4 });
    expect(out.next).toStartWith("Fleet cap set to 4 (the machines fit ");
    expect(await refused(key("admin"), "cap_set", { project: { projectRef: r, maxAgents: 5 } })).toBe("invalid");
    expect(await refused(key("admin"), "cap_set", { machine: { machineId: "nope", maxAgents: 2 } })).toBe("not_found");
    expect(await refused(key("admin"), "cap_set", {})).toBe("invalid");
  });
});

