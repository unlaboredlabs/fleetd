import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pushTaskBranch } from "../src/node/worktree/autopush.ts";
import { git } from "../src/node/worktree/index.ts";

const dirs: string[] = [];

function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

async function initRepoWithBareRemote(): Promise<{ bare: string; work: string }> {
  const root = tempDir("fleetd-autopush-");
  const bare = join(root, "remote.git");
  const work = join(root, "work");
  await git(root, ["init", "--bare", "--initial-branch=main", bare]);
  await git(root, ["clone", bare, work]);
  await git(work, ["config", "user.email", "test@fleetd.dev"]);
  await git(work, ["config", "user.name", "Fleetd Test"]);
  writeFileSync(join(work, "README.md"), "init\n");
  await git(work, ["add", "README.md"]);
  await git(work, ["commit", "-m", "initial"]);
  await git(work, ["push", "-u", "origin", "main"]);
  return { bare, work };
}

afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

describe("worktree autopush", () => {
  test("pushes unpushed commits on the task's own branch and is idempotent", async () => {
    const { bare, work } = await initRepoWithBareRemote();
    const branch = "fleetd/task-save-work";
    await git(work, ["checkout", "-b", branch]);

    // No new commits yet: nothing to push.
    expect(await pushTaskBranch(work, branch)).toBe("up_to_date");

    // Make a commit on the task branch: autopush sends it to origin.
    writeFileSync(join(work, "work.txt"), "progress\n");
    await git(work, ["add", "work.txt"]);
    await git(work, ["commit", "-m", "save progress"]);
    const localSha = (await git(work, ["rev-parse", "HEAD"])).trim();

    expect(await pushTaskBranch(work, branch)).toBe("pushed");
    const remoteSha = (await git(bare, ["rev-parse", `refs/heads/${branch}`])).trim();
    expect(remoteSha).toBe(localSha);

    // Second call with no new commits is a no-op.
    expect(await pushTaskBranch(work, branch)).toBe("up_to_date");
  });

  test("never pushes main, master, or a branch other than the task's own", async () => {
    const { bare, work } = await initRepoWithBareRemote();
    const initialMain = (await git(bare, ["rev-parse", "refs/heads/main"])).trim();

    writeFileSync(join(work, "main-edit.txt"), "oops\n");
    await git(work, ["add", "main-edit.txt"]);
    await git(work, ["commit", "-m", "local main commit"]);

    expect(await pushTaskBranch(work, "main")).toBe("skipped");
    expect(await pushTaskBranch(work, "fleetd/other-branch")).toBe("skipped");
    expect((await git(bare, ["rev-parse", "refs/heads/main"])).trim()).toBe(initialMain);
  });

  test("never force-pushes over someone else's push on the same branch", async () => {
    const { bare, work } = await initRepoWithBareRemote();
    const branch = "fleetd/task-shared";
    await git(work, ["checkout", "-b", branch]);
    writeFileSync(join(work, "a.txt"), "one\n");
    await git(work, ["add", "a.txt"]);
    await git(work, ["commit", "-m", "first"]);
    expect(await pushTaskBranch(work, branch)).toBe("pushed");

    // Another clone pushes a newer commit to the same branch.
    const other = tempDir("fleetd-autopush-other-");
    await git(other, ["clone", "--branch", branch, bare, "."]);
    await git(other, ["config", "user.email", "other@fleetd.dev"]);
    await git(other, ["config", "user.name", "Other"]);
    writeFileSync(join(other, "b.txt"), "two\n");
    await git(other, ["add", "b.txt"]);
    await git(other, ["commit", "-m", "other push"]);
    await git(other, ["push", "origin", branch]);
    const otherSha = (await git(bare, ["rev-parse", `refs/heads/${branch}`])).trim();

    // Local worktree makes a diverging commit without pulling.
    writeFileSync(join(work, "c.txt"), "three\n");
    await git(work, ["add", "c.txt"]);
    await git(work, ["commit", "-m", "diverging commit"]);

    const outcome = await pushTaskBranch(work, branch);
    expect(outcome === "failed" || outcome === "skipped").toBe(true);
    // Remote still has the other person's commit untouched.
    expect((await git(bare, ["rev-parse", `refs/heads/${branch}`])).trim()).toBe(otherSha);
  });
});
