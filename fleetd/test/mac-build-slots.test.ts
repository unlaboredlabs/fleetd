// Builds on the agents' Mac wait their turn (Nov 26: eight xcodebuilds at once, each on every core, kept 152
// compilers running and the Mac's load between 300 and 470): every build through fleetd's xcodebuild wrapper takes one
// of the Mac's build slots, sized from its cores and memory, and uses its share of the cores; a build past them queues.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { XCODEBUILD } from "../src/node/mac_tool/host.ts";
import { buildSlots } from "../src/node/mac_tool/index.ts";
import { tempHome } from "./helpers.ts";

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).reverse().forEach((fn) => fn()));

const GB = 2 ** 30;
const MAIN = join(import.meta.dir, "..", "src", "main.ts");

/** The wrapper over a stand-in for /usr/bin/xcodebuild that logs when it starts and ends, and the Mac's slots. */
function mac(slots: number) {
  const home = tempHome();
  cleanups.push(home.done);
  const real = join(home.dir, "xcodebuild-real");
  writeFileSync(real, `#!/bin/sh\necho "start $FLEETD_BUILD $(date +%s%N)" >> ${home.dir}/ran\necho "$@"\n[ -z "$FLEETD_HOLD" ] || while [ ! -e "$FLEETD_HOLD" ]; do sleep 0.05; done\necho "end $FLEETD_BUILD $(date +%s%N)" >> ${home.dir}/ran\n`);
  chmodSync(real, 0o755);
  const shim = join(home.dir, "xcodebuild");
  writeFileSync(shim, XCODEBUILD.replaceAll("/usr/bin/xcodebuild", real));
  chmodSync(shim, 0o755);
  const built = buildSlots(home.dir, [process.execPath, MAIN], slots * 4, (8 + slots * 4) * GB);
  const env = (more: Record<string, string> = {}) => ({
    PATH: "/usr/bin:/bin",
    FLEETD_MAC_DERIVED_DATA: "/w/T7/DerivedData",
    FLEETD_MAC_BUILD_SLOT: built.slot,
    FLEETD_MAC_BUILD_JOBS: String(built.jobs),
    ...more,
  });
  const ran = () => (existsSync(join(home.dir, "ran")) ? readFileSync(join(home.dir, "ran"), "utf8").trim().split("\n") : []);
  return { shim, env, ran, built, go: join(home.dir, "go") };
}

test("a build gets its share of the cores and a slot; a read, its settings or its own -jobs go as they are", () => {
  const { shim, env, built } = mac(2);
  expect(built.jobs).toBe(4);
  const run = (...args: string[]) => {
    const r = Bun.spawnSync([shim, ...args], { env: env(), stdout: "pipe", stderr: "pipe" });
    return r.stdout.toString().trim();
  };
  const dd = "-derivedDataPath /w/T7/DerivedData";
  expect(run("-workspace", "App.xcworkspace", "-scheme", "App", "-destination", "id=U1")).toBe(`-workspace App.xcworkspace -scheme App -destination id=U1 ${dd} -jobs 4`);
  expect(run("build", "-scheme", "App", "-jobs", "2")).toBe(`build -scheme App -jobs 2 ${dd}`);
  expect(run("-scheme", "App", "-derivedDataPath", "/mine")).toBe("-scheme App -derivedDataPath /mine -jobs 4");
  // expo run:ios reads where its build went: its own DerivedData, at once.
  expect(run("-workspace", "App.xcworkspace", "-scheme", "App", "-showBuildSettings")).toBe(`-workspace App.xcworkspace -scheme App -showBuildSettings ${dd}`);
  expect(run("-workspace", "App.xcworkspace", "-list")).toBe("-workspace App.xcworkspace -list");
  expect(readFileSync(built.slot, "utf8")).toContain(`heavy-slot --slots 2 '`);
}, 30_000);
