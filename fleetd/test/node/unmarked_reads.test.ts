// The node's home doesn't mark when a file or folder in it was read (node/unmarked_reads.ts): on ext4 the mark waits
// for a busy disk, and the node's one thread with it.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unmarkedReads } from "../../src/node/unmarked_reads.ts";

const root = mkdtempSync(join(realpathSync(tmpdir()), "fleetd-unmarked-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
// Without the flag to begin with, also where the machine's scratch folder has it.
if (process.platform === "linux" && Bun.which("chattr")) Bun.spawnSync(["chattr", "-A", root], { stderr: "ignore" });
const home = join(root, "home");
mkdirSync(home);

/** Whether looking at `path` for the first time since it changed marked it as read. */
function marked(path: string): boolean {
  const long = new Date("2001-01-01T00:00:00Z");
  utimesSync(path, long, new Date());
  if (statSync(path).isDirectory()) readdirSync(path);
  else readFileSync(path);
  return statSync(path).atimeMs !== long.getTime();
}
const file = (...at: string[]) => (writeFileSync(join(home, ...at), "{}"), join(home, ...at));

// Where the disk takes the flag, as a machine's ext4 does.
const probe = mkdtempSync(join(realpathSync(tmpdir()), "fleetd-flag-"));
const flags = process.platform === "linux" && Bun.which("chattr") !== null && Bun.spawnSync(["chattr", "+A", probe], { stderr: "ignore" }).success;
rmSync(probe, { recursive: true });

test.skipIf(!flags)("what a node writes in its home is read without a mark, in a home of before too", async () => {
  const signin = "model-accounts/google/someone/antigravity-cli";
  for (const dir of ["sessions/old/device", "hosts", signin, "worktrees/theirs", "tmp/theirs"]) mkdirSync(join(home, dir), { recursive: true });
  const before = [file("node.json"), file("sessions/old/mcp-servers.json"), file(signin, "token")];

  await unmarkedReads(home);

  mkdirSync(join(home, "sessions/new"));
  const written = [file("sessions/old/tools.json"), file("sessions/old/device/config.json"), file("sessions/new/mcp-servers.json"), file(signin, "renewed")];
  expect([...before, ...written, join(home, "sessions/new"), join(home, "hosts"), home].filter(marked)).toEqual([]);
  // What an agent already works in is left as it is.
  expect(Bun.spawnSync(["lsattr", "-d", join(home, "worktrees/theirs"), join(home, "tmp/theirs")]).stdout.toString()).not.toMatch(/^\S*A/m);

  // Once it is done, a later start walks nothing.
  Bun.spawnSync(["chattr", "-A", join(home, "hosts")]);
  await unmarkedReads(home);
  expect(Bun.spawnSync(["lsattr", "-d", join(home, "hosts")]).stdout.toString()).not.toMatch(/^\S*A/m);
});

test.skipIf(!flags)("a folder the node makes while its home is gone through is not missed", async () => {
  const fresh = join(root, "fresh");
  const bin = join(root, "bin");
  mkdirSync(join(fresh, "sessions"), { recursive: true });
  mkdirSync(bin);
  // Each time the flag is about to be set, the node makes two more folders.
  writeFileSync(join(bin, "chattr"), `#!/bin/sh\nmkdir "at-$$" "sessions/at-$$"\nexec ${Bun.which("chattr")} "$@"\n`, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    await unmarkedReads(fresh);
  } finally {
    process.env.PATH = path;
  }
  const made = [fresh, join(fresh, "sessions")].flatMap((dir) => readdirSync(dir).filter((n) => n.startsWith("at-")).map((n) => join(dir, n)));
  expect(made.length).toBeGreaterThan(2);
  expect(made.filter(marked)).toEqual([]);
});
