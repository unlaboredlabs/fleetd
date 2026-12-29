// `fleetd-server` for test/managed_server.test.ts: the real commands under a folder of the test's, with stand-ins for
// the machines (kept in a file, so they outlive a killed program as real ones do) and for switching the server off.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { cli } from "../src/managed/server/cli.ts";
import { FakeNets, FakeVms } from "../fakes/vms.ts";

const root = process.env.FAKE_SERVER_ROOT!;
cli(process.argv.slice(2), {
  self: [process.execPath, import.meta.path],
  root,
  vms: () => new FakeVms(join(root, "vms.json")),
  nets: () => new FakeNets(),
  port: 2,
  files: () => async () => ({ hypervisor: "/hypervisor", kernel: "/kernel", rootImage: "/root", code: "/code" }),
  powerOff: () => writeFileSync(join(root, "off"), ""),
}).then((code) => process.exit(code));
