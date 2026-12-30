// A writer's worktree hooks: its pushes wait for its repo's pre-push check, and its commits name its task.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GATE_DIR } from "../../src/node/worktree/hook_scripts.ts";
import { gate } from "../../src/node/worktree/hooks.ts";
import { tempHome } from "../helpers.ts";

const git = (cwd: string, args: string[], env: Record<string, string> = {}) =>
  spawnSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8", env: { ...process.env, ...env } });

test("a repo pre-push hook can exit without reading refs and only its own message reaches stderr", async () => {
  const home = tempHome();
  try {
    const cwd = home.dir;
    git(cwd, ["init", "-q"]);
    git(cwd, ["config", "core.hooksPath", ".git/hooks"]);
    await gate(cwd, {});
    const hook = join(cwd, ".git", "hooks", "pre-push");
    const push = join(cwd, ".git", GATE_DIR, "hooks", "pre-push");
    // Exceed the pipe buffer and ignore SIGPIPE so printf reports a write error when the reader exits.
    const input = `refs/tags/v1 ${"1".repeat(40)} refs/tags/v1 ${"0".repeat(40)}\n`.repeat(2048);
    const run = (script: string) => {
      writeFileSync(hook, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
      return spawnSync("sh", ["-c", 'trap "" PIPE; exec "$0" origin remote', push], { cwd, input, encoding: "utf8" });
    };
    const allowed = run("exit 0");
    expect(allowed.status).toBe(0);
    expect(allowed.stderr).toBe("");
    const refused = run("echo 'repo refused' >&2; exit 1");
    expect(refused.status).toBe(1);
    expect(refused.stderr).toBe("repo refused\n");
    expect(run("cat").stdout).toBe(input);
  } finally {
    home.done();
  }
});

test("a writer's push goes only once the repo's pre-push check passed on its tree", async () => {
  const home = tempHome();
  try {
    const remote = join(home.dir, "remote.git");
    const repo = join(home.dir, "repo");
    spawnSync("git", ["init", "-q", "--bare", remote]);
    mkdirSync(join(repo, ".fleetd"), { recursive: true });
    git(repo, ["init", "-q", "-b", "main"]);
    writeFileSync(join(repo, ".fleetd/pre-push.json"), '{"check": "scripts/check.sh", "background": "scripts/check.sh --background", "wait": "scripts/check.sh --wait"}\n');
    git(repo, ["add", "."]);
    git(repo, ["commit", "-q", "-m", "declare the check"]);
    git(repo, ["remote", "add", "origin", remote]);
    // A PATH without fleetd-heavy (this test may run as an agent's, whose PATH has it), then with a stand-in for it.
    const path = (process.env.PATH ?? "").split(":").filter((d) => !existsSync(join(d, "fleetd-heavy"))).join(":");
    const env: Record<string, string> = { PATH: path };
    await gate(repo, env);
    const refused = git(repo, ["push", "-q", "origin", "main"], env);
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("fleetd: push refused: scripts/check.sh hasn't passed on main's tree at");
    expect(refused.stderr).toContain("Run `scripts/check.sh` in this worktree on what you push");
    expect(refused.stderr).toContain("Start `scripts/check.sh --background`, then wait for it with the Monitor tool running `scripts/check.sh --wait`");
    // On a fleetd machine it says to run the check through fleetd-heavy, as workers' standing rules do; the wait as it is.
    const bin = join(home.dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "fleetd-heavy"), "#!/bin/sh\nexec \"$@\"\n");
    chmodSync(join(bin, "fleetd-heavy"), 0o755);
    const heavy = git(repo, ["push", "-q", "origin", "main"], { ...env, PATH: `${bin}:${path}` });
    expect(heavy.status).not.toBe(0);
    expect(heavy.stderr).toContain("Run `fleetd-heavy scripts/check.sh` in this worktree on what you push");
    expect(heavy.stderr).toContain("Start `fleetd-heavy scripts/check.sh --background`, then wait for it with the Monitor tool running `scripts/check.sh --wait`");
    // The check passed on this tree: it goes.
    const tree = git(repo, ["rev-parse", "HEAD^{tree}"]).stdout.trim();
    appendFileSync(join(repo, ".git", "fleetd-checked"), `${tree}\n`);
    expect(git(repo, ["push", "-q", "origin", "main"], env).status).toBe(0);
    // Without the session's environment (a person's push) the gate isn't there.
    git(repo, ["commit", "-q", "--allow-empty", "-m", "unchecked"]);
    expect(git(repo, ["push", "-q", "origin", "main"]).status).toBe(0);
  } finally {
    home.done();
  }
});
