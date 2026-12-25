// The node's home doesn't mark when a file or folder in it was read (node/unmarked_reads.ts): on ext4 the mark waits
// for a busy disk, and the node's one thread with it.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unmarkedReads } from "../../src/node/unmarked_reads.ts";

const home = mkdtempSync(join(realpathSync(tmpdir()), "fleetd-unmarked-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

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
  for (const dir of ["sessions/old", "hosts", "worktrees/theirs", "tmp/theirs"]) mkdirSync(join(home, dir), { recursive: true });
  const config = file("node.json");

  await unmarkedReads(home);

  mkdirSync(join(home, "sessions/new"));
  expect([config, file("sessions/old/mcp-servers.json"), file("sessions/new/mcp-servers.json"), join(home, "sessions/new"), join(home, "hosts"), home].filter(marked)).toEqual([]);
  // What an agent already works in is left as it is.
  expect(Bun.spawnSync(["lsattr", "-d", join(home, "worktrees/theirs"), join(home, "tmp/theirs")]).stdout.toString()).not.toMatch(/^\S*A/m);

  // Once it is done, a later start walks nothing.
  Bun.spawnSync(["chattr", "-A", join(home, "hosts")]);
  await unmarkedReads(home);
  expect(Bun.spawnSync(["lsattr", "-d", join(home, "hosts")]).stdout.toString()).not.toMatch(/^\S*A/m);
});
