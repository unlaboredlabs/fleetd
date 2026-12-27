import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ServiceManager } from "../../src/cli/setup/units.ts";
import { serviceSteps } from "../../src/cli/workspace.ts";
import { script } from "../blackbox/kit.ts";

// macOS 15 rejects --wait. Plain bootout returns while print still finds the job and bootstrap still fails.
function machine(initial = "loaded") {
  const home = mkdtempSync(join(process.env.TMPDIR!, "launchd-"));
  const state = join(home, "state");
  writeFileSync(state, initial + "\n");
  script(join(home, "sleep"), "exit 0\n");
  script(
    join(home, "launchctl"),
    `read -r state <state
case "$1:$state" in
  bootout:*)
    [ "$2" != --wait ] || exit 64
    [ "$state" != gone ] || exit 3
    [ "$state" = stuck ] || echo stopping >state ;;
  print:stopping) echo exiting >state ;;
  print:exiting) echo gone >state; exit 113 ;;
  print:gone) exit 113 ;;
  print:*) exit 0 ;;
  bootstrap:gone) echo started >state ;;
  bootstrap:*) exit 5 ;;
  *) exit 64 ;;
esac
`,
  );
  const run = (cmd: string, args: string[]) => spawnSync(cmd, args, { cwd: home, env: { HOME: home, PATH: home }, encoding: "utf8" });
  const sh = (command: string) => run("/bin/sh", ["-c", command]);
  const services = new ServiceManager("darwin", 501, () => join(home, "sh.fleetd.node.plist"));
  return { run, sh, services, state: () => readFileSync(state, "utf8").trim() };
}

test("a changed unit waits for launchd to release the service before bootstrap", () => {
  const m = machine();
  const result = m.sh(m.services.restart("node", true));
  expect(result.status, result.stderr).toBe(0);
  expect(m.state()).toBe("started");
});

test("remove waits for launchd and succeeds again when the service is already gone", () => {
  const m = machine();
  for (let i = 0; i < 2; i++) {
    const result = m.sh(m.services.remove("node"));
    expect(result.status, result.stderr).toBe(0);
    expect(m.state()).toBe("gone");
  }
});

test("workspace stop allows an immediate start of the stopped service", () => {
  const m = machine();
  const hub = { name: "sh.fleetd.hub.plist", unit: "hub" };
  for (const what of ["stop", "restart"] as const) {
    for (const [cmd, args] of serviceSteps(what, hub, "darwin", what === "stop")) {
      const result = m.run(cmd, args);
      expect(result.status, result.stderr).toBe(0);
    }
  }
  expect(m.state()).toBe("started");
});

test("a stuck launchd service stops the command before bootstrap", () => {
  const m = machine("stuck");
  const result = m.sh(m.services.restart("node", true));
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("gui/501/sh.fleetd.node");
  expect(result.stderr).toContain("100 seconds");
});
