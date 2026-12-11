// An agent's Android emulator in its hosted box (src/node/place/box_android.ts), without a box: the KVM check that
// refuses a box whose /dev/kvm doesn't open, the script that fetches the pinned SDK by digest and writes the device,
// and a port of this machine's that the box's link carries to a port of the box's. A real box's boot is the PR's proof
// on boat.dev.
import { afterEach, expect, test } from "bun:test";
import { prepareScript } from "../../src/node/place/box_android.ts";
import { bootAndWaitScript, bootIn, startPart, startScript, timing, type AndroidBox } from "../../src/node/place/box_emulator.ts";
import { EMULATOR_PACKAGES } from "../../src/node/device/sdk.ts";
import { hosted, parse, templateCheck } from "../../src/sandbox/providers/recipe.ts";
import { TESTED } from "../../src/node/runner/claude_pins.ts";
import base from "../../src/sandbox/image/Dockerfile" with { type: "text" };

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

test("the box fetches each pinned piece of the emulator once, checked by digest, and writes the device", () => {
  const script = prepareScript();
  const packages = EMULATOR_PACKAGES();
  expect(packages.map((p) => p.url.split("/").at(-1))).toEqual(["platform-tools_r37.0.1-linux.zip", "emulator-linux_x64-16428233.zip", "x86_64-35_r09.zip"]);
  for (const p of packages) {
    expect(script).toContain(p.url);
    expect(script).toContain(`echo "${p.sha1}  $R/dl/${p.url.split("/").at(-1)}" | sha1sum -c -`);
  }
  expect(script).toContain("/var/tmp/fleetd-android/avd/fleetd-android-35.avd/config.ini");
  expect(script).toContain("hw.gpu.mode=swiftshader_indirect");
  // Done once: each piece leaves a marker the next run skips it by.
  expect(script.match(/if \[ ! -e "\$R\/\.[^"]+\.done" \]; then/g)).toHaveLength(3);
});

test("startScript preserves the baked snapshot by default and forces cold boot when requested", () => {
  const snap = startScript("/var/tmp/fleetd-android/emulator.pid");
  expect(snap).toContain("-no-snapshot-save");
  expect(snap).not.toContain("-no-snapshot-load");

  const cold = startScript("/var/tmp/fleetd-android/emulator.pid", { cold: true });
  expect(cold).toContain("-no-snapshot-load -no-snapshot-save");
});

test("bootIn runs in a single round trip, checks snapshot.pb, avoids killing adb, and falls back to cold boot if snapshot is rejected", async () => {
  const origPoll = timing.pollMs;
  timing.pollMs = 50;
  cleanups.push(() => {
    timing.pollMs = origPoll;
  });

  // 1. Verify bootIn makes a single box.run call and does not kill adb before starting.
  const calls: string[] = [];
  const captureBox = (output: string, exitCode = 0): AndroidBox => ({
    run: async ({ argv }) => {
      calls.push(argv[2] ?? "");
      return { exitCode, timedOut: false, outputTail: output };
    },
    write: async () => {},
    read: async () => new Uint8Array(),
    dial: async () => {
      throw new Error("unused");
    },
  });

  const booted = await bootIn(captureBox("FLEETD_BOOTED\n"));
  expect(booted).toEqual({ reattached: false });
  expect(calls).toHaveLength(1);
  expect(calls[0]).toContain("snapshots/default_boot/snapshot.pb");
  expect(calls[0]).toContain("-read-only -no-snapshot-save");
  expect(calls[0]).toContain("-no-snapshot-load -no-snapshot-save");
  // Must not kill adb before starting the emulator (only on timeout).
  const beforeStart = calls[0]!.split("trying_snap=1")[0]!;
  expect(beforeStart).not.toContain("kill-server");

  // 2. Reattach returns reattached: true in a single round trip.
  calls.length = 0;
  const reattached = await bootIn(captureBox("FLEETD_REATTACHED\n"));
  expect(reattached).toEqual({ reattached: true });
  expect(calls).toHaveLength(1);

  // 3. Missing /dev/kvm surfaces the expected error message.
  await expect(bootIn(captureBox("FLEETD_NO_KVM:this sandbox has no /dev/kvm\n", 2))).rejects.toThrow("this sandbox has no /dev/kvm, and the Android emulator needs KVM");

  // 3b. Timeout with a full 800-byte log tail still preserves the timeout message prefix.
  const longLog = "emulator: INFO: ".padEnd(800, "x");
  await expect(bootIn(captureBox(`FLEETD_TIMEOUT:${longLog}\n`, 3))).rejects.toThrow("didn't boot within");

  // 4. Execute the generated bootAndWaitScript against stubbed adb & emulator binaries to verify snapshot fallback & settings.
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync, chmodSync, readFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "fleetd-boot-test-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(join(root, "sdk/platform-tools"), { recursive: true });
  mkdirSync(join(root, "sdk/emulator"), { recursive: true });
  mkdirSync(join(root, "avd/fleetd-android-35.avd/snapshots/default_boot"), { recursive: true });
  writeFileSync(join(root, "avd/fleetd-android-35.avd/snapshots/default_boot/snapshot.pb"), "snap");

  const logFile = join(root, "calls.log");
  const adbPath = join(root, "sdk/platform-tools/adb");
  const emuPath = join(root, "sdk/emulator/emulator");

  writeFileSync(
    adbPath,
    `#!/bin/sh
echo "adb $*" >> ${JSON.stringify(logFile)}
case "$*" in
  *"getprop sys.boot_completed"*)
    if [ -f ${JSON.stringify(join(root, "booted"))} ]; then echo 1; fi
    ;;
esac
exit 0
`,
  );
  chmodSync(adbPath, 0o755);

  // Emulator exits immediately on snapshot load (-read-only) to simulate rejected snapshot, succeeds on cold boot (-no-snapshot-load).
  writeFileSync(
    emuPath,
    `#!/bin/sh
echo "emu $*" >> ${JSON.stringify(logFile)}
case "$*" in
  *"-no-snapshot-load"*)
    touch ${JSON.stringify(join(root, "booted"))}
    sleep 5
    ;;
  *)
    exit 1
    ;;
esac
`,
  );
  chmodSync(emuPath, 0o755);

  const script = bootAndWaitScript(join(root, "emulator.pid"), 5_000, { settle: true }).replaceAll("/var/tmp/fleetd-android", root);
  const res = Bun.spawnSync(["sh", "-c", script], { stdout: "pipe", stderr: "pipe" });
  expect(res.exitCode).toBe(0);
  expect(res.stdout.toString()).toContain("FLEETD_BOOTED");

  const recorded = readFileSync(logFile, "utf8").trim().split("\n");
  const emuCalls = recorded.filter((l) => l.startsWith("emu "));
  expect(emuCalls).toHaveLength(2);
  expect(emuCalls[0]).toContain("-read-only -no-snapshot-save");
  expect(emuCalls[1]).toContain("-no-snapshot-load -no-snapshot-save");
  expect(recorded.some((l) => l.includes("window_animation_scale"))).toBe(true);

  // 5. When MemAvailable cannot hold ram.bin + 512 MiB headroom, bootAndWaitScript skips the snapshot and boots cold directly.
  const lowMemFile = join(root, "meminfo_low");
  writeFileSync(lowMemFile, "MemTotal:        4000000 kB\nMemAvailable:    2000000 kB\n");
  writeFileSync(join(root, "avd/fleetd-android-35.avd/snapshots/default_boot/ram.bin"), Buffer.alloc(1600 * 1024));
  // 1600 KiB ram.bin + 512 MiB headroom vs 2000000 KiB is fine; test with a 2000000 KiB MemAvailable vs tiny meminfo (100000 kB)
  writeFileSync(lowMemFile, "MemTotal:        4000000 kB\nMemAvailable:     100000 kB\n");
  writeFileSync(logFile, "");
  rmSync(join(root, "booted"), { force: true });
  const lowMemScript = bootAndWaitScript(join(root, "emulator.pid"), 5_000, { settle: true })
    .replaceAll("/var/tmp/fleetd-android", root)
    .replaceAll("/proc/meminfo", lowMemFile);
  const lowRes = Bun.spawnSync(["sh", "-c", lowMemScript], { stdout: "pipe", stderr: "pipe" });
  expect(lowRes.exitCode).toBe(0);
  const lowEmuCalls = readFileSync(logFile, "utf8").trim().split("\n").filter((l) => l.startsWith("emu "));
  expect(lowEmuCalls).toHaveLength(1);
  expect(lowEmuCalls[0]).toContain("-no-snapshot-load -no-snapshot-save");
});

test("startPart waits for portFile in-box without box.read polling round trips", async () => {
  let runs = 0;
  let reads = 0;
  const box: AndroidBox = {
    run: async () => {
      runs++;
      return { exitCode: 0, timedOut: false, outputTail: "41234\n" };
    },
    write: async () => {},
    read: async () => {
      reads++;
      return new Uint8Array();
    },
    dial: async () => {
      throw new Error("unused");
    },
  };
  const handle = await startPart(box, "test-sess");
  expect(handle.port).toBe(41234);
  expect(runs).toBe(1);
  expect(reads).toBe(0);
});

test("hosted recipe bakes Android SDK, tools, and best-effort Quick Boot snapshot without blocking templateCheck", () => {
  const dockerfile = hosted(base, { claude: TESTED });
  const parsed = parse(dockerfile);
  expect(parsed.steps.length).toBeGreaterThan(0);
  expect(dockerfile).toContain("/opt/fleetd-android/avd/fleetd-android-35.avd/snapshots/default_boot");
  expect(dockerfile).toContain("-no-snapshot-load");
  expect(dockerfile).toContain("scrcpy-server-v5.0.1");
  expect(dockerfile).toContain("agent-device");
  expect(dockerfile).toContain("ANDROID_EMULATOR_WAIT_TIME_BEFORE_KILL=120");
  expect(dockerfile).toContain("default_boot/snapshot.pb");
  expect(dockerfile).toContain("chmod 644 '/opt/fleetd-android/emulator-home/adbkey'");
  expect(templateCheck(TESTED)).not.toContain("snapshots/default_boot");

  // Running the bake step when KVM is missing or the emulator fails must still exit 0 so the template saves.
  const bakeStep = parsed.steps.find((s) => s.op === "RUN" && s.args[0]?.includes("skipping Android snapshot bake"))?.args[0];
  expect(bakeStep).toBeDefined();
  const noKvm = Bun.spawnSync(["bash", "-c", `set -e; ${bakeStep!.replaceAll("/dev/kvm", "/nonexistent-kvm-for-test")}`], { stderr: "pipe" });
  expect(noKvm.exitCode).toBe(0);
  expect(noKvm.stderr.toString()).toContain("skipping Android snapshot bake (no KVM)");

  const failedBake = Bun.spawnSync(
    ["bash", "-c", `set -e; ${bakeStep!.replaceAll("/dev/kvm", "/dev/null").replaceAll("/opt/fleetd-android", "/tmp/fleetd-android-bake-test-none").replaceAll("/var/tmp/fleetd-android", "/tmp/fleetd-android-bake-test-none")}`],
    { stderr: "pipe" },
  );
  expect(failedBake.exitCode).toBe(0);
  expect(failedBake.stderr.toString()).toContain("Android snapshot bake failed; continuing without snapshot");
});
