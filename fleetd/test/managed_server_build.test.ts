// The one file a server gets: it builds, says what it is, and is the program.
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("fleetd-server builds into one file that holds the machine's program and fleetd's tools, and the build says its sum", () => {
  const folder = mkdtempSync(join(tmpdir(), "fleetd-server-build-"));
  try {
    const built = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/managed/server/build.ts"), folder], { stdout: "pipe", stderr: "pipe" });
    expect(built.stderr.toString()).toBe("");
    const file = readFileSync(join(folder, "fleetd-server"));
    expect(built.stdout.toString()).toBe(`fleetd-server ${new Bun.CryptoHasher("sha256").update(file).digest("hex")} ${file.length}\n`);
    // With the machine's program and fleetd's tools inside it is the program: it knows its commands. Run from its
    // source it has neither to give a machine, and says so.
    const run = (argv: string[]) => {
      const done = Bun.spawnSync(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: {} });
      return `${done.exitCode} ${done.stderr.toString().trim()}`;
    };
    expect(run([join(folder, "fleetd-server")])).toBe("2 usage: fleetd-server join | keep | run");
    expect(run([process.execPath, join(import.meta.dir, "../src/managed/server/main.ts")])).toStartWith("2 fleetd-server: this isn't a built one");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}, 60_000);
