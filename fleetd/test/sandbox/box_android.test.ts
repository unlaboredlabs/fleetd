// An agent's Android emulator in its hosted box (src/node/place/box_android.ts), without a box: the KVM check that
// refuses a box whose /dev/kvm doesn't open, the script that fetches the pinned SDK by digest and writes the device,
// and a port of this machine's that the box's link carries to a port of the box's. A real box's boot is the PR's proof
// on boat.dev.
import { afterEach, expect, test } from "bun:test";
import { prepareScript } from "../../src/node/place/box_android.ts";
import { bootIn, startScript, timing, type AndroidBox } from "../../src/node/place/box_emulator.ts";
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

test("bootIn boots from the baked snapshot and falls back to a cold boot if the snapshot is rejected", async () => {
  const origPoll = timing.pollMs;
  timing.pollMs = 1;
  cleanups.push(() => {
    timing.pollMs = origPoll;
  });

  const starts: string[] = [];
  let bootedChecks = 0;
  const fakeBox = (hasSnapshot: boolean, failSnapshotBoot: boolean): AndroidBox => ({
    run: async ({ argv }) => {
      const cmd = argv[2] ?? "";
      if (cmd.includes("/dev/kvm")) return { exitCode: 0, timedOut: false, outputTail: "ok\n" };
      if (cmd.includes("snapshots/default_boot")) return { exitCode: 0, timedOut: false, outputTail: hasSnapshot ? "yes\n" : "" };
      if (cmd.includes("setsid") && cmd.includes("emulator")) {
        starts.push(cmd);
        return { exitCode: 0, timedOut: false, outputTail: "" };
      }
      if (cmd.includes("echo alive")) {
        // Simulate emulator exiting on rejected snapshot on the first start.
        const alive = !(failSnapshotBoot && starts.length === 1);
        return { exitCode: 0, timedOut: false, outputTail: alive ? "alive\n" : "" };
      }
      if (cmd.includes("getprop sys.boot_completed")) {
        if (cmd.includes("echo ready")) return { exitCode: 0, timedOut: false, outputTail: "" };
        bootedChecks++;
        const ready = failSnapshotBoot ? starts.length >= 2 : bootedChecks >= 1;
        return { exitCode: 0, timedOut: false, outputTail: ready ? "1\n" : "" };
      }
      return { exitCode: 0, timedOut: false, outputTail: "" };
    },
    write: async () => {},
    read: async () => new Uint8Array(),
    dial: async () => {
      throw new Error("unused");
    },
  });

  // Snapshot present and rejected -> falls back to cold boot.
  await bootIn(fakeBox(true, true));
  expect(starts).toHaveLength(2);
  expect(starts[0]).toContain("-no-snapshot-save");
  expect(starts[0]).not.toContain("-no-snapshot-load");
  expect(starts[1]).toContain("-no-snapshot-load -no-snapshot-save");

  // Snapshot missing -> boots cold directly.
  starts.length = 0;
  bootedChecks = 0;
  await bootIn(fakeBox(false, false));
  expect(starts).toHaveLength(1);
  expect(starts[0]).toContain("-no-snapshot-load -no-snapshot-save");
});

test("hosted recipe bakes the Android AVD and Quick Boot snapshot and templateCheck verifies it", () => {
  const dockerfile = hosted(base, { claude: TESTED });
  const parsed = parse(dockerfile);
  expect(parsed.steps.length).toBeGreaterThan(0);
  expect(dockerfile).toContain("/opt/fleetd-android/avd/fleetd-android-35.avd/snapshots/default_boot");
  expect(dockerfile).toContain("-no-snapshot-load");
  expect(templateCheck(TESTED)).toContain("snapshots/default_boot");
});
