// The slot board (crates/fleetd/src/hub/slots/{board,sizing,mod}.rs tests) and cap_set (hub/tasks/cap.rs).
import { describe, expect, test } from "bun:test";
import { Hub } from "../src/hub/api/hub.ts";
import { why } from "../src/hub/link/guard.ts";
import { Board, GRANTED, LOCAL, type Machine, type SlotPriority, SETTLE_MS } from "../src/hub/slots/board.ts";
import { capSet } from "../src/hub/slots/cap.ts";
import { Slots } from "../src/hub/slots/index.ts";
import { diskRoom, HARD_TOP } from "../src/hub/slots/sizing.ts";
import { HubDb } from "../src/hub/store/db.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { minFreeBytes, noRoom } from "../src/node/load/index.ts";
import type { ProjectRef } from "../src/shared/contracts.ts";
import { computerSize } from "../src/shared/sandbox.ts";
import { crashable } from "./property/crash-db.ts";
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

  test("a node frees waiting agents' packages for as long as the hub can't start one more agent there", () => {
    for (const total of [200e9, 700e9, 2000e9]) {
      const minFree = minFreeBytes(total);
      for (let free = minFree - 2e9; free <= minFree + 12e9; free += 0.5e9) {
        const disk = { totalBytes: total, freeBytes: free, minFreeBytes: minFree };
        const load = { cpus: 4, load1: 0, disk };
        expect([total, free, noRoom(disk)]).toEqual([total, free, why(load, true) !== undefined || diskRoom(load) === 0]);
      }
    }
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
  release(holder: string) {
    if (this.board.release(holder)) this.freed();
  }
  setCap(cap: number | undefined, max?: [ProjectRef, number]) {
    this.board.setCap(cap, max && { projectRef: max[0], maxAgents: max[1] });
    this.freed();
    return this.board.state();
  }
}

describe("board", () => {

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

  test("a machine temporarily unable to start agents reports why, not a zero cap", () => {
    const bot = project_("bot", "devbox");
    const board = new Board(undefined, [], [machine(bot.machineId, 5)], []);
    for (let index = 0; index < 5; index++) expect(board.acquire(`busy-${index}`, bot, "work")).toEqual(GRANTED);
    board.observeMachine(bot.machineId, "devbox", { cap: 0, why: "not connected" }, undefined);
    expect(board.acquire("next", bot, "work")).toEqual(queued("devbox can't start new agents: not connected"));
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

  test("a single own-machine request stays local through a queue even when the workspace uses only fleetd's computers", () => {
    const bot = project_("bench", "devbox");
    const board = new Board(undefined, [], [{ ...machine("devbox", 1), sandboxes: ["boat"] }], []);
    board.setHosted([{ provider: "boat", max: 2 }], "boat");
    const local = (id: string) => board.acquire(id, bot, "work", false, undefined, undefined, { provider: LOCAL });
    expect(local("first")).toEqual(GRANTED);
    expect(local("second").granted).toBe(false);
    expect(board.acquire("normal", bot, "work", true)).toEqual(GRANTED);
    expect(board.placeOf("normal")).toBe("boat");
    board.release("first");
    board.evaluate();
    expect(board.placeOf("second")).toBe(LOCAL);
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

  test("an agent sent to a provider by name runs on the hosted machine under a pick of own machines only, to that provider's limit", () => {
    const bot = project_("bench", "devbox");
    const board = new Board(undefined, [], [machine("devbox", 2), { ...machine("hosted", 0), sandboxes: ["boat"] }], []);
    board.setHosted([{ provider: "boat", max: 1 }], "ours_only");
    const there = { provider: "boat", size: computerSize() } as const;
    expect(board.acquire("sent", bot, "work", true, "hosted", undefined, there)).toEqual(GRANTED);
    expect(board.placeOf("sent")).toBe("boat");
    expect(board.acquire("full", bot, "work", true, "hosted", undefined, there).granted).toBe(false);
    // One that names none still goes by the pick.
    expect(board.acquire("unsent", bot, "work", true, "hosted").granted).toBe(false);
    expect(board.acquire("own", bot, "work", true)).toEqual(GRANTED);
    expect(board.placeOf("own")).toBe(LOCAL);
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

  test("a slot freed while the disk is full is stored as free once there is room", () => {
    const f = fresh();
    const wrapped = crashable(f.db.conn);
    (f.db as unknown as { conn: unknown }).conn = wrapped.conn;
    const s = f.open();
    const r = project_("pa");
    expect(s.acquire({ holder: "first", projectRef: r, priority: "work" })).toEqual(GRANTED);
    const held = () => f.db.all<{ holder: string }>("SELECT holder FROM slot_claims").map((c) => c.holder);
    expect(held()).toEqual(["first"]);
    wrapped.crash.full = true;
    expect(() => s.release("first")).toThrow("disk is full");
    wrapped.crash.full = false;
    s.acquire({ holder: "second", projectRef: r, priority: "work" });
    expect(held()).toEqual(["second"]);
  });

  test("a slot freed while the disk is full wakes the queue once there is room, whichever change is stored first", () => {
    const f = fresh();
    const wrapped = crashable(f.db.conn);
    (f.db as unknown as { conn: unknown }).conn = wrapped.conn;
    const s = f.open();
    const r = project_("pa");
    s.setCap({ cap: 1 });
    s.acquire({ holder: "first", projectRef: r, priority: "work" });
    s.acquire({ holder: "second", projectRef: r, priority: "work" });
    let wakes = 0;
    s.onRelease(() => void wakes++);
    wakes = 0;
    wrapped.crash.full = true;
    expect(() => s.release("first")).toThrow("disk is full");
    wrapped.crash.full = false;
    expect(wakes).toBe(0);
    s.setCap({ cap: 1 });
    expect([s.placeOf("second"), wakes]).toEqual([LOCAL, 1]);
  });

  test("an agent's end the board couldn't store on a full disk is read again and wakes the queue", () => {
    const f = fresh();
    const wrapped = crashable(f.db.conn);
    (f.db as unknown as { conn: unknown }).conn = wrapped.conn;
    const s = f.open();
    const r = project_("pa");
    s.setCap({ cap: 1 });
    s.acquire({ holder: "first", projectRef: r, priority: "work" });
    s.bind("first", { machineId: r.machineId, threadId: "s1" });
    s.acquire({ holder: "second", projectRef: r, priority: "work" });
    let wakes = 0;
    s.onRelease(() => void wakes++);
    wakes = 0;
    events(f.hub).append({ at: "2026-10-14T00:00:00.000Z", type: "thread.completed", machineId: r.machineId, projectId: r.projectId, threadId: "s1", summary: "done", data: {} });
    wrapped.crash.full = true;
    expect(() => s.catchUp()).toThrow("disk is full");
    wrapped.crash.full = false;
    // As the follower's next try, with nothing new to read.
    s.catchUp();
    expect([s.placeOf("second"), wakes]).toEqual([LOCAL, 1]);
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
