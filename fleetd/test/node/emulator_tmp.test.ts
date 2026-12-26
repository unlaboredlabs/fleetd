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

test("a child that outlives its emulator keeps the folder until the group is gone", async () => {
  if (process.platform !== "linux") return;
  const { home, sdk } = fakeSdk();
  const ready = fifo(home);
  // Like qemu under the emulator's launcher: a child in its process group, here one that lets go of the pipes.
  writeFileSync(sdk.emulator, `#!/bin/sh\n: > "$ANDROID_TMP/emulator-Ch1ld0"\nsleep 60 >/dev/null 2>&1 &\necho > '${ready}'\nexit 0\n`);
  const emulator = await spawnEmulator(sdk, 5562, true, kvm);
  cleanups.push(() => killGroup(emulator.pid));
  readFileSync(ready);
  expect(await emulator.exited).toBe("exited with code 0");
  const dir = emulator.run!.dir;
  expect(readdirSync(dir).sort()).toEqual(["emulator-Ch1ld0", "owner.json"]);
  // Nor does the node's sweep take it while the child runs.
  expect(await sweepRuns(sdk)).toBe(0);
  expect(existsSync(dir)).toBe(true);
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

test("hidepid=2 can hide a running sg kvm emulator: only ESRCH for the group permits cleanup", async () => {
  const { home, sdk } = fakeSdk();
  const proc = fakeProc(home, {});
  const dir = run(sdk, "5554-000000000200", { pid: 200 });
  const probes: number[][] = [];
  expect(await sweepRuns(sdk, proc, (pid, signal) => {
    probes.push([pid, signal]);
    return true;
  })).toBe(0);
  expect(probes).toEqual([[-200, 0]]);
  expect(await sweepRuns(sdk, proc, () => {
    throw Object.assign(new Error("permission denied"), { code: "EPERM" });
  })).toBe(0);
  expect(readFileSync(join(dir, "emulator-Ab12Cd"), "utf8")).toBe("x");
  expect(await sweepRuns(sdk, proc, missingGroup)).toBe(1);
  expect(existsSync(dir)).toBe(false);
});

test("a sweep removes a folder only with its record and proof that its process group is gone", async () => {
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

  expect(await sweepRuns(sdk, proc, missingGroup)).toBe(Object.keys(go).length);
  for (const [why, dir] of Object.entries(keep)) expect([why, existsSync(dir)]).toEqual([why, true]);
  for (const [why, dir] of Object.entries(go)) expect([why, existsSync(dir)]).toEqual([why, false]);
  expect(readFileSync(older, "utf8")).toBe("an older node's");
});

test("every folder stays when /proc can't be read in full", async () => {
  const { home, sdk } = fakeSdk();
  const dir = run(sdk, "5554-000000000200", { pid: 200 });
  // A process whose stat can't be read might be in the group.
  expect(await sweepRuns(sdk, fakeProc(home, { 201: "unreadable" }), missingGroup)).toBe(0);
  // No /proc at all: neither the boot nor the namespace can be told.
  expect(await sweepRuns(sdk, join(home, "no-proc"), missingGroup)).toBe(0);
  expect(readdirSync(dir).sort()).toEqual(["emulator-Ab12Cd", "owner.json"]);
});
