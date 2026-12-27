// The line for the agents' Mac's simulators while its disk is short: `mac sim start`, sealed as an agent's node sends
// it, waits in order instead of being refused, has the Mac free what it can, and starts once there is room. Against a
// stand-in for `simctl` and a disk whose free space the test sets, so none of it needs a Mac.
import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { waitForSim } from "../src/cli/mac_tool.ts";
import { agentsMac } from "../src/node/agents_mac/index.ts";
import { binDir, entry, VERSION } from "../src/node/device/agent_device.ts";
import { Simulators } from "../src/node/device/ios/index.ts";
import { cloneHome, goldenPath, Lent } from "../src/node/device/ios/pool.ts";
import { type Device, Simctl } from "../src/node/device/ios/simctl.ts";
import { linePath } from "../src/node/device/ios/sims.ts";
import { installWrapper, setDir } from "../src/node/device/ios/wrapper.ts";
import { NodeBoxKey } from "../src/node/identity.ts";
import { BOOT_ROOM, holdersPath, NoRoom, reserveMacDisk } from "../src/node/mac_tool/disk.ts";
import { Host } from "../src/node/mac_tool/host.ts";
import { host, startSims, stop } from "../src/node/mac_tool/index.ts";
import { openAnswer, sealStep } from "../src/node/mac_tool/protocol.ts";
import { ASK_EVERY, GONE, Queue } from "../src/node/mac_tool/queue.ts";
import * as files from "../src/node/secrets/files.ts";
import { ToolError } from "../src/shared/errors.ts";
import { publicKeyOf } from "../src/shared/sealed_box.ts";
import { tempHome, waitFor } from "./helpers.ts";
import { testNode } from "./node_helpers.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

/** One of the two sets of simulators, in memory. */
class FakeSimctl extends Simctl {
  readonly there = new Map<string, Device>();
  constructor(set: string, private readonly others: () => FakeSimctl) {
    super(set, "/usr/bin/false");
  }
  override devices = async () => [...this.there.values()];
  override cloneDevice = async (_from: string, name: string) => {
    const udid = crypto.randomUUID().toUpperCase();
    this.others().there.set(udid, { udid, name, state: "Shutdown" } as Device);
    return udid;
  };
  override boot = async (udid: string) => void Object.assign(this.there.get(udid)!, { state: "Booted" });
  override shutdown = async (udid: string) => void Object.assign(this.there.get(udid) ?? {}, { state: "Shutdown" });
  override delete = async (udid: string) => void this.there.delete(udid);
}

/** The agents' Mac with `disk.free` bytes free and none kept warm; `home`: that of a node before it. */
async function mac(disk: { free: () => number }, home?: string, booted?: FakeSimctl) {
  if (!home) {
    const made = tempHome();
    cleanups.push(made.done);
    home = made.dir;
    // agent-device's pinned install and the golden, as an earlier node made them.
    for (const file of [entry(home), join(binDir(home), "agent-device")]) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "");
    }
    writeFileSync(join(dirname(binDir(home)), "VERSION"), VERSION);
    const xctestrun = join(home, "runner.xctestrun");
    writeFileSync(xctestrun, "");
    mkdirSync(dirname(goldenPath(home)), { recursive: true });
    const golden = { udid: "60LDE000-0000-0000-0000-000000000000", runtime: "iOS-27-2", runtimeName: "iOS 27.2", deviceType: "iPhone-17", deviceTypeName: "iPhone 17", scale: 3, agentDevice: VERSION, xctestrun };
    writeFileSync(goldenPath(home), JSON.stringify(golden));
    installWrapper(home, xctestrun);
  }
  const clones: FakeSimctl = booted ?? new FakeSimctl(join(home, "default-set"), () => clones);
  const own = new FakeSimctl(setDir(home), () => clones);
  own.there.set("60LDE000-0000-0000-0000-000000000000", { udid: "60LDE000-0000-0000-0000-000000000000", name: "golden", state: "Shutdown" } as Device);
  const simulators = new Simulators(home, { enabled: true, warm: 0 }, { simctl: own, clones, runner: async () => {}, settle: async () => {} });
  const secret = crypto.getRandomValues(new Uint8Array(32));
  const { node } = testNode("devbox", { agentsMac: true }, home);
  const h = host(node, new Host(join(home, "work"), new NodeBoxKey(secret)));
  h.freeBytes = disk.free;
  h.holdersFile = holdersPath(home);
  const setup = agentsMac(node)!;
  const checked = () => setup.publish({ user: "lab", checks: ["developer", "xcode", "ios_runtime"].map((id) => ({ id, state: "ok" as const, message: "Ready" })) });
  const sims = startSims(node, h, simulators, 2);
  cleanups.push(() => stop(node));
  let n = 0;
  /** `step` of task `t`, as its node seals it: the answer, or the refusal. */
  const send = async (t: string, step: Parameters<typeof sealStep>[1]["step"]) => {
    const answerKey = crypto.getRandomValues(new Uint8Array(32));
    const sealed = sealStep(publicKeyOf(secret), { thread: t, atMs: Date.now(), nonce: `n${++n}`, answerKey: Buffer.from(answerKey).toString("base64"), step });
    const result = await h.answer({ id: `${n}`, caller: { machineId: "box", projectId: "p1", taskId: t, threadId: t }, sealed });
    const [answer] = openAnswer(answerKey, result.sealed!)!;
    return (answer.done ?? answer.error) as any;
  };
  /** `as`: which `mac sim start` command asks, for the first time or `again`, and for which device. */
  const start = (t: string, wait = true, as: { id?: string; again?: true; device?: string } = {}) => send(t, { step: "sim_start", ...(wait ? { wait: true } : {}), ...as });
  const end = (t: string) => send(t, { step: "sim_end" });
  /** `start` as the waiting command does it: asked again until it is theirs. */
  const until = async (t: string) => {
    for (let i = 0; i < 1000; i++) {
      const a = await start(t);
      if (a.step === "sim_start") return a;
      expect(a.step).toBe("sim_queued");
      await Bun.sleep(5);
    }
    throw new Error(`${t} got no simulator`);
  };
  return { home, h, sims, simulators, clones, start, end, until, checked };
}

const ready = async (m: Awaited<ReturnType<typeof mac>>) => (m.checked(), await waitFor(() => m.simulators.usable(), 3_000, "the pool"));

test("short of disk, agents wait in the order they asked, hear who holds it, and start by themselves once there is room", async () => {
  let free = 23.9e9;
  const m = await mac({ free: () => free });
  await ready(m);
  let sweeps = 0;
  const make = m.h.makeSimRoom.bind(m.h);
  m.h.makeSimRoom = async (need) => {
    sweeps++;
    await make(need);
    writeFileSync(holdersPath(m.home), "What holds the space: T7's folder (in use) 41.0 GB.\n");
  };
  const first = await m.start("T1");
  expect(first).toMatchObject({ step: "sim_queued", place: 1, reason: "room" });
  expect(first.why).toBe(
    "the Mac is short of disk space, 23 GB free and 24 GB needed, and fleetd freed what it could. What holds the space: T7's folder (in use) 41.0 GB. There is room once other agents' builds, simulators or tasks end",
  );
  const second = await m.start("T2");
  expect(second).toMatchObject({ step: "sim_queued", place: 2, reason: "room" });
  expect(second.why).toContain("the agents ahead of you get theirs first, and the Mac is short of disk space, 23 GB free");
  // Asking on, they stay where they are, and the Mac doesn't sweep for each time.
  for (let i = 0; i < 5; i++) expect([(await m.start("T2")).place, (await m.start("T1")).place]).toEqual([2, 1]);
  expect(sweeps).toBe(1);
  // Under the floor too: nothing starts, nobody is refused.
  free = 19e9;
  expect(await m.start("T1")).toMatchObject({ step: "sim_queued", place: 1, reason: "room" });
  expect(m.clones.there.size).toBe(0);

  // Room for one: it is the first's, whoever asks first.
  free = 25e9;
  expect((await m.start("T2")).step).toBe("sim_queued");
  await m.until("T1");
  expect(await m.start("T2")).toMatchObject({ step: "sim_queued", place: 1 });
  await m.until("T2");
  expect([...m.sims.held.keys()]).toEqual(["T1", "T2"]);
  // Both in use: the next hears whose they are.
  expect((await m.start("T3")).why).toBe("all 2 of the Mac's iOS simulators are in use, by T1 and T2. One frees up when its agent ends it, or after 30 minutes without use");
});

test("the first in line has the Mac free what it can, and starts at once when that is enough", async () => {
  let m: Awaited<ReturnType<typeof mac>>;
  const old = () => join(m.home, "work/old-session");
  m = await mac({ free: () => (existsSync(old()) ? 23e9 : 40e9) });
  await ready(m);
  mkdirSync(old(), { recursive: true });
  writeFileSync(join(old(), ".used"), "");
  utimesSync(join(old(), ".used"), 1, 1);
  expect(await m.start("T1")).toMatchObject({ step: "sim_queued", place: 1, reason: "boot" });
  expect(existsSync(old())).toBe(false);
  await m.until("T1");
});

test("room others reserved counts, --no-wait still hears why, and who gives up or goes quiet leaves the line", async () => {
  let free = 28e9;
  const m = await mac({ free: () => free });
  await ready(m);
  const release = reserveMacDisk(m.home, "build", () => 60e9);
  expect((await m.start("T1")).why).toContain("28 GB free and 31 GB needed");
  release();
  free = 19e9;
  const refused = await m.start("T9", false);
  expect(refused.message).toContain("under the 20.0 GB floor");
  await m.start("T2");
  await m.start("T3");
  m.sims.end("T1");
  expect((await m.start("T3")).place).toBe(2);
  // T2's agent ended: it asks no more.
  const now = Date.now();
  m.sims.queue.ask("T3", now + GONE - 1);
  expect(m.sims.queue.names(now + GONE + 1_000)).toEqual(["T3"]);
  free = 40e9;
  await m.until("T3");
});

test("a restart of the Mac's fleetd keeps the line, also while the new one still checks the Mac", async () => {
  let free = 23e9;
  const before = await mac({ free: () => free });
  await ready(before);
  await before.start("T1");
  await before.start("T2");

  free = 40e9;
  const after = await mac({ free: () => free }, before.home, before.clones);
  // Asking before the checks are through, the second first.
  expect(await after.start("T2")).toMatchObject({ step: "sim_queued", place: 2, reason: "setup" });
  expect(await after.start("T1")).toMatchObject({ step: "sim_queued", place: 1, reason: "setup" });
  await ready(after);
  expect((await after.start("T2")).place).toBe(2);
  await after.until("T1");
  await after.until("T2");
});

/** `mac sim start` in a terminal: what it printed on stdout and on stderr for `answers`, asked for every ASK_EVERY, and
 * its end. */
async function command(answers: any[]) {
  let at = 0;
  const said = { stdout: [] as string[], stderr: [] as string[] };
  const last = answers.at(-1);
  const end = await waitForSim(async () => answers.shift() ?? last, async (text, to) => void said[to].push(text), async (ms) => void (at += ms), () => at);
  return { ...said, end: end as any, at };
}

test("a waiting mac sim start says one line that may wake an agent: what it waits for and who has it", async () => {
  const queued = (place: number, reason: string, why: string) => ({ ok: { step: "sim_queued", place, secs: null, reason, why } });
  const done = { ok: { step: "sim_start", udid: "U", device: "iPhone 17" } };
  const { stdout, stderr, end } = await command([
    queued(2, "freeing", "23 GB free, and fleetd is freeing what it can"),
    queued(2, "room", "23 GB free. T7 holds 41 GB"),
    queued(2, "room", "22 GB free. T7 holds 41 GB"),
    queued(1, "full", "all 2 are in use"),
    queued(1, "boot", "yours is booting"),
    queued(1, "room", "21 GB free"),
    done,
  ]);
  expect(end).toEqual(done);
  expect(stdout).toHaveLength(1);
  expect(stdout[0]).toStartWith("2nd in line for a simulator: 23 GB free. T7 holds 41 GB. This command waits and says nothing more until the simulator is yours");
  expect(stdout[0]!.trimEnd()).not.toContain("\n");
  expect(stderr).toEqual([
    "2nd in line for a simulator: 23 GB free, and fleetd is freeing what it can\n",
    "1st in line for a simulator: all 2 are in use\n",
    "1st in line for a simulator: yours is booting\n",
  ]);
});

test("a wait says who holds the disk once that is known, though the sweep takes longer than an answer", async () => {
  const m = await mac({ free: () => 23e9 });
  await ready(m);
  const noted = Promise.withResolvers<void>();
  m.h.makeSimRoom = () => noted.promise;
  const first = m.start("T1");
  await waitFor(() => m.sims.queue.names(Date.now()).length === 1, 3_000, "the first");
  // The next hears it is being freed; not yet that nothing more can be.
  await waitFor(() => (m.sims as any).making !== undefined, 3_000, "the sweep");
  expect(await m.start("T2")).toMatchObject({ reason: "freeing", why: expect.stringContaining("fleetd is freeing what it can") });
  writeFileSync(holdersPath(m.home), "What holds the space: T7's folder (in use) 41.0 GB.\n");
  noted.resolve();
  expect(await first).toMatchObject({ reason: "room", why: expect.stringContaining("T7's folder") });
  expect(await m.start("T2")).toMatchObject({ reason: "room", why: expect.stringContaining("T7's folder") });
});

test("a cut-off or cut-short wait keeps its place while its command may still ask, and is forgotten after a restart too", () => {
  let kept: ReturnType<typeof JSON.parse> = [];
  const queue = new Queue([], (line) => (kept = structuredClone(line)));
  const place = (q: Queue, who: string, at: number) => {
    const turn = q.turn(who, true, 0, 2, at);
    return turn.now ? 1 : turn.place;
  };
  place(queue, "T1", 0);
  expect(place(queue, "T2", 1_000)).toBe(2);
  // Run again 2 minutes after a cut-off that came a minute into an answer.
  expect(place(queue, "T2", 184_000)).toBe(2);
  expect(place(queue, "T1", 185_000)).toBe(1);
  // Its calls lost for the 5 minutes a command rides out, after an answer that took one: nobody went past it.
  const last = 185_000 + 360_000;
  for (let at = 190_000; at < last; at += 5_000) expect(place(queue, "T2", at)).toBe(2);
  // Nor does one at the next node, which knows since when each has been quiet.
  const next = new Queue(kept);
  expect(place(next, "T3", last)).toBe(3);
  expect(place(next, "T1", last)).toBe(1);
  const late = new Queue(kept);
  expect(place(late, "T3", 185_000 + GONE)).toBe(2);
  expect(late.names(185_000 + GONE)).toEqual(["T2", "T3"]);
});

const IPAD = "iPad Pro 13-inch (M5)";

// Where a `mac sim start` is as its agent runs `mac sim end`: waiting between two asks, being lent one (the Mac frees
// room for it) or booting one, with and without --no-wait.
for (const [state, wait] of [["waiting", true], ["being lent one", true], ["booting one", true], ["booting one", false]] as const) {
  for (const next of ["ended", "ended and started again for another device"]) {
    for (const restarted of [false, true]) {
      test(`a mac sim start ${state}${wait ? "" : " with --no-wait"}, ${next}${restarted ? ", and the node restarted" : ""}: it is over and keeps no simulator`, async () => {
        const before = state === "booting one" ? 40e9 : 23e9;
        let free = before;
        // The node before a restart is gone by the time there is room.
        const m = await mac({ free: () => (restarted ? before : free) });
        await ready(m);
        const gate = Promise.withResolvers<void>();
        const boots = (on: typeof m, first: Promise<void>) => {
          on.simulators.lendType = async (device) => {
            if (on.h.free() < BOOT_ROOM) throw new NoRoom("The Mac is short of disk space.", on.h.free(), BOOT_ROOM);
            await (device === "iPhone 16" ? first : undefined);
            const udid = crypto.randomUUID();
            on.clones.there.set(udid, { udid, name: device, state: "Booted" } as Device);
            return { lent: [new Lent(udid, cloneHome(on.home, udid), on.clones), `${device} on iOS 27.2`] };
          };
        };
        boots(m, gate.promise);
        const [old, other] = [{ id: "old", device: "iPhone 16" }, { id: "new", device: IPAD }];
        if (state === "being lent one") m.h.makeSimRoom = () => gate.promise;
        const first = m.start("T1", wait, old);
        if (state === "waiting") expect(await first).toMatchObject({ step: "sim_queued", place: 1 });
        else await waitFor(() => (state === "booting one" ? (m.sims as any).starting.size : (m.sims as any).making), 3_000, "the first ask");

        expect(await m.end("T1")).toMatchObject({ step: "sim_end" });
        const second = next === "ended" ? undefined : m.start("T1", true, other);
        await Bun.sleep(10);
        const now = restarted ? await mac({ free: () => free }, m.home, m.clones) : m;
        if (restarted) {
          await ready(now);
          boots(now, Promise.resolve());
        }
        free = 40e9;
        gate.resolve();
        const answer = await first;
        if (state !== "waiting") expect(answer.message).toContain("This mac sim start is over");
        await second;
        // The old command asks before the new one, and after it.
        for (const at of [0, 1]) {
          if (wait) expect((await now.start("T1", true, { ...old, again: true })).message).toContain("This mac sim start is over");
          if (second && at === 0) expect(await now.start("T1", true, { ...other, again: true })).toMatchObject({ step: "sim_start", device: `${IPAD} on iOS 27.2` });
        }
        expect([...now.sims.held.values()].map((held) => held.device)).toEqual(second ? [`${IPAD} on iOS 27.2`] : []);
        await waitFor(() => now.clones.there.size === now.sims.held.size, 3_000, "the cancelled one's simulator to go");
      });
    }
  }
}

test("a mac sim start keeps its place through a restart, also one run again after a cut-off, and one whose answer was lost keeps its simulator", async () => {
  let free = 23e9;
  const m = await mac({ free: () => free });
  await ready(m);
  await m.start("T1", true, { id: "cut" });
  await m.start("T1", true, { id: "run" });
  await m.start("T2", true, { id: "two" });
  free = 40e9;
  const after = await mac({ free: () => free }, m.home, m.clones);
  await ready(after);
  expect(await after.start("T2", true, { id: "two", again: true })).toMatchObject({ place: 2 });
  const got = async () => (await after.start("T1", true, { id: "run", again: true })).step === "sim_start";
  for (let i = 0; i < 1000 && !(await got()); i++) await Bun.sleep(5);
  expect([...after.sims.held.keys()]).toEqual(["T1"]);
  const last = await mac({ free: () => free }, m.home, m.clones);
  await ready(last);
  expect(await last.start("T1", true, { id: "run", again: true })).toMatchObject({ step: "sim_start" });
});

test("a line that can't be written stays as it last was, and is written at the next sweep", async () => {
  let free = 19e9;
  const m = await mac({ free: () => free });
  await ready(m);
  await m.start("T1", true, { id: "one" });
  await m.start("T2", true, { id: "two" });
  free = 0;
  const full = spyOn(files, "writeAtomic").mockImplementation(() => {
    throw new Error("ENOSPC: no space left on device");
  });
  await m.end("T2");
  // While the node runs its memory counts, whatever the file says.
  expect((await m.start("T2", true, { id: "two", again: true })).message).toContain("This mac sim start is over");
  full.mockRestore();
  const kept = () => (JSON.parse(readFileSync(linePath(m.home), "utf8")) as { name: string }[]).map(({ name }) => name);
  expect(kept()).toEqual(["T1", "T2"]);
  const after = await mac({ free: () => 19e9 }, m.home, m.clones);
  await ready(after);
  expect(await after.start("T1", true, { id: "one", again: true })).toMatchObject({ step: "sim_queued", place: 1 });
  await m.sims.enforce();
  expect(kept()).toEqual(["T1"]);
});

/** Every file refused, as by a full disk, while `run` does its part. */
async function onFullDisk(run: () => Promise<unknown>): Promise<void> {
  const full = spyOn(files, "writeAtomic").mockImplementation(() => {
    throw new Error("ENOSPC: no space left on device");
  });
  await run().finally(() => full.mockRestore());
}

for (const next of ["the node stops", "another agent asks"]) {
  test(`a mac sim start ended or begun while the disk took no file is so for the next node too, once ${next}`, async () => {
    const m = await mac({ free: () => 19e9 });
    await ready(m);
    await m.start("T1", true, { id: "one" });
    await m.start("T2", true, { id: "two" });
    await onFullDisk(async () => {
      await m.end("T1");
      expect(await m.start("T3", true, { id: "three" })).toMatchObject({ step: "sim_queued", place: 2 });
    });
    if (next === "the node stops") await m.sims.stop();
    else await m.start("T2", true, { id: "two", again: true });
    const after = await mac({ free: () => 40e9 }, m.home, m.clones);
    await ready(after);
    expect((await after.start("T1", true, { id: "one", again: true })).message).toContain("This mac sim start is over");
    expect(await after.start("T3", true, { id: "three", again: true })).toMatchObject({ step: "sim_queued", place: 2 });
    const got = async () => (await after.start("T2", true, { id: "two", again: true })).step === "sim_start";
    for (let i = 0; i < 1000 && !(await got()); i++) await Bun.sleep(5);
    expect([...after.sims.held.keys()]).toEqual(["T2"]);
  });
}

test("the last in line that ends on a full disk is not in line at the next node, however this one went", async () => {
  const m = await mac({ free: () => 19e9 });
  await ready(m);
  await m.start("T1", true, { id: "one" });
  await onFullDisk(() => m.end("T1"));
  expect(existsSync(linePath(m.home))).toBe(false);
  const after = await mac({ free: () => 40e9 }, m.home, m.clones);
  await ready(after);
  expect((await after.start("T1", true, { id: "one", again: true })).message).toContain("This mac sim start is over");
});

// Every way a mac sim start can end while a newer one of the same agent is in line, ahead of another agent: the newer
// one keeps the place and gets a simulator, whether the older was cancelled first or not, waited or not.
const lentTo = (m: Awaited<ReturnType<typeof mac>>, name: string) => {
  const udid = crypto.randomUUID();
  m.clones.there.set(udid, { udid, name, state: "Booted" } as Device);
  return { lent: [new Lent(udid, cloneHome(m.home, udid), m.clones), `${name} on iOS 27.2`] as [Lent, string] };
};
const ENDS: Record<string, (m: Awaited<ReturnType<typeof mac>>) => unknown> = {
  "is given one": (m) => lentTo(m, "iPhone 16"),
  "can't be pointed at the one it is given": (m) => {
    const broken = spyOn(files, "writeAtomic").mockImplementationOnce(() => {
      throw new Error("EIO");
    });
    cleanups.push(() => broken.mockRestore());
    return lentTo(m, "iPhone 16");
  },
  "finds no such device": () => {
    throw new ToolError("invalid", "The Mac has no iPhone 16.");
  },
  "fails to boot": () => {
    throw new Error("simctl boot failed");
  },
  "finds no room": () => {
    throw new NoRoom("The Mac is short of disk space.", 1e9, BOOT_ROOM);
  },
  "is told to come back later": () => ({ waiting: { secs: null, retryIn: 5 } }),
};
for (const [how, end] of Object.entries(ENDS)) {
  for (const wait of [true, false]) {
    for (const cancelled of [true, false]) {
      for (const restarted of [false, true]) {
        const title = `a mac sim start${wait ? "" : " with --no-wait"}${cancelled ? " that was cancelled" : ""} ${how}${restarted ? ", then the node restarts" : ""}: the agent's newer one keeps its place`;
        test(title, async () => {
          let m = await mac({ free: () => 40e9 });
          await ready(m);
          m.sims.cap = m.h.simCap = 1;
          const gate = Promise.withResolvers<void>();
          m.simulators.lendType = async () => (await gate.promise, end(m) as any);
          const older = m.start("T1", wait, { id: "old", device: "iPhone 16" });
          await waitFor(() => (m.sims as any).starting.size, 3_000, "the older one's boot");
          if (cancelled) await m.end("T1");
          expect(await m.start("T1", true, { id: "new" })).toMatchObject({ step: "sim_queued", place: 1, reason: cancelled ? "full" : "boot" });
          expect(await m.start("T2", true, { id: "two" })).toMatchObject({ step: "sim_queued", place: 2 });
          gate.resolve();
          const answer = await older;
          if (cancelled) expect(answer.message).toContain("This mac sim start is over");
          const given = how === "is given one" && !cancelled;
          expect(answer.step === "sim_start").toBe(given);
          expect(m.sims.queue.names(Date.now())).toEqual(given ? ["T2"] : ["T1", "T2"]);
          if (restarted) {
            await m.sims.stop();
            m = await mac({ free: () => 40e9 }, m.home, m.clones);
            await ready(m);
            m.sims.cap = m.h.simCap = 1;
          }
          let got: any = { step: "sim_queued" };
          for (let i = 0; i < 1000 && got.step === "sim_queued"; i++, await Bun.sleep(5)) {
            expect(await m.start("T2", true, { id: "two", again: true })).toMatchObject({ step: "sim_queued" });
            got = await m.start("T1", true, { id: "new", again: true });
          }
          expect(got).toMatchObject({ step: "sim_start", device: `iPhone ${given ? 16 : 17} on iOS 27.2` });
          if (cancelled && wait) expect((await m.start("T1", true, { id: "old", again: true })).message).toContain("This mac sim start is over");
          expect([...m.sims.held.keys()]).toEqual(["T1"]);
        });
      }
    }
  }
}

test("a newer mac sim start that fails leaves the older one its place, and the last one's goes with it", async () => {
  const m = await mac({ free: () => 19e9 });
  await ready(m);
  await m.start("T1", true, { id: "old" });
  await m.start("T2", true, { id: "two" });
  m.h.freeBytes = () => 40e9;
  m.simulators.lendType = async () => {
    throw new Error("simctl boot failed");
  };
  for (const wait of [true, false]) expect(await m.start("T1", wait, { id: `new ${wait}`, device: "iPhone 16" })).toMatchObject({ message: "simctl boot failed" });
  expect(m.sims.queue.names(Date.now())).toEqual(["T1", "T2"]);
  expect(await m.start("T1", true, { id: "old", device: "iPhone 16", again: true })).toMatchObject({ message: "simctl boot failed" });
  expect(m.sims.queue.names(Date.now())).toEqual(["T2"]);
});

// An agent's place lasts 7 minutes from the last ask of a mac sim start of its that hasn't failed: a failed one leaves no
// trace, whichever of the two it was, how long after the other, and whether the node restarted before or after it.
for (const failing of ["the one run again", "both, the first of them first"]) {
  for (const [silent, name] of [[110_000, "2 minutes"], [410_000, "nearly 7 minutes"], [600_000, "10 minutes"]] as const) {
    for (const restarted of ["never", "before the failure", "after the failure"]) {
      test(`a mac sim start run again fails ${name} after the last ask of the cut-off one (${failing}; node restarted ${restarted}): the next agent waits no longer for it`, async () => {
        const t0 = Date.now();
        let at = 0;
        const clock = spyOn(Date, "now").mockImplementation(() => t0 + at);
        cleanups.push(() => clock.mockRestore());
        let free = 19e9;
        let m = await mac({ free: () => free });
        const up = async () => {
          await ready(m);
          m.simulators.lendType = async (device) => {
            if (device === IPAD) throw new ToolError("invalid", `The Mac has no ${IPAD}.`);
            return lentTo(m, "iPhone 17");
          };
        };
        const restart = async (when: string) => {
          if (restarted !== when) return;
          await m.sims.stop();
          m = await mac({ free: () => free }, m.home, m.clones);
          await up();
        };
        await up();
        const cut = (again?: true) => m.start("T1", true, { id: "cut", device: IPAD, ...(again && { again }) });
        const run = (again?: true) => m.start("T1", true, { id: "run", device: IPAD, ...(again && { again }) });
        const two = (again?: true) => m.start("T2", true, { id: "two", device: "iPhone 17", ...(again && { again }) });
        await cut();
        await two();
        for (at = 100_000; at < silent; at += 5_000) {
          expect((await run(at > 100_000 || undefined)).step).toBe("sim_queued");
          expect(await two(true)).toMatchObject({ step: "sim_queued", place: 2 });
        }
        await restart("before the failure");
        free = 40e9;
        if (failing !== "the one run again" && silent < GONE) expect((await cut(true)).message).toContain("has no iPad");
        await restart("after the failure");
        expect((await run(true)).message).toContain("has no iPad");
        // The cut-off one, if it hasn't failed too, may still ask until 7 minutes after it last did.
        if (failing === "the one run again" && silent < GONE) {
          expect(await two(true)).toMatchObject({ step: "sim_queued", place: 2 });
          at = GONE;
        }
        expect((await two(true)).step).toBe("sim_start");
      });
    }
  }
}

test("a mac sim start run again just before its place was gone has it at the next node too", async () => {
  const t0 = Date.now();
  let at = 0;
  const clock = spyOn(Date, "now").mockImplementation(() => t0 + at);
  cleanups.push(() => clock.mockRestore());
  const m = await mac({ free: () => 19e9 });
  await ready(m);
  await m.start("T1", true, { id: "cut" });
  await m.start("T2", true, { id: "two" });
  at = GONE - 5_000;
  await m.start("T2", true, { id: "two", again: true });
  await m.start("T1", true, { id: "run" });
  await m.sims.stop();
  at = GONE + 5_000;
  const after = await mac({ free: () => 19e9 }, m.home, m.clones);
  await ready(after);
  expect(await after.start("T1", true, { id: "run", again: true })).toMatchObject({ step: "sim_queued", place: 1 });
});

test("an agent that ended while in line and is back at work waits anew, and its old start is over", async () => {
  const m = await mac({ free: () => 19e9 });
  await ready(m);
  await m.start("T1", true, { id: "old" });
  await m.start("T2", true, { id: "two" });
  const dir = join(m.h.root, "T1");
  mkdirSync(dir, { recursive: true });
  utimesSync(dir, 1, 1);
  expect(await m.h.prepareEnded(["T1"])).toEqual(["T1"]);
  expect(await m.h.ended("T1")).toEqual(["T1"]);
  expect(await m.start("T1", true, { id: "new" })).toMatchObject({ step: "sim_queued", place: 2 });
  expect((await m.start("T1", true, { id: "old", again: true })).message).toContain("This mac sim start is over");
  expect(m.sims.queue.names(Date.now())).toEqual(["T2", "T1"]);
});

test("on a full disk an agent new to the Mac gets in line before its folder is made", async () => {
  let free = 0;
  const m = await mac({ free: () => free });
  await ready(m);
  // Nothing can be written there.
  rmSync(m.h.root, { recursive: true, force: true });
  writeFileSync(m.h.root, "");
  expect(await m.start("T1", true, { id: "one" })).toMatchObject({ step: "sim_queued", place: 1, reason: "room" });
  expect(await m.start("T2")).toMatchObject({ step: "sim_queued", place: 2, reason: "room" });
  // It can leave too.
  expect(await m.end("T1")).toMatchObject({ step: "sim_end" });
  rmSync(m.h.root);
  free = 40e9;
  expect((await m.start("T1", true, { id: "one", again: true })).message).toContain("This mac sim start is over");
  await m.until("T2");
});

test("an agent waiting under the floor keeps the build it means to install", async () => {
  let free = 40e9;
  const m = await mac({ free: () => free });
  await ready(m);
  m.h.cacheHome = join(m.home, "person");
  m.h.listOpenFiles = async () => "p10\0n/usr/bin/tool\0";
  m.h.agent({ machineId: "box", projectId: "p1", taskId: "T1", threadId: "T1" });
  const dir = join(m.h.root, "T1");
  const app = join(dir, "DerivedData/Build/app");
  mkdirSync(dirname(app), { recursive: true });
  writeFileSync(app, "");
  utimesSync(join(dir, ".used"), 1, 1);
  free = 19e9;
  expect(await m.start("T1")).toMatchObject({ step: "sim_queued" });
  await m.h.housekeep();
  expect(existsSync(app)).toBe(true);
});

test("who holds the disk is said though a full disk takes no file of it", async () => {
  const m = await mac({ free: () => 19e9 });
  await ready(m);
  m.h.holders = async () => "What holds the space: T7's folder (in use) 41.0 GB.";
  rmSync(holdersPath(m.home), { force: true });
  mkdirSync(holdersPath(m.home), { recursive: true });
  expect(await m.start("T1")).toMatchObject({ reason: "room", why: expect.stringContaining("T7's folder") });
});

test("a waiting mac sim start rides out the Mac's restart, and says so plainly when it stays away", async () => {
  const queued = { ok: { step: "sim_queued", place: 1, secs: null, reason: "full", why: "in use" } };
  const lost = { text: "mac: No agents' Mac is online.\n", code: 69, lost: true };
  const done = { ok: { step: "sim_start", udid: "U", device: "iPhone 17" } };
  const back = await command([queued, lost, lost, queued, done]);
  expect([back.end, back.stdout.length]).toEqual([done, 1]);
  const away = await command([queued, lost]);
  expect(away.at).toBe(300_000 + (away.at % ASK_EVERY));
  expect(away.end.text).toContain("you waited in line for a simulator, and the Mac hasn't answered for 5 minutes");
  // One that never got in line hears it at once.
  expect((await command([lost])).at).toBe(0);
});
