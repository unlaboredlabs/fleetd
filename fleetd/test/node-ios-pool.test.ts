// The agents' Mac's warm pool of iOS simulators: which kinds it keeps booted (by what agents start), the templates it
// clones them from, the wipe between agents, the Mac's budget and its memory. Against a stand-in `xcrun` that keeps
// each simulator as a file: nothing here starts a real simulator, and none of it needs a Mac.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { agentsMac } from "../src/node/agents_mac/index.ts";
import { developer, xcodeReady } from "../src/node/agents_mac/checks.ts";
import { binDir as androidBin, entry, VERSION } from "../src/node/device/agent_device.ts";
import { type Kind } from "../src/node/device/ios/demand.ts";
import { Simulators } from "../src/node/device/ios/index.ts";
import { cloneHome, findGolden, type Golden, goldenPath, templatesPath } from "../src/node/device/ios/pool.ts";
import { DeviceTemps, Simctl } from "../src/node/device/ios/simctl.ts";
import { MacSims } from "../src/node/device/ios/sims.ts";
import { findWrapper, installWrapper, runnerDir, setDir } from "../src/node/device/ios/wrapper.ts";
import { reserveMacBoot, reserveMacDisk } from "../src/node/mac_tool/disk.ts";
import { FLOOR, Host, LOW_FREE } from "../src/node/mac_tool/host.ts";
import { host, startSims, stop } from "../src/node/mac_tool/index.ts";
import { tempHome } from "./helpers.ts";
import { testNode } from "./node_helpers.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

/** Waits for `what`; the bound only keeps a broken pool from hanging the run. */
const until = async (what: () => boolean, why = "the pool") => {
  const deadline = Date.now() + 30_000;
  while (!what()) {
    if (Date.now() > deadline) throw new Error(`${why} never got there`);
    await Bun.sleep(10);
  }
};

const IPHONE: Kind = {
  deviceType: "com.apple.CoreSimulator.SimDeviceType.iPhone-17",
  runtime: "com.apple.CoreSimulator.SimRuntime.iOS-27-2",
  deviceTypeName: "iPhone 17",
  runtimeName: "iOS 27.2",
  scale: 3,
};
const DUO: Kind = {
  deviceType: "com.apple.CoreSimulator.SimDeviceType.iPhone-Duo",
  runtime: "com.apple.CoreSimulator.SimRuntime.iOS-27-2-iPhone19-4",
  deviceTypeName: "iPhone Duo",
  runtimeName: "iOS 27.2",
  scale: 3,
};
const IPAD: Kind = {
  deviceType: "com.apple.CoreSimulator.SimDeviceType.iPad-Pro-11-inch-M5",
  runtime: "com.apple.CoreSimulator.SimRuntime.iOS-27-2",
  deviceTypeName: "iPad Pro 11-inch (M5)",
  runtimeName: "iOS 27.2",
  scale: 2,
};

// The agents' Mac's runtimes, Dec 2026: the iPhone Duo is on a runtime of its own.
const RUNTIMES = JSON.stringify({
  runtimes: [
    {
      identifier: IPHONE.runtime,
      name: "iOS 27.2",
      version: "27.2",
      isAvailable: true,
      platform: "iOS",
      supportedDeviceTypes: [
        { identifier: IPHONE.deviceType, name: IPHONE.deviceTypeName, productFamily: "iPhone" },
        { identifier: IPAD.deviceType, name: IPAD.deviceTypeName, productFamily: "iPad" },
      ],
    },
    {
      identifier: DUO.runtime,
      name: "iOS 27.2",
      version: "27.2",
      isAvailable: true,
      platform: "iOS",
      supportedDeviceTypes: [{ identifier: DUO.deviceType, name: DUO.deviceTypeName, productFamily: "iPhone" }],
    },
  ],
});

/** agent-device's pinned install, its entry a stand-in. */
function fakeAgentDevice(home: string): void {
  mkdirSync(dirname(entry(home)), { recursive: true });
  writeFileSync(entry(home), "");
  mkdirSync(androidBin(home), { recursive: true });
  writeFileSync(join(androidBin(home), "agent-device"), "#!/bin/sh\n");
  writeFileSync(join(dirname(androidBin(home)), "VERSION"), VERSION);
}

const GOLDEN = "60LDE000-0000-0000-0000-000000000000";

function writeGolden(home: string): Golden {
  const xctestrun = join(home, "runner.xctestrun");
  writeFileSync(xctestrun, "");
  const golden: Golden = {
    udid: GOLDEN,
    runtime: IPHONE.runtime,
    runtimeName: IPHONE.runtimeName,
    deviceType: IPHONE.deviceType,
    deviceTypeName: IPHONE.deviceTypeName,
    scale: 3,
    agentDevice: VERSION,
    xctestrun,
  };
  mkdirSync(dirname(goldenPath(home)), { recursive: true });
  writeFileSync(goldenPath(home), JSON.stringify(golden));
  installWrapper(home, xctestrun);
  return golden;
}

/**
 * A stand-in `xcrun simctl --set <set> …`: each simulator a file `<sims>/<set name>/<udid>` holding its state and its
 * device type, every call logged as `<set name> <args>`. The golden is there, shut down, in the node's set.
 */
function standIn(home: string, nodeSet: string, defaultSet: string) {
  const xcrun = join(home, "bin/xcrun");
  const sims = join(home, "sims");
  const log = join(home, "xcrun.log");
  writeFileSync(join(home, "runtimes.json"), RUNTIMES);
  for (const set of [nodeSet, defaultSet]) mkdirSync(join(sims, set.replaceAll("/", "_")), { recursive: true });
  writeFileSync(join(sims, nodeSet.replaceAll("/", "_"), GOLDEN), `Shutdown ${IPHONE.deviceType}\n`);
  mkdirSync(dirname(xcrun), { recursive: true });
  writeFileSync(
    xcrun,
    `#!/bin/sh
set=$(echo "$3" | tr / _)
shift 3
S='${sims}'
echo "$set $@" >> '${log}'
find_dev() { for d in "$S"/*; do [ -e "$d/$1" ] && echo "$d/$1" && return; done; }
case "$1" in
  list) if [ "$2" = runtimes ]; then cat '${join(home, "runtimes.json")}'; else
      printf '{"devices":{"r":['; sep=''
      for f in "$S/$set"/*; do [ -e "$f" ] || continue; set -- $(cat "$f"); printf '%s{"udid":"%s","name":"%s","state":"%s"}' "$sep" "$(basename "$f")" "$3" "$1"; sep=','; done
      printf ']}}\\n'; fi ;;
  create) u=$(tr a-z A-Z < /proc/sys/kernel/random/uuid); echo "Shutdown $3 $2" > "$S/$set/$u"; echo "$u" ;;
  clone) src=$(find_dev "$2"); [ -n "$src" ] || exit 1; to=$set; [ -n "$4" ] && to=$(echo "$4" | tr / _); n=$3
      u=$(tr a-z A-Z < /proc/sys/kernel/random/uuid); set -- $(cat "$src"); echo "Shutdown $2 $n" > "$S/$to/$u"; echo "$u" ;;
  boot) f=$(find_dev "$2"); [ -n "$f" ] || exit 1; set -- $(cat "$f"); echo "Booted $2 $3" > "$f" ;;
  shutdown) f=$(find_dev "$2"); [ -n "$f" ] && { set -- $(cat "$f"); echo "Shutdown $2 $3" > "$f"; } ;;
  delete) f=$(find_dev "$2"); [ -n "$f" ] && rm -f "$f" ;;
esac
exit 0
`,
  );
  chmodSync(xcrun, 0o755);
  const all = () =>
    readdirSync(sims).flatMap((set) =>
      readdirSync(join(sims, set)).flatMap((udid) => {
        let line: string;
        try {
          line = readFileSync(join(sims, set, udid), "utf8");
        } catch {
          // Deleted meanwhile: boots and deletes run at once.
          return [];
        }
        const [state, type] = line.trim().split(" ");
        return [{ set, udid, state: state!, type: type! }];
      }),
    );
  return {
    xcrun,
    log: () => (existsSync(log) ? readFileSync(log, "utf8") : ""),
    all,
    booted: () => all().filter((d) => d.state === "Booted"),
  };
}

/** Holds the clones' runners while closed, as a real boot takes 30 s: how many wait at once is how many boot at once. */
class Gate {
  private waiting: (() => void)[] = [];
  inFlight = 0;
  most = 0;
  constructor(private open = true) {}
  async pass(): Promise<void> {
    this.inFlight++;
    this.most = Math.max(this.most, this.inFlight);
    if (!this.open) await new Promise<void>((r) => this.waiting.push(r));
    this.inFlight--;
  }
  close(): void {
    this.open = false;
  }
  release(): void {
    this.open = true;
    for (const r of this.waiting.splice(0)) r();
  }
  /** Lets the boot that waited longest through, the gate staying closed for the rest. */
  releaseOne(): void {
    this.waiting.shift()?.();
  }
}

/** The agents' Mac's simulators on a stand-in: `budget` at once, macOS's memory pressure as `pressure` says. */
async function mac(
  opts: { budget?: number; warm?: number; memory?: number; pressure?: () => number; freeBytes?: () => number; home?: string; gate?: Gate; settle?: (udid: string) => Promise<void>; checking?: boolean } = {},
) {
  let home = opts.home;
  if (!home) {
    const made = tempHome();
    cleanups.push(made.done);
    home = made.dir;
    fakeAgentDevice(home);
    writeGolden(home);
  }
  const defaultSet = join(home, "default-set");
  const stand = standIn(home, setDir(home), defaultSet);
  const runners: string[] = [];
  const simulators = new Simulators(home, { enabled: true, ...(opts.warm !== undefined ? { warm: opts.warm } : {}) }, {
    simctl: new Simctl(setDir(home), stand.xcrun),
    clones: new Simctl(defaultSet, stand.xcrun),
    // The runner's agent-device home holds what the agent did through it.
    runner: async (_home, lent) => {
      mkdirSync(lent.home, { recursive: true });
      writeFileSync(join(lent.home, "session.json"), "{}");
      runners.push(lent.udid);
      await opts.gate?.pass();
    },
    // A template settles at once, or as the test holds it: a real one's first boot takes minutes.
    settle: opts.settle ?? (async () => {}),
  });
  if (opts.freeBytes) {
    // Use the managed node's real disk check, with a scratch host and a synthetic disk.
    const { node } = testNode("devbox", { agentsMac: true }, home);
    const h = host(node, new Host(join(home, "work"), { open: () => null }));
    h.freeBytes = opts.freeBytes;
    const setup = agentsMac(node)!;
    if (!opts.checking) setup.publish(ready);
    const sims = startSims(node, h, simulators, opts.budget);
    cleanups.push(() => stop(node));
    return { home, stand, simulators, sims, runners, setup };
  }
  const sims = new MacSims(home, simulators, opts.budget ?? 4, () => opts.memory ?? 64 * 2 ** 30, opts.pressure ?? (() => 1));
  await simulators.start();
  return { home, stand, simulators, sims, runners };
}

const agent = (name: string) => ({ name, project: "p1" });
const ready = { user: "lab", checks: ["developer", "xcode", "ios_runtime"].map((id) => ({ id, state: "ok" as const, message: "Ready" })) };

test("a fresh Mac defers its first simulator build until setup is ready", async () => {
  const { dir: home, done } = tempHome();
  cleanups.push(done);
  let builds = 0;
  const simulators = new Simulators(home, { enabled: true, warm: 0 }, {
    prepare: async () => {
      builds++;
      return writeGolden(home);
    },
  });
  simulators.setBlock({ id: "xcode", state: "warn", message: "First launch required" });
  await simulators.start();
  expect(builds).toBe(0);
  simulators.setBlock(undefined);
  simulators.setBlock(undefined);
  await until(() => simulators.usable());
  expect(builds).toBe(1);
});

test("a named start keeps its turn while a wrapped boot delays the golden, and a healthy check retries it", async () => {
  const { dir: home, done } = tempHome();
  cleanups.push(done);
  const free = () => 100e9;
  const simulators = new Simulators(home, { enabled: true, warm: 0 }, {
    prepare: async () => writeGolden(home),
  });
  simulators.reserveBoot = () => reserveMacBoot(home, free, "requested");
  const sims = new MacSims(home, simulators, 4);
  const release = reserveMacBoot(home, free, "wrapper");
  try {
    await simulators.start();
    expect(await sims.start(agent("T1"), DUO.deviceTypeName, true)).toMatchObject({ step: "sim_queued", place: 1 });
    expect(sims.queue.names(Date.now())).toEqual(["T1"]);
    expect(simulators.usable()).toBe(false);
  } finally {
    release();
  }
  simulators.setBlock(undefined);
  await until(() => simulators.startable());
});

test("the managed pool waits for fresh Developer Tools access and Xcode before warming, then resumes", async () => {
  const { setup, simulators, sims, runners } = await mac({ warm: 1, checking: true, freeBytes: () => LOW_FREE + 4e9 });
  await until(() => simulators.usable());
  expect(simulators.startable()).toBe(false);
  expect(simulators.pooled()).toBe(0);
  const denied = developer("lab", { out: "yes" }, { out: "disabled" });
  setup!.publish({ user: "lab", checks: [denied] });
  await expect(sims.start(agent("new"))).rejects.toThrow(/Developer Mode is off/);
  setup!.publish({ user: "lab", checks: [{ ...denied, state: "unknown" }] });
  expect(simulators.startable()).toBe(false);
  setup!.publish({ user: "lab", checks: ready.checks.slice(0, 1) });
  expect(simulators.health()?.state).toBe("unavailable");
  const good = { code: 0, out: "Xcode 27.3" };
  const firstLaunch = xcodeReady("/Xcode", good, { code: 69, out: "" }, good);
  setup!.publish({ user: "lab", checks: [ready.checks[0]!, firstLaunch] });
  await expect(sims.start(agent("new"))).rejects.toMatchObject({
    fix: "In your own (admin) account's Terminal: sudo xcodebuild -runFirstLaunch\nSimulator warmup resumes automatically when the checks pass.",
  });
  expect(runners).toHaveLength(0);
  setup!.publish(ready);
  await until(() => simulators.warm() === 1);
  expect(simulators.startable()).toBe(true);
  await sims.start(agent("held"));
  setup!.publish({ user: "lab", checks: [denied] });
  await expect(sims.start(agent("held"))).resolves.toBeDefined();
  await expect(sims.start(agent("other"))).rejects.toThrow(/Developer Mode is off/);
});

test("an Xcode update lets agent-device rebuild and repoints the golden and wrapper to its new SDK runner", () => {
  const { dir, done } = tempHome();
  cleanups.push(done);
  fakeAgentDevice(dir);
  const products = join(runnerDir(dir), "Build/Products");
  mkdirSync(products, { recursive: true });
  const old = join(products, "AgentDeviceRunner_iphonesimulator27.2-arm64.xctestrun");
  const current = join(products, "AgentDeviceRunner_iphonesimulator27.3-arm64.xctestrun");
  const golden = { ...writeGolden(dir), xctestrun: old };
  writeFileSync(goldenPath(dir), JSON.stringify(golden));
  const wrapper = installWrapper(dir, old);
  writeFileSync(join(dir, "xcrun"), '#!/bin/sh\necho "$SDK_VERSION"\n', { mode: 0o755 });
  writeFileSync(entry(dir), 'console.log(process.env.AGENT_DEVICE_IOS_XCTESTRUN_FILE ?? "build")');
  const invoke = (sdk: string) => Bun.spawnSync([wrapper], {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, SDK_VERSION: sdk },
  }).stdout.toString().trim();
  expect(invoke("27.2")).toBe("build");
  expect(findGolden(dir)).toEqual(golden);
  writeFileSync(old, "");
  expect(invoke("27.2")).toBe(old);
  expect(invoke("27.3")).toBe("build");
  writeFileSync(current, "");
  writeFileSync(join(runnerDir(dir), ".agent-device-runner-cache.json"), JSON.stringify({
    sdkName: "iphonesimulator", sdkVersion: "27.3", artifacts: { xctestrunPath: current },
  }));
  expect(findGolden(dir)).toEqual({ ...golden, xctestrun: current });
  expect(JSON.parse(readFileSync(goldenPath(dir), "utf8")).xctestrun).toBe(current);
  expect(findWrapper(dir, current)).toBe(wrapper);
  expect(invoke("27.3")).toBe(current);
});

const deviceTemp = (root: string, id: string) => join(root, `com.apple.CoreSimulator.SimDevice.${id}`);

test("simctl times out even when a grandchild holds its pipes after xcrun exits", async () => {
  const { dir, done } = tempHome();
  cleanups.push(done);
  const xcrun = join(dir, "xcrun");
  writeFileSync(xcrun, `#!/bin/sh
sleep 4 &
echo $! > "$3/pid"
`, { mode: 0o755 });
  const simctl = new Simctl(dir, xcrun, 0);
  const started = Date.now();
  await expect(simctl.run(["list"], 500)).rejects.toThrow("simctl list did not finish in 1 s");
  expect(Date.now() - started).toBeLessThan(3000);
  const pid = Number(readFileSync(join(dir, "pid"), "utf8"));
  const state = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)]).stdout.toString().trim();
  expect(state === "" || state.startsWith("Z")).toBe(true);
});

test("simctl reclaims only the deleted clone's temp folder, and only on success", async () => {
  const { dir, done } = tempHome();
  cleanups.push(done);
  const id = crypto.randomUUID().toUpperCase();
  const path = deviceTemp(dir, id);
  mkdirSync(path);
  const simctl = new Simctl(dir, "stand-in");
  simctl.temps = new DeviceTemps(dir);
  simctl.run = async () => { throw new Error("delete failed"); };
  await expect(simctl.delete(id)).rejects.toThrow("delete failed");
  expect(existsSync(path)).toBe(true);
  simctl.run = async () => "";
  await simctl.delete(id);
  expect(existsSync(path)).toBe(false);
});

test("below the floor only old, unopened simulator temps absent from both complete device lists go", async () => {
  const { home, sims, simulators } = await mac({ warm: 0, freeBytes: () => FLOOR - 1 });
  await until(() => simulators.own() !== undefined);
  const make = (recent = false) => {
    const id = crypto.randomUUID().toUpperCase();
    const path = deviceTemp(home, id);
    mkdirSync(path);
    if (!recent) utimesSync(path, 1, 1);
    return id;
  };
  const orphan = make(), busy = make(), personal = make(), secondary = make(), recent = make(true);
  const link = deviceTemp(home, crypto.randomUUID());
  symlinkSync(deviceTemp(home, personal), link);
  let open: string | undefined;
  simulators.simctl.temps = new DeviceTemps(home, async () => open);
  const device = (udid: string) => ({ udid, state: "Shutdown", name: "phone" });
  simulators.simctl.devices = async () => [device(secondary)];
  simulators.clones.devices = async () => [device(personal.toLowerCase())];
  await sims.enforce();
  expect(existsSync(deviceTemp(home, orphan))).toBe(true);
  open = `p123\0\nn/var/tmp/com.apple.CoreSimulator.SimDevice.${busy}/data/log\0\n`;
  const list = simulators.clones.devices;
  simulators.clones.devices = async () => { throw new Error("unavailable"); };
  await sims.enforce();
  expect(existsSync(deviceTemp(home, orphan))).toBe(true);
  simulators.clones.devices = list;
  await sims.enforce();
  expect(existsSync(deviceTemp(home, orphan))).toBe(false);
  for (const id of [busy, personal, secondary, recent]) expect(existsSync(deviceTemp(home, id))).toBe(true);
  expect(existsSync(link)).toBe(true);
});

test("an in-flight clone reserves disk against a build and queues another simulator boot", async () => {
  const gate = new Gate(false);
  const managed = await mac({ warm: 0, budget: 3, freeBytes: () => 26e9, gate });
  const { sims, simulators } = managed;
  await until(() => simulators.usable());
  expect(await sims.start(agent("T1"), undefined, true)).toMatchObject({ step: "sim_queued" });
  await until(() => gate.inFlight === 1);
  try {
    expect(() => reserveMacDisk(managed.home, "build", () => 30e9)).toThrow("4.0 GB reserved");
    expect(await simulators.lendType(IPAD.deviceTypeName)).toHaveProperty("waiting");
  } finally {
    gate.release();
  }
  await until(() => simulators.warm() === 1);
  expect((await sims.start(agent("T1"))).step).toBe("sim_start");
  expect((await sims.start(agent("T2"), IPAD.deviceTypeName)).step).toBe("sim_start");
});

test("an abandoned start no longer pins an unclaimed clone under disk pressure", async () => {
  const { sims, simulators } = await mac({ warm: 0, freeBytes: () => 26e9 });
  await until(() => simulators.usable());
  await sims.start(agent("T1"), undefined, true);
  await until(() => simulators.warm() === 1);
  sims.end("T1");
  await sims.enforce();
  expect(simulators.pooled()).toBe(0);
});

test("a full Mac retires shutdown secondary templates but keeps the golden and a held clone", async () => {
  const { dir: home, done } = tempHome();
  cleanups.push(done);
  fakeAgentDevice(home);
  writeGolden(home);
  const udid = crypto.randomUUID();
  writeFileSync(templatesPath(home), JSON.stringify([{ udid, kind: IPAD }]));
  const set = join(home, "sims", setDir(home).replaceAll("/", "_"));
  mkdirSync(set, { recursive: true });
  writeFileSync(join(set, udid), `Shutdown ${IPAD.deviceType}\n`);
  let free = FLOOR;
  const managed = await mac({ home, warm: 1, freeBytes: () => free });
  const { sims, simulators, stand } = managed;
  await until(() => simulators.own() !== undefined);
  await sims.enforce();
  expect(simulators.own()?.has(udid)).toBe(true);
  free = FLOOR + 4e9;
  const held = await startWaiting(managed, "T1");
  if (held.step !== "sim_start") throw new Error("no simulator");
  free = FLOOR - 1;
  const remove = simulators.simctl.delete.bind(simulators.simctl);
  simulators.simctl.delete = async () => { throw new Error("simctl timed out"); };
  await sims.enforce();
  expect(simulators.own()?.has(udid)).toBe(true);
  expect(JSON.parse(readFileSync(templatesPath(home), "utf8"))).toEqual([{ udid, kind: IPAD }]);
  simulators.simctl.delete = remove;
  await sims.enforce();
  expect(stand.all().map((device) => device.udid).sort()).toEqual([GOLDEN, held.udid].sort());
  expect(JSON.parse(readFileSync(templatesPath(home), "utf8"))).toEqual([]);
});

test("reclaiming a spare across the 30 GB line does not start another boot on each sweep", async () => {
  let free = LOW_FREE + 4e9;
  const managed = await mac({ warm: 1, budget: 4, freeBytes: () => free });
  const { sims, simulators, runners } = managed;
  await until(() => simulators.warm() === 1);
  free = LOW_FREE - 1;
  await sims.enforce();
  expect(simulators.pooled()).toBe(0);
  free = LOW_FREE + 4e9 - 1;
  await sims.enforce();
  await sims.enforce();
  expect(simulators.pooled()).toBe(0);
  expect(runners).toHaveLength(1);
  expect(await startWaiting(managed, "T1")).toMatchObject({ step: "sim_start" });
  expect(simulators.pooled()).toBe(0);
  free++;
  await sims.enforce();
  await until(() => simulators.warm() === 1);
});

test("a named start waits behind a warm boot even with abundant disk", async () => {
  const gate = new Gate(false);
  const { sims, simulators, stand } = await mac({ warm: 2, budget: 4, freeBytes: () => 100e9, gate });
  await until(() => gate.inFlight === 1);
  try {
    expect(await sims.start(agent("T1"), IPAD.deviceTypeName, true)).toMatchObject({ step: "sim_queued" });
    expect(stand.booted()).toHaveLength(1);
  } finally {
    gate.release();
  }
  await until(() => simulators.warm() === 1);
  expect(simulators.pooled()).toBe(1);
  expect(await sims.start(agent("T1"), IPAD.deviceTypeName, true)).toMatchObject({ step: "sim_start" });
});

test("16 GiB pays for two speculative slots including holds but still admits four requested simulators", async () => {
  let pressure = 1;
  const managed = await mac({ budget: 4, warm: 3, memory: 16 * 2 ** 30, pressure: () => pressure });
  const { sims, simulators } = managed;
  cleanups.push(() => sims.shutdown());
  await until(() => simulators.warm() >= 2);
  expect(simulators.pooled()).toBe(2);
  await startWaiting(managed, "T1");
  expect(simulators.pooled()).toBe(1);
  pressure = 2;
  await sims.enforce();
  expect(simulators.pooled()).toBe(0);
  await startWaiting(managed, "T2");
  pressure = 1;
  await sims.enforce();
  expect(simulators.pooled()).toBe(0);
  await startWaiting(managed, "T3");
  await startWaiting(managed, "T4");
  expect(sims.held.size).toBe(4);
});

test("disk pressure stops speculative refills but keeps held and requested simulators, then warming resumes", async () => {
  let free = LOW_FREE + 4e9;
  const m = await mac({ warm: 3, budget: 4, freeBytes: () => free });
  await until(() => m.simulators.warm() === 2);
  free = FLOOR;
  const held = await m.sims.start(agent("T1"));
  expect(held.step).toBe("sim_start");
  // Taking one normally refills it at once. The periodic sweep should retire only unasked spares.
  expect(m.simulators.pooled()).toBe(1);
  free = 19.3e9;
  await m.sims.enforce();
  expect(m.simulators.pooled()).toBe(0);
  expect(m.sims.budget()).toBe(4);
  free = FLOOR;
  expect(await m.sims.start(agent("T1"))).toEqual(held);
  await expect(m.sims.start(agent("T2"), undefined, true)).rejects.toThrow("floor");
  free += 4e9;

  // A start admitted while the Mac is short of room still gets a clone. Keep it through the sweep.
  expect(await m.sims.start(agent("T2"), undefined, true)).toMatchObject({ step: "sim_queued" });
  free = 19.6e9;
  await until(() => m.simulators.warm() === 1);
  await m.sims.enforce();
  free = FLOOR;
  expect(await m.sims.start(agent("T2"))).toMatchObject({ step: "sim_start" });
  expect(m.simulators.pooled()).toBe(0);
  free = LOW_FREE + 4e9;
  await m.sims.enforce();
  expect(m.sims.inUse()).toBe(2);
  expect(m.simulators.pooled()).toBe(0);
  m.sims.end("T2");
  await until(() => m.simulators.warm() === 1);
});

test("a simulator an agent gives back is wiped: deleted with its home, and the next agent gets a fresh clone", async () => {
  const m = await mac({ warm: 1 });
  cleanups.push(() => m.sims.shutdown());
  await until(() => m.simulators.warm() === 1);
  const lent: string[] = [];
  for (const t of ["T1", "T2", "T3"]) {
    await until(() => m.simulators.warm() === 1);
    const started = (await m.sims.start(agent(t))) as { udid: string };
    lent.push(started.udid);
    expect(existsSync(join(cloneHome(m.home, started.udid), "session.json"))).toBe(true);
    m.sims.end(t);
    // The clone goes, then its home.
    await until(() => !m.stand.all().some((d) => d.udid === started.udid) && !existsSync(cloneHome(m.home, started.udid)), "the given-back clone's delete");
  }
  // Never the same simulator twice: each agent's apps, data, keychain and sign-ins went with the one it gave back.
  expect(new Set(lent).size).toBe(3);
  expect(lent).not.toContain(GOLDEN);
  // The golden is never booted for an agent; only cloned.
  expect(m.stand.log()).not.toContain(`boot ${GOLDEN}`);
});

/** A plain `mac sim start` that waits, asked again as `mac sim start` does while its answer is a place in line. */
const startWaiting = async (m: Awaited<ReturnType<typeof mac>>, name: string) => {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const out = await m.sims.start(agent(name), undefined, true);
    if ((out as { step: string }).step !== "sim_queued") return out;
    if (Date.now() > deadline) throw new Error(`${name}'s start never got a simulator: ${JSON.stringify(out)}`);
    await Bun.sleep(10);
  }
};

test("boots never take the Mac past its simulators at once, those agents hold counted, and run one at a time", async () => {
  const gate = new Gate(false);
  const m = await mac({ warm: 4, budget: 4, gate });
  cleanups.push(() => m.sims.shutdown());
  let most = 0;
  const sample = setInterval(() => (most = Math.max(most, m.stand.booted().filter((d) => d.set.endsWith("default-set")).length)), 2);
  cleanups.push(() => clearInterval(sample));
  // Four slots on a Mac of four: one boots, the other three after it.
  await until(() => gate.inFlight === 1, "one boot");
  m.simulators.refill();
  await Bun.sleep(50);
  expect([gate.inFlight, m.simulators.pooled()]).toEqual([1, 1]);
  gate.release();
  await until(() => m.simulators.warm() === 4);

  // Three agents hold one each: the one left warm fills the Mac, and nothing boots behind them.
  gate.close();
  for (const t of ["T1", "T2", "T3"]) expect(await m.sims.start(agent(t))).toMatchObject({ step: "sim_start" });
  m.simulators.refill();
  await Bun.sleep(50);
  expect([m.simulators.warm(), m.simulators.pooled(), gate.inFlight]).toEqual([1, 1, 0]);
  // Two give theirs back: their replacements boot one at a time.
  m.sims.end("T1");
  m.sims.end("T2");
  await until(() => gate.inFlight === 1, "one boot");
  m.simulators.refill();
  await Bun.sleep(50);
  expect([gate.inFlight, m.simulators.pooled()]).toEqual([1, 2]);
  // One more agent takes the warm one, and the next waits for the one booting: no boot beyond the Mac's four for it.
  expect(await m.sims.start(agent("T4"))).toMatchObject({ step: "sim_start" });
  expect(await m.sims.start(agent("T5"), undefined, true)).toMatchObject({ step: "sim_queued" });
  m.simulators.refill();
  await Bun.sleep(50);
  expect([gate.inFlight, m.simulators.pooled(), m.sims.held.size]).toEqual([1, 1, 2]);
  gate.release();
  expect(await startWaiting(m, "T5")).toMatchObject({ step: "sim_start" });
  await m.sims.enforce();
  expect(m.sims.held.size + m.simulators.pooled()).toBeLessThanOrEqual(4);
  expect(most).toBe(4);
  expect(gate.most).toBe(1);
});
