// The agents' Mac keeps room (W827, Nov 22: 1.1 GB left and every iOS build failing; W890, Nov 26: 127 MB left and
// every `mac run` dying on its own log): ended tasks' folders go when the hub says so and their jobs have ended,
// builds land in the agent's own DerivedData, caches and idle sessions go while the disk is short, a step that writes
// makes room first and is refused plainly under the floor, job logs are capped, and the doctor warns.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ENDED_QUIET,
  FLOOR,
  FREED,
  Host,
  isCleanupCommand,
  isSafeTaskDerivedData,
  LOW_FREE,
  matchesTaskToken,
  pruneTaskSimulators,
  readRecordedDerivedData,
  readRecordedSims,
  relieve,
  ROOM_FREE,
  sweep,
  XCODEBUILD,
  XCRUN,
} from "../src/node/mac_tool/host.ts";
import { NodeBoxKey } from "../src/node/identity.ts";
import { Desktops } from "../src/node/desktop/index.ts";
import type { Screen } from "../src/node/desktop/screen.ts";
import { host as macHost } from "../src/node/mac_tool/index.ts";
import { reserveMacBoot, reserveMacDisk } from "../src/node/mac_tool/disk.ts";
import { tempHome } from "./helpers.ts";
import { testNode } from "./node_helpers.ts";

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).reverse().forEach((fn) => fn()));

const DAY = 86_400_000;

/** A Mac's `~/work` in a temp folder, with a host over it. */
function mac() {
  const home = tempHome();
  const host = new Host(join(home.dir, "work"), new NodeBoxKey(crypto.getRandomValues(new Uint8Array(32))));
  cleanups.push(home.done, () => (host.endJobs(), host.stop()));
  return { host, root: host.root, home: home.dir };
}

/** An agent's folder as a step leaves it, with a build in its DerivedData, last used `usedMs` ago. */
function folder(root: string, name: string, usedMs = 0, now = Date.now()): string {
  const dir = join(root, name);
  mkdirSync(join(dir, "DerivedData", "Build"), { recursive: true });
  writeFileSync(join(dir, "DerivedData", "Build", "app.o"), "x");
  writeFileSync(join(dir, ".used"), "");
  const at = (now - usedMs) / 1000;
  utimesSync(join(dir, ".used"), at, at);
  return dir;
}

const caller = (task: string) => ({ machineId: "devbox", projectId: "p1", taskId: task, threadId: `t-${task}` });

test("the Mac's build slots and simulator boots share reservations across processes and release them at exit", async () => {
  const { home } = mac();
  const disk = join(import.meta.dir, "../src/node/mac_tool/disk.ts");
  const child = Bun.spawn([process.execPath, "-e", `
    import { reserveMacDisk } from ${JSON.stringify(disk)};
    reserveMacDisk(${JSON.stringify(home)}, "build", () => 30e9);
    console.log("held");
    await Bun.stdin.text();
  `], { stdin: "pipe", stdout: "pipe" });
  try {
    const { value } = await child.stdout.getReader().read();
    expect(new TextDecoder().decode(value).trim()).toBe("held");
    expect(() => reserveMacDisk(home, "build", () => 30e9)).toThrow("7.0 GB reserved");
    expect(() => reserveMacDisk(home, "boot", () => 30e9)).toThrow("7.0 GB reserved");
    expect(reserveMacBoot(home, () => 41e9 - 1, "ahead")).toBeUndefined();
    reserveMacBoot(home, () => 41e9, "ahead")!();
    const release = reserveMacDisk(home, "boot", () => 31e9);
    expect(() => reserveMacDisk(home, "boot", () => 31e9)).toThrow("11.0 GB reserved");
    release();
  } finally {
    await child.stdin.end();
    await child.exited;
  }
  reserveMacDisk(home, "build", () => 27e9)();
  expect(() => reserveMacDisk(home, "build", () => 27e9 - 1)).toThrow("floor");
});

test("a wrapped simctl holds the same boot turn as the node, released even on exit", async () => {
  const { home } = mac();
  const disk = join(import.meta.dir, "../src/node/mac_tool/disk.ts");
  const child = Bun.spawn([process.execPath, "-e", `
    import { reserveMacBoot } from ${JSON.stringify(disk)};
    reserveMacBoot(${JSON.stringify(home)}, () => 100e9, "wrapper");
    console.log("held");
    await Bun.stdin.text();
  `], { stdin: "pipe", stdout: "pipe" });
  try {
    const { value } = await child.stdout.getReader().read();
    expect(new TextDecoder().decode(value).trim()).toBe("held");
    expect(reserveMacBoot(home, () => 100e9, "ahead")).toBeUndefined();
    expect(reserveMacBoot(home, () => 100e9, "requested")).toBeUndefined();
  } finally {
    await child.stdin.end();
    await child.exited;
  }
  reserveMacBoot(home, () => 24e9, "requested")!();
});

async function confirmEnded(host: Host, tasks: string[], now = Date.now()): Promise<string[]> {
  const gone: string[] = [];
  for (const task of await host.prepareEnded(tasks, now)) gone.push(...await host.ended(task, now));
  return gone;
}

test("an ended list spares a quiet running job and the next mac command still finds it", async () => {
  const { host, root } = mac();
  const now = Date.now();
  // T2 left a background job running and T3 a simulator; T4 was used a minute ago (its task may have gone on).
  const ended: string[] = [];
  host.sims = {
    activity: () => [{ agent: "T3", projectId: "p1", device: "iPhone 17", sinceMs: 1 }],
    touch: () => {},
    ran: () => {},
    env: () => undefined,
    end: (agent: string) => ended.push(agent) > 0,
  } as never;
  const [started] = (await host.step(host.agent(caller("T2")), { step: "run", args: ["sleep 30"], env: [], background: true })) as [{ job: number }, Uint8Array];
  expect(started.job).toBe(1);
  for (const t of ["T1", "T2", "T3"]) folder(root, t, 2 * ENDED_QUIET, now);
  folder(root, "T4", 60_000, now);
  // The agents' shared cache, which the job made.
  expect(existsSync(join(root, ".cache"))).toBe(true);
  expect(await confirmEnded(host, ["T1", "T2", "T3", "T4", "T9", "../x", ".cache"], now)).toEqual([]);
  expect(existsSync(join(root, "T1/DerivedData/Build/app.o"))).toBe(true);
  const [status] = await host.step(host.agent(caller("T2")), { step: "ps" });
  expect(status).toMatchObject({ jobs: [{ job: 1, running: true }] });
  await host.step(host.agent(caller("T2")), { step: "kill", job: 1 });
  await host.step(host.agent(caller("T2")), { step: "logs", job: 1, offset: Number.MAX_SAFE_INTEGER });
  expect(await confirmEnded(host, ["T1", "T2", "T3", "T4"], now)).toEqual(["T1", "T3"]);
  expect(readdirSync(root).sort()).toEqual([".cache", "T2", "T4"]);
  expect(ended).toEqual(["T1", "T3"]);
  // T4's goes at the hub's next word, once nothing used it for ENDED_QUIET.
  expect(await confirmEnded(host, ["T4"], now + ENDED_QUIET)).toEqual(["T4"]);
});

test("neither age nor disk pressure removes a quiet task's work without the hub's word", async () => {
  const { host, root } = mac();
  const now = Date.now();
  for (const [name, age] of [["T1", 4 * DAY], ["T2", 2 * 3600_000], ["T3", 60_000]] as const) {
    const dir = folder(root, name, age, now);
    mkdirSync(join(dir, "repo"));
    mkdirSync(join(dir, "tmp"));
    writeFileSync(join(dir, "tmp", "script"), "keep");
  }
  host.freeBytes = () => FLOOR - 1;
  expect(await host.housekeep(now)).toEqual([]);
  for (const name of ["T1", "T2", "T3"]) {
    expect(existsSync(join(root, name, "repo"))).toBe(true);
    expect(existsSync(join(root, name, "DerivedData/Build/app.o"))).toBe(true);
    expect(existsSync(join(root, name, "tmp/script"))).toBe(true);
  }
});

test("a mac command during the artifact sweep keeps the folder even if the task was ended when the sweep began", async () => {
  const { host, root } = mac();
  const now = Date.now();
  const dir = folder(root, "T1", DAY, now);
  writeFileSync(join(dir, ".derived-data"), `${join(dir, "DerivedData")}\n`);
  host.pruneTaskSims = async () => {
    host.agent(caller("T1"));
    return [];
  };
  expect(await confirmEnded(host, ["T1"], now)).toEqual([]);
  expect(existsSync(join(dir, "DerivedData/Build/app.o"))).toBe(true);
});

test("an adopted background job keeps its folder when a Monitor times out and the hub reports an end", async () => {
  const { host, root } = mac();
  await host.step(host.agent(caller("T1")), { step: "run", args: ["sleep 30"], env: [], background: true });
  host.stop();
  const next = new Host(root, new NodeBoxKey(crypto.getRandomValues(new Uint8Array(32))));
  cleanups.push(() => next.stop());
  next.adoptJobs();
  const dir = folder(root, "T1", 2 * ENDED_QUIET);
  expect(await confirmEnded(next, ["T1"])).toEqual([]);
  expect(existsSync(join(dir, "jobs/1.json"))).toBe(true);
  const [status] = await next.step(next.agent(caller("T1")), { step: "ps" });
  expect(status).toMatchObject({ jobs: [{ job: 1, running: true }] });
});

test("an upgraded node keeps an older cache cleaner exclusive but still admits inspection", async () => {
  const { host, root } = mac();
  const cleaner = host.agent(caller("T1"));
  writeFileSync(join(cleaner.dir, "bin/pod"), "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
  await host.step(cleaner, { step: "run", args: ["pod cache clean --all"], env: [], background: true });
  host.stop();
  const file = join(cleaner.dir, "jobs/1.json");
  const record = JSON.parse(readFileSync(file, "utf8"));
  delete record.cleanup;
  writeFileSync(file, JSON.stringify(record));
  const next = new Host(root, new NodeBoxKey(crypto.getRandomValues(new Uint8Array(32))));
  cleanups.push(() => { next.endJobs(); next.stop(); });
  next.adoptJobs();
  next.freeBytes = () => FLOOR * 3;
  const consumer = next.agent(caller("T2"));
  await expect(next.step(consumer, { step: "run", args: ["true"], env: [], background: true })).rejects.toThrow("cleanup");
  expect((await next.step(consumer, { step: "run", args: ["df -k ."], env: [], background: true }))[0]).toMatchObject({ step: "run" });
});

test("at the node's start the job logs an older node left without their records go; the agents' work stays", () => {
  const { host, root } = mac();
  const dir = folder(root, "T1");
  mkdirSync(join(dir, "jobs"));
  writeFileSync(join(dir, "jobs", "1.log"), "x".repeat(1000));
  mkdirSync(join(dir, "repo"));
  host.adoptJobs();
  expect(readdirSync(join(dir, "jobs"))).toEqual([]);
  expect(existsSync(join(dir, "repo"))).toBe(true);
  expect(host.activity().jobs).toEqual([]);
});

test("the age sweep removes only idle non-task sessions", async () => {
  const { root } = mac();
  const now = Date.now();
  const idle = crypto.randomUUID();
  const busy = crypto.randomUUID();
  folder(root, idle, 4 * DAY, now);
  folder(root, busy, 4 * DAY, now);
  folder(root, "T1", 4 * DAY, now);
  expect(await sweep(root, 3, now, new Set([busy]))).toEqual([idle]);
  expect(readdirSync(root).sort()).toEqual(["T1", busy].sort());
});

test("an older node's folder without .used goes by its own time, a node's start keeps that time, and a folder that isn't fleetd's never goes", async () => {
  const { root } = mac();
  const now = Date.now();
  const old = (name: string) => {
    mkdirSync(join(root, name, "repo"), { recursive: true });
    const at = (now - 10 * DAY) / 1000;
    utimesSync(join(root, name), at, at);
  };
  old("T2970");
  old("my-project");
  const session = crypto.randomUUID();
  old(session);
  // A node's start drops an older node's job logs and leaves the folder's time as it was (it made the folder new for ever before).
  mkdirSync(join(root, "T2970", "jobs"));
  writeFileSync(join(root, "T2970", "jobs", "1.log"), "x");
  utimesSync(join(root, "T2970"), (now - 10 * DAY) / 1000, (now - 10 * DAY) / 1000);
  new Host(root, new NodeBoxKey(crypto.getRandomValues(new Uint8Array(32)))).adoptJobs();
  expect(readdirSync(join(root, "T2970", "jobs"))).toEqual([]);
  expect(await sweep(root, 3, now)).toEqual([session]);
  expect(readdirSync(root).sort()).toEqual(["T2970", "my-project"]);
});

test("a Mac desktop opening during Gradle inspection waits for eviction and protects later launches until close", async () => {
  const { host, home } = mac();
  const { node } = testNode("devbox", { agentsMac: true }, home);
  macHost(node, host);
  const desktops = new Desktops(node, { enabled: false });
  desktops.hooks.secretsFor = () => [];
  const cache = join(home, ".gradle/caches");
  const artifact = join(cache, "artifact.jar");
  mkdirSync(cache, { recursive: true });
  writeFileSync(artifact, "old");
  host.cacheHome = home;
  host.freeBytes = () => FLOOR - 1;
  let opening: Promise<boolean> | undefined;
  host.inspectGradle = async (argv) => {
    if (argv[0] !== "/bin/ps") return "p100\0\nfcwd\0n/devbox\0\n";
    opening ??= desktops.openMac("thread", home, "build", { close() {} } as Screen, new Error("unused")).then(() => !existsSync(artifact));
    return "/bin/zsh\n";
  };
  try {
    expect(await host.housekeep()).toEqual(["Gradle cache"]);
    expect(await opening).toBe(true);
    writeFileSync(artifact, "live");
    expect(await host.housekeep()).toEqual([]);
    expect(readFileSync(artifact, "utf8")).toBe("live");
  } finally {
    if (opening) await desktops.sessionEnd("thread");
  }
  expect(await host.housekeep()).toEqual(["Gradle cache"]);
});

test("Gradle caches are reclaimed only with no Mac jobs, Java or Android tools, or open Gradle files", async () => {
  const { root, home } = mac();
  const cache = join(home, ".gradle/caches");
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, "data"), "cache");
  writeFileSync(join(home, ".gradle/gradle.properties"), "keep");
  let files: string | undefined = "p100\0\nfcwd\0n/devbox\0\n";
  let tools = "/bin/zsh\n";
  const sweepGradle = (busy = false) => relieve(root, undefined, new Set(busy ? ["T1"] : []), () => FLOOR - 1, Date.now(), {
    cacheHome: home,
    inspectGradle: async (argv: string[]) => argv[0] === "/bin/ps" ? tools : files,
  });
  expect(await sweepGradle(true)).toEqual([]);
  for (const command of ["/opt/jdk/bin/java", "GradleDaemon", "/opt/sdk/aapt2", "adb"]) {
    tools = command;
    expect(await sweepGradle()).toEqual([]);
  }
  tools = "/bin/zsh";
  const idle = files;
  for (const snapshot of [undefined, "", `p101\0\nf3\0n${home}/.gradle/daemon/log\0\n`]) {
    files = snapshot;
    expect(await sweepGradle()).toEqual([]);
  }
  expect(existsSync(join(cache, "data"))).toBe(true);
  files = idle;
  expect(await sweepGradle()).toEqual(["Gradle cache"]);
  expect(readdirSync(cache)).toEqual([]);
  expect(existsSync(join(home, ".gradle/gradle.properties"))).toBe(true);
  expect(isCleanupCommand(["rm -rf ~/.gradle/caches"])).toBe(false);
});

test("relieve frees rebuildable caches and unavailable simulators below the floor, never user files, Xcode archives, or symlinked caches", async () => {
  const { root, home } = mac();
  const now = Date.now();
  const xcodeData = join(home, "Library/Developer/Xcode/DerivedData");
  const put = (rel: string, content = "x") => {
    const p = join(home, rel);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, content);
    return p;
  };
  // Rebuildable caches that should be freed.
  put("Library/Developer/Xcode/DerivedData/MyApp-abc/Build/a.o");
  put("Library/Developer/CoreSimulator/Caches/dyld/cache.bin");
  put("Library/Logs/CoreSimulator/sim.log");
  put("Library/Caches/CocoaPods/Pods/pkg.tar.gz");
  put("Library/pnpm/store/v3/files/00/abc");
  put(".npm/_cacache/content-v2/sha512/aa");
  put(".bun/install/cache/pkg@1.0.0/index.js");
  // Empty cache dir should not be reported as freed.
  mkdirSync(join(home, "Library/Caches/Homebrew"), { recursive: true });
  // Protected user data and runtime/device files that must never be touched.
  const doc = put("Documents/notes.txt", "keep");
  const archive = put("Library/Developer/Xcode/Archives/2026-12-01/App.xcarchive/Info.plist", "keep");
  const device = put("Library/Developer/CoreSimulator/Devices/UUID-1/device.plist", "keep");
  // Symlinked cache pointing to user data must not be traversed.
  const external = put("personal-yarn/data.txt", "keep");
  mkdirSync(join(home, "Library/Caches"), { recursive: true });
  symlinkSync(join(home, "personal-yarn"), join(home, "Library/Caches/Yarn"));
  // Recent non-busy agent DerivedData (touched 5 min ago, within CACHE_IDLE): freed by emergency pass below FLOOR.
  const session = crypto.randomUUID();
  folder(root, session, 5 * 60_000, now);

  let prunedSims = 0;
  const gone = await relieve(root, xcodeData, new Set(), () => FLOOR - 1e9, now, {
    cacheHome: home,
    pruneUnavailableSims: async () => {
      prunedSims++;
      return true;
    },
  });

  expect(prunedSims).toBe(1);
  expect(gone).toContain("unavailable simulators");
  expect(gone).toContain("CoreSimulator caches");
  expect(gone).toContain("CoreSimulator logs");
  expect(gone).toContain("CocoaPods cache");
  expect(gone).toContain("pnpm store");
  expect(gone).toContain("npm cache");
  expect(gone).toContain("bun cache");
  expect(gone).toContain(`${session}/DerivedData`);
  expect(gone).toContain("DerivedData/MyApp-abc");
  expect(gone).not.toContain("Homebrew cache");
  expect(gone).not.toContain("Yarn cache");
  // Protected files remain intact.
  expect(existsSync(doc)).toBe(true);
  expect(existsSync(archive)).toBe(true);
  expect(existsSync(device)).toBe(true);
  expect(existsSync(external)).toBe(true);
  // Rebuildable caches are empty.
  expect(readdirSync(join(home, "Library/Developer/CoreSimulator/Caches"))).toEqual([]);
  expect(readdirSync(join(home, "Library/Caches/CocoaPods"))).toEqual([]);
  expect(readdirSync(join(home, "Library/pnpm/store"))).toEqual([]);
  expect(readdirSync(join(home, ".npm/_cacache"))).toEqual([]);
  expect(readdirSync(join(home, ".bun/install/cache"))).toEqual([]);
  expect(readdirSync(join(root, session, "DerivedData"))).toEqual([]);
});

test("relieve stops once ROOM_FREE is reached", async () => {
  const { root, home } = mac();
  const now = Date.now();
  mkdirSync(join(home, "Library/Developer/CoreSimulator/Caches/dyld"), { recursive: true });
  writeFileSync(join(home, "Library/Developer/CoreSimulator/Caches/dyld/big"), "x");
  mkdirSync(join(home, "Library/Caches/CocoaPods/Pods"), { recursive: true });
  writeFileSync(join(home, "Library/Caches/CocoaPods/Pods/keep"), "x");

  let free = LOW_FREE - 5e9;
  const gone = await relieve(
    root,
    undefined,
    new Set(),
    () => {
      // Once CoreSimulator caches are cleared, disk crosses ROOM_FREE so CocoaPods stays warm.
      if (readdirSync(join(home, "Library/Developer/CoreSimulator/Caches")).length === 0) free = ROOM_FREE + 1e9;
      return free;
    },
    now,
    { cacheHome: home },
  );

  expect(gone).toEqual(["CoreSimulator caches"]);
  expect(existsSync(join(home, "Library/Caches/CocoaPods/Pods/keep"))).toBe(true);
});

test("below the floor, disk inspection including a private simulator set never starts eviction", async () => {
  const { host, home } = mac();
  host.cacheHome = home;
  host.freeBytes = () => FLOOR - 1;
  const pods = join(home, "Library/Caches/CocoaPods/Pods");
  mkdirSync(pods, { recursive: true });
  for (const command of ["df -k .", "du -sk ~/work", "xcrun simctl list devices", "xcrun simctl --set /Users/devbox/.fleetd/node/device/ios/set list devices"]) {
    await host.room({ step: "run", args: [command], env: [], background: false });
    expect(existsSync(pods)).toBe(true);
  }
  expect(isCleanupCommand(["xcrun simctl --set /Users/devbox/set delete all"])).toBe(false);
});

test("even emergency cleanup leaves shared builds and package caches alone during a Mac job", async () => {
  const { host, home } = mac();
  host.cacheHome = home;
  host.xcodeData = join(home, "Library/Developer/Xcode/DerivedData");
  host.freeBytes = () => FLOOR - 1;
  const paths = ["Library/Caches/CocoaPods/Pods", "Library/Caches/org.swift.swiftpm/pkg", ".bun/install/cache/pkg", ".npm/_cacache/pkg", "Library/Developer/Xcode/DerivedData/App"];
  for (const path of paths) mkdirSync(join(home, path), { recursive: true });
  await host.step(host.agent(caller("T1")), { step: "run", args: ["sleep 30"], env: [], background: true });
  expect(await host.housekeep(Date.now() + 10 * DAY)).toEqual([]);
  expect(paths.every((path) => existsSync(join(home, path)))).toBe(true);
  await expect(host.room({ step: "run", args: ["xcodebuild"], env: [], background: false })).rejects.toThrow("floor");
  const cleaner = host.agent(caller("T2"));
  for (const command of ["pod cache clean --all", "rm -f $FLEETD_MAC_CACHE/input"]) {
    const cleanup = { step: "run" as const, args: [command], env: [], background: true };
    await expect(host.room(cleanup)).rejects.toThrow("job");
    await expect(host.step(cleaner, cleanup)).rejects.toThrow("job");
  }
  await expect(host.room({ step: "run", args: ["df -k"], env: [], background: false })).resolves.toBeUndefined();
});

test("a cache cleaner stays exclusive after its launch, even if the disk recovers", async () => {
  const { host } = mac();
  const cleaner = host.agent(caller("T1"));
  await host.step(cleaner, { step: "run", args: ["rm -f $FLEETD_MAC_CACHE/input"], env: [], background: true });
  await expect(host.step(host.agent(caller("T2")), { step: "run", args: ["true"], env: [], background: true })).rejects.toThrow("cleanup");
});

test("a recorded session build survives emergency, idle and stale cleanup", async () => {
  const { host, root } = mac();
  const now = Date.now();
  const session = folder(root, crypto.randomUUID(), 0, now);
  const consumer = host.agent(caller("T1"));
  writeFileSync(join(consumer.dir, ".derived-data"), `${session}/DerivedData\n`);
  host.freeBytes = () => FLOOR - 1;
  for (const age of [0, 2 * 3600_000, 10 * DAY]) {
    await host.housekeep(now + age);
    expect(existsSync(join(session, "DerivedData/Build/app.o"))).toBe(true);
  }
});

test("a build recorded by another task keeps its ended owner's folder through confirmation", async () => {
  const { host, root } = mac();
  const owner = folder(root, "T1", 2 * ENDED_QUIET);
  const consumer = folder(root, "T2");
  expect(await host.prepareEnded(["T1"])).toEqual(["T1"]);
  writeFileSync(join(consumer, ".derived-data"), `${owner}/DerivedData\n`);
  expect(await host.ended("T1")).toEqual([]);
  expect(existsSync(join(owner, "DerivedData/Build/app.o"))).toBe(true);
  writeFileSync(join(consumer, ".derived-data"), "");
  expect(await confirmEnded(host, ["T1"])).toEqual(["T1"]);
});

test("below the floor, room() frees caches first, allows the cleanup allowlist, and refuses other writes with plain detail", async () => {
  const { host, root, home } = mac();
  host.cacheHome = home;
  mkdirSync(join(home, "Library/Caches/CocoaPods/Pods"), { recursive: true });
  writeFileSync(join(home, "Library/Caches/CocoaPods/Pods/a"), "x");

  let free = 14e9;
  host.freeBytes = () => {
    // Clearing CocoaPods frees 4 GB (14 GB -> 18 GB), still under the 20 GB floor.
    return readdirSync(join(home, "Library/Caches/CocoaPods")).length === 0 ? 18e9 : free;
  };

  // A normal build command is refused after fleetd tries freeing caches, stating what it freed, what's left, and what may run.
  let err: { message: string; fix?: string } | undefined;
  try {
    await host.room({ step: "run", args: ["xcodebuild -scheme App"], env: [], background: false });
  } catch (e) {
    err = e as { message: string; fix?: string };
  }
  expect(err?.message).toContain("18.0 GB free");
  expect(err?.message).toContain("20.0 GB floor");
  expect(err?.message).toContain("fleetd freed CocoaPods cache (4.0 GB) first");
  expect(err?.fix).toContain("df, du");
  expect(err?.fix).toContain("xcrun simctl delete unavailable");
  expect(err?.fix).toContain("pnpm store prune");

  // Second refusal when nothing is left to free says so plainly.
  err = undefined;
  try {
    await host.room({ step: "run", args: ["xcodebuild -scheme App"], env: [], background: false });
  } catch (e) {
    err = e as { message: string; fix?: string };
  }
  expect(err?.message).toContain("18.0 GB free");
  expect(err?.message).toContain("found nothing left to free");

  // Allowed cleanup commands still pass room() below the floor (and even when the agent's repo has .freed).
  await expect(host.room({ step: "run", args: ["df -h /"], env: [], background: false })).resolves.toBeUndefined();
  await expect(host.room({ step: "run", args: ["xcrun simctl delete unavailable"], env: [], background: false })).resolves.toBeUndefined();
  await expect(host.room({ step: "run", args: ["rm -rf ~/Library/Developer/Xcode/DerivedData/*"], env: [], background: false })).resolves.toBeUndefined();

  const agent = host.agent(caller("T12"));
  writeFileSync(join(agent.dir, FREED), "");
  // Normal run still asks for mac push when .freed is present; cleanup command runs anyway.
  await expect(host.step(agent, { step: "run", args: ["echo hi"], env: [], background: false })).rejects.toThrow("freed for room");
  const [done] = (await host.step(agent, { step: "run", args: ["df -h /"], env: [], background: false })) as [{ job: number }, Uint8Array];
  expect(done.job).toBe(1);

  // If housekeeping frees enough to cross FLOOR, normal builds succeed immediately.
  await host.step(agent, { step: "logs", job: 1, offset: Number.MAX_SAFE_INTEGER });
  mkdirSync(join(home, "Library/Caches/CocoaPods/Pods"), { recursive: true });
  writeFileSync(join(home, "Library/Caches/CocoaPods/Pods/b"), "x");
  host.freeBytes = () => (readdirSync(join(home, "Library/Caches/CocoaPods")).length === 0 ? 25e9 : 18e9);
  await expect(host.room({ step: "run", args: ["xcodebuild -scheme App"], env: [], background: false })).resolves.toBeUndefined();
});

test("isCleanupCommand allows safe inspection and cache cleanup and rejects chaining, builds, and unsafe paths", () => {
  const home = "/Users/devbox";
  // Allowed commands
  for (const cmd of [
    ["df -h /"],
    ["df", "-h"],
    ["du -sh ~/Library/Caches/* 2>/dev/null"],
    ["xcrun simctl list devices"],
    ["xcrun simctl delete unavailable"],
    ["pnpm store prune"],
    ["npm cache clean --force"],
    ["pod cache clean --all"],
    ["bun pm cache rm"],
    ["yarn cache clean"],
    ["brew cleanup --prune=all"],
    ["rm -rf ~/Library/Developer/Xcode/DerivedData/*"],
    ["rm -rf ~/Library/Developer/CoreSimulator/Caches"],
    ["rm -rf ~/Library/Logs/CoreSimulator/*"],
    ["rm -rf ~/Library/Caches/CocoaPods"],
    ["rm -rf ~/Library/Caches/pnpm/*"],
    ["rm -rf ~/Library/pnpm/store"],
    ["rm -rf ~/.npm/_cacache ~/.bun/install/cache"],
    [`rm -rf ${home}/Library/Caches/Homebrew`],
    ['rm -rf "$FLEETD_MAC_DERIVED_DATA"/*'],
    ["rm -rf $FLEETD_MAC_CACHE"],
  ]) {
    expect(isCleanupCommand(cmd, home)).toBe(true);
  }
  // Refused commands: builds, chaining, redirections, subshells, zsh glob qualifiers, user files, Xcode, Archives, active devices, traversal.
  for (const cmd of [
    ["xcodebuild -scheme App"],
    ["pnpm install"],
    ["df -h && xcodebuild"],
    ["df -h; rm -rf ~/Documents"],
    ["df -h | head"],
    ["df $(whoami)"],
    ["df `whoami`"],
    ["df -h > /tmp/out"],
    ["du -sh ~/*(e:'touch /tmp/x':)"],
    ["rm -rf ~/.npm/*(e:'xcodebuild':)"],
    ["xcrun simctl delete all"],
    ["xcrun simctl runtime delete all"],
    ["rm -rf ~/Documents"],
    ["rm -rf ~/Library/Developer/Xcode/Archives"],
    ["rm -rf /Applications/Xcode.app"],
    ["rm -rf ~/Library/Developer/CoreSimulator/Devices"],
    ["rm -rf ~/Library/Caches"],
    ["rm -rf ~/Library/Caches/*"],
    ["rm -rf ~/Library/Caches/com.apple.Safari"],
    ["rm -rf ~/work/T42/DerivedData"],
    ["rm -rf ~/Library/Caches/CocoaPods/../../Documents"],
    ["rm -rf ~/Library/Caches/$TARGET"],
    ["rm -rf ~/Library/Developer/Xcode/DerivedData/{../Archives,foo}"],
    ['rm -rf "$FLEETD_MAC_DERIVED_DATA"/../repo'],
    ["rm -rf ~"],
    ["rm -rf /"],
  ]) {
    expect(isCleanupCommand(cmd, home)).toBe(false);
  }
});

test("when a task ends, fleetd prunes that task's own DerivedData and created simulators while leaving another running task's untouched", async () => {
  const { host, root, home } = mac();
  const now = Date.now();
  const xcodeData = join(home, "Library/Developer/Xcode/DerivedData");
  host.xcodeData = xcodeData;

  const t1Dir = folder(root, "T12", 2 * ENDED_QUIET, now);
  const t2Dir = folder(root, "T120", 0, now);
  // Per-task DerivedData: custom path recorded by xcodebuild + task-named folder in Xcode's DerivedData + shared path with running T120.
  const t1CustomDd = join(xcodeData, "CustomBuild-abc");
  const sharedDd = join(xcodeData, "SharedBuild-xyz");
  const t1NamedDd = join(xcodeData, "App-T12-xyz");
  const t2NamedDd = join(xcodeData, "App-T120-xyz");
  const userDocs = join(home, "Documents");
  for (const d of [t1CustomDd, sharedDd, t1NamedDd, t2NamedDd, userDocs]) {
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "file"), "x");
  }
  // T12 recorded a custom DerivedData path, a shared path also used by T120, and an unsafe path (which must be ignored).
  writeFileSync(join(t1Dir, ".derived-data"), `${t1CustomDd}\n${sharedDd}\n${userDocs}\n`);
  writeFileSync(join(t2Dir, ".derived-data"), `${sharedDd}\n`);

  const SIM_T12 = "11111111-AAAA-4BBB-8CCC-000000000012";
  const SIM_T12_CUSTOM_SET = "11111111-AAAA-4BBB-8CCC-000000000112";
  const SIM_T120 = "22222222-AAAA-4BBB-8CCC-000000000120";
  const SIM_PERSON = "33333333-AAAA-4BBB-8CCC-000000000999";
  writeFileSync(join(t1Dir, ".sims"), `\t${SIM_T12}\n/custom/set\t${SIM_T12_CUSTOM_SET}\n`);
  writeFileSync(join(t2Dir, ".sims"), `\t${SIM_T120}\n`);

  // Fake xcrun for pruneTaskSimulators to verify exact shutdown/delete calls and token matching.
  const callsLog = join(home, "xcrun-calls.log");
  const fakeXcrun = join(home, "fake-xcrun");
  const SIM_T12_NAMED = "11111111-AAAA-4BBB-8CCC-000000000212";
  const devicesJson = JSON.stringify({
    devices: {
      "com.apple.CoreSimulator.SimRuntime.iOS-18-0": [
        { udid: SIM_T12_NAMED, name: "Art-T12-iPhone" },
        { udid: SIM_T120, name: "Art-T120-iPhone" },
        { udid: SIM_PERSON, name: "iPhone 17" },
      ],
    },
  });
  writeFileSync(
    fakeXcrun,
    `#!/bin/sh\necho "$@" >> ${JSON.stringify(callsLog)}\nif [ "$2" = "list" ]; then printf '%s' ${JSON.stringify(devicesJson)}; fi\n`,
  );
  chmodSync(fakeXcrun, 0o755);

  host.pruneTaskSims = (tasks, recorded, keep) => pruneTaskSimulators(tasks, recorded, keep, fakeXcrun);

  expect(await confirmEnded(host, ["T12"], now)).toEqual(["T12"]);

  // T12's folder, custom DerivedData, and task-named DerivedData are gone.
  expect(existsSync(t1Dir)).toBe(false);
  expect(existsSync(t1CustomDd)).toBe(false);
  expect(existsSync(t1NamedDd)).toBe(false);
  // T120 (running), shared DerivedData still used by T120, and user files stay untouched!
  expect(existsSync(t2Dir)).toBe(true);
  expect(existsSync(t2NamedDd)).toBe(true);
  expect(existsSync(sharedDd)).toBe(true);
  expect(existsSync(userDocs)).toBe(true);

  const calls = readFileSync(callsLog, "utf8").trim().split("\n");
  expect(calls).toContain(`simctl shutdown ${SIM_T12}`);
  expect(calls).toContain(`simctl delete ${SIM_T12}`);
  expect(calls).toContain(`simctl --set /custom/set shutdown ${SIM_T12_CUSTOM_SET}`);
  expect(calls).toContain(`simctl --set /custom/set delete ${SIM_T12_CUSTOM_SET}`);
  expect(calls).toContain(`simctl shutdown ${SIM_T12_NAMED}`);
  expect(calls).toContain(`simctl delete ${SIM_T12_NAMED}`);
  // Neither T120's simulator nor the person's simulator is touched.
  expect(calls.join("\n")).not.toContain(SIM_T120);
  expect(calls.join("\n")).not.toContain(SIM_PERSON);
});

test("SDK-qualified and implicit builds wait for admission, unlike Xcode queries", () => {
  const run = (shim: string, ...args: string[]) => Bun.spawnSync([
    "/bin/sh", "-c", shim.replaceAll("/usr/bin/xcodebuild", "/bin/true").replaceAll("/usr/bin/xcrun", "/bin/true"), "shim", ...args,
  ], { env: { FLEETD_MAC_BUILD_SLOT: "/bin/false" } }).exitCode;
  expect(run(XCRUN, "--sdk", "iphonesimulator", "xcodebuild", "-scheme", "Example", "build")).toBe(1);
  expect(run(XCODEBUILD, "-configuration", "Debug")).toBe(1);
  expect(run(XCRUN, "--toolchain", "default", "xcodebuild", "-showBuildSettings")).toBe(0);
  expect(run(XCRUN, "--sdk", "iphonesimulator", "--find", "xcodebuild")).toBe(0);
  expect(run(XCRUN, "--sdk", "iphonesimulator", "xcodebuild", "test-without-building")).toBe(0);
});

test("SDK-qualified target builds take a slot without a scheme-only DerivedData option", () => {
  const args = ["--sdk", "iphonesimulator", "xcodebuild", "-project", "Example.xcodeproj", "-target", "Example", "build"];
  const admitted = Bun.spawnSync(["/bin/sh", "-c", XCRUN, "shim", ...args], {
    env: { FLEETD_MAC_BUILD_SLOT: "/bin/echo", FLEETD_MAC_DERIVED_DATA: "/agent/DerivedData" },
  });
  expect(admitted.stdout.toString().trim()).toBe(`/usr/bin/xcrun ${args.join(" ")}`);
});

test("simctl boots hold a disk reservation through bootstatus, including custom device sets", () => {
  const home = tempHome();
  cleanups.push(home.done);
  const slot = join(home.dir, "slot.ts");
  const device = "12345678-ABCD-4321-1234-0123456789AB";
  const heavy = join(import.meta.dir, "../src/node/heavy_slots.ts");
  writeFileSync(slot, `#!${process.execPath}
    import { main } from ${JSON.stringify(heavy)};
    process.exit(await main(["--slots", "2", ${JSON.stringify(home.dir)}, ...process.argv.slice(2)], () => 24e9));
  `, { mode: 0o755 });
  const run = (...args: string[]) => Bun.spawnSync(["/bin/sh", "-c", XCRUN.replaceAll("/usr/bin/xcrun", "/bin/echo"), "shim", ...args], {
    env: { FLEETD_MAC_BUILD_SLOT: slot, FLEETD_MAC_SIM: device },
  });
  const prefix = ["--sdk", "iphonesimulator", "simctl", "--set", "/a b"];
  const release = reserveMacDisk(home.dir, "boot", () => 26e9);
  try {
    for (const command of [["boot", device], ["bootstatus", device, "-b"]]) {
      const refused = run("simctl", ...command);
      expect(refused.stderr.toString()).toContain("4.0 GB reserved");
      expect(refused.stdout.toString()).toBe("");
    }
    expect(run("simctl", "bootstatus", device).exitCode).toBe(0);
  } finally {
    release();
  }
  const boot = run(...prefix, "boot", "booted", "--arch=arm64");
  expect(boot.stdout.toString().trim().split("\n")).toEqual([
    `${prefix.join(" ")} boot ${device} --arch=arm64`, `${prefix.join(" ")} bootstatus ${device}`,
  ]);
  expect(run("simctl", "bootstatus", device, "-b").stdout.toString().trim()).toBe(`simctl bootstatus ${device} -b`);
});

test("XCODEBUILD and XCRUN wrappers record per-task custom -derivedDataPath and created simulators", () => {
  const home = tempHome();
  cleanups.push(home.done);
  const taskDir = join(home.dir, "T55");
  mkdirSync(taskDir, { recursive: true });

  // Fake xcodebuild
  const realXb = join(home.dir, "xb-real");
  writeFileSync(realXb, "#!/bin/sh\necho ok\n");
  chmodSync(realXb, 0o755);
  const xbShim = join(home.dir, "xcodebuild");
  writeFileSync(xbShim, XCODEBUILD.replaceAll("/usr/bin/xcodebuild", realXb));
  chmodSync(xbShim, 0o755);

  const ddPath = join(home.dir, "Library/Developer/Xcode/DerivedData/MyArtBuild");
  const r1 = Bun.spawnSync([xbShim, "build", "-scheme", "App", "-derivedDataPath", ddPath], {
    env: { PATH: "/usr/bin:/bin", FLEETD_MAC_DIR: taskDir, FLEETD_MAC_DERIVED_DATA: join(taskDir, "DerivedData") },
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(r1.exitCode).toBe(0);
  expect(readRecordedDerivedData(taskDir)).toEqual([ddPath]);

  // Fake xcrun returning a created UDID
  const CREATED = "AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE";
  const realXc = join(home.dir, "xc-real");
  writeFileSync(realXc, `#!/bin/sh\necho "${CREATED}"\n`);
  chmodSync(realXc, 0o755);
  const xcShim = join(home.dir, "xcrun");
  writeFileSync(xcShim, XCRUN.replaceAll("/usr/bin/xcrun", realXc));
  chmodSync(xcShim, 0o755);

  mkdirSync(join(taskDir, "bin"));
  symlinkSync(xbShim, join(taskDir, "bin/xcodebuild"));
  const wrapped = Bun.spawnSync([xcShim, "xcodebuild", "build", "-scheme", "Example"], {
    env: { PATH: "/usr/bin:/bin", FLEETD_MAC_DIR: taskDir, FLEETD_MAC_BUILD_SLOT: "/bin/echo" },
    stdout: "pipe",
  });
  expect(wrapped.stdout.toString()).toContain(`${realXb} build -scheme Example`);

  const r2 = Bun.spawnSync([xcShim, "simctl", "create", "ArtSim", "iPhone-17"], {
    env: { PATH: "/usr/bin:/bin", FLEETD_MAC_DIR: taskDir },
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(r2.exitCode).toBe(0);
  expect(r2.stdout.toString().trim()).toBe(CREATED);

  const r3 = Bun.spawnSync([xcShim, "simctl", "--set", "/tmp/simset", "clone", CREATED, "ArtSim2"], {
    env: { PATH: "/usr/bin:/bin", FLEETD_MAC_DIR: taskDir },
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(r3.exitCode).toBe(0);
  expect(readRecordedSims(taskDir)).toEqual([
    { set: "", udid: CREATED },
    { set: "/tmp/simset", udid: CREATED },
  ]);

  expect(matchesTaskToken("App-T12", "T12")).toBe(true);
  expect(matchesTaskToken("App-T120", "T12")).toBe(false);
  expect(isSafeTaskDerivedData(ddPath, taskDir, join(home.dir, "Library/Developer/Xcode/DerivedData"))).toBe(true);
  expect(isSafeTaskDerivedData(join(home.dir, "Documents"), taskDir, join(home.dir, "Library/Developer/Xcode/DerivedData"))).toBe(false);
});
