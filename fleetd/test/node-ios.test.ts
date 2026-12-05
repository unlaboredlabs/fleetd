// The agents' Mac's iOS simulators on the Bun node, against a stand-in `xcrun` (a shell script that keeps a log and
// prints what simctl would): nothing here starts a real simulator, and none of it needs a Mac.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { binDir as androidBin, controlPath, entry, LENT, sessionDir, VERSION } from "../src/node/device/agent_device.ts";
import { blocksSimulators } from "../src/node/agents_mac/checks.ts";
import { healthFrom, Simulators, xcodeFrom } from "../src/node/device/ios/index.ts";
import { backoff, BACKOFF_MAX, deviceCpu, findGolden, type Golden, goldenPath, Pool, Refill, type Waiting, waitingWords } from "../src/node/device/ios/pool.ts";
import { cloneName, defaultSet, devices, iosRuntimes, ownClone, pick, Simctl, udidOf } from "../src/node/device/ios/simctl.ts";
import { endedPath, heldPath, MacSims, SIM_IDLE, simConfig, simKey } from "../src/node/device/ios/sims.ts";
import { recordingsDir, SimScreens, type SimTools, stopLegacyVideo } from "../src/node/device/ios/sim_screen.ts";
import type { Live } from "../src/node/device/ios/screen.ts";
import type { Command } from "../src/node/screen/live.ts";
import { resumeAt } from "../src/node/screen/mp4.ts";
import { builtXctestrun, installWrapper, iosEnv, runnerDir, setDir, writeConfig, wrapperScript } from "../src/node/device/ios/wrapper.ts";
import { Host, jobEnv } from "../src/node/mac_tool/host.ts";
import { simBudget } from "../src/node/mac_tool/protocol.ts";
import { tempHome } from "./helpers.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const until = async (what: () => boolean, ms = 5_000) => {
  const deadline = Date.now() + ms;
  while (!what()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await Bun.sleep(10);
  }
};

/** An H.264 access unit as fleetd-frames sends one: SPS and PPS before a keyframe's slice, a P slice alone. */
const AU = (key: boolean) => Uint8Array.from([...(key ? [0, 0, 0, 1, 0x67, 0x4d, 0, 0x1f, 1, 0, 0, 0, 1, 0x68, 0xee] : []), 0, 0, 0, 1, key ? 0x65 : 0x41, 0x88, 1, 2]);

/** fleetd-frames' stream, a stand-in: it says its display, then a keyframe; each command it hears goes in `told`, and a
 * still is a JPEG of `jpeg`. */
function fakeLive(told: Command[], jpeg: Uint8Array): Live {
  return async (onFrame, onDisplay) => {
    queueMicrotask(() => {
      onDisplay?.({ name: "primary", orientation: 1, width: 640, height: 1386 });
      onFrame({ kind: "h264", key: true, screen: [640, 1386], picture: [640, 1386], data: AU(true) });
      onFrame({ kind: "h264", key: false, screen: [640, 1386], picture: [640, 1386], data: AU(false) });
    });
    return {
      still: () => onFrame({ kind: "jpeg", key: true, screen: [640, 1386], data: jpeg }),
      tell: (c) => void told.push(c),
      stop: () => {},
      ended: new Promise<string | undefined>(() => {}),
      input: () => false,
      inputPending: () => false,
    };
  };
}

const RUNTIMES = JSON.stringify({
  runtimes: [
    {
      identifier: "com.apple.CoreSimulator.SimRuntime.iOS-26-2",
      name: "iOS 26.2",
      version: "26.2",
      isAvailable: true,
      platform: "iOS",
      supportedDeviceTypes: [{ identifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-17", name: "iPhone 17", productFamily: "iPhone" }],
    },
    {
      identifier: "com.apple.CoreSimulator.SimRuntime.iOS-27-0",
      name: "iOS 27.0",
      version: "27.0",
      isAvailable: true,
      platform: "iOS",
      supportedDeviceTypes: [
        { identifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-17", name: "iPhone 17", productFamily: "iPhone" },
        { identifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-18-Pro", name: "iPhone 18 Pro", productFamily: "iPhone" },
        { identifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-18", name: "iPhone 18", productFamily: "iPhone" },
        { identifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-11", name: "iPhone 11", productFamily: "iPhone" },
        { identifier: "com.apple.CoreSimulator.SimDeviceType.iPad-Air-11", name: "iPad Air 11-inch", productFamily: "iPad" },
      ],
    },
    { identifier: "com.apple.CoreSimulator.SimRuntime.iOS-28-0", name: "iOS 28.0", version: "28.0", isAvailable: false, platform: "iOS", supportedDeviceTypes: [] },
    { identifier: "com.apple.CoreSimulator.SimRuntime.watchOS-12-0", name: "watchOS 12.0", version: "12.0", isAvailable: true, platform: "watchOS", supportedDeviceTypes: [] },
  ],
});

test("agents get the newest available iOS and its newest plain iPhone, or the type they name", () => {
  const runtimes = iosRuntimes(RUNTIMES);
  expect(runtimes.length).toBe(2);
  const [runtime, type] = pick(runtimes);
  expect([runtime.name, type.name]).toEqual(["iOS 27.0", "iPhone 18"]);
  expect(pick(runtimes, "iPhone 18 Pro")[1].identifier).toBe("com.apple.CoreSimulator.SimDeviceType.iPhone-18-Pro");
  expect(() => pick(runtimes, "Pixel 9")).toThrow("no iOS runtime has the device type Pixel 9");
  expect(pick(runtimes, "iPad Air 11-inch").map((x) => x.name)).toEqual(["iOS 27.0", "iPad Air 11-inch"]);
  expect(() => pick([])).toThrow("no iOS runtime");
  // A runtime made for one device ("iPhone Duo") never gives the golden its device.
  const duo = iosRuntimes(
    JSON.stringify({
      runtimes: [
        {
          identifier: "com.apple.CoreSimulator.SimRuntime.iOS-27-2",
          name: "iOS 27.2",
          version: "27.2",
          isAvailable: true,
          platform: "iOS",
          supportedDeviceTypes: [
            { identifier: "a.iPhone-17", name: "iPhone 17" },
            { identifier: "a.iPhone-17-Pro", name: "iPhone 17 Pro" },
          ],
        },
        {
          identifier: "com.apple.CoreSimulator.SimRuntime.iOS-27-2-iPhone19-4",
          name: "iOS 27.2",
          version: "27.2",
          isAvailable: true,
          platform: "iOS",
          supportedDeviceTypes: [{ identifier: "a.iPhone-Duo", name: "iPhone Duo" }],
        },
      ],
    }),
  );
  const [r, t] = pick(duo);
  expect([r.identifier, t.name]).toEqual(["com.apple.CoreSimulator.SimRuntime.iOS-27-2", "iPhone 17"]);
  expect(udidOf(" 0F3C2A1B-1111-2222-3333-444455556666\n")).toBe("0F3C2A1B-1111-2222-3333-444455556666");
  expect(udidOf("An error was encountered")).toBeUndefined();
  expect(devices(JSON.stringify({ devices: { b: [{ udid: "2", name: "y", state: "Booted" }], a: [{ udid: "1", name: "x", state: "Shutdown" }] } })).map((d) => d.udid)).toEqual(["1", "2"]);
  expect(xcodeFrom(RUNTIMES)).toEqual({ ok: "iOS 27.0" });
  expect(xcodeFrom(undefined)).toMatchObject({ fix: expect.stringContaining("xcodes install") });
});

test("a simulator's cpu is its launchd_sim and everything under it; failed boots back off", () => {
  const ps = [
    "    1     0   0.5 /sbin/launchd",
    "  500     1  12.0 /Library/Developer/PrivateFrameworks/CoreSimulator.framework/launchd_sim /Users/me/n/device/ios/set/AAAA-1/data/var/run/launchd_bootstrap.plist",
    "  501   500  80.5 /RuntimeRoot/usr/libexec/backboardd",
    "  502   501   7.5 /RuntimeRoot/usr/libexec/assetsd",
    "  600     1   3.0 /Library/Developer/PrivateFrameworks/CoreSimulator.framework/launchd_sim /Users/me/n/device/ios/set/BBBB-2/data/var/run/launchd_bootstrap.plist",
    "  601   600  90.0 /RuntimeRoot/usr/libexec/backboardd",
    "  700     1  50.0 /usr/bin/cargo build",
  ].join("\n");
  expect(deviceCpu(ps, "AAAA-1")).toBe(100);
  expect(deviceCpu(ps, "BBBB-2")).toBe(93);
  expect(deviceCpu(ps, "CCCC-3")).toBe(0);

  expect([backoff(1), backoff(2), backoff(5), backoff(6), backoff(1000)]).toEqual([60_000, 120_000, 960_000, BACKOFF_MAX, BACKOFF_MAX]);
  const refill = new Refill();
  const t0 = 1_000_000;
  expect(refill.mayBoot(t0)).toBe(true);
  // Boots that go well run several at once; the first to end is the one a start waits for.
  const first = refill.started(t0);
  expect(refill.mayBoot(t0)).toBe(true);
  const second = refill.started(t0 + 10_000);
  expect([refill.booting, refill.wait(t0 + 10_000).secs, refill.left(t0 + 10_000)]).toEqual([2, 20, [20_000, 30_000]]);
  refill.failed(first, t0 + 20_000, "simctl boot failed");
  // Failing: no other starts until the backoff ends, and then one at a time.
  expect(refill.mayBoot(t0 + 80_000)).toBe(false);
  refill.released(second);
  const third = refill.started(t0 + 80_000);
  expect(refill.mayBoot(t0 + 80_000)).toBe(false);
  refill.failed(third, t0 + 80_000, "simctl boot failed");
  const after = t0 + 80_000;
  expect(refill.mayBoot(after + 119_000)).toBe(false);
  expect(refill.wait(after + 1_000)).toEqual({ secs: 149, failing: "simctl boot failed", retryIn: 119 });
  expect(waitingWords(refill.wait(after + 1_000))[0]).toContain("keep failing to boot");
  expect(refill.mayBoot(after + 120_000)).toBe(true);
  const fourth = refill.started(after + 120_000);
  refill.succeeded(fourth, after + 160_000);
  expect([refill.failures, refill.lastBoot, refill.booting]).toEqual([0, 40_000, 0]);
  expect(refill.mayBoot(after + 160_000)).toBe(true);
  expect(waitingWords(refill.wait(after + 160_000))[0]).toBe("Starting a simulator for you; it is ready in about 40 s.");
  expect(simBudget(16 * 2 ** 30)).toBe(2);
});

test("an agent finds the iOS wrapper first and its own home; the wrapper switches to a lent clone's home", () => {
  const env = new Map(iosEnv("/n", "s1", "/usr/bin"));
  expect(env.get("PATH")).toBe("/n/device/ios/bin:/usr/bin");
  expect(env.get("AGENT_DEVICE_HOME")).toBe("/n/sessions/s1/agent-device");
  expect(env.get("FLEETD_DEVICE_CONTROL")).toBe("/n/sessions/s1/device-control");
  expect(env.get("FLEETD_RUNNER_STARTING")).toBe("/n/sessions/s1/runner-starting");
  expect(env.size).toBe(5);
  expect(new Map(iosEnv("/n", "s1")).get("PATH")).toBe("/n/device/ios/bin");

  const home = tempHome();
  cleanups.push(home.done);
  writeConfig(home.dir, "s1", "AAAA", join(home.dir, "ios-clones/AAAA"));
  const dir = sessionDir(home.dir, "s1");
  expect(JSON.parse(readFileSync(join(dir, "config.json"), "utf8"))).toEqual({ platform: "ios", udid: "AAAA" });
  expect(readFileSync(join(dir, LENT), "utf8")).toBe(join(home.dir, "ios-clones/AAAA"));
  writeConfig(home.dir, "s1", "BBBB");
  expect(existsSync(join(dir, LENT))).toBe(false);

  const script = wrapperScript("/n/pkg/bin/agent-device.mjs", "/n", "/n/run.xctestrun");
  // Agents' clones are in the default set, where xctrace finds them; the golden's build names the node's own.
  expect(script).toContain(`AGENT_DEVICE_IOS_SIMULATOR_DEVICE_SET='${defaultSet()}'`);
  expect(script).toContain("AGENT_DEVICE_IOS_XCTESTRUN_FILE='/n/run.xctestrun'");
  expect(wrapperScript("/e", "/n")).not.toContain("XCTESTRUN_FILE");
  if (!Bun.which("node")) return;
  // The wrapper runs a stand-in for agent-device that says which home it got.
  const fake = join(home.dir, "fake.mjs");
  writeFileSync(fake, "console.log(process.env.AGENT_DEVICE_HOME, process.env.AGENT_DEVICE_STATE_DIR)\n");
  const wrapper = join(home.dir, "agent-device");
  writeFileSync(wrapper, wrapperScript(fake, home.dir));
  chmodSync(wrapper, 0o755);
  writeFileSync(join(dir, LENT), "/clone/home");
  const ran = Bun.spawnSync([wrapper], { env: { ...process.env, AGENT_DEVICE_HOME: dir, FLEETD_DEVICE_CONTROL: "", FLEETD_RUNNER_STARTING: "" } });
  expect(ran.stdout.toString().trim()).toBe("/clone/home /clone/home/state");
  writeFileSync(fake, "console.log(process.env.AGENT_DEVICE_IOS_SIMULATOR_DEVICE_SET)\n");
  const set = (more: Record<string, string>) =>
    Bun.spawnSync([wrapper], { env: { ...process.env, FLEETD_DEVICE_CONTROL: "", FLEETD_RUNNER_STARTING: "", FLEETD_IOS_DEVICE_SET: "", ...more } }).stdout.toString().trim();
  expect(set({})).toBe(defaultSet());
  expect(set({ FLEETD_IOS_DEVICE_SET: "/n/device/ios/set" })).toBe("/n/device/ios/set");
});

test("the golden's runner is its newest simulator .xctestrun, and a golden counts only with it", () => {
  const home = tempHome();
  cleanups.push(home.done);
  expect(() => builtXctestrun(home.dir)).toThrow("built no simulator runner");
  const built = join(runnerDir(home.dir), "Build/Products");
  mkdirSync(built, { recursive: true });
  const old = join(built, "AgentDeviceRunner_iphonesimulator26.0-arm64.xctestrun");
  const fresh = join(built, "AgentDeviceRunner_iphonesimulator27.0-arm64.xctestrun");
  for (const f of [old, fresh, join(built, "AgentDeviceRunner.env.4711.iphonesimulator.xctestrun"), join(built, "AgentDeviceRunner_iphoneos.xctestrun")]) writeFileSync(f, "");
  utimesSync(old, new Date(1_000_000), new Date(1_000_000));
  expect(builtXctestrun(home.dir)).toBe(fresh);

  fakeAgentDevice(home.dir);
  const golden = writeGolden(home.dir, fresh);
  expect(findGolden(home.dir)).toEqual(golden);
  expect(findGolden(home.dir, "iPhone 18 Pro")).toBeUndefined();
  // An older node's golden of another type, or of a non-plain iPhone, is made again.
  writeFileSync(goldenPath(home.dir), JSON.stringify({ ...golden, deviceTypeName: "iPhone Duo" }));
  expect(findGolden(home.dir)).toBeUndefined();
  writeFileSync(goldenPath(home.dir), JSON.stringify({ ...golden, xctestrun: join(home.dir, "gone.xctestrun") }));
  expect(findGolden(home.dir)).toBeUndefined();
});

test("the doctor says where the Mac's simulators stand", () => {
  const xcode = () => ({ ok: "iOS 27.0" });
  const golden = { runtimeName: "iOS 27.0", deviceTypeName: "iPhone 18" } as Golden;
  expect(healthFrom({ enabled: true }, golden, { preparing: false })?.health.state).toBe("ready");
  expect(healthFrom({ enabled: true }, undefined, { preparing: true })).toMatchObject({ health: { state: "preparing" }, placeable: true });
  expect(healthFrom({}, undefined, { preparing: false }, xcode)?.health.state).toBe("wanted");
  expect(healthFrom({}, undefined, { preparing: false }, () => ({ err: "no Xcode" }))).toBeUndefined();
  expect(healthFrom({ enabled: true }, undefined, { preparing: false }, xcode, () => false)?.health.fix).toBe("brew install node");
  // A golden that failed is made again by the next `mac sim start` (Simulators' pool), and the doctor says so.
  expect(healthFrom({ enabled: true }, undefined, { preparing: false, failed: "boom" }, xcode, () => true)).toMatchObject({
    health: { state: "unavailable", message: "Making the golden iOS simulator failed: boom. A mac sim start tries again a few minutes after." },
    placeable: true,
  });
});

test("simctl's calls wait out CoreSimulator's cold start until it has answered once, then each has its own bound", async () => {
  const home = tempHome();
  cleanups.push(home.done);
  // A stand-in xcrun that answers after `wait`'s seconds, as simctl does while CoreSimulator's service starts, or never.
  const xcrun = join(home.dir, "xcrun");
  const wait = join(home.dir, "wait");
  writeFileSync(xcrun, `#!/bin/sh\nw=$(cat '${wait}')\n[ "$w" = hang ] && exec sleep 60\nsleep "$w"\necho '{"devices":{}}'\n`);
  chmodSync(xcrun, 0o755);
  const simctl = new Simctl(setDir(home.dir), xcrun, 2_000);

  // A start that outlasts the cold start's bound is given up, and the error names the bound it waited.
  writeFileSync(wait, "hang");
  await expect(simctl.run(["list", "devices", "-j"], 100)).rejects.toThrow("simctl list did not finish in 2 s");
  // The first answer may take longer than a call's own bound.
  writeFileSync(wait, "0.5");
  expect(await simctl.run(["list", "devices", "-j"], 100)).toContain("devices");
  // CoreSimulator is up: a call that hangs now is given up at its own bound.
  writeFileSync(wait, "hang");
  await expect(simctl.run(["list", "devices", "-j"], 1_000)).rejects.toThrow("simctl list did not finish in 1 s");
});

/** agent-device's pinned install, its entry a stand-in. */
function fakeAgentDevice(home: string): void {
  mkdirSync(dirname(entry(home)), { recursive: true });
  writeFileSync(entry(home), "");
  mkdirSync(androidBin(home), { recursive: true });
  writeFileSync(join(androidBin(home), "agent-device"), "#!/bin/sh\n");
  writeFileSync(join(dirname(androidBin(home)), "VERSION"), VERSION);
}

function writeGolden(home: string, xctestrun: string): Golden {
  const golden: Golden = {
    udid: "60LDE000-0000-0000-0000-000000000000",
    runtime: "com.apple.CoreSimulator.SimRuntime.iOS-27-0",
    runtimeName: "iOS 27.0",
    deviceType: "com.apple.CoreSimulator.SimDeviceType.iPhone-18",
    deviceTypeName: "iPhone 18",
    scale: 3,
    agentDevice: VERSION,
    xctestrun,
  };
  mkdirSync(dirname(goldenPath(home)), { recursive: true });
  writeFileSync(goldenPath(home), JSON.stringify(golden));
  installWrapper(home, xctestrun);
  return golden;
}

/** A stand-in `xcrun simctl --set <set> …`: each call logged (in `xcrun-sets.log` after its set), a fresh udid for a
 * clone or create. With `gate`, a clone answers only once that file is there. `simctl list devices` prints
 * `<set>.devices.json` once it is there, else `devices.json` beside the log. */
function fakeXcrun(home: string, gate?: string): { xcrun: string; log: string } {
  const xcrun = join(home, "bin/xcrun");
  const log = join(home, "xcrun.log");
  const runtimes = join(home, "runtimes.json");
  writeFileSync(runtimes, RUNTIMES);
  mkdirSync(dirname(xcrun), { recursive: true });
  writeFileSync(
    xcrun,
    `#!/bin/sh
set=$3
shift 3
echo "$@" >> '${log}'
echo "$set $@" >> '${join(home, "xcrun-sets.log")}'
case "$1" in
  list) if [ "$2" = runtimes ]; then cat '${runtimes}'; elif [ -e "$set.devices.json" ]; then cat "$set.devices.json"; elif [ -e '${join(home, "devices.json")}' ]; then cat '${join(home, "devices.json")}'; else echo '{"devices":{"r":[{"udid":"LEFT-OVER","name":"fleetd-x","state":"Booted"}]}}'; fi ;;
  clone|create) ${gate ? `[ "$1" = clone ] && while [ ! -e '${gate}' ]; do sleep 0.02; done; ` : ""}tr a-z A-Z < /proc/sys/kernel/random/uuid ;;
esac
exit 0
`,
  );
  chmodSync(xcrun, 0o755);
  return { xcrun, log };
}

test("mac sim start lends a warm clone within the Mac's budget of 2, and mac sim end deletes it", async () => {
  const home = tempHome();
  cleanups.push(home.done);
  fakeAgentDevice(home.dir);
  const xctestrun = join(home.dir, "runner.xctestrun");
  writeFileSync(xctestrun, "");
  const golden = writeGolden(home.dir, xctestrun);
  const { xcrun, log } = fakeXcrun(home.dir);
  const started: string[] = [];
  const simulators = new Simulators(home.dir, { enabled: true, warm: 1 }, {
    simctl: new Simctl(setDir(home.dir), xcrun),
    runner: async (_home, lent) => void started.push(lent.udid),
  });
  // 2 at most by default, fewer on a small Mac; the machine's screens settings come before node.json's.
  const unused = new Simulators(home.dir, { enabled: true, warm: 1 }, { simctl: new Simctl(setDir(home.dir), xcrun) });
  expect(new MacSims(home.dir, unused, undefined, () => 16 * 2 ** 30).budget()).toBe(2);
  const big = new MacSims(home.dir, unused, undefined, () => 64 * 2 ** 30);
  expect(big.budget()).toBe(2);
  expect(new MacSims(home.dir, unused, undefined, () => 8 * 2 ** 30).budget()).toBe(1);
  big.cap = 4;
  expect(big.budget()).toBe(4);
  const set = new MacSims(home.dir, unused, 3, () => 64 * 2 ** 30);
  expect(set.budget()).toBe(3);
  set.cap = 1;
  expect(set.budget()).toBe(1);
  const sims = new MacSims(home.dir, simulators, 2, () => 64 * 2 ** 30);
  cleanups.push(() => sims.shutdown());
  expect(sims.budget()).toBe(2);

  await simulators.start();
  // The clone a stopped node left goes; the golden stays.
  expect(readFileSync(log, "utf8")).toContain("delete LEFT-OVER");
  expect(readFileSync(log, "utf8")).not.toContain(`delete ${golden.udid}`);
  await until(() => simulators.warm() === 1);

  const host = new Host(join(home.dir, "mac"), { open: () => null });
  host.sims = sims;
  const a = host.agent({ machineId: "devbox", projectId: "p1", threadId: "ta", taskId: "T1" });
  const [done] = await host.step(a, { step: "sim_start" });
  expect(done).toMatchObject({ step: "sim_start", device: "iPhone 18 on iOS 27.0" });
  const udid = (done as { udid: string }).udid;
  expect(started).toContain(udid);
  expect(JSON.parse(readFileSync(simConfig(home.dir, "T1"), "utf8"))).toEqual({ platform: "ios", udid });
  expect(readFileSync(join(sessionDir(home.dir, simKey("T1")), LENT), "utf8")).toBe(join(home.dir, "ios-clones", udid));
  // Its own again; another device type is refused while it holds this one.
  expect((await host.step(a, { step: "sim_start" }))[0]).toMatchObject({ udid });
  await expect(host.step(a, { step: "sim_start", device: "iPhone 18 Pro" })).rejects.toThrow("You hold a iPhone 18 on iOS 27.0 simulator already.");
  // Its jobs' agent-device and simctl are pointed at it.
  const env = jobEnv(a, "/c", [], { PATH: "/usr/bin" }, (path) => sims.env(a.name, path));
  expect(env.FLEETD_MAC_SIM).toBe(udid);
  expect(env.PATH!.startsWith(join(home.dir, "device/ios/bin:"))).toBe(true);
  // A login shell's path_helper puts the system's folders first; the job puts its own back in front.
  expect(env.FLEETD_MAC_PATH).toBe(env.PATH);

  await until(() => simulators.warm() === 1);
  const b = host.agent({ machineId: "devbox", projectId: "p1", threadId: "tb", taskId: "T2" });
  await host.step(b, { step: "sim_start" });
  // Two held are the Mac's two at once: no warm clone boots behind them.
  await Bun.sleep(200);
  expect(simulators.warm()).toBe(0);
  expect(readFileSync(log, "utf8").split("\n").filter((l) => /^boot /.test(l))).toHaveLength(2);
  // A third agent finds every simulator of the budget in use.
  const c = host.agent({ machineId: "devbox", projectId: "p2", threadId: "tc", taskId: "T3" });
  await expect(host.step(c, { step: "sim_start" })).rejects.toThrow("All 2 of the Mac's iOS simulators are in use by other agents.");

  expect((await host.step(a, { step: "sim_end" }))[0]).toEqual({ step: "sim_end", ended: true });
  expect((await host.step(a, { step: "sim_end" }))[0]).toEqual({ step: "sim_end", ended: false });
  await until(() => readFileSync(log, "utf8").includes(`delete ${udid}`));
  expect(existsSync(simConfig(home.dir, "T1"))).toBe(false);
  // The one that went makes room for the warm clone again.
  await until(() => simulators.warm() === 1);
  expect((await host.step(c, { step: "sim_start" }))[0]).toMatchObject({ step: "sim_start" });
  expect(sims.activity().map((s) => s.agent)).toEqual(["T2", "T3"]);

  // Another device type is made from nothing for the agent alone.
  sims.end("T3");
  const [own] = await host.step(c, { step: "sim_start", device: "iPhone 18 Pro" });
  expect(own).toMatchObject({ device: "iPhone 18 Pro on iOS 27.0" });
  expect(readFileSync(log, "utf8")).toContain("create fleetd-");

  // Nobody used T2's for the idle time: it goes.
  expect(sims.endIdle(0, Date.now() + 1)).toEqual(["T2", "T3"]);
  expect(sims.held.size).toBe(0);
});

test("the clones agents hold live in the default set, where xctrace finds them; there the node deletes only its own", async () => {
  // Tern's performance agent, Dec 2026: xctrace finds only simulators in CoreSimulator's default set, so it couldn't
  // profile the node's clones in its own. They move there, beside a person's simulators and another node's clones.
  const home = tempHome();
  cleanups.push(home.done);
  fakeAgentDevice(home.dir);
  const xctestrun = join(home.dir, "runner.xctestrun");
  writeFileSync(xctestrun, "");
  const golden = writeGolden(home.dir, xctestrun);
  const { xcrun } = fakeXcrun(home.dir);
  const clonesSet = join(home.dir, "default-set");
  const list = (set: string, ds: { udid: string; name: string; state: string }[]) => writeFileSync(`${set}.devices.json`, JSON.stringify({ devices: { r: ds } }));
  const person = [
    { udid: "PERSON-BOOTED", name: "iPhone 17", state: "Booted" },
    { udid: "PERSON-OFF", name: "fleetd-golden", state: "Shutdown" },
    { udid: "OTHER-NODE", name: cloneName("/another/node", "12345678"), state: "Booted" },
  ];
  list(setDir(home.dir), [{ udid: golden.udid, name: "fleetd-golden", state: "Shutdown" }]);
  list(clonesSet, [...person, { udid: "MINE-LEFT", name: cloneName(home.dir, "0badc0de"), state: "Booted" }]);
  const simulators = new Simulators(home.dir, { enabled: true, warm: 1 }, {
    simctl: new Simctl(setDir(home.dir), xcrun),
    clones: new Simctl(clonesSet, xcrun),
    runner: async () => {},
  });
  const sims = new MacSims(home.dir, simulators, 2, () => 64 * 2 ** 30);
  cleanups.push(() => sims.shutdown());
  const calls = () => readFileSync(join(home.dir, "xcrun-sets.log"), "utf8").trim().split("\n");
  const deleted = () => calls().filter((c) => / delete /.test(c));

  // The node's start deletes the clone a stopped node of its left there, and nothing else.
  await simulators.start();
  expect(deleted()).toEqual([`${clonesSet} delete MINE-LEFT`]);
  await until(() => simulators.warm() === 1);
  // The warm clone is the golden's, copied into the default set under the node's name, and boots there.
  const clone = calls().find((c) => c.startsWith(`${setDir(home.dir)} clone ${golden.udid} `))!.split(" ");
  expect(ownClone(home.dir, clone[3]!)).toBe(true);
  expect(ownClone("/another/node", clone[3]!)).toBe(false);
  expect(clone[4]).toBe(clonesSet);
  expect(calls().some((c) => c.startsWith(`${clonesSet} boot `))).toBe(true);

  // An agent's jobs get the default set, for simctl and xctrace alike.
  const host = new Host(join(home.dir, "mac"), { open: () => null });
  host.sims = sims;
  const a = host.agent({ machineId: "devbox", projectId: "p1", threadId: "ta", taskId: "T1" });
  const udid = ((await host.step(a, { step: "sim_start" }))[0] as { udid: string }).udid;
  const env = jobEnv(a, "/c", [], { PATH: "/usr/bin" }, (path) => sims.env(a.name, path));
  expect([env.FLEETD_MAC_SIM, env.FLEETD_MAC_SIM_SET]).toEqual([udid, clonesSet]);
  expect(JSON.parse(readFileSync(heldPath(home.dir), "utf8"))[0]).toMatchObject({ udid, set: "default" });

  // The sweep: a clone of the node's nobody holds goes at the second sweep; a person's booted simulator and another
  // node's clone never do.
  list(clonesSet, [...person, { udid, name: "x", state: "Booted" }, { udid: "MINE-STRAY", name: cloneName(home.dir, "11111111"), state: "Booted" }]);
  expect(await sims.enforce()).toEqual([]);
  expect(await sims.enforce()).toEqual(["MINE-STRAY"]);
  expect(await sims.enforce()).toEqual([]);
  expect(deleted()).toEqual([`${clonesSet} delete MINE-LEFT`, `${clonesSet} delete MINE-STRAY`]);
});

test("a clone a node before this one lent in its own set ends with the update, and its agent is told why", async () => {
  const home = tempHome();
  cleanups.push(home.done);
  fakeAgentDevice(home.dir);
  const xctestrun = join(home.dir, "runner.xctestrun");
  writeFileSync(xctestrun, "");
  const golden = writeGolden(home.dir, xctestrun);
  const { xcrun } = fakeXcrun(home.dir);
  const clonesSet = join(home.dir, "default-set");
  writeFileSync(
    `${setDir(home.dir)}.devices.json`,
    JSON.stringify({ devices: { r: [{ udid: golden.udid, name: "fleetd-golden", state: "Shutdown" }, { udid: "OLD-CLONE", name: "fleetd-1a2b3c4d", state: "Booted" }] } }),
  );
  writeFileSync(`${clonesSet}.devices.json`, JSON.stringify({ devices: { r: [] } }));
  mkdirSync(dirname(heldPath(home.dir)), { recursive: true });
  const kept = { agent: "T1", udid: "OLD-CLONE", home: join(home.dir, "ios-clones/OLD-CLONE"), runner: false, scale: 3, device: "iPhone 18 on iOS 27.0", project: "p1", sinceMs: 1, used: 1 };
  writeFileSync(heldPath(home.dir), JSON.stringify([kept]));
  const simulators = new Simulators(home.dir, { enabled: true, warm: 1 }, { simctl: new Simctl(setDir(home.dir), xcrun), clones: new Simctl(clonesSet, xcrun), runner: async () => {} });
  const sims = new MacSims(home.dir, simulators, 2, () => 64 * 2 ** 30);
  cleanups.push(() => sims.shutdown());
  await sims.adopt();
  expect(sims.held.has("T1")).toBe(false);
  expect(readFileSync(join(home.dir, "xcrun-sets.log"), "utf8")).toContain(`${setDir(home.dir)} delete OLD-CLONE`);
  expect(readFileSync(endedPath(home.dir, "T1"), "utf8")).toContain("fleetd moved agents' simulators into Xcode's default set, where Instruments finds them. Run `mac sim start` again");
});

test("simulators go to agents in the order they asked, and --no-wait says why there is none", async () => {
  const home = tempHome();
  cleanups.push(home.done);
  fakeAgentDevice(home.dir);
  const xctestrun = join(home.dir, "runner.xctestrun");
  writeFileSync(xctestrun, "");
  writeGolden(home.dir, xctestrun);
  const { xcrun } = fakeXcrun(home.dir);
  const simulators = new Simulators(home.dir, { enabled: true, warm: 1 }, { simctl: new Simctl(setDir(home.dir), xcrun), runner: async () => {} });
  const sims = new MacSims(home.dir, simulators, 2, () => 64 * 2 ** 30);
  cleanups.push(() => sims.shutdown());
  await simulators.start();
  const host = new Host(join(home.dir, "mac"), { open: () => null });
  host.sims = sims;
  const agent = (t: string) => host.agent({ machineId: "devbox", projectId: "p1", threadId: `t${t}`, taskId: t });
  const [a, b, c, d, e] = [agent("T1"), agent("T2"), agent("T3"), agent("T4"), agent("T5")];
  const start = async (who: typeof a, wait = true) => (await host.step(who, { step: "sim_start", wait }))[0];
  for (const who of [a, b]) {
    await until(() => simulators.warm() === 1);
    expect(await start(who)).toMatchObject({ step: "sim_start" });
  }
  // Both in use: the next agents wait in the order they asked.
  const full = "all 2 of the Mac's iOS simulators are in use by other agents";
  expect(await start(c)).toEqual({ step: "sim_queued", place: 1, secs: null, why: full });
  expect(await start(d)).toEqual({ step: "sim_queued", place: 2, secs: null, why: full });
  await expect(start(d, false)).rejects.toMatchObject({
    message: "All 2 of the Mac's iOS simulators are in use by other agents.",
    fix: "mac sim start without --no-wait waits its turn, or carry on without one",
  });
  // One ends: it is c's, however often d asks; e without waiting is told who is ahead.
  sims.end("T1");
  await until(() => simulators.warm() === 1);
  expect(await start(d)).toEqual({ step: "sim_queued", place: 2, secs: null, why: "the agents ahead of you get theirs first" });
  await expect(start(e, false)).rejects.toThrow("2 agents are waiting for the Mac's iOS simulators, and get theirs first.");
  expect(await start(c)).toMatchObject({ step: "sim_start" });
  expect(await start(d)).toEqual({ step: "sim_queued", place: 1, secs: null, why: full });
  // `mac sim end` leaves the line.
  expect((await host.step(d, { step: "sim_end" }))[0]).toEqual({ step: "sim_end", ended: false });
  expect(sims.queue.ask("T5", Date.now())).toBe(1);
});

test("first in line with the pool booting its clone, it waits for that one; a pool backing off says so", async () => {
  const home = tempHome();
  cleanups.push(home.done);
  let waiting: Waiting = { secs: 40 };
  const pool = { lendOrWait: () => ({ waiting }), readyIn: () => 40, refill: () => {} } as unknown as Simulators;
  const sims = new MacSims(home.dir, pool, 2);
  const agent = { name: "T1", project: "p" };
  expect(await sims.start(agent, undefined, true)).toEqual({ step: "sim_queued", place: 1, secs: 40, why: "yours is booting" });
  waiting = { secs: 40, failing: "simctl boot failed" };
  expect(await sims.start(agent, undefined, true)).toMatchObject({ place: 1, why: "the last boot failed (simctl boot failed); yours is booting again" });
  // Without waiting: why there is none, as before the line; the next one asking first is not behind T1.
  await expect(sims.start({ name: "T2", project: "p" })).rejects.toThrow("1 agents are waiting for the Mac's iOS simulators, and get theirs first.");
  waiting = { secs: 160, failing: "simctl boot failed", retryIn: 120 };
  await expect(sims.start(agent, undefined, true)).rejects.toThrow("keep failing to boot (simctl boot failed); it tries again in about 120 s");
  expect(sims.queue.ask("T2", Date.now())).toBe(1);
  sims.queue.leave("T2");
  waiting = { secs: 40 };
  await expect(sims.start(agent)).rejects.toMatchObject({
    message: "Starting a simulator for you; it is ready in about 40 s.",
    fix: "try mac sim start again in about 40 s",
  });
});

test("simulators wait for Developer Mode, and a Mac without them says so", async () => {
  const home = tempHome();
  cleanups.push(home.done);
  writeFileSync(
    join(home.dir, "mac-health.json"),
    JSON.stringify({ user: "agents", checks: [{ id: "developer", state: "fail", message: "Developer Mode is off.", command: "sudo DevToolsSecurity -enable" }] }),
  );
  expect(blocksSimulators(home.dir)).toMatchObject({ message: "Developer Mode is off.", command: "sudo DevToolsSecurity -enable" });
  const simulators = new Simulators(home.dir, {}, { simctl: new Simctl(setDir(home.dir), "/nonexistent/xcrun") });
  const sims = new MacSims(home.dir, simulators, 2);
  const blocked = await sims.start({ name: "T1", project: "p" }).catch((e: { message: string; fix?: string }) => e);
  expect(blocked).toMatchObject({ message: expect.stringContaining("Developer Mode is off."), fix: expect.stringContaining("`sudo DevToolsSecurity -enable`") });
  writeFileSync(join(home.dir, "mac-health.json"), JSON.stringify({ user: "agents", checks: [] }));
  await expect(sims.start({ name: "T1", project: "p" })).rejects.toThrow("has iOS simulators turned off");
  const host = new Host(join(home.dir, "mac"), { open: () => null });
  const a = host.agent({ machineId: "devbox", projectId: "p1", threadId: "ta" });
  for (const wait of [true, false]) await expect(host.step(a, { step: "sim_start", wait })).rejects.toThrow("its golden simulator isn't made");
  expect((await host.step(a, { step: "sim_end" }))[0]).toEqual({ step: "sim_end", ended: false });
});

test("the Mac's heartbeat carries its simulators' state for the doctor", async () => {
  const { testNode } = await import("./node_helpers.ts");
  const { host, startSims, stop } = await import("../src/node/mac_tool/index.ts");
  const hbOf = async (t: { node: import("../src/node/api.ts").Node }) => {
    const hb = { load: { cpus: 1 } as never, steps: [] as unknown[], busy: { threads: 0, screens: 0, uploads: 0, hosted: 0 } };
    await t.node.area("hb").fill(hb);
    return (hb.load as { ios?: { state: string; message: string } }).ios;
  };
  const ready = testNode("mac1", { agentsMac: true });
  cleanups.push(ready.done);
  fakeAgentDevice(ready.node.home);
  const xctestrun = join(ready.node.home, "runner.xctestrun");
  writeFileSync(xctestrun, "");
  writeGolden(ready.node.home, xctestrun);
  const { xcrun } = fakeXcrun(ready.node.home);
  const simctl = new Simctl(setDir(ready.node.home), xcrun);
  // The Mac screen's (or the browser broker's) live view, there before the simulators' screens.
  const earlier: unknown[] = [];
  ready.node.area("link").on("browser_watch", (f) => void earlier.push(f));
  const sims = startSims(ready.node, host(ready.node, new Host(join(ready.node.home, "work"), { open: () => null })), new Simulators(ready.node.home, { enabled: true, warm: 1 }, { simctl, runner: async () => {} }), 2);
  cleanups.push(() => stop(ready.node));
  expect(await hbOf(ready)).toMatchObject({ state: "ready", message: expect.stringContaining("iPhone 18") });
  // A screen that isn't a simulator's goes on to it.
  expect(sims.screens).toBeDefined();
  ready.link.deliver({ t: "browser_watch", sessionId: `B${"9".repeat(32)}`, on: true });
  expect(earlier).toHaveLength(1);

  // A golden that couldn't be made says so, with why.
  const failed = testNode("mac2", { agentsMac: true });
  cleanups.push(failed.done);
  const making = new Simulators(failed.node.home, { enabled: true, warm: 1 }, { simctl, prepare: async () => Promise.reject(new Error("no iOS runtime")) });
  startSims(failed.node, host(failed.node, new Host(join(failed.node.home, "work"), { open: () => null })), making, 2);
  cleanups.push(() => stop(failed.node));
  await until(() => !JSON.parse(readFileSync(join(failed.node.home, "device/ios/state.json"), "utf8")).preparing);
  expect((await hbOf(failed))?.state).toBe("unavailable");
});

test("a node that stops while a clone still starts its runner throws that clone away, its agent-device daemon first", async () => {
  const home = tempHome();
  cleanups.push(home.done);
  fakeAgentDevice(home.dir);
  const xctestrun = join(home.dir, "runner.xctestrun");
  writeFileSync(xctestrun, "");
  const golden = writeGolden(home.dir, xctestrun);
  const { xcrun, log } = fakeXcrun(home.dir);
  // The clone's daemon, as agent-device registers it while `prepare ios-runner` runs.
  const daemon = Bun.spawn(["sleep", "30"]);
  cleanups.push(() => daemon.kill());
  let udid = "";
  let cloneHome = "";
  let release = () => {};
  const pool = new Pool(new Simctl(setDir(home.dir), xcrun), new Simctl(join(home.dir, "default-set"), xcrun), home.dir, golden, 1, async (_home, lent) => {
    const state = join(lent.home, "state");
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "daemon.json"), JSON.stringify({ pid: daemon.pid, stateDir: state }));
    [udid, cloneHome] = [lent.udid, lent.home];
    await new Promise<void>((r) => (release = r));
  });
  pool.refill();
  await until(() => udid !== "");
  expect(pool.warm()).toBe(0);
  await pool.drain();
  await daemon.exited;
  expect(daemon.signalCode).toBe("SIGTERM");
  expect(readFileSync(log, "utf8")).toContain(`shutdown ${udid}`);
  expect(readFileSync(log, "utf8")).toContain(`delete ${udid}`);
  expect(existsSync(cloneHome)).toBe(false);
  release();
  await until(() => pool.warm() === 0);
});

test("a node that stops while simctl still clones for the pool deletes that clone unbooted, before the drain is done", async () => {
  // Nightly, Nov 2026: the drain missed the refill's clone still being made, which then booted and started its runner
  // beside the lent one on GitHub's 3-vCPU Mac VM, and simctl answered nothing for 87 s.
  const home = tempHome();
  cleanups.push(home.done);
  fakeAgentDevice(home.dir);
  const xctestrun = join(home.dir, "runner.xctestrun");
  writeFileSync(xctestrun, "");
  const golden = writeGolden(home.dir, xctestrun);
  const gate = join(home.dir, "cloned");
  const { xcrun, log } = fakeXcrun(home.dir, gate);
  const started: string[] = [];
  const pool = new Pool(new Simctl(setDir(home.dir), xcrun), new Simctl(join(home.dir, "default-set"), xcrun), home.dir, golden, 1, async (_home, lent) => void started.push(lent.udid));
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
  pool.refill();
  await until(() => calls().some((c) => c.startsWith("clone ")));
  const drained = pool.drain();
  writeFileSync(gate, "");
  await drained;
  const deleted = calls().find((c) => c.startsWith("delete "));
  expect(deleted).toBeDefined();
  expect(calls().filter((c) => c.startsWith("boot"))).toEqual([]);
  expect(started).toEqual([]);
  expect(pool.warm()).toBe(0);
  expect(pool.refills.booting).toBe(0);
});

test("a simulator lent with the hub's screen is a screen of the agent's: watched, taken over, handed back, and recorded", async () => {
  const home = tempHome();
  cleanups.push(home.done);
  fakeAgentDevice(home.dir);
  const xctestrun = join(home.dir, "runner.xctestrun");
  writeFileSync(xctestrun, "");
  writeGolden(home.dir, xctestrun);
  const { xcrun, log } = fakeXcrun(home.dir);
  const simulators = new Simulators(home.dir, { enabled: true, warm: 1 }, { simctl: new Simctl(setDir(home.dir), xcrun), runner: async () => {} });
  const sims = new MacSims(home.dir, simulators, 2, () => 64 * 2 ** 30);
  cleanups.push(() => sims.shutdown());
  // The hub, the simulator's tools and agent-device, stand-ins all.
  const calls: { thread: string; op: string; args: Record<string, unknown> }[] = [];
  const frames: Record<string, unknown>[] = [];
  const commands: string[][] = [];
  const told: Command[] = [];
  const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x05, 0x6a, 0x02, 0x80, 0x03, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xd9]);
  const screens = new SimScreens(
    home.dir,
    {
      hub: async (thread, _cwd, op, args) => {
        calls.push({ thread, op, args });
        return op === "browser_recording_part" ? { bytes: Number(args.offset) + Buffer.from(String(args.dataB64), "base64").length } : {};
      },
      send: (frame) => frames.push(frame),
    },
    {
      shoot: async () => JPEG,
      live: () => fakeLive(told, JPEG),
      run: async (_runner, args) => (commands.push(args), { ok: true, said: "", ms: 3 }),
    },
  );
  sims.screens = screens;
  await simulators.start();
  await until(() => simulators.warm() === 1);
  const host = new Host(join(home.dir, "mac"), { open: () => null });
  host.sims = sims;
  const a = host.agent({ machineId: "devbox", projectId: "p1", threadId: "ta", taskId: "T1" });
  const screen = { hostKey: `H${"1".repeat(32)}`, sessionId: `B${"2".repeat(32)}` };
  const [done] = await host.step(a, { step: "sim_start" }, undefined, screen);
  const udid = (done as { udid: string }).udid;
  // Reported live under the hub's key, in the agent's name: an iPhone screen, never the Mac's desktop.
  await until(() => calls.length === 1);
  expect(calls[0]).toMatchObject({
    thread: screen.hostKey,
    op: "browser_session",
    args: { sessionId: screen.sessionId, kind: "ios", purpose: "iPhone 18 · T1", state: "live", control: "agent" },
  });
  // Asked again, the agent keeps its simulator and its screen; a start the hub made no screen for has none.
  await host.step(a, { step: "sim_start" }, undefined, { hostKey: `H${"3".repeat(32)}`, sessionId: `B${"4".repeat(32)}` });
  expect(screens.count()).toBe(1);
  await until(() => simulators.warm() === 1);
  const b = host.agent({ machineId: "devbox", projectId: "p1", threadId: "tb", taskId: "T2" });
  await host.step(b, { step: "sim_start" });
  expect(screens.of("T2")).toBeUndefined();

  // Nobody watches: the stream runs for the video alone, H.264 at the video's rate, and nothing goes to the hub. A
  // person watches: frames go to the hub, JPEG beside the video's H.264.
  await until(() => told.includes("fps 30"));
  expect(told).toContain("h264");
  expect(frames).toEqual([]);
  screens.watch({ sessionId: screen.sessionId, on: true, kbps: undefined } as never);
  await until(() => frames.length > 0);
  expect(frames[0]).toMatchObject({ t: "browser_frame", sessionId: screen.sessionId, width: 640, height: 1386, control: "agent" });
  expect(told).toContain("both");
  // Another viewer gets the newest frame at once; one who leaves and comes back to a still screen sees it again.
  const seen = frames.length;
  screens.watch({ sessionId: screen.sessionId, on: true, kbps: 500 } as never);
  await until(() => frames.length > seen);
  screens.watch({ sessionId: screen.sessionId, on: false } as never);
  await Bun.sleep(150);
  const back = frames.length;
  screens.watch({ sessionId: screen.sessionId, on: true, kbps: undefined } as never);
  await until(() => frames.length > back);

  // Their input goes nowhere until they take over; then the agent's agent-device refuses.
  const tap = (action: "pressed" | "released") => ({ sessionId: screen.sessionId, input: { kind: "mouse", action, button: "left", x: 300, y: 600 } }) as never;
  screens.input(tap("pressed"));
  screens.input(tap("released"));
  await Bun.sleep(20);
  expect(commands).toEqual([]);
  const still = frames.length;
  screens.control({ sessionId: screen.sessionId, control: "human", by: "human:laptop" } as never);
  // The still screen says so in a frame at once: a window's peer takes the person's input only once a frame does.
  await until(() => frames.slice(still).some((f) => f.control === "human"));
  const control = controlPath(home.dir, simKey("T1"));
  expect(existsSync(control)).toBe(true);
  expect(sims.env("T1")!.find(([k]) => k === "FLEETD_DEVICE_CONTROL")?.[1]).toBe(control);
  screens.input(tap("pressed"));
  screens.input(tap("released"));
  await until(() => commands.length === 1);
  expect(commands[0]).toEqual(["press", "100", "200"]);
  expect(calls.at(-1)).toMatchObject({ op: "browser_session", args: { control: "human" } });
  // Handed back: the agent's next agent-device job gives it the simulator again.
  const held = frames.length;
  screens.control({ sessionId: screen.sessionId, control: "agent", by: "human:laptop" } as never);
  await until(() => frames.slice(held).some((f) => f.control === "handing_back"));
  expect(existsSync(control)).toBe(false);
  expect(screens.of("T1")!.control()).toBe("handing_back");
  sims.ran("T1", "agent-device snapshot", true, 40);
  expect(screens.of("T1")!.control()).toBe("agent");

  // mac sim end: the screen ends with the simulator, its video finished before the clone goes, and its recording sent.
  expect((await host.step(a, { step: "sim_end" }))[0]).toEqual({ step: "sim_end", ended: true });
  await until(() => calls.some((c) => c.op === "browser_session" && c.args.state === "recorded"));
  await until(() => readFileSync(log, "utf8").includes(`delete ${udid}`));
  expect(calls.filter((c) => c.op === "browser_session").map((c) => c.args.state)).toEqual(["live", "live", "live", "live", "uploading", "uploading", "recorded"]);
  const recordedCall = calls.find((c) => c.args.state === "recorded")!;
  expect(recordedCall.thread).toBe(screen.hostKey);
  expect((recordedCall.args.files as { file: string }[]).map((f) => f.file).sort()).toEqual(["actions", "video_mp4"]);
  const parts = calls.filter((c) => c.op === "browser_recording_part" && c.args.file === "actions");
  const actions = Buffer.from(parts.map((p) => String(p.args.dataB64)).join(""), "base64").toString().trim().split("\n").map((l) => JSON.parse(l).tool);
  expect(actions).toEqual(["sim_start", "device", "takeover", "agent-device", "handback", "agent-device", "sim_end"]);
  // The video is the stream's own H.264, from the screen's start: both its frames, in a file that plays.
  const video = Buffer.from(calls.filter((c) => c.op === "browser_recording_part" && c.args.file === "video_mp4").map((p) => String(p.args.dataB64)).join(""), "base64");
  expect(video.subarray(4, 8).toString()).toBe("ftyp");
  expect(video.includes(Buffer.from("avc3"))).toBe(true);
  expect(video.toString("latin1").split("moof").length - 1).toBe(2);
  expect(screens.count()).toBe(0);
});

test("a node restart ends no simulator an agent holds: the next node takes it over, its screen, video and takeover too", async () => {
  const home = tempHome();
  cleanups.push(home.done);
  fakeAgentDevice(home.dir);
  const xctestrun = join(home.dir, "runner.xctestrun");
  writeFileSync(xctestrun, "");
  const golden = writeGolden(home.dir, xctestrun);
  const { xcrun, log } = fakeXcrun(home.dir);
  const calls: { thread: string; op: string; args: Record<string, unknown> }[] = [];
  const hub = {
    hub: async (thread: string, _cwd: string, op: string, args: Record<string, unknown>) => {
      calls.push({ thread, op, args });
      return op === "browser_recording_part" ? { bytes: Number(args.offset) + Buffer.from(String(args.dataB64), "base64").length } : {};
    },
    send: () => {},
  };
  const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x05, 0x6a, 0x02, 0x80, 0x03, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xd9]);
  const tools: SimTools = {
    shoot: async () => JPEG,
    live: () => fakeLive([], JPEG),
    run: async () => ({ ok: true, said: "", ms: 1 }),
  };
  const node = () => {
    const simulators = new Simulators(home.dir, { enabled: true, warm: 1 }, { simctl: new Simctl(setDir(home.dir), xcrun), runner: async () => {} });
    const sims = new MacSims(home.dir, simulators, 2, () => 64 * 2 ** 30);
    sims.screens = new SimScreens(home.dir, hub, tools);
    sims.screens.changed = () => sims.save();
    const host = new Host(join(home.dir, "mac"), { open: () => null });
    host.sims = sims;
    return { simulators, sims, screens: sims.screens, host };
  };

  // The first node lends T1 a simulator with a screen, watched and taken over by a person, and T2 one without.
  const one = node();
  await one.sims.adopt();
  await until(() => one.simulators.warm() === 1);
  const a = one.host.agent({ machineId: "devbox", projectId: "p1", threadId: "ta", taskId: "T1" });
  const screen = { hostKey: `H${"1".repeat(32)}`, sessionId: `B${"2".repeat(32)}` };
  const udid = ((await one.host.step(a, { step: "sim_start" }, undefined, screen))[0] as { udid: string }).udid;
  one.screens.watch({ sessionId: screen.sessionId, on: true, kbps: undefined } as never);
  one.screens.control({ sessionId: screen.sessionId, control: "human", by: "human:laptop" } as never);
  await until(() => one.simulators.warm() === 1);
  const b = one.host.agent({ machineId: "devbox", projectId: "p1", threadId: "tb", taskId: "T2" });
  const lost = ((await one.host.step(b, { step: "sim_start" }))[0] as { udid: string }).udid;
  // The two held are the Mac's two at once: none boots warm behind them.
  expect(one.simulators.warm()).toBe(0);

  // It stops: the warm clone goes, the held ones run on, video and person's control included; nothing ends at the hub.
  await one.sims.stop();
  const stopped = readFileSync(log, "utf8");
  for (const held of [udid, lost]) {
    expect(stopped).not.toContain(`shutdown ${held}`);
    expect(stopped).not.toContain(`delete ${held}`);
  }
  // Its video so far is whole in its file: both frames, the last shown until the node stopped.
  const video = join(recordingsDir(home.dir), screen.sessionId, "video.mp4");
  expect(resumeAt(video)?.sequence).toBe(2);
  expect(existsSync(controlPath(home.dir, simKey("T1")))).toBe(true);
  expect(existsSync(simConfig(home.dir, "T1"))).toBe(true);
  expect(calls.filter((c) => c.op === "browser_session").map((c) => c.args.state)).toEqual(["live", "live"]);
  expect(JSON.parse(readFileSync(heldPath(home.dir), "utf8")).map((k: { agent: string }) => k.agent)).toEqual(["T1", "T2"]);

  // The next node finds T1's clone still booted and T2's gone (a Mac's reboot, say).
  writeFileSync(
    join(home.dir, "devices.json"),
    JSON.stringify({ devices: { r: [{ udid: golden.udid, name: "fleetd-golden", state: "Shutdown" }, { udid, name: "fleetd-a", state: "Booted" }] } }),
  );
  const two = node();
  cleanups.push(() => two.sims.shutdown());
  await two.sims.adopt();
  // T1's is its own again: the same simulator, its jobs pointed at it, its screen live under the same ids with the person in control.
  expect(two.sims.held.get("T1")?.lent.udid).toBe(udid);
  expect(two.sims.env("T1", "/usr/bin")!.find(([k]) => k === "FLEETD_MAC_SIM")?.[1]).toBe(udid);
  expect(two.screens.of("T1")?.id).toBe(screen.sessionId);
  expect(two.screens.of("T1")?.control()).toBe("human");
  expect(calls.at(-2)).toMatchObject({ thread: screen.hostKey, op: "browser_session", args: { sessionId: screen.sessionId, state: "live", control: "human" } });
  expect(readFileSync(log, "utf8").slice(stopped.length)).not.toContain(`delete ${udid}`);
  // The sweep for recordings a stopped node left leaves T1's be.
  await two.screens.housekeep();
  expect(calls.some((c) => c.op === "browser_recording_part")).toBe(false);
  expect(existsSync(join(recordingsDir(home.dir), screen.sessionId))).toBe(true);

  // T2's went: its clone is deleted, and its agent-device says why rather than that there is none.
  await until(() => readFileSync(log, "utf8").includes(`delete ${lost}`));
  expect(two.sims.held.has("T2")).toBe(false);
  const env = jobEnv(b, "/c", [], { PATH: "/usr/bin:/bin" }, (path) => two.sims.env("T2", path));
  expect(env.FLEETD_MAC_SIM).toBeUndefined();
  const ran = Bun.spawnSync(["agent-device", "snapshot"], { env, stdout: "pipe", stderr: "pipe" });
  expect(ran.exitCode).toBe(69);
  expect(ran.stderr.toString()).toMatch(/^Your iOS simulator ended when the agents' Mac's fleetd node restarted \(\d\d:\d\d:\d\d UTC\): it wasn't running any more\. Run `mac sim start` again, then retry\.\n$/);
  // Its next mac sim start gives it one again, and its agent-device its own.
  await until(() => two.simulators.warm() === 1);
  const b2 = two.host.agent({ machineId: "devbox", projectId: "p1", threadId: "tb", taskId: "T2" });
  await two.host.step(b2, { step: "sim_start" });
  expect(existsSync(endedPath(home.dir, "T2"))).toBe(false);
  expect(two.sims.env("T2", "/usr/bin")!.find(([k]) => k === "FLEETD_MAC_SIM")).toBeDefined();

  // T1's mac sim end on the next node finishes the video the first started, in the same file, and the recording goes
  // on one log.
  const a2 = two.host.agent({ machineId: "devbox", projectId: "p1", threadId: "ta", taskId: "T1" });
  await two.host.step(a2, { step: "sim_end" });
  await until(() => calls.some((c) => c.op === "browser_session" && c.args.state === "recorded"));
  const sent = Buffer.from(calls.filter((c) => c.op === "browser_recording_part" && c.args.file === "video_mp4").map((p) => String(p.args.dataB64)).join(""), "base64");
  expect(sent.toString("latin1").split("moof").length - 1).toBe(4);
  expect(sent.toString("latin1").split("moov").length - 1).toBe(1);
  const parts = calls.filter((c) => c.op === "browser_recording_part" && c.args.file === "actions");
  const actions = Buffer.from(parts.map((p) => String(p.args.dataB64)).join(""), "base64").toString().trim().split("\n").map((l) => JSON.parse(l));
  expect(actions.map((x) => x.tool)).toEqual(["sim_start", "device", "takeover", "sim_resumed", "device", "sim_end"]);
  expect(actions.map((x) => x.seq)).toEqual([1, 2, 3, 4, 5, 6]);
  const recorded = calls.find((c) => c.args.state === "recorded")!;
  expect((recorded.args.files as { file: string }[]).map((f) => f.file).sort()).toEqual(["actions", "video_mp4"]);
});

test("a recordVideo a node of the version before left is stopped only while its pid is still that recordVideo", () => {
  const video = "/mac/recordings/B1/video.mp4";
  const lines: Record<number, string> = { 4242: `xcrun simctl io X recordVideo --codec=h264 --force ${video}`, 4343: "/usr/bin/vim notes" };
  // Another process given the pid since, or a recordVideo of another file, is left alone: nothing is sent to it.
  expect(stopLegacyVideo(4343, video, (pid) => lines[pid])).toBe(false);
  expect(stopLegacyVideo(4242, "/mac/recordings/B2/video.mp4", (pid) => lines[pid])).toBe(false);
  expect(stopLegacyVideo(4545, video, (pid) => lines[pid])).toBe(false);
});

test("a simulator taken over after a node that died starts its idle time again, and one that can't be says the real why", async () => {
  const home = tempHome();
  cleanups.push(home.done);
  fakeAgentDevice(home.dir);
  const xctestrun = join(home.dir, "runner.xctestrun");
  writeFileSync(xctestrun, "");
  const { xcrun } = fakeXcrun(home.dir);
  const udid = "AD0B7ED0-0000-0000-0000-000000000000";
  writeFileSync(join(home.dir, "devices.json"), JSON.stringify({ devices: { r: [{ udid, name: "fleetd-a", state: "Booted" }] } }));
  // What a node that died left: T1 holds a simulator it was lent two hours ago, and used since, untold.
  const lentAt = Date.now() - 2 * 3600_000;
  const held = () => {
    mkdirSync(dirname(heldPath(home.dir)), { recursive: true });
    writeFileSync(
      heldPath(home.dir),
      JSON.stringify([{ agent: "T1", udid, home: join(home.dir, "ios-clones", udid), runner: true, scale: 3, device: "iPhone 18 on iOS 27.0", project: "p1", sinceMs: lentAt, used: lentAt, set: "default" }]),
    );
  };
  const node = (config: { enabled: boolean }, prepare?: () => Promise<Golden>) =>
    new MacSims(
      home.dir,
      new Simulators(home.dir, config, { simctl: new Simctl(setDir(home.dir), xcrun), runner: async () => {}, ...(prepare ? { prepare } : {}) }),
      2,
    );

  // With its golden, the next node keeps it: the first sweep finds it used just now, not two hours ago.
  writeGolden(home.dir, xctestrun);
  held();
  const one = node({ enabled: true });
  await one.adopt();
  expect(one.endIdle(SIM_IDLE)).toEqual([]);
  expect(one.held.get("T1")?.lent.udid).toBe(udid);
  expect(one.held.get("T1")?.sinceMs).toBe(lentAt);
  await one.stop();

  // A node that finds no golden makes it again, and that deletes every clone: the agent hears so.
  rmSync(goldenPath(home.dir));
  const two = node({ enabled: true }, () => new Promise(() => {}));
  await two.adopt();
  expect(two.held.has("T1")).toBe(false);
  expect(readFileSync(endedPath(home.dir, "T1"), "utf8")).toContain(": the Mac is making its golden simulator again. Run `mac sim start` again");

  // One whose simulators are off says that instead.
  held();
  const three = node({ enabled: false });
  await three.adopt();
  expect(three.held.has("T1")).toBe(false);
  expect(readFileSync(endedPath(home.dir, "T1"), "utf8")).toContain(": this Mac isn't set up for iOS simulators any more. Run `mac sim start` again");
});

test("a simulator made from nothing (--device, a person's model) counts in the Mac's at once: the warm clone gives way", async () => {
  const home = tempHome();
  cleanups.push(home.done);
  fakeAgentDevice(home.dir);
  const xctestrun = join(home.dir, "runner.xctestrun");
  writeFileSync(xctestrun, "");
  writeGolden(home.dir, xctestrun);
  const { xcrun, log } = fakeXcrun(home.dir);
  const simulators = new Simulators(home.dir, { enabled: true, warm: 1 }, { simctl: new Simctl(setDir(home.dir), xcrun), runner: async () => {} });
  const sims = new MacSims(home.dir, simulators, 2, () => 64 * 2 ** 30);
  cleanups.push(() => sims.shutdown());
  await simulators.start();
  await until(() => simulators.warm() === 1);
  const host = new Host(join(home.dir, "mac"), { open: () => null });
  host.sims = sims;
  await host.step(host.agent({ machineId: "devbox", projectId: "p1", threadId: "ta", taskId: "T1" }), { step: "sim_start" });
  // One held and one warm: the Mac's two.
  await until(() => simulators.warm() === 1);
  const booted = () => readFileSync(log, "utf8").split("\n").filter((l) => /^boot /.test(l)).map((l) => l.split(" ")[1]!);
  const warm = booted()[1]!;
  const b = host.agent({ machineId: "devbox", projectId: "p1", threadId: "tb", taskId: "T2" });
  const [own] = await host.step(b, { step: "sim_start", device: "iPhone 18 Pro" });
  expect(own).toMatchObject({ device: "iPhone 18 Pro on iOS 27.0" });
  const said = readFileSync(log, "utf8");
  // The warm clone went before the new one was made: never three at once.
  expect(said.indexOf(`delete ${warm}`)).toBeGreaterThan(-1);
  expect(said.indexOf(`delete ${warm}`)).toBeLessThan(said.lastIndexOf("create fleetd-"));
  expect(simulators.warm()).toBe(0);
  await Bun.sleep(200);
  expect(simulators.warm()).toBe(0);
});

test("a Mac that runs agents: its golden waits for the first start, which keeps its place while it is made", async () => {
  const home = tempHome();
  cleanups.push(home.done);
  fakeAgentDevice(home.dir);
  const xctestrun = join(home.dir, "runner.xctestrun");
  writeFileSync(xctestrun, "");
  const { xcrun } = fakeXcrun(home.dir);
  let made: (() => void) | undefined;
  let asked = 0;
  const simulators = new Simulators(home.dir, { enabled: true, warm: 1 }, {
    simctl: new Simctl(setDir(home.dir), xcrun),
    runner: async () => {},
    lazy: true,
    prepare: (h) => {
      asked++;
      return new Promise((resolve) => (made = () => resolve(writeGolden(h, xctestrun))));
    },
  });
  const sims = new MacSims(home.dir, simulators, 2, () => 64 * 2 ** 30);
  cleanups.push(() => sims.shutdown());
  await simulators.start();
  // Nothing made at the node's start, and ready for a person's iPhone all the same.
  expect(asked).toBe(0);
  expect([simulators.usable(), simulators.startable(), simulators.offered()]).toEqual([false, true, true]);
  expect(simulators.health()?.message).toBeUndefined();
  const host = new Host(join(home.dir, "mac"), { open: () => null });
  host.sims = sims;
  const a = host.agent({ machineId: "laptop", projectId: "p1", threadId: "ta", taskId: "T1" });
  // The first start makes it, and waits in line while it is made; one that doesn't wait hears why.
  expect((await host.step(a, { step: "sim_start", wait: true }))[0]).toEqual({
    step: "sim_queued",
    place: 1,
    secs: null,
    why: "this Mac is making its golden simulator, once: a few minutes",
  });
  expect(asked).toBe(1);
  made!();
  await until(() => simulators.warm() === 1);
  expect((await host.step(a, { step: "sim_start", wait: true }))[0]).toMatchObject({ step: "sim_start", device: "iPhone 18 on iOS 27.0" });
});

test("a Mac that runs agents without Xcode offers no simulators, and a start says Xcode is missing", async () => {
  const home = tempHome();
  cleanups.push(home.done);
  const noXcode = { err: "no Xcode: install it", fix: "xcodes install --latest --select" };
  const simulators = new Simulators(home.dir, { enabled: true, warm: 1 }, { lazy: true, xcode: () => noXcode });
  const sims = new MacSims(home.dir, simulators, 2, () => 64 * 2 ** 30);
  cleanups.push(() => sims.shutdown());
  await simulators.start();
  expect([simulators.offered(), simulators.startable()]).toEqual([false, false]);
  expect(healthFrom({ enabled: true }, undefined, { preparing: false }, () => noXcode, () => true, true)).toBeUndefined();
  const host = new Host(join(home.dir, "mac"), { open: () => null });
  host.sims = sims;
  const a = host.agent({ machineId: "laptop", projectId: "p1", threadId: "ta", taskId: "T1" });
  await expect(host.step(a, { step: "sim_start", wait: true })).rejects.toThrow("This Mac can't run iOS simulators: no Xcode: install it.");
  await expect(host.step(a, { step: "sim_start" })).rejects.toMatchObject({ fix: "do without a simulator and say so in your result; a person runs xcodes install --latest --select on the Mac" });
});

test("a golden that failed: a waiting start hears why, and the Mac doesn't make it again and again", async () => {
  const home = tempHome();
  cleanups.push(home.done);
  const { xcrun } = fakeXcrun(home.dir);
  let made = 0;
  const simulators = new Simulators(home.dir, { enabled: true, warm: 1 }, {
    simctl: new Simctl(setDir(home.dir), xcrun),
    runner: async () => {},
    lazy: true,
    prepare: async () => {
      made++;
      throw new Error("xcodebuild failed building agent-device's runner");
    },
  });
  const sims = new MacSims(home.dir, simulators, 2, () => 64 * 2 ** 30);
  cleanups.push(() => sims.shutdown());
  await simulators.start();
  const host = new Host(join(home.dir, "mac"), { open: () => null });
  host.sims = sims;
  const a = host.agent({ machineId: "laptop", projectId: "p1", threadId: "ta", taskId: "T1" });
  // The first start makes it and waits; the make fails.
  expect((await host.step(a, { step: "sim_start", wait: true }))[0]).toMatchObject({ step: "sim_queued" });
  await until(() => !simulators.preparing());
  // The next asks, as `mac sim start` sends while it waits, hear why: none makes it again.
  for (let i = 0; i < 3; i++) {
    await expect(host.step(a, { step: "sim_start", wait: true })).rejects.toThrow(
      "This Mac's golden iOS simulator wasn't made: xcodebuild failed building agent-device's runner.",
    );
  }
  expect(made).toBe(1);
});

/** A stand-in `xcrun simctl --set <set> …` that keeps each simulator's state (a file per udid under `sims/`), so a test
 * reads what is booted at once: `peak` holds the most booted after any boot. With `gate`, a create (a `--device`
 * simulator made from nothing) answers only once that file is there. */
function statefulXcrun(home: string, gate?: string): { xcrun: string; booted: () => string[]; peak: () => number; add: (udid: string) => void } {
  const xcrun = join(home, "bin/xcrun");
  const sims = join(home, "sims");
  const peak = join(home, "peak");
  const runtimes = join(home, "runtimes.json");
  writeFileSync(runtimes, RUNTIMES);
  mkdirSync(sims, { recursive: true });
  mkdirSync(dirname(xcrun), { recursive: true });
  writeFileSync(
    xcrun,
    `#!/bin/sh
shift 3
S='${sims}'
case "$1" in
  list) if [ "$2" = runtimes ]; then cat '${runtimes}'; else
      printf '{"devices":{"r":['; sep=''
      for f in "$S"/*; do [ -e "$f" ] || continue; printf '%s{"udid":"%s","name":"fleetd-x","state":"%s"}' "$sep" "$(basename "$f")" "$(cat "$f")"; sep=','; done
      printf ']}}\\n'; fi ;;
  clone|create) ${gate ? `[ "$1" = create ] && while [ ! -e '${gate}' ]; do sleep 0.02; done; ` : ""}u=$(tr a-z A-Z < /proc/sys/kernel/random/uuid); echo Shutdown > "$S/$u"; echo "$u" ;;
  boot) [ -e "$S/$2" ] || exit 1; echo Booted > "$S/$2"; n=$(grep -l Booted "$S"/* | wc -l); p=$(cat '${peak}' 2>/dev/null || echo 0); [ "$n" -gt "$p" ] && echo "$n" > '${peak}' ;;
  shutdown) [ -e "$S/$2" ] && echo Shutdown > "$S/$2" ;;
  delete) rm -f "$S/$2" ;;
esac
exit 0
`,
  );
  chmodSync(xcrun, 0o755);
  return {
    xcrun,
    booted: () => (existsSync(sims) ? readdirSync(sims).filter((u) => readFileSync(join(sims, u), "utf8").trim() === "Booted") : []),
    peak: () => (existsSync(peak) ? Number(readFileSync(peak, "utf8")) : 0),
    // A simulator booted in the set that none of fleetd's knows (an ended task's clone whose delete failed).
    add: (udid) => writeFileSync(join(sims, udid), "Booted\n"),
  };
}

test("a simulator made from nothing counts from its turn: nobody else gets past the budget while it boots", async () => {
  // The agents' Mac, Dec 2026: a --device start boots for a minute or two before it is held, and other agents' starts
  // meanwhile found room for theirs, so 3 to 5 booted at once against a budget of 2.
  const home = tempHome();
  cleanups.push(home.done);
  fakeAgentDevice(home.dir);
  const xctestrun = join(home.dir, "runner.xctestrun");
  writeFileSync(xctestrun, "");
  writeGolden(home.dir, xctestrun);
  const gate = join(home.dir, "created");
  const { xcrun, booted, peak } = statefulXcrun(home.dir, gate);
  const simulators = new Simulators(home.dir, { enabled: true, warm: 1 }, { simctl: new Simctl(setDir(home.dir), xcrun), runner: async () => {} });
  const sims = new MacSims(home.dir, simulators, 2, () => 64 * 2 ** 30);
  cleanups.push(() => sims.shutdown());
  await simulators.start();
  await until(() => simulators.warm() === 1);
  const host = new Host(join(home.dir, "mac"), { open: () => null });
  host.sims = sims;
  const agent = (t: string) => host.agent({ machineId: "devbox", projectId: "p1", threadId: `t${t}`, taskId: t });
  await host.step(agent("T1"), { step: "sim_start" });
  await until(() => simulators.warm() === 1);

  // T2's iPhone 18 Pro is being made: the warm clone gave way to it, and it is one of the two.
  const own = host.step(agent("T2"), { step: "sim_start", device: "iPhone 18 Pro" });
  await until(() => simulators.warm() === 0 && booted().length === 1);
  await expect(host.step(agent("T3"), { step: "sim_start" })).rejects.toThrow("All 2 of the Mac's iOS simulators are in use by other agents.");
  expect((await host.step(agent("T4"), { step: "sim_start", wait: true }))[0]).toMatchObject({ step: "sim_queued", place: 1, why: "all 2 of the Mac's iOS simulators are in use by other agents" });
  // T2 asks again while its own boots (its mac gave up waiting for the answer): no second one.
  expect(await sims.start({ name: "T2", project: "p1" }, "iPhone 18 Pro", true)).toMatchObject({ step: "sim_queued", why: "yours is booting" });
  await Bun.sleep(200);
  writeFileSync(gate, "");
  expect((await own)[0]).toMatchObject({ device: "iPhone 18 Pro on iOS 27.0" });
  await Bun.sleep(200);
  expect(sims.held.size).toBe(2);
  expect(booted()).toHaveLength(2);
  expect(peak()).toBe(2);
});

test("a warm clone still booting gives way to a simulator made from nothing, and never waits warm over the budget", async () => {
  const home = tempHome();
  cleanups.push(home.done);
  fakeAgentDevice(home.dir);
  const xctestrun = join(home.dir, "runner.xctestrun");
  writeFileSync(xctestrun, "");
  writeGolden(home.dir, xctestrun);
  const { xcrun, booted, peak } = statefulXcrun(home.dir);
  // The second clone's runner starts slowly: it is booted, not yet warm, when T2 asks.
  let runners = 0;
  let release = () => {};
  const simulators = new Simulators(home.dir, { enabled: true, warm: 1 }, {
    simctl: new Simctl(setDir(home.dir), xcrun),
    runner: async () => {
      if (++runners === 2) await new Promise<void>((r) => (release = r));
    },
  });
  const sims = new MacSims(home.dir, simulators, 2, () => 64 * 2 ** 30);
  cleanups.push(() => sims.shutdown());
  await simulators.start();
  await until(() => simulators.warm() === 1);
  const host = new Host(join(home.dir, "mac"), { open: () => null });
  host.sims = sims;
  const agent = (t: string) => host.agent({ machineId: "devbox", projectId: "p1", threadId: `t${t}`, taskId: t });
  await host.step(agent("T1"), { step: "sim_start" });
  await until(() => runners === 2 && booted().length === 2);
  const [own] = await host.step(agent("T2"), { step: "sim_start", device: "iPhone 18 Pro" });
  expect(own).toMatchObject({ device: "iPhone 18 Pro on iOS 27.0" });
  release();
  await Bun.sleep(300);
  expect(simulators.warm()).toBe(0);
  expect(booted()).toHaveLength(2);
  expect(peak()).toBe(2);
  // The clone shed was no failed boot: the pool doesn't back off.
  expect(simulators.readyIn(1)).toBeLessThan(60);
});

test("with the budget reached, a spare clone or a simulator an ended task left can't stay booted; one held is never touched", async () => {
  const home = tempHome();
  cleanups.push(home.done);
  fakeAgentDevice(home.dir);
  const xctestrun = join(home.dir, "runner.xctestrun");
  writeFileSync(xctestrun, "");
  writeGolden(home.dir, xctestrun);
  const { xcrun, booted, add } = statefulXcrun(home.dir);
  const simulators = new Simulators(home.dir, { enabled: true, warm: 1 }, { simctl: new Simctl(setDir(home.dir), xcrun), runner: async () => {} });
  const sims = new MacSims(home.dir, simulators, 3, () => 64 * 2 ** 30);
  cleanups.push(() => sims.shutdown());
  await simulators.start();
  const host = new Host(join(home.dir, "mac"), { open: () => null });
  host.sims = sims;
  const held: string[] = [];
  for (const t of ["T1", "T2"]) {
    await until(() => simulators.warm() === 1);
    const [done] = await host.step(host.agent({ machineId: "devbox", projectId: "p1", threadId: `t${t}`, taskId: t }), { step: "sim_start" });
    held.push((done as { udid: string }).udid);
  }
  // Two held and the spare clone: the Mac's three, until an admin lowers its cap to 2.
  await until(() => simulators.warm() === 1);
  expect(booted()).toHaveLength(3);
  sims.cap = 2;
  expect(await sims.enforce()).toEqual([]);
  await until(() => booted().length === 2);
  expect(booted().sort()).toEqual([...held].sort());
  expect(simulators.warm()).toBe(0);

  // A clone an ended task's node left booted: shut down and deleted at the second sweep that finds it.
  add("ENDED-TASK-CLONE");
  expect(await sims.enforce()).toEqual([]);
  expect(booted()).toContain("ENDED-TASK-CLONE");
  expect(await sims.enforce()).toEqual(["ENDED-TASK-CLONE"]);
  expect(booted().sort()).toEqual([...held].sort());
  expect(existsSync(join(home.dir, "sims", "ENDED-TASK-CLONE"))).toBe(false);
  await Bun.sleep(200);
  expect(simulators.warm()).toBe(0);
  expect(sims.held.size).toBe(2);

  // One ends: the sweep lets the warm clone back beside the other.
  sims.end("T1");
  await until(() => simulators.warm() === 1);
  await sims.enforce();
  expect(booted()).toHaveLength(2);
});
