// The seam for where a session runs (src/node/place): every session is in the `process` place, which starts, adopts,
// stops and ends hosts, runs setup commands and reads chat files on this machine; and setup runs its commands through
// the place it is given, never a spawn of its own.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { processPlace } from "../../src/node/place/process.ts";

const root = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-place-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let dirs = 0;
const fresh = () => {
  const dir = join(root, `d${++dirs}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

test("process runs a command in the worktree with its env, its secrets scrubbed, killed at its limit", async () => {
  const cwd = fresh();
  const ran = await processPlace.run({ cwd, argv: ["sh", "-c", 'pwd; echo "$TOKEN"'], timeoutSec: 10, env: { PATH: process.env.PATH!, TOKEN: "s3cret" }, scrub: ["s3cret"] });
  expect(ran.exitCode).toBe(0);
  expect(ran.outputTail).toContain(cwd);
  expect(ran.outputTail).toContain("[secret]");
  expect(ran.outputTail).not.toContain("s3cret");
  const slow = await processPlace.run({ cwd, argv: ["sh", "-c", "sleep 5"], timeoutSec: 0.2, env: { PATH: process.env.PATH! } });
  expect(slow.timedOut).toBe(true);
});
