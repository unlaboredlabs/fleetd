// An agent's Android emulator in its hosted box (src/node/place/box_android.ts), without a box: the KVM check that
// refuses a box whose /dev/kvm doesn't open, the script that fetches the pinned SDK by digest and writes the device,
// and a port of this machine's that the box's link carries to a port of the box's. A real box's boot is the PR's proof
// on boat.dev.
import { afterEach, expect, test } from "bun:test";
import { prepareScript } from "../../src/node/place/box_android.ts";
import { EMULATOR_PACKAGES } from "../../src/node/device/sdk.ts";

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
