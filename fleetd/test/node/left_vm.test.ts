// What local VMs left on a machine updated past their removal (src/node/place/left_vm.ts): a box's record ends with its
// transcript back here, a process its marker names under this node's hosts is ended (another fleet's stays), and the
// sweep clears the VMs' files but the hosted boxes' images.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { reapLeaked } from "../../src/node/place/left_vm.ts";

const root = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-left-vm-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test.skipIf(process.platform !== "linux")("a process a box left under this node's hosts is ended by its marker; another fleet's stays", async () => {
  const hosts = join(root, "node", "hosts");
  const other = join(root, "other", "hosts");
  const spawn = (marker: string) => Bun.spawn(["sleep", "60"], { env: { ...process.env, FLEETD_BOX: marker }, stdio: ["ignore", "ignore", "ignore"] });
  const ours = spawn(join(hosts, "s2"));
  const theirs = spawn(join(other, "s2"));
  try {
    expect(await reapLeaked(hosts)).toBeGreaterThanOrEqual(1);
    expect(await ours.exited).not.toBe(0);
    expect(theirs.exitCode).toBeNull();
  } finally {
    ours.kill("SIGKILL");
    theirs.kill("SIGKILL");
  }
});
