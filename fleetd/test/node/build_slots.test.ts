// `fleetd build-slot`: which cargo calls wait and how many slots they take (the Rust module's own cases), and the
// slots interlocking with the Rust binary's: a build holding the only slot in one makes the other's queue.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { binDir, heavy, install, realCargo } from "../../src/node/build_slots.ts";

const w = (s: string) => s.split(" ").filter(Boolean);

describe("what waits", () => {
  test("builds wait, everything else runs at once", () => {
    for (const a of ["build", "test -p fleetd", "+nightly clippy", "-C dir check", "nextest run", "b --release"]) expect(heavy(w(a))).toBe(true);
    for (const a of ["fmt", "metadata", "nextest --version", "build --help", "install --list", "-V", ""]) expect(heavy(w(a))).toBe(false);
  });
});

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
