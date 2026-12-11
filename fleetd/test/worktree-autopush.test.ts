import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pushTaskBranch } from "../src/node/worktree/autopush.ts";
import { ensureFromRemoteOrBase, freshBase, git } from "../src/node/worktree/index.ts";
import { canPushFromBox, type BoxFs } from "../src/node/sandbox/remote/files.ts";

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

  test("a task moving to another machine checks out its auto-pushed branch and can keep auto-pushing", async () => {
    const { bare, work: machineA } = await initRepoWithBareRemote();
    const branch = "fleetd/task-moved-art";
    await git(machineA, ["checkout", "-b", branch]);
    writeFileSync(join(machineA, "art.txt"), "saved on devbox\n");
    await git(machineA, ["add", "art.txt"]);
    await git(machineA, ["commit", "-m", "saved art"]);
    const pushedShaA = (await git(machineA, ["rev-parse", "HEAD"])).trim();
    expect(await pushTaskBranch(machineA, branch)).toBe("pushed");

    // Machine B has a fresh clone of the repo and launches a worktree for the moved task's branch.
    const rootB = tempDir("fleetd-autopush-b-");
    const machineB = join(rootB, "repo");
    const wtB = join(rootB, "wt");
    await git(rootB, ["clone", bare, machineB]);
    const baseB = await freshBase(machineB, "main");
    await ensureFromRemoteOrBase(machineB, wtB, branch, baseB.sha);

    // Machine B's worktree starts at the auto-pushed commit from machine A, not origin/main.
    expect((await git(wtB, ["rev-parse", "HEAD"])).trim()).toBe(pushedShaA);

    // Committing on machine B and auto-pushing fast-forwards cleanly.
    await git(wtB, ["config", "user.email", "test@fleetd.dev"]);
    await git(wtB, ["config", "user.name", "Fleetd Test"]);
    writeFileSync(join(wtB, "more.txt"), "continued on runner\n");
    await git(wtB, ["add", "more.txt"]);
    await git(wtB, ["commit", "-m", "continue on runner"]);
    const shaB = (await git(wtB, ["rev-parse", "HEAD"])).trim();
    expect(await pushTaskBranch(wtB, branch)).toBe("pushed");
    expect((await git(bare, ["rev-parse", `refs/heads/${branch}`])).trim()).toBe(shaB);
  });

  test("canPushFromBox rejects a hosted box paused mid-rebase or on another branch", async () => {
    const { bare, work: nodeClone } = await initRepoWithBareRemote();
    const branch = "fleetd/task-rebase-guard";
    await git(nodeClone, ["checkout", "-b", branch]);
    writeFileSync(join(nodeClone, "shared.txt"), "task commit 1\n");
    await git(nodeClone, ["add", "shared.txt"]);
    await git(nodeClone, ["commit", "-m", "task 1"]);
    writeFileSync(join(nodeClone, "shared.txt"), "task commit 2\n");
    await git(nodeClone, ["add", "shared.txt"]);
    await git(nodeClone, ["commit", "-m", "task 2"]);
    expect(await pushTaskBranch(nodeClone, branch)).toBe("pushed");

    // Push a conflicting commit on main.
    const mainClone = tempDir("fleetd-autopush-main-");
    await git(mainClone, ["clone", "--branch", "main", bare, "."]);
    await git(mainClone, ["config", "user.email", "test@fleetd.dev"]);
    await git(mainClone, ["config", "user.name", "Fleetd Test"]);
    writeFileSync(join(mainClone, "shared.txt"), "conflicting main\n");
    await git(mainClone, ["add", "shared.txt"]);
    await git(mainClone, ["commit", "-m", "main conflict"]);
    await git(mainClone, ["push", "origin", "main"]);

    // Hosted box clone of the task branch pauses mid-rebase against origin/main.
    const boxClone = tempDir("fleetd-autopush-box-");
    await git(boxClone, ["clone", "--branch", branch, bare, "."]);
    await git(boxClone, ["config", "user.email", "test@fleetd.dev"]);
    await git(boxClone, ["config", "user.name", "Fleetd Test"]);
    await git(boxClone, ["fetch", "origin", "main"]);

    const localBox: BoxFs = {
      run: async ({ argv, env }) => {
        const child = Bun.spawn(argv, { env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        return { exitCode, stdout, stderr, outputTail: stdout + stderr, timedOut: false };
      },
      read: async () => new Uint8Array(),
      write: async () => {},
    };

    // Cleanly on task branch: allowed.
    expect(await canPushFromBox(localBox, { cwd: boxClone, branch, env: {} })).toBe(true);

    // Start a conflicting rebase: paused mid-rebase must be rejected.
    const rebaseFailed = await git(boxClone, ["rebase", "origin/main"]).then(
      () => false,
      () => true,
    );
    expect(rebaseFailed).toBe(true);
    expect(await canPushFromBox(localBox, { cwd: boxClone, branch, env: {} })).toBe(false);

    // Abort rebase and switch to main: wrong branch must be rejected.
    await git(boxClone, ["rebase", "--abort"]);
    await git(boxClone, ["checkout", "main"]);
    expect(await canPushFromBox(localBox, { cwd: boxClone, branch, env: {} })).toBe(false);

    // Switch back to task branch: allowed again.
    await git(boxClone, ["checkout", branch]);
    expect(await canPushFromBox(localBox, { cwd: boxClone, branch, env: {} })).toBe(true);
  });
});
