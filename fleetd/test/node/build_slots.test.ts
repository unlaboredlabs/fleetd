import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { binDir, install, realCargo } from "../../src/node/build_slots.ts";

test("another fleet's cargo wrapper on the PATH is never the real cargo: two wrappers would run each other without end", () => {
  const root = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-wrappers-"));
  try {
    const a = join(root, "a");
    const b = join(root, "b");
    install(a, ["/x/fleetd"]);
    install(b, ["/y/fleetd"]);
    const real = join(root, "real");
    mkdirSync(real);
    writeFileSync(join(real, "cargo"), "#!/bin/sh\necho real\n");
    chmodSync(join(real, "cargo"), 0o755);
    expect(realCargo(`${binDir(a)}:${binDir(b)}:${real}`, binDir(a))).toBe(join(real, "cargo"));
    expect(realCargo(`${binDir(a)}:${binDir(b)}`, binDir(a))).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
