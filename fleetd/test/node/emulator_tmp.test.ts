// Each emulator's temporary files (ANDROID_TMP) go with it, once its process group is proven gone: the emulator deletes
// them only on a clean exit, and a session's copy is killed with SIGKILL. Synthetic SDKs and /proc trees only, and fake
// emulators (shell scripts): no real emulator, device or machine state.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawnEmulator } from "../../src/node/device/emulator.ts";
import { type Owner, runsDir, sweepRuns } from "../../src/node/device/runs.ts";
import { sdkAt } from "../../src/node/device/sdk.ts";
import { tempHome } from "../helpers.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const kvm = () => ({ ok: "direct" as const });
const OLDER = "emulator-AbC123";

/** A home whose SDK's emulator is `body`, with a temporary file an older node left in the shared folder. */
function fakeSdk(body = "exit 0\n") {
  const home = tempHome();
  cleanups.push(home.done);
  const sdk = sdkAt(home.dir);
  mkdirSync(dirname(sdk.emulator), { recursive: true });
  writeFileSync(sdk.emulator, `#!/bin/sh\n${body}`);
  chmodSync(sdk.emulator, 0o755);
  const older = join(sdk.emulatorHome, "tmp", OLDER);
  mkdirSync(dirname(older), { recursive: true });
  writeFileSync(older, "an older node's");
  return { home: home.dir, sdk, older };
}

/** A FIFO the fake emulator writes to once it has run that far: reading it blocks until then, with no timer. */
function fifo(home: string): string {
  const path = join(home, "ready");
  expect(Bun.spawnSync(["mkfifo", path]).success).toBe(true);
  return path;
}

/** Kills a process group a test started, whatever is left of it. */
function killGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // Gone.
  }
}

test("an emulator killed with SIGKILL leaves no temporary files; a running neighbour's and an older node's stay", async () => {
  if (process.platform !== "linux") return;
  const { home, sdk, older } = fakeSdk();
  const ready = fifo(home);
  writeFileSync(sdk.emulator, `#!/bin/sh\n: > "$ANDROID_TMP/emulator-Q1w2E3"\necho > '${ready}'\nexec sleep 60\n`);
  const first = spawnEmulator(sdk, 5554, true, kvm);
  cleanups.push(() => first.kill());
  readFileSync(ready);
  const second = spawnEmulator(sdk, 5556, true, kvm);
  cleanups.push(() => second.kill());
  readFileSync(ready);

  const a = first.run!.dir;
  const b = second.run!.dir;
  expect(a).not.toBe(b);
  expect(dirname(a)).toBe(runsDir(sdk));
  expect(readdirSync(a).sort()).toEqual(["emulator-Q1w2E3", "owner.json"]);
  expect((JSON.parse(readFileSync(join(a, "owner.json"), "utf8")) as Owner).pid).toBe(first.pid);

  // A session's release: SIGKILL to its process group, so the emulator's own atexit cleanup never runs.
  first.kill();
  expect(await first.exited).toContain("SIGKILL");
  expect(existsSync(a)).toBe(false);
  expect(readdirSync(b).sort()).toEqual(["emulator-Q1w2E3", "owner.json"]);
  expect(readFileSync(older, "utf8")).toBe("an older node's");

  second.kill();
  await second.exited;
  expect(existsSync(b)).toBe(false);
  expect(readdirSync(dirname(older)).sort()).toEqual([OLDER, "fleetd-runs"]);
});

test("an emulator gets its run folder as ANDROID_TMP, removed when it exits by itself too", async () => {
  if (process.platform !== "linux") return;
  const { home, sdk } = fakeSdk();
  const said = join(home, "tmp.txt");
  writeFileSync(sdk.emulator, `#!/bin/sh\nprintf '%s' "$ANDROID_TMP" > '${said}'\n: > "$ANDROID_TMP/emulator-Zx9Yw8"\nexit 3\n`);
  const emulator = spawnEmulator(sdk, 5558, true, kvm);
  expect(await emulator.exited).toBe("exited with code 3");
  expect(readFileSync(said, "utf8")).toBe(emulator.run!.dir);
  expect(existsSync(emulator.run!.dir)).toBe(false);
});

test("no run folder is left when the emulator can't be started", () => {
  const { sdk } = fakeSdk();
  const missing = { ...sdk, emulator: join(sdk.root, "emulator", "nowhere") };
  expect(() => spawnEmulator(missing, 5560, true, kvm)).toThrow("cannot start");
  expect(readdirSync(runsDir(sdk))).toEqual([]);
});

test("a child that outlives its emulator keeps the folder until the group is gone", async () => {
  if (process.platform !== "linux") return;
  const { home, sdk } = fakeSdk();
  const ready = fifo(home);
  // Like qemu under the emulator's launcher: a child in its process group, here one that lets go of the pipes.
  writeFileSync(sdk.emulator, `#!/bin/sh\n: > "$ANDROID_TMP/emulator-Ch1ld0"\nsleep 60 >/dev/null 2>&1 &\necho > '${ready}'\nexit 0\n`);
  const emulator = spawnEmulator(sdk, 5562, true, kvm);
  cleanups.push(() => killGroup(emulator.pid));
  readFileSync(ready);
  expect(await emulator.exited).toBe("exited with code 0");
  const dir = emulator.run!.dir;
  expect(readdirSync(dir).sort()).toEqual(["emulator-Ch1ld0", "owner.json"]);
  // Nor does the node's sweep take it while the child runs.
  expect(sweepRuns(sdk)).toBe(0);
  expect(existsSync(dir)).toBe(true);
});

test("a sweep beside a start under way and a running emulator keeps both, and frees one from before a reboot", async () => {
  if (process.platform !== "linux") return;
  const { home, sdk } = fakeSdk();
  const ready = fifo(home);
  writeFileSync(sdk.emulator, `#!/bin/sh\necho > '${ready}'\nexec sleep 60\n`);
  const running = spawnEmulator(sdk, 5554, true, kvm);
  cleanups.push(() => running.kill());
  readFileSync(ready);
  // A start under way: its folder made, its emulator not yet spawned, so no record.
  const starting = join(runsDir(sdk), "5556-0123456789ab");
  mkdirSync(starting);
  // An emulator of an earlier boot, its pid now this test's: the boot alone proves it gone.
  const rebooted = join(runsDir(sdk), "5558-abcdefabcdef");
  mkdirSync(rebooted);
  const owner = JSON.parse(readFileSync(join(running.run!.dir, "owner.json"), "utf8")) as Owner;
  writeFileSync(join(rebooted, "owner.json"), JSON.stringify({ ...owner, pid: process.pid, boot: "an-earlier-boot" }));

  expect(sweepRuns(sdk)).toBe(1);
  expect(existsSync(running.run!.dir)).toBe(true);
  expect(existsSync(starting)).toBe(true);
  expect(existsSync(rebooted)).toBe(false);
});

const BOOT = "1b0f6d3c-0000-4000-8000-000000000001";
const PIDNS = "pid:[4026531836]";

/** A /proc stat line: `state`, process group and start time where the kernel puts them (fields 3, 5 and 22). */
const statLine = (pid: number, state: string, pgrp: number, start: number) =>
  `${pid} (qemu (system) x) ${state} 1 ${pgrp} ${pgrp} 0 -1 4194560 ${Array(11).fill("0").join(" ")} 0 ${start} 0 0\n`;

/** A synthetic /proc: its boot, its pid namespace and each pid's stat (a folder where it can't be read). */
function fakeProc(home: string, procs: Record<number, [state: string, pgrp: number, start: number] | "unreadable">): string {
  const proc = join(home, "proc");
  mkdirSync(join(proc, "sys/kernel/random"), { recursive: true });
  writeFileSync(join(proc, "sys/kernel/random/boot_id"), `${BOOT}\n`);
  mkdirSync(join(proc, "self/ns"), { recursive: true });
  symlinkSync(PIDNS, join(proc, "self/ns/pid"));
  for (const [pid, p] of Object.entries(procs)) {
    mkdirSync(join(proc, pid), { recursive: true });
    if (p === "unreadable") mkdirSync(join(proc, pid, "stat"));
    else writeFileSync(join(proc, pid, "stat"), statLine(Number(pid), ...p));
  }
  return proc;
}

/** A run folder holding an emulator's temporary file and, unless `owner` is undefined, the node's record (or `raw`). */
function run(sdk: ReturnType<typeof sdkAt>, name: string, owner: Partial<Owner> | string | undefined): string {
  const dir = join(runsDir(sdk), name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "emulator-Ab12Cd"), "x");
  if (owner !== undefined) {
    const record = typeof owner === "string" ? owner : JSON.stringify({ start: "500", boot: BOOT, pidns: PIDNS, ...owner });
    writeFileSync(join(dir, "owner.json"), record);
  }
  return dir;
}

function missingGroup(): never {
  throw Object.assign(new Error("no such group"), { code: "ESRCH" });
}

test("hidepid=2 can hide a running sg kvm emulator: only ESRCH for the group permits cleanup", () => {
  const { home, sdk } = fakeSdk();
  const proc = fakeProc(home, {});
  const dir = run(sdk, "5554-000000000200", { pid: 200 });
  const probes: number[][] = [];
  expect(sweepRuns(sdk, proc, (pid, signal) => {
    probes.push([pid, signal]);
    return true;
  })).toBe(0);
  expect(probes).toEqual([[-200, 0]]);
  expect(sweepRuns(sdk, proc, () => {
    throw Object.assign(new Error("permission denied"), { code: "EPERM" });
  })).toBe(0);
  expect(readFileSync(join(dir, "emulator-Ab12Cd"), "utf8")).toBe("x");
  expect(sweepRuns(sdk, proc, missingGroup)).toBe(1);
  expect(existsSync(dir)).toBe(false);
});

test("a sweep removes a folder only with its record and proof that its process group is gone", () => {
  const { home, sdk, older } = fakeSdk();
  const proc = fakeProc(home, {
    100: ["S", 100, 500], // the emulator, running
    301: ["S", 300, 510], // qemu, whose launcher 300 is gone
    401: ["Z", 400, 510], // a zombie: exited
    500: ["S", 77, 999], // pid 500 reused by a process of another group
    600: ["S", 600, 999], // pid 600 reused by a new group leader: can't tell
  });
  const keep = {
    running: run(sdk, "5554-000000000100", { pid: 100 }),
    lingering: run(sdk, "5556-000000000300", { pid: 300 }),
    reusedLeader: run(sdk, "5558-000000000600", { pid: 600 }),
    noRecord: run(sdk, "5560-0000000000aa", undefined),
    badRecord: run(sdk, "5562-0000000000bb", "{not json"),
    otherNamespace: run(sdk, "5564-0000000000cc", { pid: 700, pidns: "pid:[4026532000]" }),
    notOurName: run(sdk, "someone-elses", { pid: 800 }),
  };
  const go = {
    gone: run(sdk, "5566-000000000200", { pid: 200 }),
    zombie: run(sdk, "5568-000000000400", { pid: 400 }),
    reused: run(sdk, "5570-000000000500", { pid: 500 }),
    rebooted: run(sdk, "5572-000000000100", { pid: 100, boot: "an-earlier-boot" }),
  };

  expect(sweepRuns(sdk, proc, missingGroup)).toBe(Object.keys(go).length);
  for (const [why, dir] of Object.entries(keep)) expect([why, existsSync(dir)]).toEqual([why, true]);
  for (const [why, dir] of Object.entries(go)) expect([why, existsSync(dir)]).toEqual([why, false]);
  expect(readFileSync(older, "utf8")).toBe("an older node's");
});

test("every folder stays when /proc can't be read in full", () => {
  const { home, sdk } = fakeSdk();
  const dir = run(sdk, "5554-000000000200", { pid: 200 });
  // A process whose stat can't be read might be in the group.
  expect(sweepRuns(sdk, fakeProc(home, { 201: "unreadable" }), missingGroup)).toBe(0);
  // No /proc at all: neither the boot nor the namespace can be told.
  expect(sweepRuns(sdk, join(home, "no-proc"), missingGroup)).toBe(0);
  expect(readdirSync(dir).sort()).toEqual(["emulator-Ab12Cd", "owner.json"]);
});
