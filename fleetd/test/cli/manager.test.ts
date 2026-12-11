// The user's service manager coming back by itself (W781): systemd's user@.service has no Restart=, so a lingering
// user's manager that gets a SIGTERM stays down, the hub and node with it, until that user logs in. Setup writes a root
// drop-in where it may be root without a password, and else says the one command; the doctor checks both.
import { expect, test } from "bun:test";
import { keepManagerCommand, undoManagerScript } from "../../src/cli/setup/units.ts";
import { type Facts, freshFacts, type MachineAddInput, planMachineAdd } from "../../src/cli/setup/machine_plan.ts";

// The command tested in a throwaway systemd container (scripts/manager-restart.sh): after it, a SIGTERM to the user's
// manager has it, the hub and the node back within seconds.
const DEVBOX =
  `sudo sh -c "loginctl enable-linger dev && mkdir -p /etc/systemd/system/user@1000.service.d && ` +
  `printf '[Service]\\nRestart=always\\nRestartSec=5\\n' > /etc/systemd/system/user@1000.service.d/fleetd.conf && systemctl daemon-reload"`;

// The same with linger off before: the drop-in's first line says fleetd turned it on, for `fleetd uninstall` to undo.
const LINGER_OFF = DEVBOX.replace("printf '[Service]", "printf '# fleetd turned linger on\\n[Service]");

// Uninstall (W890) left the drop-in and linger behind. It removes the drop-in, and turns linger off only when the
// drop-in says fleetd turned it on: linger that was on before may serve something else.
test("uninstall undoes the drop-in, and linger only when fleetd turned it on", () => {
  const off = "# fleetd turned linger on\n[Service]\nRestart=always\nRestartSec=5\n";
  const on = "[Service]\nRestart=always\nRestartSec=5\n";
  expect(undoManagerScript("dev", 1000, off)).toBe(
    "rm -f /etc/systemd/system/user@1000.service.d/fleetd.conf; rmdir /etc/systemd/system/user@1000.service.d 2>/dev/null; loginctl disable-linger dev; systemctl daemon-reload",
  );
  expect(undoManagerScript("dev", 1000, on)).not.toContain("linger");
  expect(undoManagerScript("dev", 1000, on)).toContain("rm -f /etc/systemd/system/user@1000.service.d/fleetd.conf;");
});

const input: MachineAddInput = {
  machineId: "devbox",
  hubUrl: "http://devbox:4790",
  gitIdentity: { name: "Dev", email: "dev@example.com" },
  binaryDigest: "d",
  binaryTarget: ["linux", "x64"],
  version: "0.0.0",
  hubHasNodeKey: false,
  service: true,
  mac: false,
};
const facts = (over: Partial<Facts>): Facts => ({ ...freshFacts("dev", "x64"), ...over });
const plan = (over: Partial<Facts>, i: Partial<MachineAddInput> = {}) => planMachineAdd(facts(over), { ...input, ...i });
const keepStep = (p: ReturnType<typeof plan>) => p.steps.find((s) => s.title === "keep dev's service manager running by itself");

test("setup arranges it where it may be root, and else notes the command", () => {
  const sudo = plan({ managerRestart: "no", root: "sudo" });
  expect(keepStep(sudo)?.command).toBe(`sudo -n sh -c "${keepManagerCommand("dev", 1000).slice('sudo sh -c "'.length)}`);
  expect(sudo.notes.join("\n")).not.toContain("service manager");
  // The step comes before the node's start.
  expect(sudo.steps.indexOf(keepStep(sudo)!)).toBe(sudo.steps.length - 2);
  expect(keepStep(plan({ managerRestart: "no", root: "root" }))?.command).toStartWith('sh -c "loginctl enable-linger dev && ');

  const none = plan({ managerRestart: "no", root: "no" });
  expect(keepStep(none)).toBeUndefined();
  // Linger off is the same command's to fix.
  expect(keepStep(plan({ linger: "no", managerRestart: "no", root: "sudo" }))?.command).toBe(`sudo -n ${LINGER_OFF.slice("sudo ".length)}`);

  // Arranged already, or no service to keep: nothing.
  for (const p of [plan({ managerRestart: "always", root: "sudo" }), plan({ managerRestart: "no", root: "sudo" }, { service: false })]) {
    expect(keepStep(p)).toBeUndefined();
    expect(p.notes.join("\n")).not.toContain("service manager");
  }
});

test("a machine joining by itself may come without claude: the join, or its first Claude session, installs it", () => {
  expect(() => plan({ claude: undefined, claudeVersion: undefined })).toThrow("claude is not installed on the machine");
  const later = plan({ claude: undefined, claudeVersion: undefined }, { claudeLater: true });
  expect(later.steps.length).toBeGreaterThan(0);
});
