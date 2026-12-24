import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionService } from "../src/node/sessions/index.ts";
import { hubCalls, sessionConfig, until } from "./node/session-kit.ts";
import { addToPath } from "../src/node/order_token.ts";
import { AUTOPUSH_TIMEOUT_MS, pushTaskBranch } from "../src/node/worktree/autopush.ts";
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

  test.each(["open", "closed", "merged", "unreadable"])("automatic pushes stop when the PR is %s", async state => {
    const { bare, work } = await initRepoWithBareRemote();
    const branch = "fleetd/task-reviewed";
    await git(work, ["checkout", "-b", branch]);
    // Use real pushes to a bare repo and a stand-in for GitHub's branch lookup.
    const url = "https://github.com/example/widgets.git";
    await git(work, ["remote", "set-url", "origin", url]);
    await git(work, ["config", `url.${bare}.insteadOf`, url]);
    const bin = tempDir("gh-");
    const path = process.env.PATH;
    process.env.PATH = bin + ":" + path;
    const answer = (reply: string) => writeFileSync(join(bin, "gh"), `#!/bin/sh
case "$*" in *"repos/example/widgets/pulls?head=example%3Afleetd%2Ftask-reviewed&state=all"*) ;; *) exit 1 ;; esac
${reply}
`, { mode: 0o755 });
    try {
      answer("echo '[]'");
      for (const msg of ["first", "still before opening"]) {
        await git(work, ["commit", "--allow-empty", "-m", msg]);
        expect(await pushTaskBranch(work, branch)).toBe("pushed");
      }
      const reviewed = await git(bare, ["rev-parse", branch]);
      const pull = { state: state === "open" ? "open" : "closed", merged: state === "merged" };
      answer(state === "unreadable" ? "exit 1" : `echo '${JSON.stringify([pull])}'`);
      await git(work, ["commit", "--allow-empty", "-m", "unfinished"]);
      await pushTaskBranch(work, branch);
      expect(await git(bare, ["rev-parse", branch])).toBe(reviewed);
      await git(work, ["push", "origin", branch]);
      expect(await git(bare, ["rev-parse", branch])).toBe(await git(work, ["rev-parse", "HEAD"]));
    } finally {
      process.env.PATH = path;
    }
  });

  for (const args of [
    ["pr", "create"], ["pr", "new"], ["pr", "--repo", "example/widgets", "create"], ["-Rexample/widgets", "pr", "create"],
    ["api", "graphql", "--input", "-"],
  ]) {
    test(`the first tick after gh ${args.join(" ")} skips the new commit`, async () => {
      const { bare, work } = await initRepoWithBareRemote();
      const branch = "fleetd/task-opening";
      await git(work, ["checkout", "-b", branch]);
      await git(work, ["commit", "--allow-empty", "-m", "checked"]);
      await git(work, ["push", "origin", branch]);
      const reviewed = await git(bare, ["rev-parse", branch]);
      const dir = tempDir("gh-");
      writeFileSync(join(dir, "gh"), '#!/bin/sh\n[ -e "$(git rev-parse --absolute-git-dir)/fleetd-pr" ] && echo opened\n', { mode: 0o755 });
      const env = { PATH: `${dir}:/usr/bin:/bin`, FLEETD_WRITER: "1" };
      addToPath(dir, env, join(dir, "unused"), []);
      const result = Bun.spawnSync(["gh", ...args, ...(args.includes("pr") ? ["--head", branch] : [])], { cwd: work, env });
      expect(result.stdout.toString()).toBe("opened\n");
      await git(work, ["commit", "--allow-empty", "-m", "unfinished"]);
      await pushTaskBranch(work, branch);
      expect(await git(bare, ["rev-parse", branch])).toBe(reviewed);
    });
  }

  test("gh refuses after the full wait if a push is still running or its mark cannot be checked", async () => {
    const { work } = await initRepoWithBareRemote();
    const dir = tempDir("gh-wait-");
    const env = { PATH: `${dir}:/usr/bin:/bin`, FLEETD_WRITER: "1" };
    addToPath(dir, env, join(dir, "unused"), []);
    writeFileSync(join(work, ".git/fleetd-pushing-test"), "");
    writeFileSync(join(dir, "sleep"), '#!/bin/sh\necho "$1"\n', { mode: 0o755 });
    writeFileSync(join(dir, "gh"), "#!/bin/sh\nexit 7\n", { mode: 0o755 });
    const refused = (...args: string[]) => {
      const result = Bun.spawnSync(["gh", ...args], { cwd: work, env });
      const seconds = result.stdout.toString().trim().split("\n").reduce((sum, n) => sum + Number(n), 0);
      expect(seconds * 1000).toBeGreaterThan(AUTOPUSH_TIMEOUT_MS);
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString().trim()).toBe("fleetd: an automatic push is still running. Please try again.");
    };
    refused("pr", "create");
    writeFileSync(join(dir, "find"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    refused("api", "repos/example/widgets/pulls");
  });

  test.each([false, true])("gh cannot open on the old tip while an automatic push is in flight, sandbox = %p", async hosted => {
    const { bare, work } = await initRepoWithBareRemote();
    const branch = "fleetd/task-race";
    await git(work, ["checkout", "-b", branch]);
    await git(work, ["commit", "--allow-empty", "-m", "checked"]);
    await git(work, ["push", "origin", branch]);
    const dir = tempDir("opening-");
    const writer = hosted ? join(dir, "box") : work;
    if (hosted) await git(dir, ["clone", "-b", branch, bare, writer]);
    const env = { PATH: `${dir}:/usr/bin:/bin`, FLEETD_WRITER: "1", FLEETD_WRITER_CWD: writer };
    addToPath(dir, env, join(dir, "unused"), []);
    const script = (path: string, text: string) => writeFileSync(path, "#!/bin/sh\n" + text + "\n", { mode: 0o755 });
    script(join(dir, "gh"), `git -C "${bare}" log -1 --format=%s ${branch}`);
    // Hold the ref update until both wrappers are waiting on the push.
    script(join(bare, "hooks/pre-receive"), `mkfifo "${dir}/release" && read -r done <"${dir}/release"`);
    script(join(dir, "sleep"), `touch "${dir}/$CALL.waited"; exec /bin/sleep 1`);
    const box: BoxFs = {
      async run({ argv, env }) {
        const result = Bun.spawnSync(argv, { env: { ...env, GIT_DIR: join(writer, ".git"), GIT_WORK_TREE: writer } });
        return { exitCode: result.exitCode, timedOut: false, outputTail: result.stdout.toString() + result.stderr.toString() };
      },
      read: async () => new Uint8Array(), write: async () => {},
    };
    await git(work, ["commit", "--allow-empty", "-m", "unfinished"]);
    const push = pushTaskBranch(work, branch, undefined, undefined, { box: hosted ? box : undefined });
    await until("receive hook", () => existsSync(join(dir, "release")));
    const start = (command: string, ...args: string[]) => Bun.spawn(["gh", command, ...args], {
      cwd: writer, env: { ...env, CALL: command }, stdout: "pipe",
    });
    const create = start("pr", "--repo", "example/widgets", "create", "--head", branch);
    const post = start("api", "-X", "POST", "repos/example/widgets/pulls", "-f", "title=test", "-f", "head=" + branch, "-f", "base=main");
    try {
      await until("both calls waiting", () => ["pr", "api"].every(c => existsSync(join(dir, c + ".waited"))), 5000);
    } finally {
      writeFileSync(join(dir, "release"), "go\n");
    }
    expect(await push).toBe("pushed");
    for (const call of [create, post]) {
      expect(await call.exited).toBe(0);
      expect((await new Response(call.stdout).text()).trim()).toBe("unfinished");
    }
  }, 15_000);

  test.each([false, true])("a gh search delays backups only until the mark expires, interrupted = %p", async interrupted => {
    const { bare, work } = await initRepoWithBareRemote();
    const branch = "fleetd/task-search";
    await git(work, ["checkout", "-b", branch]);
    await git(work, ["commit", "--allow-empty", "-m", "first"]);
    expect(await pushTaskBranch(work, branch)).toBe("pushed");
    const dir = tempDir("gh-");
    const mark = join(work, ".git/fleetd-pr");
    writeFileSync(join(dir, "gh"), `#!/bin/sh
[ -e "${mark}" ] || exit 5
${interrupted ? 'kill -TERM "$PPID"' : 'touch -t 200001010000 "' + mark + '"'}
`, { mode: 0o755 });
    const env = { PATH: `${dir}:/usr/bin:/bin`, FLEETD_WRITER: "1", FLEETD_WRITER_CWD: work };
    addToPath(dir, env, join(dir, "unused"), []);
    const result = Bun.spawnSync(["gh", "api", "-X", "GET", "search/code", "-f", "q=createPullRequest repo:example/widgets"], { cwd: dir, env });
    if (interrupted) expect(result.signalCode).toBe("SIGTERM");
    else expect(result.exitCode).toBe(0);
    await git(work, ["commit", "--allow-empty", "-m", "next"]);
    expect(await pushTaskBranch(work, branch)).toBe("skipped");
    const old = new Date(Date.now() - 121_000);
    utimesSync(mark, old, old);
    expect(await pushTaskBranch(work, branch)).toBe("pushed");
    expect(await git(bare, ["rev-parse", branch])).toBe(await git(work, ["rev-parse", "HEAD"]));
  });

  test.each(["gitcafe", "origin"])("%s stops backing up on the PR tool's pushed-head check or an earlier PR", async host => {
    const { bare, work } = await initRepoWithBareRemote();
    const service = await SessionService.start(sessionConfig(tempDir("session-")));
    const { ok } = hubCalls(() => service);
    try {
      const url = "https://" + (host === "gitcafe" ? "git.cafe" : "origin.cursor.com") + "/example/widgets.git";
      await git(work, ["remote", "set-url", "origin", url]);
      await git(work, ["config", `url.${bare}.insteadOf`, url]);
      await ok("project_upsert", { projectId: "project", title: "demo", workspaceRoot: work });
      for (const earlier of [false, true]) {
        const sessionId = earlier ? "moved" : "new";
        const branch = "fleetd/" + sessionId;
        const launched = await ok("launch", {
          sessionId, projectId: "project", runtimeMode: "full-access", role: "worker", prompt: "write", runId: "start",
          workspace: { type: "worktree", baseRef: "main", branch, stopAutoPush: earlier },
          gitTools: { host, access: "write" },
        });
        const path = launched.summary.worktreePath;
        await until("first turn", () => service.store.session(sessionId)?.summary.latestRun?.status === "completed");
        await git(path, ["commit", "--allow-empty", "-m", sessionId]);
        if (earlier) await git(path, ["push", "origin", branch]);
        else {
          const tools = service.gitTools(sessionId);
          expect(await pushTaskBranch(path, branch, undefined, tools)).toBe("skipped");
          const stopAutoPush = service.store.session(sessionId)?.local.stopAutoPush;
          expect(stopAutoPush).toBe(false);
          expect(await pushTaskBranch(path, branch, undefined, tools, { stopAutoPush })).toBe("pushed");
          await ok("subscribe");
        }
        const head = await git(bare, ["rev-parse", branch]);
        if (!earlier) expect((await ok("changes", { sessionId, pushed: true })).pushed).toEqual({ branch, head: head.trim() });
        expect(service.store.session(sessionId)?.local.stopAutoPush).toBe(true);
        await git(path, ["commit", "--allow-empty", "-m", "unfinished"]);
        await ok("send", { sessionId, runId: "fix", text: "go on" });
        await until("turn end", () => service.store.run(sessionId, "fix")?.status === "completed");
        expect((await ok("changes", { sessionId, pushed: true })).pushed).toBeUndefined();
        expect(await git(bare, ["rev-parse", branch])).toBe(head);
        if (!earlier) {
          await ok("changes", { sessionId, resumeAutoPush: branch });
          const stopAutoPush = service.store.session(sessionId)?.local.stopAutoPush;
          expect(stopAutoPush).toBe(false);
          expect(await pushTaskBranch(path, branch, undefined, service.gitTools(sessionId), { stopAutoPush })).toBe("pushed");
        }
      }
    } finally { await service.stopAll(); }
  }, 30_000);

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
    // The box's clone as one repository: its task branch and a main it conflicts with, as a fetch of origin/main
    // leaves them (no remote: the check reads only the clone's own state).
    const boxClone = tempDir("fleetd-autopush-box-");
    const branch = "fleetd/task-rebase-guard";
    await git(boxClone, ["init", "--initial-branch=main"]);
    await git(boxClone, ["config", "user.email", "test@fleetd.dev"]);
    await git(boxClone, ["config", "user.name", "Fleetd Test"]);
    writeFileSync(join(boxClone, "shared.txt"), "init\n");
    await git(boxClone, ["add", "shared.txt"]);
    await git(boxClone, ["commit", "-m", "initial"]);
    await git(boxClone, ["checkout", "-b", branch]);
    writeFileSync(join(boxClone, "shared.txt"), "task commit\n");
    await git(boxClone, ["commit", "-am", "task"]);
    await git(boxClone, ["checkout", "main"]);
    writeFileSync(join(boxClone, "shared.txt"), "conflicting main\n");
    await git(boxClone, ["commit", "-am", "main conflict"]);
    await git(boxClone, ["checkout", branch]);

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

    const mark = join(boxClone, ".git/fleetd-pr");
    writeFileSync(mark, "");
    expect(await canPushFromBox(localBox, { cwd: boxClone, branch, env: {} })).toBe(false);
    utimesSync(mark, 1, 1);
    expect(await canPushFromBox(localBox, { cwd: boxClone, branch, env: {} })).toBe(true);

    // Start a conflicting rebase: paused mid-rebase must be rejected.
    const rebaseFailed = await git(boxClone, ["rebase", "main"]).then(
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
