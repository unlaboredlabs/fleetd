// The user's service manager coming back by itself (W781): systemd's user@.service has no Restart=, so a lingering
// user's manager that gets a SIGTERM stays down, the hub and node with it, until that user logs in. Setup writes a root
// drop-in where it may be root without a password, and else says the one command; the doctor checks both.
import { expect, test } from "bun:test";
import { undoManagerScript } from "../../src/cli/setup/units.ts";

// Uninstall (W890) left the drop-in and linger behind. It removes the drop-in, and turns linger off only when the
// drop-in says fleetd turned it on: linger that was on before may serve something else.
test("uninstall undoes the drop-in, and linger only when fleetd turned it on", () => {
  const off = "# fleetd turned linger on\n[Service]\nRestart=always\nRestartSec=5\n";
  const on = "[Service]\nRestart=always\nRestartSec=5\n";
  expect(undoManagerScript("dev", 1000, off)).toContain("loginctl disable-linger dev");
  expect(undoManagerScript("dev", 1000, on)).not.toContain("linger");
  expect(undoManagerScript("dev", 1000, on)).toContain("rm -f /etc/systemd/system/user@1000.service.d/fleetd.conf;");
});
