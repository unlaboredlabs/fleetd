// The line for the agents' Mac's simulators while its disk is short: `mac sim start`, sealed as an agent's node sends
// it, waits in order instead of being refused, has the Mac free what it can, and starts once there is room. Against a
// stand-in for `simctl` and a disk whose free space the test sets, so none of it needs a Mac.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { waitForSim } from "../src/cli/mac_tool.ts";
import { agentsMac } from "../src/node/agents_mac/index.ts";
import { binDir, entry, VERSION } from "../src/node/device/agent_device.ts";
import { Simulators } from "../src/node/device/ios/index.ts";
import { goldenPath } from "../src/node/device/ios/pool.ts";
import { type Device, Simctl } from "../src/node/device/ios/simctl.ts";
import { installWrapper, setDir } from "../src/node/device/ios/wrapper.ts";
import { NodeBoxKey } from "../src/node/identity.ts";
import { holdersPath, reserveMacDisk } from "../src/node/mac_tool/disk.ts";
import { Host } from "../src/node/mac_tool/host.ts";
import { host, startSims, stop } from "../src/node/mac_tool/index.ts";
import { openAnswer, sealStep } from "../src/node/mac_tool/protocol.ts";
import { ASK_EVERY, GONE } from "../src/node/mac_tool/queue.ts";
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
  const setup = agentsMac(node)!;
  const checked = () => setup.publish({ user: "lab", checks: ["developer", "xcode", "ios_runtime"].map((id) => ({ id, state: "ok" as const, message: "Ready" })) });
  const sims = startSims(node, h, simulators, 2);
  cleanups.push(() => stop(node));
  let n = 0;
  /** `mac sim start` of task `t`, as its node seals it: the answer, or the refusal. */
  const start = async (t: string, wait = true) => {
    const answerKey = crypto.getRandomValues(new Uint8Array(32));
    const step = { step: "sim_start" as const, ...(wait ? { wait: true } : {}) };
    const sealed = sealStep(publicKeyOf(secret), { thread: t, atMs: Date.now(), nonce: `n${++n}`, answerKey: Buffer.from(answerKey).toString("base64"), step });
    const result = await h.answer({ id: `${n}`, caller: { machineId: "box", projectId: "p1", taskId: t, threadId: t }, sealed });
    const [answer] = openAnswer(answerKey, result.sealed!)!;
    return (answer.done ?? answer.error) as any;
  };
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
  return { home, h, sims, simulators, clones, start, until, checked };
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

/** `mac sim start` in a terminal: what it printed for `answers`, asked for every ASK_EVERY, and its end. */
async function command(answers: any[]) {
  let at = 0;
  const printed: string[] = [];
  const last = answers.at(-1);
  const end = await waitForSim(async () => answers.shift() ?? last, async (text) => void printed.push(text), async (ms) => void (at += ms), () => at);
  return { printed, end: end as any, at };
}

test("a waiting mac sim start says each thing it waits for once, however the numbers move", async () => {
  const queued = (place: number, reason: string, why: string) => ({ ok: { step: "sim_queued", place, secs: null, reason, why } });
  const done = { ok: { step: "sim_start", udid: "U", device: "iPhone 17" } };
  const { printed, end } = await command([
    queued(2, "room", "23 GB free"),
    queued(2, "room", "22 GB free"),
    queued(1, "room", "23 GB free"),
    queued(1, "boot", "yours is booting"),
    queued(1, "room", "21 GB free"),
    done,
  ]);
  expect(end).toEqual(done);
  expect(printed).toHaveLength(2);
  expect(printed[0]).toStartWith("2nd in line for a simulator: 23 GB free\nThis command waits and says nothing more until the simulator is yours");
  expect(printed[1]).toBe("1st in line for a simulator: yours is booting\n");
});

test("a waiting mac sim start rides out the Mac's restart, and says so plainly when it stays away", async () => {
  const queued = { ok: { step: "sim_queued", place: 1, secs: null, reason: "full", why: "in use" } };
  const lost = { text: "mac: No agents' Mac is online.\n", code: 69, lost: true };
  const done = { ok: { step: "sim_start", udid: "U", device: "iPhone 17" } };
  const back = await command([queued, lost, lost, queued, done]);
  expect([back.end, back.printed.length]).toEqual([done, 1]);
  const away = await command([queued, lost]);
  expect(away.at).toBe(300_000 + (away.at % ASK_EVERY));
  expect(away.end.text).toContain("you waited in line for a simulator, and the Mac hasn't answered for 5 minutes");
  // One that never got in line hears it at once.
  expect((await command([lost])).at).toBe(0);
});
