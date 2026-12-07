// Agents can't reach each other's simulators through simctl's `booted` (Dec 3: one agent's `xcrun simctl install
// booted …` replaced another agent's app mid-session, as every lent clone lives in Xcode's default set): in a job on
// the agents' Mac, fleetd's xcrun wrapper makes `booted` the agent's own simulator, refuses it while the agent holds
// none, refuses `all` where it would end every agent's, and leaves every other tool and argument as it was.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { XCRUN } from "../src/node/mac_tool/host.ts";
import { tempHome } from "./helpers.ts";

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).reverse().forEach((fn) => fn()));

const MINE = "11111111-AAAA-4BBB-8CCC-000000000001";

/** The wrapper over a stand-in for /usr/bin/xcrun that prints the line it was given; `run` its output, stderr and code. */
function wrapper() {
  const home = tempHome();
  cleanups.push(home.done);
  const real = join(home.dir, "xcrun-real");
  writeFileSync(real, '#!/bin/sh\nfor a in "$@"; do printf "[%s]" "$a"; done\n');
  chmodSync(real, 0o755);
  const shim = join(home.dir, "xcrun");
  writeFileSync(shim, XCRUN.replaceAll("/usr/bin/xcrun", real));
  chmodSync(shim, 0o755);
  return (sim: string | undefined, ...args: string[]) => {
    const r = Bun.spawnSync([shim, ...args], { env: { PATH: "/usr/bin:/bin", ...(sim ? { FLEETD_MAC_SIM: sim } : {}) }, stdout: "pipe", stderr: "pipe" });
    return { out: r.stdout.toString(), err: r.stderr.toString(), code: r.exitCode };
  };
}

const words = (...args: string[]) => args.map((a) => `[${a}]`).join("");

test("simctl's booted is the agent's own simulator, wherever simctl's and xcrun's options put it", () => {
  const run = wrapper();
  expect(run(MINE, "simctl", "install", "booted", "/w/T7/App.app")).toEqual({ out: words("simctl", "install", MINE, "/w/T7/App.app"), err: "", code: 0 });
  // The device set named, as mac sim start says to: the same clone, in the default set.
  expect(run(MINE, "simctl", "--set", "/Users/a/Library/Developer/CoreSimulator/Devices", "launch", "--console-pty", "booted", "com.a").out).toBe(
    words("simctl", "--set", "/Users/a/Library/Developer/CoreSimulator/Devices", "launch", "--console-pty", MINE, "com.a"),
  );
  expect(run(MINE, "--sdk", "iphonesimulator", "simctl", "io", "booted", "screenshot", "a.png").out).toBe(
    words("--sdk", "iphonesimulator", "simctl", "io", MINE, "screenshot", "a.png"),
  );
  // A set path or a word with spaces stays one word.
  expect(run(MINE, "simctl", "--set", "/a b/booted", "openurl", "booted", "https://x.test/a b").out).toBe(
    words("simctl", "--set", "/a b/booted", "openurl", MINE, "https://x.test/a b"),
  );
  expect(run(MINE, "simctl", "shutdown", "booted").out).toBe(words("simctl", "shutdown", MINE));
});

test("with no simulator of its own, booted is refused in one line naming $FLEETD_MAC_SIM, and so is all where it ends every agent's", () => {
  const run = wrapper();
  const none = run(undefined, "simctl", "install", "booted", "App.app");
  expect(none.code).toBe(64);
  expect(none.out).toBe("");
  expect(none.err).toBe(
    `xcrun simctl: "booted" is any agent's simulator on the agents' Mac and you hold none: mac sim start, then name yours as "$FLEETD_MAC_SIM"\n`,
  );
  for (const verb of ["shutdown", "erase", "delete"]) {
    const all = run(MINE, "simctl", verb, "all");
    expect([all.code, all.out]).toEqual([64, ""]);
    expect(all.err).toBe(`xcrun simctl: "all" is every agent's simulator on the agents' Mac: name yours as "$FLEETD_MAC_SIM" (mac sim end ends it)\n`);
  }
});
