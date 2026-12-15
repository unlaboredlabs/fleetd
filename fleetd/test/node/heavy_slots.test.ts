import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HELD, install } from "../../src/node/heavy_slots.ts";

test("a check that wraps itself, run under fleetd-heavy, takes one slot, not two", async () => {
  const home = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-heavy-slots-"));
  writeFileSync(join(home, "node.json"), JSON.stringify({ hub: "http://127.0.0.1:1", machineId: "devbox", name: "devbox", enrolled: true, heavySlots: 1 }));
  const wrapper = install(home, [process.execPath, join(import.meta.dir, "../../src/main.ts")]);
  const env: Record<string, string | undefined> = { ...process.env, WRAPPER: wrapper };
  delete env[HELD];
  delete env.FLEETD_CHECK_SLOT;
  const nests = join(home, "nests");
  writeFileSync(nests, `#!/bin/sh\n[ -n "$FLEETD_HEAVY_SLOT" ] || exec "$WRAPPER" "$0" "$@"\n`);
  chmodSync(nests, 0o755);
  const proc = Bun.spawn([wrapper, nests], { env, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  expect(await proc.exited).toBe(0);
  expect(await new Response(proc.stderr).text()).toBe("");
}, 30_000);
