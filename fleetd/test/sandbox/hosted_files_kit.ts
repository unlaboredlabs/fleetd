// A hosted box's files (src/node/sandbox/remote/files.ts) with a stand-in box on this machine whose paths sit under a
// dir of its own: the worktree goes in as it is here (commits not on origin, uncommitted and untracked work, not
// what's ignored), at the same path and git dir, with fleetd's own files of its git dir; the box's work comes back
// as commits and uncommitted changes; a bot's plain folder (no repo) goes in and comes back whole; a launch's named
// files are mirrored; a chat file is read under the machine's rules.
import { afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { RunOutcome } from "../../src/node/cmd/index.ts";
import { type BoxFs } from "../../src/node/sandbox/remote/files.ts";

export function workspace() {
  const tmp = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-hosted-files-"));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  const HOME = join(tmp, "box-home");
  mkdirSync(HOME, { recursive: true });
  const ENV = { HOME, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" };

  function sh(cwd: string, cmd: string): string {
    const r = Bun.spawnSync(["sh", "-c", cmd], { cwd, env: { ...process.env, HOME, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" } });
    if (r.exitCode !== 0) throw new Error(`${cmd}: ${r.stderr.toString()}`);
    return r.stdout.toString().replace(/\n+$/, "");
  }
  return { tmp, ENV, sh };
}

/** A box on this machine: its commands run here, its files are this machine's (paths already under its root). */
export const local: BoxFs = {
  async run(r): Promise<RunOutcome> {
    const p = Bun.spawnSync(r.argv, { cwd: r.cwd, env: { ...(r.env as Record<string, string>), GIT_AUTHOR_NAME: "box", GIT_AUTHOR_EMAIL: "box@x", GIT_COMMITTER_NAME: "box", GIT_COMMITTER_EMAIL: "box@x" } });
    return { exitCode: p.exitCode, outputTail: p.stdout.toString() + p.stderr.toString(), timedOut: false };
  },
  async write(path, bytes) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
  },
  async read(path, max) {
    const b = readFileSync(path);
    if (b.length > max) throw new Error(`${path} in the box is larger than ${max} bytes`);
    return new Uint8Array(b);
  },
};
