// The agents' Mac's iOS simulators on the Bun node, against a stand-in `xcrun` (a shell script that keeps a log and
// prints what simctl would): nothing here starts a real simulator, and none of it needs a Mac.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { binDir as androidBin, entry, LENT, sessionDir, VERSION } from "../src/node/device/agent_device.ts";
import { Simulators } from "../src/node/device/ios/index.ts";
import { type Golden, goldenPath } from "../src/node/device/ios/pool.ts";
import { cloneName, ownClone, Simctl } from "../src/node/device/ios/simctl.ts";
import { heldPath, MacSims, simConfig, simKey } from "../src/node/device/ios/sims.ts";
import { stopLegacyVideo } from "../src/node/device/ios/sim_screen.ts";
import { installWrapper, setDir } from "../src/node/device/ios/wrapper.ts";
import { Host, jobEnv } from "../src/node/mac_tool/host.ts";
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

test("a recordVideo a node of the version before left is stopped only while its pid is still that recordVideo", () => {
  const video = "/mac/recordings/B1/video.mp4";
  const lines: Record<number, string> = { 4242: `xcrun simctl io X recordVideo --codec=h264 --force ${video}`, 4343: "/usr/bin/vim notes" };
  // Another process given the pid since, or a recordVideo of another file, is left alone: nothing is sent to it.
  expect(stopLegacyVideo(4343, video, (pid) => lines[pid])).toBe(false);
  expect(stopLegacyVideo(4242, "/mac/recordings/B2/video.mp4", (pid) => lines[pid])).toBe(false);
  expect(stopLegacyVideo(4545, video, (pid) => lines[pid])).toBe(false);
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
