import { expect, test } from "bun:test";
import { join } from "node:path";
import { snapshotTree } from "../../src/node/worktree/snapshot.ts";
import { workspace } from "./hosted_files_kit.ts";

const { tmp, sh } = workspace();

test.each(["unlink", "replace", "dangling"])("a build changing symlinks leaves steady edits in the snapshot (%s)", async (change) => {
  const cwd = join(tmp, `links-${change}`);
  sh(tmp, `git init -q ${cwd}`);
  sh(cwd, "echo original > tracked && git add tracked && echo edited > tracked");
  const writer = Bun.spawn([process.execPath, "-e", `
    import { symlinkSync, unlinkSync, renameSync, writeFileSync } from "node:fs";
    for (let i = 0; ; i++) {
      if ("${change}" === "dangling") {
        if (i % 4 < 2) writeFileSync(".git/tmp", "");
        else symlinkSync("missing", ".git/tmp");
        renameSync(".git/tmp", "l" + i % 2);
      } else if ("${change}" === "replace") {
        if (i % 128 < 64) writeFileSync(".git/tmp", "");
        else symlinkSync("tracked", ".git/tmp");
        renameSync(".git/tmp", "l" + i % 64);
      } else {
        symlinkSync("tracked", "l" + i % 8);
        if (i >= 4) unlinkSync("l" + (i - 4) % 8);
      }
      if (i === 128) console.log("ready");
    }
  `], { cwd, stdout: "pipe" });
  try {
    expect((await writer.stdout.getReader().read()).done).toBe(false);
    // Each snapshot has a private index. Take the same ten samples during replacement in pairs:
    // each may have to copy and verify all 64 entries separately while they change underneath git.
    const sample = async () => {
      const tree = await snapshotTree(cwd);
      expect(sh(cwd, `git show ${tree}:tracked`)).toBe("edited");
      if (change === "dangling") expect(sh(cwd, `git ls-tree --name-only ${tree}`)).toBe("l0\nl1\ntracked");
    };
    if (change === "replace") {
      for (let i = 0; i < 5; i++) await Promise.all([sample(), sample()]);
    } else {
      for (let i = 0; i < 30; i++) await sample();
    }
    expect(writer.exitCode).toBeNull();
  } finally {
    writer.kill();
    await writer.exited;
  }
}, 30_000);
