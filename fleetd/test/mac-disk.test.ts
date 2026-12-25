// The agents' Mac keeps room (W827, Nov 22: 1.1 GB left and every iOS build failing; W890, Nov 26: 127 MB left and
// every `mac run` dying on its own log): ended tasks' folders go when the hub says so and their jobs have ended,
// builds land in the agent's own DerivedData, caches and idle sessions go while the disk is short, a step that writes
// makes room first and is refused plainly under the floor, job logs are capped, and the doctor warns.
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  ENDED_JOBS_QUIET,
  ENDED_QUIET,
  eraseIdleSims,
  FLOOR,
  Host,
  isCleanupCommand,
  isSafeTaskDerivedData,
  matchesTaskToken,
  plainRm,
  pruneTaskSimulators,
  PURGE,
  PURGE_AGAIN,
  readRecordedDerivedData,
  readRecordedSims,
  relieve,
  ROOM_FREE,
  sweep,
  XCODEBUILD,
  XCRUN,
} from "../src/node/mac_tool/host.ts";
import { NodeBoxKey } from "../src/node/identity.ts";
import { openAnswer, sealStep } from "../src/node/mac_tool/protocol.ts";
import { publicKeyOf } from "../src/shared/sealed_box.ts";
import { Desktops } from "../src/node/desktop/index.ts";
import type { Screen } from "../src/node/desktop/screen.ts";
import { host as macHost } from "../src/node/mac_tool/index.ts";
import { answerAsk, BUILD_ROOM, holdersPath, reserveBuild, reservedBytes, reserveMacBoot, reserveMacDisk } from "../src/node/mac_tool/disk.ts";
import { PURGE_SCRIPT, workRoot } from "../src/node/mac_tool/spotlight.ts";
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

async function confirmEnded(host: Host, tasks: string[], now = Date.now()): Promise<string[]> {
  const gone: string[] = [];
  for (const task of await host.prepareEnded(tasks, now)) gone.push(...await host.ended(task, now));
  return gone;
}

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

test("below the build line, tools' idle caches in ~/.cache go, never one written lately or open, job or not", async () => {
  const home = tempHome();
  cleanups.push(home.done);
  const root = join(home.dir, "work");
  mkdirSync(root, { recursive: true });
  const now = Date.now();
  const cache = (name: string, ageMs: number) => {
    const dir = join(home.dir, ".cache", name);
    mkdirSync(join(dir, "sdk"), { recursive: true });
    writeFileSync(join(dir, "sdk", "a.jar"), "x");
    const at = (now - ageMs) / 1000;
    for (const p of [join(dir, "sdk"), dir]) utimesSync(p, at, at);
    return dir;
  };
  const stale = cache("android-sdk", 11 * DAY);
  const open = cache("huggingface", 11 * DAY);
  const fresh = cache("node", 60_000);
  const openFiles = async () => `p10\0n/usr/bin/tool\0n${open}/model.bin\0`;
  const sweepAt = (free: number, busyJobs = new Set<string>()) =>
    relieve(root, undefined, busyJobs, () => free, now, { cacheHome: home.dir, openFiles, busyJobs });
  // Above the build line they stay: builds still start.
  expect(await sweepAt(27e9)).toEqual([]);
  expect(existsSync(stale)).toBe(true);
  // Below it, with an agent's job running: the idle one nothing has open is emptied. The folder stays, so a job's
  // HOME linking its own `.cache/<tool>` to it still finds it and fills it again.
  const agentHome = join(root, "T1", "home");
  mkdirSync(join(agentHome, ".cache"), { recursive: true });
  symlinkSync(stale, join(agentHome, ".cache", "android-sdk"));
  expect(await sweepAt(24.9e9, new Set(["T1"]))).toEqual(["~/.cache/android-sdk"]);
  expect(readdirSync(stale)).toEqual([]);
  mkdirSync(join(agentHome, ".cache", "android-sdk", "sdk"), { recursive: true });
  expect(existsSync(join(open, "sdk", "a.jar"))).toBe(true);
  expect(existsSync(join(fresh, "sdk", "a.jar"))).toBe(true);
  // An unreadable list of open files keeps them all.
  cache("android-sdk", 11 * DAY);
  expect(await relieve(root, undefined, new Set(), () => 24.9e9, now, { cacheHome: home.dir })).toEqual([]);
  expect(existsSync(join(stale, "sdk", "a.jar"))).toBe(true);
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

test("under pressure an unrelated Mac job no longer strands a confirmed ended build", async () => {
  const { host, root, home } = mac();
  host.cacheHome = home;
  const owner = folder(root, "T1", 2 * ENDED_QUIET);
  const pending = folder(root, "T2", 2 * ENDED_QUIET);
  const consumer = host.agent(caller("T10"));
  const live = folder(root, consumer.name);
  await host.step(consumer, { step: "run", args: ["sleep 30 && ls ../T2/DerivedData"], env: [], background: true });
  host.freeBytes = () => 22e9;
  for (const files of [undefined, "", `p10\0n${owner}\0`, `p10\0n${owner}/DerivedData/Build/app.o\0`]) {
    host.listOpenFiles = async () => files;
    expect(await confirmEnded(host, ["T1"])).toEqual([]);
  }
  host.listOpenFiles = async () => {
    writeFileSync(join(live, ".derived-data"), `${owner}/DerivedData\n`);
    return `p10\0n${live}/repo\0`;
  };
  expect(await confirmEnded(host, ["T1"])).toEqual([]);
  host.listOpenFiles = async () => `p10\0n${live}/repo\0`;
  const alias = join(live, "shared-build");
  symlinkSync(join(owner, "DerivedData"), alias);
  writeFileSync(join(live, ".derived-data"), `${alias}\n`);
  expect(await confirmEnded(host, ["T1"])).toEqual([]);
  writeFileSync(join(live, ".derived-data"), "");
  expect(await confirmEnded(host, ["T1", "T2", "T10"])).toEqual(["T1"]);
  expect(existsSync(owner)).toBe(false);
  expect(existsSync(pending)).toBe(true);
  expect(existsSync(join(live, "DerivedData/Build/app.o"))).toBe(true);
});

test("with a job running, every confirmed ended task's folder goes, past 30 GB and the reserved build too", async () => {
  const { host, root, home } = mac();
  host.cacheHome = home;
  const first = folder(root, "T1", 2 * ENDED_QUIET);
  const second = folder(root, "T2", 2 * ENDED_QUIET);
  folder(root, "T3", 2 * ENDED_QUIET);
  host.freeBytes = () => 22e9 + (existsSync(first) ? 0 : 9e9) + (existsSync(second) ? 0 : 6e9);
  host.listOpenFiles = async () => "p10\0n/usr/bin/tool\0";
  cleanups.push(reserveMacDisk(home, "build", () => 36e9));
  await host.step(host.agent(caller("T4")), { step: "run", args: ["sleep 30"], env: [], background: true });
  expect(await confirmEnded(host, ["T1", "T2", "T3"])).toEqual(["T1", "T2", "T3"]);
  reserveMacDisk(home, "build", () => host.free())();
});

test.each(["direct", "absolute link", "relative link"])("a job protects a named product across adoption without recording its value: %s", async (kind) => {
  const { host, root, home } = mac();
  const owner = folder(root, "T101", 2 * ENDED_QUIET);
  const product = join(owner, "DerivedData/Build/app.o");
  const live = host.agent(caller("T102"));
  const cwd = join(live.dir, "repo");
  mkdirSync(cwd);
  symlinkSync(join(owner, "DerivedData/Build"), join(cwd, "shared-build"));
  const alias = "shared-build/app.o";
  const value = kind === "direct" ? product : kind === "absolute link" ? join(cwd, alias) : alias;
  await host.step(live, { step: "run", args: ['sleep 30 && cat "$PRODUCT"'], env: [{ name: "PRODUCT", value }], background: true });
  const record = readFileSync(join(live.dir, "jobs/1.json"), "utf8");
  expect(record).not.toContain(value);
  expect(record).not.toContain(product);
  const check = async (current: Host) => {
    current.cacheHome = home;
    current.freeBytes = () => 22e9;
    current.listOpenFiles = async () => `p10\0n${live.dir}\0`;
    folder(root, "T103", 2 * ENDED_QUIET);
    expect(await confirmEnded(current, ["T101", "T103"])).toEqual(["T103"]);
    expect(existsSync(product)).toBe(true);
  };
  await check(host);
  host.stop();
  const next = new Host(root, new NodeBoxKey(crypto.getRandomValues(new Uint8Array(32))));
  cleanups.push(() => next.stop());
  next.adoptJobs();
  await check(next);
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

/** A Mac below its floor, whose person's home is `home`; `run` sends agent T1's command sealed, and waits for its exit
 * code or its refusal. */
function fullMac() {
  const home = tempHome();
  const person = process.env.HOME;
  process.env.HOME = home.dir;
  const secret = crypto.getRandomValues(new Uint8Array(32));
  const host = new Host(join(home.dir, "work"), new NodeBoxKey(secret));
  cleanups.push(home.done, () => (process.env.HOME = person), () => (host.endJobs(), host.stop()));
  host.cacheHome = home.dir;
  host.freeBytes = () => 1e9;
  const agent = host.agent(caller("T1"));
  mkdirSync(join(agent.dir, "repo"));
  const run = async (line: string) => {
    const step = { step: "run" as const, args: [line], env: [], background: false };
    const envelope = { thread: "t-T1", nonce: crypto.randomUUID(), atMs: Date.now(), answerKey: Buffer.alloc(32, 1).toString("base64"), step };
    const { sealed } = await host.answer({ id: "c", caller: caller("T1"), sealed: sealStep(publicKeyOf(secret), envelope) } as Parameters<Host["answer"]>[0]);
    const [answer] = openAnswer(new Uint8Array(32).fill(1), sealed!)!;
    if (answer.error) return answer.error.fix;
    const end = join(agent.dir, "jobs", `${(answer.done as { job: number }).job}.end`);
    while (!existsSync(end)) await Bun.sleep(5);
    return Number(readFileSync(end, "utf8"));
  };
  /** A file at `path`, its folders made. */
  const file = (path: string) => (mkdirSync(join(path, ".."), { recursive: true }), writeFileSync(path, "x"), path);
  return { host, home: home.dir, agent, run, file };
}

test("below the floor an agent still deletes in its own folder, also while a Mac job runs", async () => {
  const { host, home, agent, run, file } = fullMac();
  const builds = ["repo/apps/mobile/.one/native", "home/.one/native", "home/builders"].map((p) => join(agent.dir, p));
  const kept = file(join(home, "shared/f"));
  for (const dir of builds) symlinkSync(join(home, "shared"), join(file(join(dir, "ios/f")), "../link"));
  await host.step(host.agent(caller("T2")), { step: "run", args: ["sleep 30"], env: [], background: true });
  expect(await run(`rm -rf apps/mobile/.one/native ~/.one/native not/there ${builds[2]}`)).toBe(0);
  expect(builds.filter((dir) => existsSync(dir))).toEqual([]);
  expect(existsSync(kept)).toBe(true);
  // Anything chained to it still meets the floor, and the refusal says what runs.
  expect(await run("rm -rf apps/mobile/.one/native && xcodebuild")).toContain("nothing chained to it");
});

test("a delete let through below the floor removes nothing outside the agent's folder", async () => {
  const { home, agent, run, file } = fullMac();
  const kept = [".gradle/f", "Library/Developer/Xcode/Archives/f", "shared/build/f", "work/T2/out/f", "work/T12/out/f"].map((p) => file(join(home, p)));
  // Two first jobs at once: the home they make links to the person's folders.
  const archives = "rm -rf ~/Library/Developer/Xcode/Archives";
  expect(await Promise.all([run(archives), run(archives)])).toEqual([1, 1]);
  // A link goes, never what it names, and with a last slash only a folder does; no setup file of the agent's home is read.
  const source = file(join(agent.dir, "repo/source"));
  expect(await run("rm -rf ~/.gradle/ source/")).toBe(1);
  expect(await run("rm -rf ~/.gradle not/there/")).toBe(0);
  expect(existsSync(join(agent.dir, "home/.gradle"))).toBe(false);
  expect(await run("rm -rf ./")).toContain("full path");
  expect(existsSync(source)).toBe(true);
  for (const f of [".zshenv", ".zprofile"]) writeFileSync(join(agent.dir, "home", f), `cd ${join(home, "shared")}\n`);
  const build = file(join(agent.dir, "repo/build/f"));
  expect(await run("rm -rf ./build/")).toBe(0);
  expect(existsSync(build)).toBe(false);
  for (const name of ["~", "$HOME", "link"]) symlinkSync(join(home, "shared"), join(agent.dir, "repo", name));
  for (const name of ["~", "$HOME"]) expect(await run(`rm -rf '${name}/build'`)).toContain("full path with no quotes");
  for (const path of ["link/build", agent.dir, join(home, "work/T2/out"), `${agent.dir}2/out`]) expect([path, await run(`rm -rf ${path}`)]).toEqual([path, 1]);
  expect(kept.filter((f) => !existsSync(f))).toEqual([]);
});

test("a folder swapped for a link between the check and the delete leads nowhere else", () => {
  const { home, agent, file } = fullMac();
  const [own, shared] = [file(join(agent.dir, "repo/ios/build/f")), file(join(home, "shared/build/f"))];
  const ios = join(agent.dir, "repo/ios");
  const child = Bun.spawnSync([process.execPath, "-e", `
    import { renameSync, rmSync, symlinkSync } from "node:fs";
    import { enterOwn } from ${JSON.stringify(join(import.meta.dir, "../src/node/mac_tool/job.ts"))};
    const name = enterOwn(${JSON.stringify(agent.dir)}, ${JSON.stringify(join(ios, "build"))});
    renameSync(${JSON.stringify(ios)}, ${JSON.stringify(`${ios}-moved`)});
    symlinkSync(${JSON.stringify(join(home, "shared"))}, ${JSON.stringify(ios)});
    rmSync(name, { recursive: true });
  `]);
  expect(child.exitCode).toBe(0);
  expect([existsSync(own.replace("/ios/", "/ios-moved/")), existsSync(shared)]).toEqual([false, true]);
});

test("only an rm that a shell could read one way is carried out without one", () => {
  const paths = (line: string) => plainRm({ args: [line] })?.paths;
  expect(plainRm({ args: ["rm", "-rf", "ios/build ~/a $HOME/b ./c /d/e.f"] })).toEqual({ paths: ["ios/build", "~/a", "$HOME/b", "./c", "/d/e.f"], recursive: true, force: true });
  for (const line of [
    "rm", "rm -rf", "rm -rf --no-preserve-root /x", "xcodebuild a", "rm -rf a && b", "rm -rf a;b", "rm -rf a|b", "rm -rf a&b", "rm -rf a\nb",
    "rm -rf $(b)", "rm -rf `b`", "rm -rf a >b", "rm -rf 'a'", 'rm -rf "a"', "rm -rf \\~/a", "rm -rf a/*", "rm -rf a?", "rm -rf [a]", "rm -rf {a,b}",
    "rm -rf ~", "rm -rf ~b/c", "rm -rf =ls", "rm -rf $OTHER/a", "rm -rf a/$HOME/b", "rm -rf ${HOME}/a", "rm -rf ../a", "rm -rf a/../../b", "rm -rf a/.", "rm -rf .", "rm -rf ./", "rm -rf .//", "rm -rf ././", "rm -rf ./.", "rm -rf ~/./", "rm -rf ~//", "rm -rf /",
  ]) {
    expect([line, paths(line)]).toEqual([line, undefined]);
  }
  expect(plainRm({ args: ["rm -rf ~/a"], env: [{ name: "HOME", value: "/b" }] })).toBeUndefined();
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

// Dec 22: a build needs 27 GB (the floor and its own 7 GB), but with 20-27 GB free and some job always running the
// sweep freed nothing, so builds sat refused for hours. Now a step short of the build line waits for a sweep that
// frees shared caches and builds no running job has open, and keeps the ones in use.
test("a step short of the build line reclaims shared caches and idle builds during an unrelated job, keeping those in use", async () => {
  const { host, home } = mac();
  host.cacheHome = home;
  const xcodeData = join(home, "Library/Developer/Xcode/DerivedData");
  host.xcodeData = xcodeData;
  const old = (Date.now() - 2 * 3600_000) / 1000;
  const make = (rel: string) => {
    const dir = join(home, rel);
    mkdirSync(join(dir, "Build"), { recursive: true });
    writeFileSync(join(dir, "Build/a.o"), "x");
    return dir;
  };
  const pods = make("Library/Caches/CocoaPods");
  const idle = make("Library/Developer/Xcode/DerivedData/Idle-abc");
  const live = make("Library/Developer/Xcode/DerivedData/Live-abc");
  const fresh = make("Library/Developer/Xcode/DerivedData/Fresh-abc");
  for (const dir of [pods, join(pods, "Build"), idle, live]) utimesSync(dir, old, old);
  host.freeBytes = () => 24e9 + (existsSync(join(pods, "Build")) ? 0 : 2e9) + (existsSync(idle) ? 0 : 2e9);
  host.listOpenFiles = async () => `p10\0n${live}/Build/a.o\0`;
  await host.step(host.agent(caller("T1")), { step: "run", args: ["sleep 30"], env: [], background: true });
  await host.room({ step: "run", args: ["xcodebuild"], env: [], background: false });
  expect(existsSync(join(pods, "Build"))).toBe(false);
  expect(existsSync(idle)).toBe(false);
  expect(existsSync(live)).toBe(true);
  expect(existsSync(fresh)).toBe(true);
  // A build now fits: 28 GB free is above the 27 GB line.
  reserveMacDisk(home, "build", () => host.free())();
});

test("a build still short after the sweep is told what holds the space", async () => {
  const { host, root, home } = mac();
  host.cacheHome = home;
  host.holdersFile = holdersPath(home);
  host.holderMin = 0;
  host.freeBytes = () => 22e9;
  const busy = host.agent(caller("T1"));
  writeFileSync(join(busy.dir, "tmp/blob"), "x".repeat(64 * 1024));
  folder(root, "T2");
  await host.step(busy, { step: "run", args: ["sleep 30"], env: [], background: true });
  await host.housekeep();
  for (let i = 0; i < 100 && !existsSync(host.holdersFile); i++) await Bun.sleep(20);
  let refusal = "";
  try {
    reserveMacDisk(home, "build", () => host.free());
  } catch (error) {
    refusal = (error as Error).message;
  }
  expect(refusal).toContain("needs 7.0 GB above the 20.0 GB floor");
  expect(refusal).toContain("What holds the space: T1's folder (in use)");
  expect(refusal).toContain("T2's folder (kept until its task ends)");
  host.freeBytes = () => 40e9;
  // Room again: the note goes.
  await host.housekeep();
  for (let i = 0; i < 100 && existsSync(host.holdersFile); i++) await Bun.sleep(20);
  expect(existsSync(host.holdersFile)).toBe(false);
});

test("mac kill just before the relay starts a build prevents it from running", async () => {
  const { home } = mac();
  // Send the same group signal as the host at the last instant before the command joins the group.
  const relay = Bun.spawn([process.execPath, "-e", `
    import { main } from ${JSON.stringify(join(import.meta.dir, "../src/node/mac_tool/job.ts"))};
    const spawn = Bun.spawn;
    Bun.spawn = (...args) => {
      process.kill(-process.pid, "SIGTERM");
      return spawn(...args);
    };
    process.exit(await main(["build.log", "build.end"]));
  `], {
    cwd: home,
    detached: true,
    stdin: new Blob([JSON.stringify({ argv: ["touch", "started"], cwd: home, named: [], logMax: 1024 })]),
  });
  await relay.exited;
  expect(existsSync(join(home, "started"))).toBe(false);
  expect(relay.signalCode).toBe("SIGTERM");
});

test("an ended task's leftover background job is stopped and its folder removed once it has been quiet an hour", async () => {
  const { host, root } = mac();
  const agent = host.agent(caller("T1"));
  await host.step(agent, { step: "run", args: ["sleep 300"], env: [], background: true });
  const dir = join(root, "T1");
  const at = (Date.now() - 2 * ENDED_QUIET) / 1000;
  utimesSync(join(dir, ".used"), at, at);
  // Within the hour (a Monitor's wait, say) the job and its folder stay.
  expect(await confirmEnded(host, ["T1"])).toEqual([]);
  expect(existsSync(dir)).toBe(true);
  const quiet = (Date.now() - ENDED_JOBS_QUIET - 60_000) / 1000;
  utimesSync(join(dir, ".used"), quiet, quiet);
  expect(await confirmEnded(host, ["T1"])).toEqual(["T1"]);
  expect(existsSync(dir)).toBe(false);
});

/** A task's folder as hours of app work leave it: a checkout whose build output git ignores, a home with caches. */
function worked(root: string, name: string, usedMs: number) {
  const dir = folder(root, name, usedMs);
  const put = (rel: string, text = "x") => {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
    return join(dir, rel);
  };
  put("repo/.gitignore", "node_modules/\nios/Pods/\n.one/\n.env\ne2e-results/\nbuild/\n");
  const kept = [
    put("repo/src/app.ts"),
    put("repo/new-file.ts"),
    put("repo/.env"),
    put("repo/e2e-results/shot.png"),
    put("repo/build/result.xcresult"),
    put("repo/fixtures/Pods/tracked.txt"),
    put("DerivedData/Logs/Test/run.xcresult"),
    put("DerivedData/trial.xcresult/Info.plist"),
    put("DerivedData/TestResults/run.json"),
    put("DerivedData/Build/ProfileData/run.profdata"),
    put("repo/node_modules/pkg/edited.js"),
    put("repo/apps/mobile/node_modules/b.js"),
    put("repo/ios/Pods/Pod/edited.m"),
    put("out/screen.png"),
    put("jobs/1.log"),
    put("home/notes.md"),
  ];
  const output = [
    join(dir, "DerivedData/Build/app.o"),
    put("DerivedData/Index.noindex/store"),
    put("repo/apps/mobile/.one/native/app.o"),
    put("home/.one/native/installed/sdk"),
    put("home/Library/Caches/ReactNative/hermes"),
  ];
  for (const args of [["init", "-q"], ["add", ".gitignore", "src", "fixtures"]]) expect(Bun.spawnSync(["git", "-C", join(dir, "repo"), ...args]).exitCode).toBe(0);
  const at = (Date.now() - usedMs) / 1000;
  utimesSync(join(dir, ".used"), at, at);
  return { dir, kept, output, left: () => output.filter((path) => existsSync(path)) };
}

test("a build short of room gets a quiet open task's build output, longest unused first, never its work or results", async () => {
  const { host, root, home } = mac();
  host.cacheHome = home;
  const oldest = worked(root, "T1", 11 * 3600_000);
  const quiet = worked(root, "T2", 2 * ENDED_QUIET);
  const spare = worked(root, "T3", 1.5 * ENDED_QUIET);
  const persons = join(home, "person/caches/tool");
  mkdirSync(persons, { recursive: true });
  symlinkSync(join(home, "person/caches"), join(oldest.dir, "home/.npm"));
  mkdirSync(join(home, "person/caches/_cacache"));
  symlinkSync(persons, join(oldest.dir, "home/Library/Caches/pnpm"));
  // Dec 22: 22.6 GB free, builds refused, and all the room in the folders of tasks whose orders were still open.
  host.freeBytes = () => 22.6e9 + [oldest, quiet, spare].reduce((sum, t) => sum + (t.left().length ? 0 : 4e9), 0);
  host.listOpenFiles = async () => "p10\0n/usr/bin/tool\0";
  const builder = host.agent(caller("T9"));
  await host.step(builder, { step: "run", args: ["sleep 30"], env: [], background: true });
  await host.room({ step: "run", args: ["xcodebuild"], env: [], background: false });
  reserveMacDisk(home, "build", () => host.free())();
  expect(oldest.left()).toEqual([]);
  expect(quiet.left()).toEqual([]);
  // 30.6 GB is enough: the task used last keeps its output.
  expect(spare.left()).toEqual(spare.output);
  for (const task of [oldest, quiet, spare]) expect(task.kept.filter((path) => !existsSync(path))).toEqual([]);
  expect(existsSync(join(home, "person/caches/_cacache"))).toBe(true);
  expect(existsSync(join(oldest.dir, "home/Library/Caches/pnpm"))).toBe(true);

  // Its agent is told once, in the next job's log.
  const logs = async () => {
    const agent = host.agent(caller("T1"));
    const [run] = await host.step(agent, { step: "run", args: ["echo ran"], env: [], background: false });
    const job = (run as { job: number }).job;
    let text = "";
    for (let done = false; !done; ) {
      const [log] = await host.step(agent, { step: "logs", job, offset: text.length });
      text += Buffer.from((log as { dataB64: string }).dataB64, "base64").toString();
      done = (log as { done: boolean }).done;
    }
    return text;
  };
  const first = await logs();
  expect(first).toContain("DerivedData/Build");
  expect(first).toContain("home/.one/native");
  expect(first).toEndWith("ran\n");
  expect(await logs()).toBe("ran\n");
});

test("short of room, a task with a build running, a file open, a step just now or a job naming it keeps its output", async () => {
  const { host, root, home } = mac();
  host.cacheHome = home;
  const building = worked(root, "T1", 0);
  await host.step(host.agent(caller("T1")), { step: "run", args: ["sleep 30"], env: [], background: true });
  await host.step(host.agent(caller("T9")), { step: "run", args: ["sleep 30 && ls ../../T4/repo"], env: [], background: true });
  const old = (Date.now() - 11 * 3600_000) / 1000;
  utimesSync(join(building.dir, ".used"), old, old);
  const open = worked(root, "T2", 11 * 3600_000);
  const lately = worked(root, "T3", ENDED_QUIET / 2);
  const named = worked(root, "T4", 11 * 3600_000);
  const free = worked(root, "T5", 11 * 3600_000);
  host.freeBytes = () => 21e9;
  for (const files of [undefined, ""]) {
    // Without a list of open files nothing goes.
    host.listOpenFiles = async () => files;
    expect(await host.housekeep()).toEqual([]);
  }
  host.listOpenFiles = async () => `p10\0n${open.dir}/repo/apps/mobile/.one/native/app.o\0`;
  expect(await host.housekeep()).toEqual(["T5's build output"]);
  expect(free.left()).toEqual([]);
  for (const task of [building, open, lately, named]) expect(task.left()).toEqual(task.output);
  // With room for a build nothing goes at all.
  utimesSync(join(lately.dir, ".used"), old, old);
  host.freeBytes = () => 27e9;
  expect(await host.housekeep()).toEqual([]);
  expect(lately.left()).toEqual(lately.output);
});

test("a build that finds no room mid-job asks the node, which frees what others' reservations need too", async () => {
  const { home } = mac();
  let free = 28e9;
  const other = reserveMacDisk(home, "build", () => 40e9);
  cleanups.push(other);
  const asked: number[] = [];
  const node = setInterval(() => void answerAsk(home, async () => {
    asked.push(BUILD_ROOM + reservedBytes(home));
    free = 35e9;
  }), 20);
  cleanups.push(() => clearInterval(node));
  (await reserveBuild(home, () => free))();
  expect(asked).toEqual([34e9]);
  // None by the end, with no node to ask: refused then, and not before.
  free = 21e9;
  clearInterval(node);
  const said: string[] = [];
  const start = Date.now();
  const refused = expect(reserveBuild(home, () => free, (line) => said.push(line), { most: 1000, again: 50 })).rejects;
  await refused.toThrow(/21\.0 GB free, 7\.0 GB reserved\..*Deleting old build output in your own folder \(mac run 'rm -rf <full path>'\) makes room\./);
  expect(Date.now() - start).toBeGreaterThanOrEqual(1000);
  expect(said).toHaveLength(1);
});

test("a build folder holding test results at any depth stays whole, and one behind a link is never touched", async () => {
  const { host, root, home } = mac();
  host.cacheHome = home;
  const put = (path: string) => (mkdirSync(dirname(path), { recursive: true }), writeFileSync(path, "x"), path);
  const tested = worked(root, "T1", 11 * 3600_000);
  const linked = folder(root, "T2", 10 * 3600_000);
  const building = folder(root, "T3");
  const results = [
    put(join(tested.dir, "DerivedData/Build/Products/trial.xcresult/Info.plist")),
    put(join(tested.dir, "DerivedData/arm64-apple-ios-simulator.xcresult/Info.plist")),
  ];
  // A quiet task building into another's DerivedData, which that one has just used and has a file open in.
  const app = put(join(building, "DerivedData/Build/Products/App.app/Info.plist"));
  rmSync(join(linked, "DerivedData"), { recursive: true });
  symlinkSync(join(building, "DerivedData"), join(linked, "DerivedData"));
  // One link further in, to a folder outside every task's.
  const outside = put(join(home, "shared/Build/app.o"));
  const inner = folder(root, "T4", 9 * 3600_000);
  rmSync(join(inner, "DerivedData/Build"), { recursive: true });
  symlinkSync(join(home, "shared/Build"), join(inner, "DerivedData/Build"));
  host.freeBytes = () => 22.6e9;
  host.listOpenFiles = async () => `p10\0n${app}\0`;
  expect(await host.housekeep()).toEqual(["T1's build output"]);
  // Build holds results, so the app beside them stays too; the rest of the task's output goes.
  expect(tested.left()).toEqual([join(tested.dir, "DerivedData/Build/app.o")]);
  expect([...results, ...tested.kept, app, outside].filter((path) => !existsSync(path))).toEqual([]);
});

test("two builds short of room together both start: the second asks again once the first has reserved", async () => {
  const { host, root, home } = mac();
  host.cacheHome = home;
  host.listOpenFiles = async () => "p10\0n/usr/bin/tool\0";
  const tasks = ["T1", "T2", "T3"].map((name) => worked(root, name, 11 * 3600_000));
  const free = () => 22.6e9 + 4e9 * tasks.filter((t) => !t.left().length).length;
  host.freeBytes = free;
  const node = setInterval(() => void answerAsk(home, () => host.makeRoom(BUILD_ROOM + reservedBytes(home))), 20);
  cleanups.push(() => clearInterval(node));
  const wait = { most: 4000, again: 50 };
  const releases = await Promise.all([1, 2].map(() => reserveBuild(home, free, undefined, wait)));
  expect(reservedBytes(home)).toBe(14e9);
  for (const release of releases) release();
});

/** `host`'s node answers builds' asks for room, and ten seconds pass every 20 ms; how much passed so far. */
function tenSecondsATick(host: Host, home: string): () => number {
  const start = Date.now();
  let passed = 0;
  const clock = setInterval(() => setSystemTime(start + (passed += 10_000)), 20);
  const node = setInterval(() => void answerAsk(home, () => host.makeRoom(BUILD_ROOM + reservedBytes(home))), 20);
  cleanups.push(() => setSystemTime(), () => clearInterval(clock), () => clearInterval(node));
  return () => passed;
}

test("a build 0.08 GB short starts by itself when there is room ten minutes later", async () => {
  const { host, root, home } = mac();
  host.cacheHome = home;
  host.listOpenFiles = async () => "p10\0n/usr/bin/tool\0";
  // Dec 22, 23:07: the other build had just ended, so its 9 GB couldn't go yet; the build was refused after 3 minutes.
  const other = worked(root, "T1", 0);
  const free = () => (other.left().length ? 26.92e9 : 36e9);
  host.freeBytes = free;
  const until = new Date(Date.now() + 15 * 60_000).toISOString().slice(11, 14);
  const passed = tenSecondsATick(host, home);
  const said: string[] = [];
  (await reserveBuild(home, free, (line) => said.push(line)))();
  expect(passed()).toBeGreaterThanOrEqual(ENDED_QUIET);
  expect(passed()).toBeLessThan(15 * 60_000);
  expect(said).toHaveLength(1);
  expect(said[0]).toContain("26.9 GB free, 27.0 GB needed.");
  expect(said[0]).toContain(`waits until ${until}`);
  expect(said[0]).toContain("Deleting old build output in your own folder (mac run 'rm -rf <full path>') gets it going sooner.");
  expect(other.kept.filter((path) => !existsSync(path))).toEqual([]);
});

test("a build waits for a tool cache five minutes short of its hour, and one with room starts at once", async () => {
  const { host, root, home } = mac();
  mkdirSync(root, { recursive: true });
  host.cacheHome = home;
  host.listOpenFiles = async () => "p10\0n/usr/bin/tool\0";
  const cache = join(home, ".cache/android-sdk");
  const file = join(cache, "sdk.jar");
  mkdirSync(cache, { recursive: true });
  writeFileSync(file, Buffer.alloc(2e6, 42));
  const written = (Date.now() - 55 * 60_000) / 1000;
  for (const path of [file, cache]) utimesSync(path, written, written);
  const free = () => (existsSync(file) ? 26.999e9 : 27.001e9);
  host.freeBytes = free;
  const passed = tenSecondsATick(host, home);
  const said: string[] = [];
  (await reserveBuild(home, free, (line) => said.push(line)))();
  expect(passed()).toBeGreaterThanOrEqual(5 * 60_000);
  expect(passed()).toBeLessThan(15 * 60_000);
  expect(said).toHaveLength(1);
  // With room it says nothing and asks no one.
  (await reserveBuild(home, free, (line) => said.push(line)))();
  expect(said).toHaveLength(1);
  expect(existsSync(join(home, "mac/room-asked"))).toBe(false);
});

test("a build that finds no room for 15 minutes is refused then, with nothing running and nothing left to free", async () => {
  const { host, root, home } = mac();
  mkdirSync(root, { recursive: true });
  host.cacheHome = home;
  host.listOpenFiles = async () => "p10\0n/usr/bin/tool\0";
  const free = () => 26.92e9;
  host.freeBytes = free;
  const passed = tenSecondsATick(host, home);
  await expect(reserveBuild(home, free)).rejects.toThrow("26.9 GB free, 0.0 GB reserved. It waited 15 minutes for room. Deleting old build output");
  expect(passed()).toBeGreaterThanOrEqual(15 * 60_000);
  expect(passed()).toBeLessThan(20 * 60_000);
});

test("a build waiting for room asks the new node when the one sweeping for it stops", async () => {
  const { home } = mac();
  let free = 26.92e9;
  // The node takes the ask and stops before its sweep ends.
  let taken = false;
  const before = setInterval(() => void answerAsk(home, () => ((taken = true), new Promise(() => {}))), 20);
  cleanups.push(() => clearInterval(before));
  const build = reserveBuild(home, () => free, undefined, { most: 10_000, again: 100 });
  while (!taken) await Bun.sleep(20);
  clearInterval(before);
  // What a node does at its start (index.ts).
  rmSync(join(home, "mac/room-asked"));
  let asks = 0;
  const after = setInterval(() => void answerAsk(home, async () => {
    // The first sweep of the new node finds the room not free yet.
    if (++asks === 2) free = 28e9;
  }), 20);
  cleanups.push(() => clearInterval(after));
  (await build)();
  expect(asks).toBe(2);
});

test("a build that waits for room goes on when its agent's command ends, and ends unfollowed once its wait has run out", async () => {
  const { host, home } = mac();
  host.foregroundIdle = 1500;
  const agent = host.agent(caller("T1"));
  const slots = join(import.meta.dir, "../src/node/heavy_slots.ts");
  const script = join(home, "build.ts");
  const room = join(home, "room");
  // What the job goes on with after its build: a server it started, say.
  writeFileSync(script, `import { existsSync } from "node:fs";
import { main } from ${JSON.stringify(slots)};
await main(["--slots", "2", ${JSON.stringify(home)}, "/usr/bin/xcodebuild"], () => (existsSync(${JSON.stringify(room)}) ? 40e9 : 26.92e9)).catch(() => undefined);
await Bun.sleep(60_000);
`);
  await host.step(agent, { step: "run", args: [`'${process.execPath}' '${script}'`], env: [], background: false });
  await host.step(agent, { step: "run", args: ["sleep 30"], env: [], background: false });
  const running = async () => {
    const [ps] = await host.step(agent, { step: "ps" });
    return (ps as { jobs: { job: number; running: boolean }[] }).jobs.filter((j) => j.running).map((j) => j.job);
  };
  const ended = async (job: number) => {
    for (const end = Date.now() + 10_000; Date.now() < end && (await running()).includes(job); ) await Bun.sleep(100);
  };
  await ended(2);
  await Bun.sleep(1000);
  expect(await running()).toEqual([1]);
  const log = readFileSync(join(host.root, "T1/jobs/1.log"), "utf8");
  expect(log).toContain("fleetd: this build waits for disk space on the Mac: 26.9 GB free, 27.0 GB needed.");
  expect(log).toContain("follow it with mac logs <job> -f");
  expect(log.trim().split("\n")).toHaveLength(1);
  // It started early: its job still goes on until its wait would have run out, 15 minutes after it began.
  writeFileSync(room, "");
  const path = join(host.root, "T1/jobs/1.json");
  const record = JSON.parse(readFileSync(path, "utf8"));
  expect(record.waitsUntil).toBeGreaterThan(Date.now() + 14 * 60_000);
  expect(record.waitsUntil).toBeLessThanOrEqual(Date.now() + 15 * 60_000);
  writeFileSync(path, JSON.stringify({ ...record, waitsUntil: Date.now() }));
  await ended(1);
  expect(await running()).toEqual([]);
}, 30_000);

test("two builds in one job nobody follows both get their room, the second long after the first", async () => {
  const { host, home } = mac();
  host.foregroundIdle = 1000;
  const agent = host.agent(caller("T1"));
  const script = join(home, "two.ts");
  // /usr/bin/true stands in for xcodebuild. One build finds room after a second, the other three seconds later.
  writeFileSync(script, `import { main } from ${JSON.stringify(join(import.meta.dir, "../src/node/heavy_slots.ts"))};
const spawn = Bun.spawn;
Bun.spawn = ((_: string[], options: object) => spawn(["/usr/bin/true"], options)) as typeof Bun.spawn;
const start = Date.now();
let first = true;
const free = () => {
  const passed = Date.now() - start;
  if (passed > 4000) return 40e9;
  if (passed > 1000 && first) return (first = false), 27e9;
  return 26.92e9;
};
const build = () => main(["--slots", "2", ${JSON.stringify(home)}, "/usr/bin/xcodebuild"], free);
await Promise.all([1, 2].map(async () => console.log("build ended", await build(), "after", Date.now() - start > 4000 ? "4 s" : "1 s")));
`);
  await host.step(agent, { step: "run", args: [`'${process.execPath}' '${script}'`], env: [], background: false });
  const job = async () => ((await host.step(agent, { step: "ps" }))[0] as { jobs: { running: boolean; exit?: number }[] }).jobs[0]!;
  for (const end = Date.now() + 15_000; Date.now() < end && (await job()).running; ) await Bun.sleep(100);
  const log = readFileSync(join(host.root, "T1/jobs/1.log"), "utf8");
  expect(log.match(/this build waits for disk space/g)).toHaveLength(2);
  expect(log).toContain("build ended 0 after 1 s\nbuild ended 0 after 4 s\n");
  expect(readFileSync(join(host.root, "T1/jobs/1.end"), "utf8").trim()).toBe("0");
}, 30_000);

test("a task is in use from the moment its step arrives, also while a cleanup runs", async () => {
  const home = tempHome();
  const secret = crypto.getRandomValues(new Uint8Array(32));
  const host = new Host(join(home.dir, "work"), new NodeBoxKey(secret));
  cleanups.push(home.done, () => (host.endJobs(), host.stop()));
  host.cacheHome = home.dir;
  host.freeBytes = () => 22.6e9;
  const mine = worked(host.root, "T1", 11 * 3600_000);
  const other = worked(host.root, "T2", 10 * 3600_000);
  let nonce = 0;
  const run = () => {
    const step = { step: "run" as const, args: ["true"], env: [], background: false };
    const envelope = { thread: "t-T1", nonce: `n${nonce++}`, atMs: Date.now(), answerKey: Buffer.alloc(32, 1).toString("base64"), step };
    return host.answer({ id: "c", caller: caller("T1"), sealed: sealStep(publicKeyOf(secret), envelope) } as Parameters<Host["answer"]>[0]);
  };
  // Its own step starts the sweep.
  host.listOpenFiles = async () => "p10\0n/usr/bin/tool\0";
  await run();
  expect(mine.left()).toEqual(mine.output);
  expect(other.left()).toEqual([]);

  // A sweep that already looks at it: its step arrives before anything of it went.
  host.endJobs();
  for (const { jobs } of (host as unknown as { jobs: Map<string, { jobs: Map<number, unknown> }> }).jobs.values()) jobs.clear();
  const old = (Date.now() - 11 * 3600_000) / 1000;
  utimesSync(join(mine.dir, ".used"), old, old);
  let step: Promise<unknown> | undefined;
  host.listOpenFiles = async () => ((step ??= run()), "p10\0n/usr/bin/tool\0");
  await host.housekeep();
  expect(step).toBeDefined();
  await step;
  expect(mine.left()).toEqual(mine.output);
});

// Dec 25: macOS's search index held 20 to 36 GB of files agents had long deleted, and gave none of it back while
// fleetd kept the disk above its floor.
test("macOS is asked for its search index's space well before a build waits, and not again soon when that freed nothing", async () => {
  const { host } = mac();
  const now = Date.now();
  const asked: number[] = [];
  let free = ROOM_FREE;
  let gives = PURGE;
  host.freeBytes = () => free;
  host.purgeIndex = async (bytes) => {
    asked.push(bytes);
    free += gives;
    return gives;
  };
  const sweepAt = async (at: number) => {
    await host.housekeep(at);
    await host.purging;
  };
  await sweepAt(now);
  expect(asked).toEqual([]);
  // More than a build needs, and nothing else goes yet.
  free = 34e9;
  await sweepAt(now);
  expect(asked).toEqual([PURGE]);
  expect(free).toBe(39e9);
  gives = 0;
  await sweepAt(now + 1);
  expect(asked.length).toBe(2);
  await sweepAt(now + PURGE_AGAIN - 1);
  expect(asked.length).toBe(2);
  await sweepAt(now + PURGE_AGAIN + 1);
  expect(asked.length).toBe(3);
});

// Dec 25: the first sweep on the Mac freed 5 GB, read it as nothing and left the index alone for 6 hours.
test("space macOS goes on freeing after its call gave up waiting counts as freed", () => {
  const index = "com.apple.metadata.mds.cachedelete";
  const ask = (doneAfter: number) => {
    let waited = 0;
    const ObjC = { import() {}, bindFunction() {}, deepUnwrap: (value: unknown) => value };
    const $ = Object.assign((value: unknown) => value, {
      NSBundle: { bundleWithPath: () => ({ load: true }) },
      CacheDeleteCopyItemizedPurgeableSpaceWithInfo: () => ({ [index]: waited < doneAfter ? 12.4e9 : 7.4e9 }),
      CacheDeletePurgeSpaceWithInfoSync() {},
    });
    const run = new Function("ObjC", "$", "delay", `${PURGE_SCRIPT}; return run;`)(ObjC, $, (s: number) => (waited += s));
    return { freed: Number(run([String(PURGE)])), waited };
  };
  expect(ask(73)).toEqual({ freed: 5e9, waited: 80 });
  // Nothing to give: it stops looking.
  expect(ask(Infinity)).toEqual({ freed: 0, waited: 300 });
});

test("agents' folders move out of the Mac's search index while a job runs in them, their old paths still working", async () => {
  const home = tempHome();
  cleanups.push(home.done);
  const old = join(home.dir, "work");
  mkdirSync(join(old, "T1/repo"), { recursive: true });
  const job = Bun.spawn(["sh", "-c", `read go; echo here > made; echo there > ${join(old, "T1/repo/named")}`], { cwd: join(old, "T1/repo"), stdin: "pipe" });
  const root = workRoot(home.dir);
  expect(root).toBe(join(home.dir, "work.noindex"));
  expect(readlinkSync(old)).toBe(root);
  job.stdin.write("go\n");
  await job.stdin.end();
  expect(await job.exited).toBe(0);
  expect(readFileSync(join(root, "T1/repo/made"), "utf8")).toBe("here\n");
  expect(readFileSync(join(root, "T1/repo/named"), "utf8")).toBe("there\n");
  // The next start finds it moved, also one that stopped before the link.
  rmSync(old);
  expect(workRoot(home.dir)).toBe(root);
  expect(existsSync(join(old, "T1/repo/made"))).toBe(true);
  expect(workRoot(home.dir)).toBe(root);
  // A Mac with no agents' folders yet starts there.
  const fresh = tempHome();
  cleanups.push(fresh.done);
  expect(workRoot(fresh.dir)).toBe(join(fresh.dir, "work.noindex"));
});

test("a job that runs while the update moves agents' folders is still its agent's: running, busy, and ended by a kill", async () => {
  const home = tempHome();
  cleanups.push(home.done);
  const secret = crypto.getRandomValues(new Uint8Array(32));
  const key = new NodeBoxKey(secret);
  const caller = { machineId: "devbox", projectId: "p1", taskId: "T1", threadId: "t1" };
  let n = 0;
  const ask = async (host: Host, step: Record<string, unknown>) => {
    const answerKey = crypto.getRandomValues(new Uint8Array(32));
    const sealed = sealStep(publicKeyOf(secret), { thread: "t1", atMs: Date.now(), nonce: `n${++n}`, answerKey: Buffer.from(answerKey).toString("base64"), step } as never);
    return (openAnswer(answerKey, (await host.answer({ id: `${n}`, caller, sealed })).sealed!)![0] as any).done;
  };
  const before = new Host(join(home.dir, "work"), key);
  before.freeBytes = () => 60e9;
  await ask(before, { step: "run", args: ["sleep", "30"], env: [], background: true });
  const { pid } = JSON.parse(readFileSync(join(home.dir, "work/T1/jobs/1.json"), "utf8"));
  cleanups.push(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {}
  });
  before.stop();
  const after = new Host(workRoot(home.dir), key);
  cleanups.push(() => (after.endJobs(), after.stop()));
  after.freeBytes = () => 60e9;
  after.adoptJobs();
  expect([...after.busyJobs()]).toEqual(["T1"]);
  expect((await ask(after, { step: "ps" })).jobs[0]).toMatchObject({ job: 1, running: true });
  expect(await ask(after, { step: "kill", job: 1 })).toMatchObject({ killed: true });
});

test("a short disk gets the simulators' logs, agents' tools' caches and Clang's modules back, a log still open included", async () => {
  const { root, home } = mac();
  const put = (path: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "x".repeat(8192));
    return path;
  };
  const log = put(join(home, "Library/Logs/CoreSimulator/CoreSimulator.log"));
  const deviceLog = put(join(home, "Library/Logs/CoreSimulator/UUID-1/system.log"));
  const elsewhere = put(join(home, "Documents/notes.log"));
  symlinkSync(elsewhere, join(home, "Library/Logs/CoreSimulator/link.log"));
  const caches = ["ms-playwright", "dotslash", "electron", "ReactNative", "sentry-react-native"].map((name) => dirname(put(join(home, "Library/Caches", name, "file"))));
  const moduleCache = dirname(put(join(home, "C/clang/ModuleCache/a.pcm")));
  const held = openSync(log, "a");
  try {
    // A job runs, and the simulators' service has its log open as ever.
    const gone = await relieve(root, undefined, new Set(["T1"]), () => FLOOR - 1, Date.now() + DAY, {
      cacheHome: home,
      moduleCache,
      busyJobs: new Set(["T1"]),
      openFiles: async () => `p10\0n${log}\0`,
    });
    expect(gone).toContain("CoreSimulator logs");
    expect(gone).toContain("Clang module cache");
    // Cut where it is, never deleted: a deleted open file gives no space back.
    expect(statSync(log).size).toBe(0);
    writeSync(held, "next");
    expect(readFileSync(log, "utf8")).toBe("next");
  } finally {
    closeSync(held);
  }
  expect(statSync(deviceLog).size).toBe(0);
  expect(statSync(elsewhere).size).toBe(8192);
  for (const cache of [...caches, moduleCache]) expect(readdirSync(cache)).toEqual([]);
});

test("simulators unused for days are reset, never a booted, recent, task's or fleetd's one", async () => {
  const { home } = mac();
  const sims = [
    ["AAAAAAAA-0000-0000-0000-000000000001", "iPhone Duo", "Shutdown", 4, 3e9],
    ["AAAAAAAA-0000-0000-0000-000000000002", "iPhone 17", "Booted", 4, 3e9],
    ["AAAAAAAA-0000-0000-0000-000000000003", "iPhone Air", "Shutdown", 1, 3e9],
    ["AAAAAAAA-0000-0000-0000-000000000004", "shop-T42", "Shutdown", 4, 3e9],
    ["AAAAAAAA-0000-0000-0000-000000000005", "fleetd-9491f9-c0b5bd96", "Shutdown", 4, 3e9],
    ["AAAAAAAA-0000-0000-0000-000000000006", "Mine", "Shutdown", 4, 3e9],
    ["AAAAAAAA-0000-0000-0000-000000000007", "iPad mini", "Shutdown", 4, 13e6],
  ] as const;
  const devices = sims.map(([udid, name, state, days, dataPathSize]) => {
    const dir = join(home, "Devices", udid);
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(join(dir, "device.plist"), "");
    const at = (Date.now() - days * DAY) / 1000;
    utimesSync(join(dir, "device.plist"), at, at);
    return { udid, name, state, dataPath: join(dir, "data"), dataPathSize };
  });
  writeFileSync(join(home, "list.json"), JSON.stringify({ devices: { "iOS-27-2": devices } }));
  const xcrun = join(home, "xcrun");
  writeFileSync(xcrun, `#!/bin/sh\nif [ "$2" = list ]; then cat ${join(home, "list.json")}; else echo "$*" >> ${join(home, "calls")}; fi\n`);
  chmodSync(xcrun, 0o755);
  expect(await eraseIdleSims(new Set([sims[5][0]]), Date.now(), xcrun)).toBe(true);
  expect(readFileSync(join(home, "calls"), "utf8")).toBe(`simctl erase ${sims[0][0]}\n`);
});
