// The program on a server (src/managed/server): its orders, permits and memory against the test pair's pool with
// stand-in machines and a clock of the test's, then its real link and its real commands against a local socket.
import { afterEach, expect, jest, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetched, pinned } from "../src/managed/server/files.ts";
import { clock as hostClock, disks, room as hostRoom } from "../src/managed/server/host.ts";
import { CLOSED_WHY, keepLink, keptStay, readLine, serverLink } from "../src/managed/server/link.ts";
import { vmLinks } from "../src/managed/server/vmlink.ts";
import { FREEZE_WITHIN_MS, HOST_MB, LEAVE_WITHIN_MS, type Room, Server, START_MS, VM_MB } from "../src/managed/server/server.ts";
import { vms as realVms } from "../src/managed/vm/hypervisor.ts";
import { PERMIT_MS, type Poolward, poolward, type Report, SAID_CHARS, type Serverward, serverward } from "../src/shared/managed/server.ts";
import { encode, Reader } from "../src/shared/managed/wire.ts";
import { type Faults, FakePool, link } from "./fake-managed.ts";
import { FakeNets, FakeVms } from "../fakes/vms.ts";

// A test here is hundreds of turns of the loop, each with a write of the kept file: well under a second alone, and
// more than the usual five beside other work on a busy devbox.
setDefaultTimeout(30_000);

const dirs: string[] = [];
const ends: (() => void)[] = [];
const folder = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "managed-server-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const end of ends.splice(0)) end();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** What the stand-in machines do takes no time, only turns of the loop. */
const settle = () => Bun.sleep(2);
async function until(what: () => unknown, ms = 5_000): Promise<void> {
  for (const end = Date.now() + ms; !what(); await Bun.sleep(10)) if (Date.now() > end) throw new Error("it didn't happen");
}

const W1 = { workspace: "w1", part: 1, number: 1, memoryMb: 512 };
const W2 = { workspace: "w2", part: 1, number: 1, memoryMb: 512 };

/** A server with stand-in machines and a clock that goes on only when told. A second `program` on the same rig is the
 * program started again: the machines and the kept file are the same. */
function rig(stayMs?: number) {
  const dir = folder();
  const time = { now: 5_000_000 };
  const clock = { boot: "this-start", now: () => time.now };
  const vms = new FakeVms();
  const nets = new FakeNets();
  const room: Room & { diskGb: number } = { memoryMb: 4096, availableMb: 4096, cpus: 4, freeCpus: 3.5, diskGb: 30 };
  const off: string[] = [];
  const log: string[] = [];
  /** What the reports said of machines, each line once: `<machine> <why>`. */
  const said: string[] = [];
  /** The machines whose own stream to the service is asked for now. */
  const linked = new Set<string>();
  const pool = new FakePool(clock, stayMs);
  const files = { get: async () => ({ hypervisor: "/hypervisor", kernel: "/kernel", rootImage: "/root", code: "/code" }) };
  /** `stay`: until when it stays, on the rig's clock. A server of our own has no such time. */
  const program = (stay: number | null = null) =>
    new Server({
      vms,
      clock,
      kept: join(dir, "kept"),
      room: () => room,
      files: () => files.get(),
      disks: { sizeGb: 12, path: async (part) => `/disks/${part}`, free: () => room.diskGb, spare() {} },
      stay,
      nets,
      linked: (_, name) => (linked.add(name), () => void linked.delete(name)),
      powerOff: (why) => off.push(why),
      log: (line) => log.push(line),
    });
  /** Joins a program to the pool; what it returns cuts that link. */
  const join_ = (server: Server, faults?: Faults): (() => void) => {
    const [ours, theirs] = link(faults);
    pool.join(theirs);
    const reader = new Reader(serverward);
    ours.listen({ bytes: (chunk) => reader.push(chunk).forEach((m) => server.order(m.message)), closed: () => server.closed() });
    server.opened("s1", (message) => {
      for (const { workspace, part, number, why } of (message.t === "report" && message.said) || []) {
        const line = `${workspace}/${part}#${number} ${why}`;
        if (!said.includes(line)) said.push(line);
      }
      ours.send(encode(message));
    });
    return () => ours.close();
  };
  const did = (what: string) => vms.calls.filter((call) => call.startsWith(what)).length;
  const reported = (workspace: string) => pool.last?.vms.find((vm) => vm.workspace === workspace);
  return { time, vms, nets, linked, room, off, log, said, pool, files, program, join: join_, did, reported };
}

test("the server counts sparse disks at full size, making room from idle caches before a start", async () => {
  const dir = folder();
  const gb = 2 ** 30;
  // 31 GiB available after the system and tools, including whatever the disk files take.
  let installed = 0;
  const space = () => 31 * gb - installed - readdirSync(dir).reduce((sum, name) => sum + statSync(join(dir, name)).blocks * 512, 0);
  const host = disks(dir, undefined, space);
  const busy = new Set(["one"]);
  const one = await host.path("one", busy);
  expect(statSync(one).size).toBe(14 * gb);
  expect(statSync(one).blocks).toBe(0);
  expect(host.free(busy)).toBe(15);
  installed = 200 << 20;
  expect(host.free(busy)).toBe(14);
  const idle = await host.path("old", new Set(["old", "one"]));
  writeFileSync(idle, "old");
  truncateSync(idle, 16 * gb);
  expect(disks(dir, undefined, () => 80 * gb).sizeGb).toBe(16);
  installed = gb; // The pinned files and logs have now taken the update allowance.
  expect(host.free(busy)).toBe(14);
  busy.add("two");
  const two = await host.path("two", busy);
  expect(existsSync(idle)).toBe(false);
  expect(existsSync(one)).toBe(true);
  expect(host.free(busy)).toBe(0);
  truncateSync(two, 16 * gb);
  expect(statSync(await host.path("two", busy)).size).toBe(14 * gb);
});

test("zero uncommitted disk refuses another machine but lets the first keep running", async () => {
  const r = rig();
  const server = r.program();
  server.start();
  r.join(server);
  r.pool.want(W1);
  await settle();
  r.room.diskGb = 0;
  r.pool.want(W2);
  await settle();
  expect(r.pool.refusals.at(-1)?.why).toBe("room");
  expect(r.did("start")).toBe(1);
  expect(r.reported("w1")?.state).toBe("ready");
});

test("an order that comes twice, or late, is done once", async () => {
  const r = rig();
  const server = r.program();
  await server.start();
  let late = false;
  // Every run comes twice; and while `late`, a run comes only after the order behind it.
  r.join(server, (head, to) => (to === 0 && head.t === "run" ? (late ? "late" : "repeat") : undefined));
  r.pool.want(W1);
  await settle();
  expect(r.did("start")).toBe(1);
  expect(r.reported("w1")).toMatchObject({ state: "ready", memoryMb: 512 });
  // Its network was there before it started, behind the walls, and its stream is asked for once it is ready.
  const { name, tap } = r.vms.running[0]!;
  expect(r.nets.calls.filter((call, i) => i === 0 || call !== "walls")).toEqual(["walls", `up ${name}`]);
  expect(tap).toBe(`tap-${name}`);
  expect([...r.linked]).toEqual([name]);
  expect(r.pool.current).toBe(false); // Its last report was sent before the repeated runs: it says how far it is.

  // The run of number 2 is overtaken by the end of number 2: it comes after it, with the lower count, and does nothing.
  late = true;
  r.pool.want({ ...W1, number: 2 });
  r.pool.end({ ...W1, number: 2 });
  await settle();
  expect(r.did("start")).toBe(1);
  expect(r.did("stop")).toBe(1);
  expect(r.vms.running).toEqual([]);
  expect(r.reported("w1")).toBeUndefined();
  expect([[...r.nets.taps], [...r.linked]]).toEqual([[], []]); // Its tap and its stream went with it.

  // Ended is ended: ordered once more under a number that was ended, it is refused, and a second end does nothing.
  late = false;
  r.pool.want({ ...W1, number: 2 });
  r.pool.end({ ...W1, number: 2 });
  await settle();
  expect(r.pool.refusals.map((refused) => refused.why)).toEqual(["number"]); // once: its repeat is the same order
  expect([r.did("start"), r.did("stop")]).toEqual([1, 1]);
});

test("a machine whose permit ran out is frozen with the link gone, and goes on with a new one", async () => {
  const r = rig();
  const server = r.program();
  await server.start();
  const cut = r.join(server);
  r.pool.want(W1);
  await settle();
  expect(r.reported("w1")?.state).toBe("ready");

  cut();
  r.time.now += PERMIT_MS - 1;
  server.tick();
  await settle();
  expect(r.vms.running[0]?.paused).toBe(false);
  r.time.now += 1;
  server.tick();
  await settle();
  expect(r.vms.running[0]?.paused).toBe(true);
  expect(r.pool.mayReplace(W1)).toBe(false); // Frozen well before the service may start another.

  // The link is back: the first report shows it frozen, and the run that answers it lets it go on.
  const reports: Report["vms"][] = [];
  const cutAgain = r.join(server, (head, to) => void (to === 1 && head.t === "report" && reports.push(head.vms as Report["vms"])));
  await settle();
  expect(reports[0]?.[0]?.state).toBe("frozen");
  expect(r.vms.running[0]?.paused).toBe(false);
  expect(r.reported("w1")?.state).toBe("ready");
  expect(r.did("start")).toBe(1);

  // One that can't be frozen is stopped instead, before the service may start another.
  r.vms.hangs.add("pause");
  cutAgain();
  r.time.now += PERMIT_MS + FREEZE_WITHIN_MS - 1;
  server.tick();
  await settle();
  expect(r.vms.running.length).toBe(1);
  r.time.now += 1;
  server.tick();
  await settle();
  expect(r.vms.running).toEqual([]);
  expect(r.pool.mayReplace(W1)).toBe(false);
});

test("killed and started again, it takes back what runs by its permit and stops what nobody answers for", async () => {
  const r = rig();
  const first = r.program();
  await first.start();
  r.join(first);
  r.pool.want(W1);
  await settle();
  // A second machine is half started when the program dies, and a third runs that it never heard of.
  r.vms.hangs.add("start");
  r.pool.want(W2);
  await settle();
  const half = r.vms.calls.findLast((call) => call.startsWith("start "))!.slice(6);
  r.vms.plant(half);
  r.vms.plant("vnobody");
  const n = r.pool.last!.n;
  r.vms.hangs.clear();
  r.vms.calls.length = 0;

  // The program is gone for longer than a permit. (The first one is simply never run again.)
  r.time.now += PERMIT_MS + 1_000;
  const second = r.program();
  await second.start();
  await settle();
  expect(r.vms.calls.filter((call) => call.startsWith("stop")).sort()).toEqual([`stop ${half}`, "stop vnobody"].sort());
  expect(r.did("start")).toBe(0);
  expect(r.vms.running.map((vm) => vm.paused)).toEqual([true]); // w1, frozen at once: its permit ran out meanwhile
  // The walls are put up again before anything, the stopped ones' taps are gone, and the one taken back is joined again.
  const w1 = r.vms.running[0]!.name;
  expect(r.nets.calls.filter((call) => call === "walls").length).toBeGreaterThanOrEqual(2);
  expect([[...r.nets.taps], [...r.linked].slice(-1)]).toEqual([[w1], [w1]]);

  // On its new link it goes on counting where the first stopped, and the pool's answer brings both back.
  const reports: Report[] = [];
  r.join(second, (head, to) => void (to === 1 && head.t === "report" && reports.push(head as unknown as Report)));
  await settle();
  expect(reports[0]!.n).toBeGreaterThan(n);
  expect(reports[0]!.order).toBeGreaterThan(0);
  expect(reports[0]!.vms).toEqual([{ workspace: "w1", part: 1, number: 1, memoryMb: 512, state: "frozen" }]);
  expect(r.reported("w1")?.state).toBe("ready");
  expect(r.reported("w2")?.state).toBe("ready");
  expect(r.did("start")).toBe(1); // w2 alone
  expect(r.vms.running.length).toBe(2);
});

test("started again while a stop fails or hangs, it forgets no machine and keeps the permits", async () => {
  const r = rig();
  const first = r.program();
  first.start();
  r.join(first);
  r.pool.want(W1);
  r.pool.want(W2);
  await settle();
  // w1 is told to end while nothing can be stopped, and the program dies.
  r.vms.fails.add("stop");
  r.pool.end(W1);
  await settle();
  expect(r.vms.running.length).toBe(2);

  // The next one still lists it, and starts nothing on its disk until it is really gone.
  const second = r.program();
  second.start();
  const reports: Report["vms"][] = [];
  r.join(second, (head, to) => void (to === 1 && head.t === "report" && reports.push(head.vms as Report["vms"])));
  r.pool.want({ ...W1, number: 2 });
  await settle();
  expect(reports[0]).toContainEqual({ workspace: "w1", part: 1, number: 1, memoryMb: 512, state: "ending" });
  expect(r.reported("w1")).toMatchObject({ number: 1, state: "ending" });
  expect(r.did("start")).toBe(2);
  r.vms.fails.clear();
  r.time.now += 1_000;
  second.tick();
  await settle();
  expect(r.reported("w1")).toMatchObject({ number: 2, state: "ready" });
  expect(r.vms.running.map((vm) => vm.dataDisk).sort()).toEqual(["/disks/w1/1", "/disks/w2/1"]);

  // Killed again, with a machine nobody answers for whose stop never returns: w2's permit is kept all the same.
  r.vms.plant("vnobody");
  r.vms.hangs.add("stop");
  r.time.now += PERMIT_MS - 1_000;
  const third = r.program();
  third.start();
  await settle();
  expect(r.vms.calls).toContain("stop vnobody");
  expect(r.vms.running.find((vm) => vm.dataDisk === "/disks/w2/1")?.paused).toBe(false);
  r.time.now += 1_000;
  third.tick();
  await settle();
  expect(r.vms.running.filter((vm) => vm.dataDisk).map((vm) => vm.paused)).toEqual([true, true]);
  expect(r.pool.mayReplace(W2)).toBe(false);
});

test("a machine long past its permit is stopped whatever holds it up, and until it is", async () => {
  const r = rig();
  const server = r.program();
  server.start();
  const late = async (ms: number) => {
    r.time.now += ms;
    server.tick();
    await settle();
  };
  // Its freezing hangs.
  let cut = r.join(server);
  r.pool.want(W1);
  await settle();
  r.vms.hangs.add("pause");
  r.pool.wants.clear();
  await late(PERMIT_MS);
  expect(r.vms.calls.at(-1)).toStartWith("pause ");
  cut();
  await late(FREEZE_WITHIN_MS - 1);
  expect([r.did("stop"), r.vms.running.length]).toEqual([0, 1]);
  await late(1);
  expect(r.vms.running).toEqual([]);
  expect(r.pool.mayReplace(W1)).toBe(false);
  r.vms.hangs.clear();

  // One that was frozen is let go on, and that hangs: nobody knows whether it runs.
  cut = r.join(server);
  r.pool.want(W2);
  await settle();
  cut();
  await late(PERMIT_MS);
  expect(r.vms.running[0]?.paused).toBe(true);
  r.vms.hangs.add("resume");
  cut = r.join(server);
  await settle();
  expect(r.vms.calls.at(-1)).toStartWith("resume ");
  cut();
  await late(PERMIT_MS + FREEZE_WITHIN_MS);
  expect(r.vms.running).toEqual([]);
  expect(r.pool.mayReplace(W2)).toBe(false);
  r.vms.hangs.clear();

  // The stop itself fails: it is tried again, and the machine stays listed until it worked.
  r.pool.wants.clear();
  cut = r.join(server);
  r.pool.want({ ...W1, workspace: "w3" });
  await settle();
  expect(r.reported("w3")?.state).toBe("ready");
  r.vms.hangs.add("pause");
  r.vms.fails.add("stop");
  cut();
  await late(PERMIT_MS + FREEZE_WITHIN_MS);
  const stops = r.did("stop");
  expect(r.vms.running.length).toBe(1);
  await late(1_000);
  expect(r.did("stop")).toBeGreaterThan(stops);
  r.pool.wants.clear();
  r.join(server);
  await settle();
  expect(r.pool.last?.vms).toMatchObject([{ workspace: "w3", state: "ending" }]);
  r.vms.fails.clear();
  await late(1_000);
  expect(r.vms.running).toEqual([]);
  expect(r.pool.last?.vms.some((vm) => vm.state === "ending")).toBe(false);
});

test("an end doesn't wait for files that don't come or a start that doesn't answer", async () => {
  const r = rig();
  const server = r.program();
  server.start();
  r.join(server);
  const answer = r.files.get;
  r.files.get = () => new Promise(() => {});
  r.pool.want(W1);
  await settle();
  expect(r.reported("w1")?.state).toBe("starting");
  r.pool.end(W1);
  await settle();
  expect(r.pool.last).toMatchObject({ vms: [], free: { memoryMb: 4096 - HOST_MB } });
  expect(r.did("start")).toBe(0);

  r.files.get = answer;
  r.vms.hangs.add("start");
  r.pool.want(W2);
  await settle();
  r.pool.end(W2);
  await settle();
  expect(r.vms.calls.map((call) => call.split(" ")[0])).toEqual(["stop", "start", "stop"]);
  expect(r.pool.last).toMatchObject({ vms: [], free: { memoryMb: 4096 - HOST_MB } });
});

test("a start waits for its files while they come and for the machine as long as its start does, and what fails is logged with its reason", async () => {
  const r = rig();
  const server = r.program();
  // The files are fetched as the program starts. That download dies; the next one is slow, and comes.
  const answer = r.files.get;
  const slow = Promise.withResolvers<Awaited<ReturnType<typeof answer>>>();
  let asked = 0;
  r.files.get = () => (++asked === 1 ? Promise.reject(new Error("e423ec2bd763: nothing came for 30 s")) : slow.promise);
  server.start();
  r.join(server);
  const late = async (ms: number) => {
    r.time.now += ms;
    server.tick();
    await settle();
  };
  r.pool.want(W1);
  await settle();
  for (let s = 0; s < 60; s += 10) await late(10_000);
  expect([asked, r.reported("w1")?.state, r.log.splice(0)]).toEqual([2, "starting", ["the machines' files aren't here: e423ec2bd763: nothing came for 30 s"]]);
  // While it waits, the report says for which file and why: in the program's own words, an address only by whose it
  // is, and no longer than a report may carry.
  expect(r.said).toEqual([]);
  server.missing("e423ec2bd763: nothing came for 5 s, try 7");
  await settle();
  expect([r.said.splice(0), r.log.splice(0)]).toEqual([["w1/1#1 files: e423ec2bd763: nothing came for 5 s, try 7"], ["a file isn't here: e423ec2bd763: nothing came for 5 s, try 7"]]);
  server.missing(`e423ec2bd763: https://files.example/a/root.img?signature=abc was\n\0refused, ${"x".repeat(SAID_CHARS)}`);
  await settle();
  expect(r.said.splice(0)).toEqual([`w1/1#1 ${`files: e423ec2bd763: https://files.example was refused, ${"x".repeat(SAID_CHARS)}`.slice(0, SAID_CHARS)}`]);
  r.log.length = 0;
  slow.resolve(answer());
  await settle();
  // It is there: nothing more to say of it.
  expect([r.reported("w1")?.state, r.pool.last?.said]).toEqual(["ready", undefined]);
  // And a download that dies under a start is that start's reason. The service asks again, and that one has them.
  r.pool.end(W1);
  r.files.get = () => ((r.files.get = answer), Promise.reject(new Error("e423ec2bd763: its address answers 503")));
  r.pool.want(W2);
  await settle();
  expect([r.log.splice(0).at(-1), r.reported("w2")?.state]).toEqual(["w2/1#1 didn't start: e423ec2bd763: its address answers 503", "ready"]);
  expect(r.said.splice(0)).toEqual(["w2/1#1 files: e423ec2bd763: its address answers 503"]);
  r.pool.end(W2);
  await settle();
  r.vms.calls.length = 0;

  // The machine's own wait for ready is 30 s: its start then fails by itself, and says why.
  const gaveUp = Promise.withResolvers<boolean>();
  r.vms.fate = (what) => (what === "start" && r.did("start") === 1 ? { done: "never", answer: gaveUp.promise } : undefined);
  const W3 = { ...W1, number: 2 };
  r.pool.want(W3);
  await settle();
  for (let s = 0; s < 30; s += 10) await late(10_000);
  expect([r.reported("w1")?.state, r.log]).toEqual(["starting", []]);
  gaveUp.resolve(false);
  await settle();
  expect(r.log).toEqual(["w1/1#2 didn't start: start failed"]);
  // What a machine's start says may hold the machine's own lines: the report names the step only.
  expect(r.said.splice(0)).toEqual(["w1/1#2 machine: it didn't get ready"]);
  // The service asks again, and the next start is a new one.
  await late(10_000);
  expect(r.reported("w1")?.state).toBe("ready");

  // One whose start never answers at all is given up a while later.
  r.pool.end(W3);
  await settle();
  r.log.length = 0;
  r.vms.hangs.add("start");
  r.pool.want({ ...W2, number: 2 });
  await settle();
  for (let s = 0; s < START_MS - 10_000; s += 10_000) await late(10_000);
  expect(r.log).toEqual([]);
  await late(10_000);
  expect(r.log).toEqual(["w2/1#2 didn't start: no answer in time"]);
  expect(r.said).toEqual(["w2/1#2 machine: no answer in time"]);
  // It is said for a minute.
  expect(r.pool.last?.said?.length).toBe(1);
  r.pool.end({ ...W2, number: 2 });
  for (let s = 0; s < 60; s += 10) await late(10_000);
  expect(r.pool.last?.said).toBeUndefined();
});

test("free memory is what isn't promised, a shrink frees only what is confirmed, and no room is refused", async () => {
  const r = rig();
  const server = r.program();
  await server.start();
  r.join(server);
  const free = () => r.pool.last!.free.memoryMb;
  const round = async () => {
    r.time.now += 1_000;
    server.tick();
    await settle();
    server.tick();
    await settle();
  };
  r.pool.want({ ...W1, memoryMb: 1024 });
  await round();
  expect(free()).toBe(4096 - HOST_MB - 1024);

  // A resize that fails is asked again.
  r.vms.fails.add("resize");
  r.pool.want({ ...W1, memoryMb: 2048 });
  await round();
  expect(r.reported("w1")?.memoryMb).toBe(1024);
  r.vms.fails.clear();
  await round();
  expect(r.vms.calls.filter((call) => call === `resize ${r.vms.running[0]!.name} ${2048 - VM_MB}`).length).toBeGreaterThan(1);
  expect(r.reported("w1")?.memoryMb).toBe(2048);
  expect(free()).toBe(4096 - HOST_MB - 2048);

  // Asked to shrink, it still has what it had until the machine really gave it back.
  r.vms.shrinks = false;
  r.pool.want(W1);
  await round();
  expect(r.reported("w1")?.memoryMb).toBe(2048);
  r.time.now += 10_000;
  await round();
  expect(free()).toBe(4096 - HOST_MB - 2048);
  r.vms.shrinks = true;
  await round();
  expect(r.reported("w1")?.memoryMb).toBe(512);
  expect(free()).toBe(4096 - HOST_MB - 512);

  // What it was asked to grow to is taken from then on, and stays taken when the growing is called off before it
  // showed: the machine has it by then, and gives it back only when a reading says so.
  r.vms.grows = false;
  r.pool.want({ ...W1, memoryMb: 2048 });
  await round();
  expect(r.reported("w1")?.memoryMb).toBe(512);
  expect(free()).toBe(4096 - HOST_MB - 2048);
  r.vms.grows = true;
  await r.vms.memoryMb(r.vms.running[0]!.name);
  r.vms.shrinks = false;
  r.pool.want(W1);
  await round();
  expect(r.reported("w1")?.memoryMb).toBe(2048);
  expect(free()).toBe(4096 - HOST_MB - 2048);
  r.vms.shrinks = true;
  await round();
  expect(free()).toBe(4096 - HOST_MB - 512);

  r.pool.want({ ...W2, memoryMb: 3500 });
  await round();
  expect(r.pool.refusals).toMatchObject([{ why: "room", workspace: "w2" }]);
  expect(r.did("start")).toBe(1);

  // Never more than the kernel can really give, whatever the sums say.
  r.room.availableMb = 100;
  r.time.now += 10_000;
  await round();
  expect(free()).toBe(100);
});

test("a machine that dies by itself is no longer reported, and a server nobody speaks to switches itself off", async () => {
  const r = rig();
  const server = r.program();
  await server.start();
  const reports: Report["vms"][] = [];
  const cut = r.join(server, (head, to) => void (to === 1 && head.t === "report" && reports.push(head.vms as Report["vms"])));
  r.pool.want(W1);
  await settle();
  expect(r.reported("w1")?.state).toBe("ready");
  reports.length = 0;
  r.vms.kill(r.vms.running[0]!.name);
  r.time.now += 10_000;
  server.tick();
  await settle();
  expect(reports).toContainEqual([]);
  expect(r.said).toEqual(["w1/1#1 machine: it ended by itself"]);
  expect(r.did("start")).toBe(2); // This pool orders it again; the real one gives its caller the next number.

  // A start that fails leaves nothing: what it left is stopped before it is reported gone. (This pool then orders it again.)
  reports.length = 0;
  r.vms.failStart = true;
  r.pool.want(W2);
  await settle();
  expect(r.vms.calls.slice(-3).map((call) => call.split(" ")[0])).toEqual(["start", "stop", "start"]);
  expect(reports.map((vms) => vms.find((vm) => vm.workspace === "w2")?.state)).toEqual(["starting", "ending", undefined, "starting", "ready"]);
});

test("a rented server stays as long as it is told, then ends its machines and switches itself off", async () => {
  // The line that joined it gave it ten minutes; the service gives it a minute more with each report it answers.
  const r = rig(60_000);
  const server = r.program(r.time.now + 600_000);
  await server.start();
  const pass = async (ms: number, step = 1_000) => {
    for (let left = ms; left > 0; left -= step) {
      r.time.now += Math.min(left, step);
      server.tick();
      await settle();
    }
  };
  const cut = r.join(server);
  r.pool.want(W1);
  await settle();

  // While the service answers it stays, well past the ten minutes: the newest time counts.
  await pass(900_000, 5_000);
  expect(r.off).toEqual([]);
  expect(r.reported("w1")?.state).toBe("ready");

  // The service is gone. A minute after the last report it answered, the server leaves, whatever runs: the machine,
  // frozen since its permit ended, is stopped, no order is taken any more, and the power goes once nothing is left.
  cut();
  const told = r.pool.last!;
  await pass(49_000);
  expect(r.off).toEqual([]);
  expect(r.vms.running).toMatchObject([{ paused: true }]);
  await pass(11_000);
  expect(r.vms.running).toEqual([]);
  await pass(1_000);
  expect(r.off).toEqual(["its time to stay is over"]);
  server.order({ t: "run", ...W2, report: told.n, order: 1_000_000 });
  await pass(2_000);
  expect(r.did("start")).toBe(1);
  expect(r.off.length).toBe(1);

  // The joining line's time counts from when the line came; a line without one is a server of our own.
  const line = { url: "wss://service.example/pool/link", server: "s1", secret: "hunter2-hunter2" };
  const path = join(folder(), "link");
  expect(keptStay(path)).toBeUndefined();
  keepLink(path, readLine(JSON.stringify({ ...line, stayMs: 600_000 })), 5_000);
  expect(keptStay(path)).toBe(605_000);
  keepLink(path, readLine(JSON.stringify(line)), 9_000);
  expect(keptStay(path)).toBeNull();

  // With no word from the service at all it has what the joining line gave it; and a machine that can't be stopped
  // doesn't keep the power on for long.
  const alone = rig();
  const lost = alone.program(alone.time.now + 600_000);
  await lost.start();
  const drop = alone.join(lost);
  alone.pool.want(W1);
  await settle();
  drop();
  alone.vms.hangs.add("stop");
  const step = (ms: number) => ((alone.time.now += ms), lost.tick(), settle());
  await step(599_999);
  expect(alone.off).toEqual([]);
  await step(1);
  expect(alone.off).toEqual([]);
  expect(alone.did("stop")).toBe(1);
  await step(LEAVE_WITHIN_MS - 1);
  expect(alone.off).toEqual([]);
  await step(1);
  expect(alone.off).toEqual(["its time to stay is over"]);
});

/** The service's end of a real link: what each dial brought and said, and the sockets to answer or cut. */
function service() {
  type Socket = { send(b: Uint8Array): number; close(code?: number): void; getBufferedAmount(): number };
  /** Dials of the server's own link, and of its machines' streams (the address has more behind it). */
  const dials: { authorization: string | null; messages: Poolward[]; closed?: number; socket?: Socket }[] = [];
  const streams: { path: string; authorization: string | null; why: string | null; got: Uint8Array[]; closed?: number; socket?: Socket }[] = [];
  /** `first`: what a machine's stream is sent the moment it opens. */
  const at: { refuse: boolean; first?: Uint8Array } = { refuse: false };
  const listening = Bun.serve<{ dial?: (typeof dials)[number]; stream?: (typeof streams)[number] }, never>({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request, server) {
      if (at.refuse) return new Response("no such server", { status: 401 });
      const path = new URL(request.url).pathname;
      const authorization = request.headers.get("authorization");
      const data = path.includes("/vm/") ? { stream: { path, authorization, why: request.headers.get(CLOSED_WHY), got: [] } } : { dial: { authorization, messages: [] } };
      if (data.stream) streams.push(data.stream);
      else dials.push(data.dial!);
      return server.upgrade(request, { data }) ? undefined : new Response("", { status: 400 });
    },
    websocket: {
      open(ws) {
        (ws.data.dial ?? ws.data.stream)!.socket = ws;
        if (ws.data.stream && at.first) ws.send(at.first);
      },
      message(ws, data) {
        const bytes = new Uint8Array(data as unknown as Uint8Array);
        if (ws.data.stream) ws.data.stream.got.push(bytes);
        else ws.data.dial!.messages.push(...new Reader(poolward).push(bytes).map((m) => m.message));
      },
      close: (ws, code) => void ((ws.data.dial ?? ws.data.stream)!.closed = code),
    },
  });
  ends.push(() => listening.stop(true));
  return { dials, streams, at, url: `ws://127.0.0.1:${listening.port}/pool/link` };
}

const size = (chunks: Uint8Array[]): number => chunks.reduce((sum, chunk) => sum + chunk.length, 0);

test("a machine's stream is joined byte for byte, made again after either end drops it, held back by a slow machine, and ended by a refusal", async () => {
  const { streams, at, url } = service();
  const path = join(folder(), "run", "link");
  keepLink(path, readLine(JSON.stringify({ url, server: "s1", secret: "hunter2-hunter2" })), 0);
  const vms = new FakeVms();
  vms.plant("vabc");
  const log: string[] = [];
  ends.push(vmLinks(path, vms, 2, (line) => log.push(line))({ workspace: "w1", part: 1, number: 3 }, "vabc"));
  const pair = async (i: number) => {
    await until(() => streams[i]?.socket && vms.streams[i]);
    return { service: streams[i]!, machine: vms.streams[i]!.stream };
  };

  // Dialed with the server's own sign-in to the machine's address, and joined to the port inside it.
  let { service: there, machine } = await pair(0);
  expect([there.path, there.authorization, vms.streams[0]!.to]).toEqual(["/pool/link/vm/w1/1/3", "Bearer s1.hunter2-hunter2", "vabc 2"]);
  const down = new Uint8Array(300_000).map((_, i) => (i * 7) % 256);
  const up = new Uint8Array(200_000).map((_, i) => (i * 13) % 256);
  there.socket!.send(down.subarray(0, 1_000));
  there.socket!.send(down.subarray(1_000));
  machine.say(up.subarray(0, 150_000));
  machine.say(up.subarray(150_000));
  await until(() => size(machine.got) === down.length && size(there.got) === up.length);
  expect(Buffer.concat(machine.got).equals(down)).toBe(true);
  expect(Buffer.concat(there.got).equals(up)).toBe(true);

  // The service drops it (a deploy): both halves are made again. What the service says the moment the new one opens,
  // before the machine's end is there, is the first the machine gets.
  at.first = Uint8Array.of(1, 2, 3);
  there.socket!.close(1012);
  ({ service: there, machine } = await pair(1));
  at.first = undefined;
  expect(vms.streams[0]!.stream.closed).toBe(true);
  there.socket!.send(Uint8Array.of(4));
  await until(() => size(machine.got) === 4);
  expect([...Buffer.concat(machine.got)]).toEqual([1, 2, 3, 4]);
  // Then the machine's end is over: the same.
  machine.close();
  ({ service: there, machine } = await pair(2));
  expect(streams[1]!.closed).toBe(1000);

  // A machine that takes nothing: the service's bytes wait at the service, not here, and none is lost when it goes on.
  machine.stuck = true;
  const chunk = new Uint8Array(64 << 10).fill(7);
  let sent = 0;
  // It sends until what it sent still waits with it a while later: the sockets between take some more at first.
  for (;;) {
    while (sent < 512 && there.socket!.send(chunk) !== -1) sent += 1; // -1: taken, but the other end isn't reading now
    if (sent === 512) break;
    sent += 1;
    await Bun.sleep(200);
    if (there.socket!.getBufferedAmount() > 0) break;
  }
  expect(sent).toBeLessThan(256); // Some 4 MB in all, what the sockets between hold; never the 32 it tried.
  expect(machine.got.length).toBe(0);
  expect(there.socket!.getBufferedAmount()).toBeGreaterThan(0);
  machine.stuck = false;
  await until(() => size(machine.got) === sent * chunk.length);

  // A refusal of a sign-in that was replaced meanwhile says nothing of the new one: dialed again, with that.
  keepLink(path, readLine(JSON.stringify({ url, server: "s1", secret: "hunter3-hunter3" })), 0);
  there.socket!.close(4401);
  ({ service: there, machine } = await pair(3));
  expect(there.authorization).toBe("Bearer s1.hunter3-hunter3");

  // "Not this machine any more": nothing is dialed after it.
  there.socket!.close(4401);
  await until(() => machine.closed);
  await Bun.sleep(300);
  expect(streams.length).toBe(4);
  expect(log.join("\n")).not.toMatch(/hunter[23]/);
}, 20_000);

/** A machine's stream that gives a silent link up after `silentMs`. */
function silentRig(silentMs: number) {
  const { streams, at, url } = service();
  const path = join(folder(), "run", "link");
  keepLink(path, readLine(JSON.stringify({ url, server: "s1", secret: "hunter2-hunter2" })), 0);
  const vms = new FakeVms();
  vms.plant("vabc");
  ends.push(vmLinks(path, vms, 2, () => {}, silentMs)({ workspace: "w1", part: 1, number: 3 }, "vabc"));
  const pair = async (i: number) => {
    await until(() => streams[i]?.socket && vms.streams[i]);
    return { service: streams[i]!, machine: vms.streams[i]!.stream };
  };
  return { streams, at, vms, pair };
}
const BIG = new Uint8Array(600 << 10).fill(7);

test("a machine that takes and says nothing while its link is held back is given up, and the next dial says why", async () => {
  const { streams, pair } = silentRig(600);
  const { service: there, machine } = await pair(0);
  expect(there.why).toBeNull();
  machine.stuck = true;
  there.socket!.send(BIG);
  const second = await pair(1);
  expect(machine.closed).toBe(true);
  expect(second.service.why).toMatch(/^the machine took and said nothing for \d+ s; open \d+ s; for the machine 614400 bytes, taken never; for the service 0 bytes, said never; closed \d+ s ago$/);
  // The new one works, and stays.
  second.service.socket!.send(Uint8Array.of(1));
  await until(() => size(second.machine.got) === 1);
  await Bun.sleep(1_500);
  expect(streams.length).toBe(2);
});

test("a machine that doesn't take a small piece is given up too, though the service answers every ping", async () => {
  const { pair } = silentRig(600);
  const { service: there, machine } = await pair(0);
  // Nothing waits for it: silence alone is no reason.
  await Bun.sleep(1_500);
  expect(machine.closed).toBe(false);
  machine.stuck = true;
  there.socket!.send(new Uint8Array(1_024));
  const second = await pair(1);
  expect(machine.closed).toBe(true);
  expect(second.service.why).toMatch(/^the machine took and said nothing for \d+ s; .*for the machine 1024 bytes, taken never;/);
});

test("a machine that is slow but lives keeps its link: one that takes a little now and then, and one that only speaks", async () => {
  const { streams, pair } = silentRig(600);
  const { service: there, machine } = await pair(0);
  machine.stuck = true;
  const write = machine.write.bind(machine);
  machine.write = async (bytes) => {
    await write(bytes);
    await Bun.sleep(300);
  };
  for (let i = 0; i < 8; i++) there.socket!.send(BIG.subarray(0, 100 << 10));
  // Three times the silence it is allowed, with a word each 200 ms and nothing taken.
  for (let i = 0; i < 9; i++) {
    machine.say(Uint8Array.of(i));
    await Bun.sleep(200);
  }
  expect(machine.got.length).toBe(0);
  // Then it takes one piece each 300 ms, and says nothing.
  machine.stuck = false;
  await until(() => size(machine.got) === 800 << 10);
  expect(streams.length).toBe(1);
  expect(size(there.got)).toBe(9);
});

test("a machine that never takes the stream is given up", async () => {
  const { streams, vms } = silentRig(600);
  const real = vms.connect.bind(vms);
  let asked = 0;
  vms.connect = (name, port) => (asked++ === 0 ? new Promise(() => {}) : real(name, port));
  await until(() => streams[1]?.socket && vms.streams[0]);
  expect(streams[1]!.why).toMatch(/^the machine took and said nothing for /);
});

test("a connection to a machine that never answers is closed as it is given up", async () => {
  const dir = folder();
  mkdirSync(join(dir, "vabc"));
  const open = new Set<Socket>();
  let asked = 0;
  const silent = createServer((socket) => {
    open.add(socket.on("close", () => open.delete(socket)).on("error", () => {}));
    socket.once("data", () => asked++);
  });
  await new Promise<void>((resolve) => silent.listen(join(dir, "vabc", "vsock"), resolve));
  ends.push(() => silent.close());
  const { vms } = silentRig(300);
  vms.connect = realVms({ dir }).connect as unknown as typeof vms.connect;
  await until(() => asked >= 3);
  expect(open.size).toBeLessThanOrEqual(1);
});

test("what was for a machine that couldn't be connected to doesn't count as taken", async () => {
  const { streams, at, vms } = silentRig(25_000);
  at.first = Uint8Array.of(1, 2, 3);
  const real = vms.connect.bind(vms);
  let asked = 0;
  vms.connect = async (name, port) => {
    if (asked++) return real(name, port);
    await Bun.sleep(100);
    throw new Error("not now");
  };
  await until(() => streams[1]?.socket);
  expect(streams[1]!.why).toMatch(/^the machine doesn't take the stream; .*for the machine 3 bytes, taken never;/);
});

test("a machine's end that is over while its link is held back is joined again without waiting for the silence", async () => {
  const { pair } = silentRig(25_000);
  const { service: there, machine } = await pair(0);
  machine.stuck = true;
  for (let i = 0; i < 50; i++) there.socket!.send(BIG);
  await Bun.sleep(200);
  machine.close();
  const at = Date.now();
  expect((await pair(1)).service.why).toMatch(/^the machine's end is over; /);
  expect(Date.now() - at).toBeLessThan(15_000);
});

test("the link: its first word is a report, a cut is dialed again, an unreadable message ends it, a refusal is final", async () => {
  const r = rig();
  const server = r.program();
  await server.start();
  const { dials, at, url } = service();
  const path = join(folder(), "run", "link");
  keepLink(path, readLine(JSON.stringify({ url, server: "s1", secret: "hunter2-hunter2" })), 0);
  let gone = 0;
  const start = () => {
    const linked = serverLink(path, { opened: (id, send) => server.opened(id, send), order: (m) => server.order(m), closed: () => server.closed(), gone: () => gone++, log: (line) => r.log.push(line) });
    ends.push(linked.end);
  };
  start();
  await until(() => dials[0]?.messages.length);
  expect(dials[0]!.authorization).toBe("Bearer s1.hunter2-hunter2");
  expect(dials[0]!.messages[0]).toMatchObject({ t: "report", server: "s1", order: 0, vms: [] });

  // An order over it is carried out, and its machine reported.
  const report = dials[0]!.messages[0] as Report;
  dials[0]!.socket!.send(encode({ t: "run", ...W1, report: report.n, order: 1 } satisfies Serverward));
  await until(() => (dials[0]!.messages.at(-1) as Report).vms[0]?.state === "ready");

  // Cut by the other end: dialed again, and the first word is a report again.
  dials[0]!.socket!.close(1012);
  await until(() => dials[1]?.messages.length);
  expect(dials[1]!.messages[0]).toMatchObject({ t: "report", order: 1, vms: [{ workspace: "w1", state: "ready" }] });

  // Bytes that are no message: this end closes the link, and dials again.
  dials[1]!.socket!.send(new Uint8Array([0, 0, 0, 2, 0, 0, 0, 0, 123, 125]));
  await until(() => dials[2]?.messages.length);
  expect(dials[1]!.closed).toBe(1002);
  expect(gone).toBe(0);

  // "No longer ours", said on the link or at the dial: nothing is dialed after it.
  dials[2]!.socket!.close(4401);
  await until(() => gone === 1);
  at.refuse = true;
  start();
  await until(() => gone === 2);
  await Bun.sleep(100);
  expect(dials.length).toBe(3);
  expect(r.log.join("\n")).not.toContain("hunter2");
});

test("join's line: what is wrong with it is said without it", () => {
  const secret = "s3cr3t-s3cr3t-s3cr3t";
  const said = (line: string): string => {
    try {
      readLine(line);
      return "";
    } catch (e) {
      return (e as Error).message;
    }
  };
  for (const line of [`{"url":"wss://a.example/x","server":"s1","secret":"${secret}"`, `{"url":"https://a.example/${secret}","server":"s1","secret":"${secret}"}`, `{"url":"wss://a.example/x","server":"s 1","secret":"${secret}"}`, `{"url":"wss://a.example/x","server":"s1","secret":"${secret} ${secret}"}`]) {
    expect(said(line)).not.toBe("");
    expect(said(line)).not.toContain(secret);
  }
  expect(said(`{"url":"wss://a.example/x","server":"s1","secret":"${secret}"}`)).toBe("");
});

test.skipIf(process.platform !== "linux")("the commands: the secret is in no argument, environment, log or error; killed, it is started again; refused, it switches off", async () => {
  const root = folder();
  const secret = "s3cr3t-of-this-server-0123456789";
  const { dials, streams, at, url } = service();
  const env = { ...process.env, FAKE_SERVER_ROOT: root };
  const main = join(import.meta.dir, "managed_server_main.ts");
  const run = async (line: string) => {
    const child = Bun.spawn([process.execPath, main, "join"], { env, stdin: new Blob([line]), stdout: "pipe", stderr: "pipe" });
    return { code: await child.exited, said: (await new Response(child.stdout).text()) + (await new Response(child.stderr).text()) };
  };
  /** The processes of this test's server, by what they were started as. */
  const running = (command: string): number[] =>
    readdirSync("/proc")
      .filter((pid) => /^\d+$/.test(pid))
      .filter((pid) => {
        try {
          return readFileSync(`/proc/${pid}/environ`, "utf8").includes(`FAKE_SERVER_ROOT=${root}`) && readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").includes(command);
        } catch {
          return false;
        }
      })
      .map(Number);
  ends.push(() => [...running("keep"), ...running("run")].forEach((pid) => process.kill(pid, "SIGKILL")));

  const bad = await run(`{"url":"${url}","server":"s1","secret":"${secret}"`);
  expect(bad.code).toBe(2);
  expect(bad.said).not.toContain(secret);
  expect(running("keep")).toEqual([]);

  expect(await run(JSON.stringify({ url, server: "s1", secret }) + "\n")).toEqual({ code: 0, said: "" });
  await until(() => dials[0]?.messages.length);
  expect(dials[0]!.authorization).toBe(`Bearer s1.${secret}`);
  dials[0]!.socket!.send(encode({ t: "run", ...W1, report: (dials[0]!.messages[0] as Report).n, order: 1 } satisfies Serverward));
  await until(() => (dials[0]!.messages.at(-1) as Report).vms[0]?.state === "ready");
  await until(() => streams[0]?.socket); // The ready machine's own stream, with the same sign-in.
  expect([streams[0]!.path, streams[0]!.authorization]).toEqual(["/pool/link/vm/w1/1/1", `Bearer s1.${secret}`]);
  const kept = join(root, "run/fleetd-server");
  expect(statSync(kept).mode & 0o777).toBe(0o700);
  expect(statSync(join(kept, "link")).mode & 0o777).toBe(0o600);

  // Asked again, nothing second runs, and the one program is told of the line.
  expect((await run(JSON.stringify({ url, server: "s1", secret }))).code).toBe(0);
  await Bun.sleep(300);
  expect([running("keep").length, running("run").length]).toEqual([1, 1]);

  // Killed: started again by its keeper, and the machine that ran through it is taken back, not started twice.
  const [program] = running("run");
  process.kill(program!, "SIGKILL");
  await until(() => dials[1]?.messages.length);
  expect(running("run")).not.toContain(program);
  expect(dials[1]!.messages[0]).toMatchObject({ t: "report", order: 1, vms: [{ workspace: "w1", number: 1, state: "ready" }] });
  expect((dials[1]!.messages[0] as Report).n).toBeGreaterThan((dials[0]!.messages.at(-1) as Report).n);
  expect(JSON.parse(readFileSync(join(root, "vms.json"), "utf8"))).toMatchObject([{ paused: false }]);

  // Nowhere but in root's file and the dial itself.
  for (const pid of [...running("keep"), ...running("run")]) {
    expect(readFileSync(`/proc/${pid}/cmdline`, "utf8")).not.toContain(secret);
    expect(readFileSync(`/proc/${pid}/environ`, "utf8")).not.toContain(secret);
  }
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)]));
  const small = files(root).filter((file) => statSync(file).size < 1 << 20); // all but the machines' empty disks
  expect(small.filter((file) => readFileSync(file, "utf8").includes(secret))).toEqual([join(kept, "link")]);

  // The service no longer knows it: the dial is answered with 401, and it switches itself off.
  at.refuse = true;
  dials[1]!.socket!.close(1012);
  await until(() => files(root).includes(join(root, "off")));
  expect(readFileSync(join(root, "var/log/fleetd-server.log"), "utf8")).toContain("started again: 1 machines taken back, 0 to stop");
}, 30_000);

test("a pinned file counts only with its sum and size, is fetched once, and nothing is left of one that isn't it", async () => {
  const bytes = new Uint8Array(3 << 20).map((_, i) => (i * 31) % 251);
  const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  let asked = 0;
  const from = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => (asked++, new Response(bytes)) });
  ends.push(() => from.stop(true));
  const url = `http://127.0.0.1:${from.port}/file`;
  const dir = join(folder(), "files");
  const other = "0".repeat(64);

  await expect(fetched(dir, { url, sha256: other, bytes: bytes.length })).rejects.toThrow("isn't the pinned file");
  await expect(fetched(dir, { url, sha256, bytes: bytes.length - 1 })).rejects.toThrow("more than");
  expect(readdirSync(dir)).toEqual([]);

  const path = await fetched(dir, { url, sha256, bytes: bytes.length, run: true });
  expect(path).toBe(join(dir, sha256));
  expect(new Uint8Array(readFileSync(path))).toEqual(bytes);
  expect(statSync(path).mode & 0o777).toBe(0o755);
  expect(await fetched(dir, { url: "http://127.0.0.1:1/gone", sha256, bytes: bytes.length })).toBe(path);
  expect(asked).toBe(3);
});

test("a download that goes silent, answers late or is answered with something else is begun again until the file is there, by one at a time, and says why; another file than the pinned one isn't", async () => {
  // Let real HTTP and disk writes finish between ticks of the download clock.
  jest.useFakeTimers();
  ends.push(() => jest.useRealTimers());
  const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
  const waitFor = async (ready: () => boolean) => {
    for (const end = Bun.nanoseconds() + 10e9; !ready(); await turn()) if (Bun.nanoseconds() > end) throw new Error("download didn't advance");
  };
  const finishBig = Promise.withResolvers<void>();
  const big = new Uint8Array(2 << 20).fill(1);
  const other = new Uint8Array(2 << 20).fill(2);
  const small = new Uint8Array([7]);
  const asked = { stall: 0, small: 0, big: 0, late: 0, wrong: 0 };
  const from = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const name = new URL(request.url).pathname.slice(1) as keyof typeof asked;
      const first = ++asked[name] === 1;
      // A start, and nothing after it: twice, then the address is back.
      if (name === "stall") return new Response(asked.stall > 2 ? other : new ReadableStream({ start: (to) => to.enqueue(big.slice(0, 1 << 20)) }));
      // An address that takes longer to answer than the first try waits: it is given longer each time.
      if (name === "late") {
        jest.advanceTimersByTime(450);
        return new Response(small);
      }
      if (name === "wrong") return new Response(new Uint8Array([8]));
      if (name === "small") return first ? new Response("", { status: 503 }) : new Response(small);
      // Slow the first time, and wrong the second: asked again while the first still writes, it would spoil the file.
      const parts = first ? [big.slice(0, 1 << 20), big.slice(1 << 20)] : [new Uint8Array(1 << 20), new Uint8Array(1 << 20)];
      return new Response(
        new ReadableStream({
          async start(to) {
            to.enqueue(parts[0]);
            await finishBig.promise;
            to.enqueue(parts[1]);
            to.close();
          },
        }),
      );
    },
  });
  ends.push(() => from.stop(true));
  const dir = join(folder(), "files");
  const pin = (name: string, bytes: Uint8Array) => ({ url: `http://127.0.0.1:${from.port}/${name}`, sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"), bytes: bytes.length });

  const partial = (sha: string) => Bun.file(join(dir, `${sha}.${process.pid}.part`)).size === 1 << 20;
  const stall = pin("stall", big);
  const stopped = fetched(dir, stall, 50);
  await waitFor(() => partial(stall.sha256));
  jest.advanceTimersByTime(50);
  await expect(stopped).rejects.toThrow("nothing came for 0.05 s");
  expect(readdirSync(dir)).toEqual([]);

  const said: string[] = [];
  const times = { stallMs: 300, pauseMs: 1 };
  const pins = { small: pin("small", small), big: pin("big", big), back: pin("stall", other) };
  const files = pinned(dir, pins, (line) => said.push(line), times)();
  await waitFor(() => said.length === 1 && partial(pins.big.sha256) && partial(pins.back.sha256));
  jest.advanceTimersByTime(times.pauseMs);
  await waitFor(() => existsSync(join(dir, pins.small.sha256)));
  // A second caller joins the download while the first half is on disk.
  const again = fetched(dir, pins.big);
  finishBig.resolve();
  const joined = await again;
  jest.advanceTimersByTime(times.stallMs);
  const paths = await files;
  expect(joined).toBe(paths.big);
  expect(new Uint8Array(readFileSync(paths.big))).toEqual(big);
  expect(new Uint8Array(readFileSync(paths.small))).toEqual(small);
  expect(new Uint8Array(readFileSync(paths.back))).toEqual(other);
  expect(asked).toEqual({ stall: 3, small: 2, big: 1, late: 0, wrong: 0 });
  expect(said.splice(0)).toEqual([`${pin("small", small).sha256.slice(0, 12)}: its address answers 503, try 1`, `${pin("stall", other).sha256.slice(0, 12)}: nothing came for 0.3 s, try 1`]);

  const late = join(folder(), "late");
  await pinned(late, { late: pin("late", small) }, (line) => said.push(line), times)();
  expect([asked.late, said.splice(0)]).toEqual([2, [`${pin("late", small).sha256.slice(0, 12)}: nothing came for 0.3 s, try 1`]]);
  // All of it came and it is another file: that isn't asked for again, however often the service orders the machine.
  const wrong = pinned(join(folder(), "wrong"), { wrong: pin("wrong", small) }, (line) => said.push(line), times);
  const r = rig();
  let starts = 0;
  r.files.get = () => {
    // This pool orders a machine again as soon as it is gone: three starts, then it lets go.
    if (++starts === 3) r.pool.end(W1);
    return wrong() as unknown as ReturnType<typeof r.files.get>;
  };
  const server = r.program();
  await server.start();
  r.join(server);
  r.pool.want(W1);
  await waitFor(() => starts === 3 && r.log.length === 3 && r.said.length === 1);
  // And nothing after them.
  jest.advanceTimersByTime(50);
  await turn();
  const why = `${pin("wrong", small).sha256.slice(0, 12)}: what came isn't the pinned file`;
  expect(r.log).toEqual([`the machines' files aren't here: ${why}`, `w1/1#1 didn't start: ${why}`, `w1/1#1 didn't start: ${why}`]);
  expect([asked.wrong, said, r.said]).toEqual([1, [], [`w1/1#1 files: ${why}`]]);
});

test.skipIf(process.platform !== "linux")("the server's own clock and room are read from its kernel", () => {
  const clock = hostClock();
  expect(clock.boot.length).toBeGreaterThan(8);
  expect(Math.abs(clock.now() - clock.now())).toBeLessThan(1_000);
  const room = hostRoom()();
  expect(room.memoryMb).toBeGreaterThan(room.availableMb);
  expect(room.availableMb).toBeGreaterThan(0);
  expect(room.cpus).toBeGreaterThanOrEqual(1);
  expect(room.freeCpus).toBeGreaterThanOrEqual(0);
  expect(room.freeCpus).toBeLessThanOrEqual(room.cpus);
});
