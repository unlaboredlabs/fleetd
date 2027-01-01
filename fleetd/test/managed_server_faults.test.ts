// The program on a server (src/managed/server) when the part that runs the machines answers late, not at all, or for
// a machine that is no longer meant: each case that was found, and then orders, delays, lost answers, failed calls
// and restarts by chance, with what must hold looked at after every step.
//
// One walk again: FLEETD_WANDER_FROM=<seed> FLEETD_WANDER_RUNS=1 bun test test/managed_server_faults.test.ts
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FREEZE_WITHIN_MS, HOST_MB, Server, VM_MB } from "../src/managed/server/server.ts";
import { PERMIT_MS, type Poolward, type Report, serverward } from "../src/shared/managed/server.ts";
import { encode, Reader } from "../src/shared/managed/wire.ts";
import { type Fault, FakePool, link } from "./fake-managed.ts";
import { type Fate, FakeNets, FakeVms } from "../fakes/vms.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const folder = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "managed-faults-"));
  dirs.push(dir);
  return dir;
};

const TOTAL_MB = 4096;
const FILES = { hypervisor: "/hypervisor", kernel: "/kernel", rootImage: "/root", code: "/code" };
const settle = () => Bun.sleep(3);

/** A server given its orders by hand, on a clock that goes on only when told. `make` again is the program started
 * again: the machines and the kept file stay. */
function bare() {
  const kept = join(folder(), "kept");
  const vms = new FakeVms();
  const at = { now: 0 };
  const said: Poolward[] = [];
  let order = 0;
  let server!: Server;
  const make = () => {
    server = new Server({ vms, clock: { boot: "b", now: () => at.now }, kept, room: () => ({ memoryMb: TOTAL_MB, availableMb: 3500, cpus: 4, freeCpus: 4 }), files: async () => FILES, disks: { sizeGb: 12, path: async (part) => part, free: () => 30, spare() {} }, stay: null, nets: new FakeNets(), linked: () => () => {}, powerOff() {}, log() {} });
    server.start();
    return server;
  };
  const last = () => said.findLast((m): m is Report => m.t === "report")!;
  return {
    vms,
    at,
    kept,
    make,
    last,
    link: () => server.opened("s", (m) => said.push(m)),
    closed: () => server.closed(),
    tick: () => server.tick(),
    refused: () => said.filter((m) => m.t === "refused").map((m) => m.why),
    run: (memoryMb = 512, number = 1, workspace = "w", report = last().n) => server.order({ t: "run", workspace, part: 1, number, memoryMb, order: ++order, report }),
    /** The clock goes on to `to`, looked at every quarter second. */
    async step(to: number) {
      while (at.now < to) {
        at.now += 250;
        server.tick();
        await Bun.sleep(1);
      }
    },
    held: () => vms.running.reduce((sum, vm) => sum + Math.max(vm.memoryMb, vm.askedMb) + VM_MB, 0),
  };
}

test("memory a machine was asked to grow to stays counted, however the asking and the answers fall", async () => {
  // Asked to grow and back before a reading saw the growth, and the shrink doesn't happen.
  let r = bare();
  r.make();
  r.link();
  r.run();
  await settle();
  const read = r.vms.memoryMb.bind(r.vms);
  let reads = 0;
  r.vms.memoryMb = async (name) => (++reads === 1 ? 512 - VM_MB : read(name));
  r.run(2048);
  await settle();
  await read(r.vms.running[0]!.name);
  r.vms.shrinks = false;
  r.run(512);
  await settle();
  r.at.now = 10_000;
  r.tick();
  await settle();
  expect(r.last().vms).toMatchObject([{ memoryMb: 2048 }]);
  expect(r.last().free.memoryMb).toBe(TOTAL_MB - HOST_MB - 2048);
  r.run(2400, 1, "other");
  await settle();
  expect([r.refused(), r.held()]).toEqual([["room"], 2048]);

  // The growth is taken but its answer is lost, and it is asked back before the next try: the smaller size is sent.
  r = bare();
  r.make();
  r.link();
  r.run();
  await settle();
  const resize = r.vms.resize.bind(r.vms);
  r.vms.grows = false;
  r.vms.resize = async (name, memoryMb) => {
    await resize(name, memoryMb);
    throw new Error("the answer is lost");
  };
  r.run(2048);
  await settle();
  r.vms.resize = resize;
  r.run(512);
  await settle();
  r.at.now = 1_000;
  r.tick();
  await settle();
  expect(r.vms.calls.filter((call) => call.startsWith("resize")).map((call) => call.split(" ")[2])).toEqual([`${2048 - VM_MB}`, `${512 - VM_MB}`]);
  r.vms.grows = true;
  r.at.now = 10_000;
  r.tick();
  await settle();
  expect([r.held(), r.last().free.memoryMb]).toEqual([512, TOTAL_MB - HOST_MB - 512]);

  // A start that waits behind another's stop is asked for more, starts with that, and is asked back meanwhile.
  r = bare();
  r.make();
  r.link();
  r.run();
  await settle();
  let release!: () => void;
  const start = r.vms.start.bind(r.vms);
  r.vms.start = async (vm) => {
    if (vm.dataDisk === "w/1") await new Promise<void>((done) => (release = done));
    return start(vm);
  };
  r.run(512, 2);
  r.run(2048, 2);
  await settle();
  r.vms.shrinks = false;
  r.run(512, 2);
  r.run(2400, 1, "other");
  await settle();
  release();
  await settle();
  expect([r.refused(), r.held()]).toEqual([["room"], 2048]);
});

test("a list that comes back after more was done to a machine says nothing of it", async () => {
  const r = bare();
  r.make();
  r.link();
  r.run();
  await settle();
  await r.step(10_000);
  const report = r.last().n;
  await r.step(29_750);
  // The list is asked for as the permit ends, sees the machine frozen, and comes back ten seconds later.
  let release!: () => void;
  const list = r.vms.list.bind(r.vms);
  r.vms.list = async () => {
    await settle();
    const seen = await list();
    return new Promise((done) => (release = () => done(seen)));
  };
  await r.step(30_000);
  await Bun.sleep(10);
  r.vms.list = list;
  // Meanwhile a run that was on its way lets it go on until 40 s.
  r.at.now = 30_010;
  r.run(512, 1, "w", report);
  await settle();
  expect(r.vms.running[0]?.paused).toBe(false);
  r.closed();
  await r.step(34_000);
  release();
  await settle();
  await r.step(40_000 + FREEZE_WITHIN_MS);
  expect(r.vms.running.some((vm) => !vm.paused)).toBe(false);
});

test("started again, it has no room until what it doesn't know is stopped, with or without what it kept", async () => {
  const r = bare();
  r.make();
  r.link();
  r.run();
  await settle();
  // The kept file is lost and nothing can be stopped: the machine runs on, and its disk and memory are not given away.
  r.closed();
  rmSync(r.kept);
  r.vms.fails.add("stop");
  r.make();
  await settle();
  r.link();
  expect(r.last()).toMatchObject({ vms: [], free: { memoryMb: 0, cpus: 0, diskGb: 0 } });
  r.run(512, 2);
  await settle();
  expect(r.refused()).toEqual(["room"]);
  expect(r.vms.running.map((vm) => vm.dataDisk)).toEqual(["w/1"]);
  // Stopped, a moment later: the room is there, and the next order is taken.
  r.vms.fails.clear();
  r.at.now += 1_000;
  r.tick();
  await settle();
  expect(r.vms.running).toEqual([]);
  expect(r.last().free.memoryMb).toBe(3500);
  r.run(512, 2);
  await settle();
  expect(r.last().vms).toMatchObject([{ number: 2, state: "ready" }]);

  // An order that comes before the first list has come waits for it, and is done then.
  r.closed();
  r.vms.hangs.add("list");
  r.vms.fate = () => undefined;
  r.make();
  r.link();
  r.run(512, 3);
  await settle();
  expect(r.vms.calls.filter((call) => call.startsWith("start")).length).toBe(2);
  r.vms.hangs.clear();
  r.at.now += 6_000;
  r.tick();
  await settle();
  r.at.now += 1_000;
  r.tick();
  await settle();
  expect(r.last().vms).toMatchObject([{ number: 3, state: "ready" }]);
  expect(r.vms.running.map((vm) => vm.dataDisk)).toEqual(["w/1"]);
});

test("a stop that lands late finds only the start it was meant for", async () => {
  const r = bare();
  r.make();
  r.link();
  r.run();
  await settle();
  const first = r.vms.running[0]!.name;
  r.closed();
  // Started again after its permit: the first stop hangs, the second one is done.
  let release!: () => void;
  const stop = r.vms.stop.bind(r.vms);
  let stops = 0;
  r.vms.stop = async (name) => {
    if (++stops === 1) await new Promise<void>((done) => (release = done));
    await stop(name);
  };
  r.at.now = 35_000;
  r.make();
  await settle();
  r.link();
  expect(r.last().vms).toMatchObject([{ state: "ending" }]);
  await r.step(42_000);
  expect([stops, r.vms.running]).toEqual([2, []]);
  // Ordered again, it runs under another name: the first stop, let go now, doesn't reach it.
  r.run();
  await settle();
  release();
  await settle();
  expect(r.vms.running.map((vm) => vm.paused)).toEqual([false]);
  expect(r.vms.running[0]!.name).not.toBe(first);
  expect(r.last().vms).toMatchObject([{ state: "ready" }]);
});

// ---- By chance

/** The same numbers for the same seed. */
function chances(seed: number) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  return { next, chance: (p: number) => next() < p, pick: <T>(of: readonly T[]): T => of[Math.floor(next() * of.length)]! };
}

const WORKSPACES = ["a", "b", "c"] as const;
const SIZES = [256, 512, 1024, 2048] as const;
/** The longest an answer takes when it comes. */
const SLOW_MS = 1_500;

/** One walk: `steps` quarter seconds of whatever comes, then a minute in which nothing goes wrong. Throws what didn't hold. */
async function wander(seed: number, steps: number): Promise<void> {
  const { next, chance, pick } = chances(seed);
  const kept = join(folder(), "kept");
  const at = { now: 1_000_000 };
  const clock = { boot: "b", now: () => at.now };
  const vms = new FakeVms();
  const pool = new FakePool(clock);
  const waits: { at: number; done: () => void }[] = [];
  const after = (ms: number) => new Promise<void>((done) => waits.push({ at: at.now + ms, done }));
  /** Nothing goes wrong until then. */
  let calm = 0;
  /** A stop or a list that just went wrong works the next time: otherwise nothing could be promised. */
  const wrong = new Set<string>();

  vms.fate = (what, name): Fate => {
    const ms = chance(0.7) ? 0 : Math.floor(next() * SLOW_MS);
    const answer = (ok: boolean) => (ms ? after(ms).then(() => ok) : Promise.resolve(ok));
    const fine: Fate = { done: what === "list" && chance(0.5) ? "answer" : "now", answer: answer(true) };
    if (at.now < calm || !chance(0.1)) return fine;
    if (what === "stop" || what === "list") {
      if (wrong.delete(what + name)) return fine;
      wrong.add(what + name);
      return pick<Fate>([{ done: "never", answer: answer(false) }, { done: "never" }, ...(what === "stop" ? [{ done: "now" } as const] : [])]);
    }
    if (what === "start") return pick<Fate>([{ done: "never", answer: answer(false) }, { done: "now" }, { done: "now", answer: answer(false) }]);
    if (what === "memoryMb") return pick<Fate>([{ done: "never", answer: answer(false) }, { done: "never" }]);
    if (what === "resize") return pick<Fate>([{ done: "never", answer: answer(false) }, { done: "now", answer: answer(false) }, { done: "now" }, { done: "never" }]);
    return pick<Fate>([{ done: "never", answer: answer(false) }, { done: "now", answer: answer(false) }, { done: "now" }, { done: "never" }, { done: "answer", answer: after(SLOW_MS).then(() => true) }]);
  };

  let server!: Server;
  let cut: (() => void) | undefined;
  const make = () => {
    server = new Server({ vms, clock, kept, room: () => ({ memoryMb: TOTAL_MB, availableMb: TOTAL_MB, cpus: 4, freeCpus: 4 }), files: async () => FILES, disks: { sizeGb: 12, path: async (part) => part, free: () => 30, spare() {} }, stay: null, nets: new FakeNets(), linked: () => () => {}, powerOff() {}, log() {} });
    server.start();
  };
  const join_ = () => {
    const mine = server;
    const [ours, theirs] = link((_, to): Fault | undefined => (at.now >= calm && chance(to === 0 ? 0.06 : 0.03) ? pick(["drop", "repeat", "late"] as const) : undefined));
    pool.join(theirs);
    const reader = new Reader(serverward);
    ours.listen({ bytes: (chunk) => reader.push(chunk).forEach((m) => mine === server && mine.order(m.message)), closed: () => mine === server && mine.closed() });
    mine.opened("s1", (message) => ours.send(encode(message)));
    cut = () => {
      cut = undefined;
      ours.close();
    };
  };
  let back = 0.15;
  const numbers: Record<string, number> = {};
  const ended = new Set<string>();

  const holds = () => {
    const running = vms.running;
    const disks = running.map((vm) => vm.dataDisk);
    if (new Set(disks).size !== disks.length) throw new Error(`two machines on one disk: ${disks.join(" ")}`);
    const taken = running.reduce((sum, vm) => sum + Math.max(vm.memoryMb, vm.askedMb) + VM_MB, HOST_MB);
    if (taken > TOTAL_MB) throw new Error(`${taken} MB taken of ${TOTAL_MB}`);
    for (const vm of running) {
      const workspace = vm.dataDisk.split("/")[0]!;
      if (!vm.paused && pool.mayReplace({ workspace, part: 1 })) throw new Error(`${vm.dataDisk} runs though another server may`);
    }
  };

  const step = async () => {
    at.now += 250;
    for (const wait of waits.filter((wait) => wait.at <= at.now).sort((a, b) => a.at - b.at)) wait.done();
    for (let i = waits.length - 1; i >= 0; i--) if (waits[i]!.at <= at.now) waits.splice(i, 1);
    await new Promise<void>((done) => setImmediate(done));
    server.tick();
    await new Promise<void>((done) => setImmediate(done));
    holds();
  };

  make();
  join_();
  for (let i = 0; i < steps; i++) {
    if (chance(0.05)) {
      const workspace = pick(WORKSPACES);
      if (ended.delete(workspace) || chance(0.2)) numbers[workspace] = (numbers[workspace] ?? 0) + 1;
      pool.want({ workspace, part: 1, number: (numbers[workspace] ??= 1), memoryMb: pick(SIZES) });
    }
    if (chance(0.01)) {
      const workspace = pick(WORKSPACES);
      if (numbers[workspace]) {
        pool.end({ workspace, part: 1, number: numbers[workspace] });
        ended.add(workspace);
      }
    }
    // The link is cut now and then, for a moment or for longer than a permit lasts.
    if (cut ? chance(0.01) : chance(back)) cut ? cut() : join_();
    if (!cut) back = chance(0.01) ? pick([0.15, 0.004]) : back;
    if (chance(0.05)) vms.grows = !vms.grows;
    if (chance(0.05)) vms.shrinks = !vms.shrinks;
    if (chance(0.003) && vms.running.length) vms.kill(pick(vms.running).name);
    if (chance(0.006)) {
      // The program dies and is started again a moment later, rarely without what it kept: with nothing to go by
      // then, it needs the list and the stops to work. What died waits only for answers that never come.
      await new Promise<void>((done) => setImmediate(done));
      cut?.();
      vms.sever();
      if (chance(0.15)) {
        rmSync(kept, { force: true });
        calm = at.now + 15_000;
        // Its reports are then numbered from the wall clock, which this walk outruns.
        pool.last = undefined;
      }
      at.now += Math.floor(next() * 1_000);
      make();
    }
    await step();
  }
  // Nothing goes wrong any more: what is wanted comes to run, and the report says what runs.
  calm = Infinity;
  vms.grows = vms.shrinks = true;
  if (!cut) join_();
  for (let i = 0; i < 240; i++) await step();
  const report = pool.last!;
  const running = vms.running;
  const counted = report.vms.reduce((sum, vm) => sum + vm.memoryMb, HOST_MB);
  try {
    in_the_end();
  } catch (e) {
    throw new Error(`${e instanceof Error ? e.message : String(e)}\nreport ${JSON.stringify(report)}\nrunning ${JSON.stringify(running)}\nwanted ${JSON.stringify([...pool.wants.values()])}`);
  }
  function in_the_end() {
  expect(report.vms.filter((vm) => vm.state === "starting" || vm.state === "ending")).toEqual([]);
  expect(running.length).toBe(report.vms.length);
  for (const said of report.vms) {
    const vm = running.find((vm) => vm.dataDisk === `${said.workspace}/${said.part}`);
    expect({ ...said, paused: vm?.paused, has: said.state === "ready" ? (vm?.memoryMb ?? 0) + VM_MB : said.memoryMb }).toEqual({ ...said, paused: said.state === "frozen", has: said.memoryMb });
  }
  expect(report.free.memoryMb).toBeLessThanOrEqual(TOTAL_MB - counted);
  if (report.vms.every((vm) => vm.state === "ready")) expect(report.free.memoryMb).toBe(TOTAL_MB - counted);
  for (const want of pool.wants.values()) {
    const said = report.vms.find((vm) => vm.workspace === want.workspace && vm.number === want.number);
    if (said?.memoryMb === want.memoryMb) expect(said.state).toBe("ready");
    // What isn't there as wanted didn't fit.
    else expect(report.free.memoryMb).toBeLessThan(want.memoryMb - (said?.memoryMb ?? 0));
  }
  }
}

test("whatever comes, no disk has two machines, memory isn't given twice, nothing runs past its permit, and the report is true in the end", async () => {
  const from = Number(process.env.FLEETD_WANDER_FROM ?? 1);
  const runs = Number(process.env.FLEETD_WANDER_RUNS ?? 25);
  for (let seed = from; seed < from + runs; seed++) {
    try {
      await wander(seed, 600);
    } catch (e) {
      throw new Error(`seed ${seed}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}, 120_000);

test("the walk's checks see what they are for", async () => {
  // A permit that isn't looked at: the walk must find a machine running past it.
  const tick = Server.prototype.tick;
  let ticks = 0;
  Server.prototype.tick = function (this: Server) {
    if (++ticks % 400 < 200) tick.call(this);
  };
  try {
    let found = "";
    for (let seed = 1; seed <= 5 && !found; seed++) found = await wander(seed, 600).then(() => "", (e) => String(e));
    expect(found).toMatch(/runs though another server may|toEqual|toBe/);
  } finally {
    Server.prototype.tick = tick;
  }
  expect(PERMIT_MS).toBe(30_000);
});
