// A hosted box's files (src/node/sandbox/remote/files.ts) with a stand-in box on this machine whose paths sit under a
// dir of its own: the worktree goes in as it is here (commits not on origin, uncommitted and untracked work, not
// what's ignored), at the same path and git dir, with fleetd's own files of its git dir; the box's work comes back
// as commits and uncommitted changes; a bot's plain folder (no repo) goes in and comes back whole; a launch's named
// files are mirrored; a chat file is read under the machine's rules.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { RunOutcome } from "../../src/node/cmd/index.ts";
import { keepMirrored, mirror, mtimeOf, named, PLAIN, readChatFile, syncIn, syncOut, type BoxFs } from "../../src/node/sandbox/remote/files.ts";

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

/** A box on this machine: its commands run here, its files are this machine's (paths already under its root). */
const local: BoxFs = {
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

test("the worktree goes into the box as it is here, and the box's work comes back", async () => {
  const origin = join(tmp, "origin.git");
  sh(tmp, `git init -q --bare -b main ${origin}`);
  const seed = join(tmp, "seed");
  sh(tmp, `git clone -q ${origin} ${seed}`);
  writeFileSync(join(seed, "a.txt"), "a\n");
  writeFileSync(join(seed, "gone.txt"), "x\n");
  writeFileSync(join(seed, ".gitignore"), "node_modules/\n");
  sh(seed, "git add -A && git commit -qm one && git push -q origin HEAD:main");
  const repo = join(tmp, "checkout");
  sh(tmp, `git clone -q ${origin} ${repo}`);
  sh(repo, "git config extensions.worktreeConfig true");
  const cwd = join(tmp, "worktrees", "T1-thing");
  sh(repo, `git worktree add -q -b fleetd/T1-thing ${cwd} origin/main`);
  // Work here: a commit origin hasn't, a staged change, an untracked file, a deleted one, an ignored dir.
  writeFileSync(join(cwd, "b.txt"), "b\n");
  sh(cwd, "git add b.txt && git commit -qm two");
  writeFileSync(join(cwd, "a.txt"), "a changed\n");
  sh(cwd, "git add a.txt");
  writeFileSync(join(cwd, "new.txt"), "untracked\n");
  rmSync(join(cwd, "gone.txt"));
  mkdirSync(join(cwd, "node_modules"));
  writeFileSync(join(cwd, "node_modules", "big.js"), "ignored\n");
  const gitDir = sh(cwd, "git rev-parse --absolute-git-dir");
  mkdirSync(join(gitDir, "fleetd-hooks"));
  writeFileSync(join(gitDir, "fleetd-hooks", "prepare-commit-msg"), "#!/bin/sh\n");
  const head = sh(cwd, "git rev-parse HEAD");

  const root = join(tmp, "box");
  const base = await syncIn(local, { cwd, session: "s1", env: ENV, root });
  expect(base).toBe(head);
  const there = root + cwd;
  expect(sh(there, "git rev-parse HEAD")).toBe(head);
  expect(sh(there, "git symbolic-ref --short HEAD")).toBe("fleetd/T1-thing");
  expect(readFileSync(join(there, "a.txt"), "utf8")).toBe("a changed\n");
  expect(readFileSync(join(there, "new.txt"), "utf8")).toBe("untracked\n");
  expect(existsSync(join(there, "gone.txt"))).toBe(false);
  expect(existsSync(join(there, "node_modules"))).toBe(false);
  expect(sh(there, "git status --porcelain").split("\n").sort()).toEqual([" D gone.txt", " M a.txt", "?? new.txt"]);
  // The same git dir as here, with fleetd's own files in it; its origin is the checkout's.
  expect(sh(there, "git rev-parse --absolute-git-dir")).toBe(root + gitDir);
  expect(existsSync(join(root + gitDir, "fleetd-hooks", "prepare-commit-msg"))).toBe(true);
  expect(sh(there, "git remote get-url origin")).toBe(origin);
  // No sync ref is left behind here.
  expect(sh(repo, "git for-each-ref refs/fleetd")).toBe("");

  // The agent works in the box.
  writeFileSync(join(there, "c.txt"), "c\n");
  sh(there, "git add -A && git commit -qm three");
  writeFileSync(join(there, "b.txt"), "b changed in the box\n");
  writeFileSync(join(there, "loose.txt"), "loose\n");
  const boxHead = sh(there, "git rev-parse HEAD");

  await syncOut(local, { cwd, session: "s1", base, env: ENV, root });
  expect(sh(cwd, "git rev-parse HEAD")).toBe(boxHead);
  expect(sh(cwd, "git log --format=%s -3").split("\n")).toEqual(["three", "two", "one"]);
  expect(sh(cwd, "git status --porcelain").split("\n").sort()).toEqual([" M b.txt", "?? loose.txt"]);
  expect(readFileSync(join(cwd, "b.txt"), "utf8")).toBe("b changed in the box\n");
  // What the box committed (its `git add -A` took the untracked file and the deletion) is committed here.
  expect(readFileSync(join(cwd, "new.txt"), "utf8")).toBe("untracked\n");
  expect(existsSync(join(cwd, "gone.txt"))).toBe(false);
  // What's ignored stays as it was here.
  expect(existsSync(join(cwd, "node_modules", "big.js"))).toBe(true);
  expect(sh(repo, "git for-each-ref refs/fleetd")).toBe("");
});

test("a bot with no repo: its plain folder goes into the box as it is here, and comes back whole", async () => {
  // A plain folder failed the box's start: "git rev-parse failed: fatal: not a git repository" (W737).
  const cwd = join(tmp, "projects", "email-client");
  mkdirSync(join(cwd, "notes"), { recursive: true });
  writeFileSync(join(cwd, "a.txt"), "a\n");
  writeFileSync(join(cwd, "gone.txt"), "x\n");
  writeFileSync(join(cwd, "notes", "n.md"), "n\n");
  const root = join(tmp, "box-plain");
  expect(await syncIn(local, { cwd, session: "s-plain", env: ENV, root })).toBe(PLAIN);
  const there = root + cwd;
  expect(readFileSync(join(there, "a.txt"), "utf8")).toBe("a\n");
  expect(readFileSync(join(there, "notes", "n.md"), "utf8")).toBe("n\n");
  expect(existsSync(join(there, ".git"))).toBe(false);

  // The agent works in the box: a change, a new file, a deletion, a folder gone.
  writeFileSync(join(there, "a.txt"), "a changed in the box\n");
  writeFileSync(join(there, "new.txt"), "new\n");
  rmSync(join(there, "gone.txt"));
  rmSync(join(there, "notes"), { recursive: true });
  // Meanwhile the machine's folder gets a file the person sent the lead.
  mkdirSync(join(cwd, ".fleetd", "attachments"), { recursive: true });
  writeFileSync(join(cwd, ".fleetd", "attachments", "F1.png"), "png\n");
  await syncOut(local, { cwd, session: "s-plain", base: PLAIN, env: ENV, root });
  expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("a changed in the box\n");
  expect(readFileSync(join(cwd, "new.txt"), "utf8")).toBe("new\n");
  expect(existsSync(join(cwd, "gone.txt"))).toBe(false);
  expect(existsSync(join(cwd, "notes"))).toBe(false);
  // What the box never had, it didn't take away.
  expect(readFileSync(join(cwd, ".fleetd", "attachments", "F1.png"), "utf8")).toBe("png\n");
  // Nothing of the sync is left beside the folder.
  expect(readdirSync(dirname(cwd))).toEqual(["email-client"]);
});

test("a launch's files under the node's home are mirrored, but what has its own way in", async () => {
  const home = join(tmp, "node-home");
  for (const d of ["sessions/s1/skills", "browser/agent-browser/bin", "tmp/abc", "hosts/s1", "build-slots/bin", "orders/p"]) mkdirSync(join(home, d), { recursive: true });
  writeFileSync(join(home, "sessions/s1/mcp.json"), "{}");
  writeFileSync(join(home, "sessions/s1/settings.json"), "{}");
  writeFileSync(join(home, "browser/agent-browser/bin/agent-browser"), "#!/bin/sh\n");
  writeFileSync(join(home, "orders/p/o.sh"), "export GH_TOKEN=x\n");
  writeFileSync(join(home, "sessions/s1/order-env.sh"), `if [ -r '${join(home, "orders/p/o.sh")}' ]; then . '${join(home, "orders/p/o.sh")}'; fi\n`);
  const argv = ["--mcp-config", join(home, "sessions/s1/mcp.json"), `--settings=${join(home, "sessions/s1/settings.json")}`, "--plugin-dir", join(home, "sessions/s1/skills")];
  const env = {
    PATH: `${join(home, "build-slots/bin")}:${join(home, "browser/agent-browser/bin")}:/usr/bin`,
    TMPDIR: join(home, "tmp/abc"),
    CLAUDE_ENV_FILE: join(home, "sessions/s1/order-env.sh"),
    FLEETD_NODE_SOCK: join(home, "node.sock"),
  };
  const skip = [join(home, "hosts"), join(home, "tmp"), join(home, "build-slots")];
  const paths = named(argv, env, [home], skip).sort();
  expect(paths).toEqual(
    [
      join(home, "browser/agent-browser/bin"),
      join(home, "orders/p/o.sh"),
      join(home, "sessions/s1/mcp.json"),
      join(home, "sessions/s1/order-env.sh"),
      join(home, "sessions/s1/settings.json"),
      join(home, "sessions/s1/skills"),
    ].sort(),
  );
  const root = join(tmp, "box2");
  await mirror(local, paths, root);
  expect(readFileSync(root + join(home, "orders/p/o.sh"), "utf8")).toBe("export GH_TOKEN=x\n");
  expect(existsSync(root + join(home, "browser/agent-browser/bin/agent-browser"))).toBe(true);
  expect(existsSync(root + join(home, "build-slots"))).toBe(false);
});

test("a renewed order variable goes into the box at the next look, and a send that failed goes again", async () => {
  const home = join(tmp, "node-home-3");
  mkdirSync(join(home, "orders/p"), { recursive: true });
  const order = join(home, "orders/p/o.sh");
  writeFileSync(order, "export GH_TOKEN=ghu_old\n");
  const root = join(tmp, "box4");
  await mirror(local, [order], root);
  // The box's link is down for one send.
  let down = 1;
  const flaky: BoxFs = { ...local, write: async (path, bytes) => (down-- > 0 ? Promise.reject(new Error("link down")) : local.write(path, bytes)) };
  const failures: (string | undefined)[] = [];
  const stop = keepMirrored(flaky, [order], 10, { sent: new Map([[order, mtimeOf(order)]]), root, failed: (e) => failures.push(e?.message) });
  try {
    await Bun.sleep(30);
    // The hub renewed the order's token (GitHub ended the old one): the node rewrites the order's file.
    writeFileSync(order, "export GH_TOKEN=ghu_new\n");
    utimesSync(order, new Date(), new Date(Date.now() + 5_000));
    const inBox = root + order;
    for (let i = 0; i < 200 && readFileSync(inBox, "utf8") !== "export GH_TOKEN=ghu_new\n"; i++) await Bun.sleep(10);
    expect(readFileSync(inBox, "utf8")).toBe("export GH_TOKEN=ghu_new\n");
    expect(failures).toEqual(["link down", undefined]);
  } finally {
    stop();
  }
});

test("the box's work comes back with the order's GitHub token as the agent's commands read it now", async () => {
  const origin = join(tmp, "origin-token.git");
  sh(tmp, `git init -q --bare -b main ${origin}`);
  const repo = join(tmp, "checkout-token");
  sh(tmp, `git clone -q ${origin} ${repo}`);
  writeFileSync(join(repo, "a.txt"), "a\n");
  sh(repo, "git add -A && git commit -qm one && git push -q origin HEAD:main");
  const cwd = join(tmp, "worktrees", "T2-token");
  sh(repo, `git worktree add -q -b fleetd/T2-token ${cwd} origin/main`);
  const root = join(tmp, "box5");
  const base = await syncIn(local, { cwd, session: "s5", env: ENV, root });
  // The box's git, on its PATH: it notes the GH_TOKEN it ran with, which its credential helper answers GitHub with.
  const bin = join(tmp, "token-bin");
  const said = join(tmp, "token-said");
  mkdirSync(bin, { recursive: true });
  const git = Bun.which("git")!;
  writeFileSync(join(bin, "git"), `#!/bin/sh\necho "\${GH_TOKEN:-none}" >> '${said}'\nexec '${git}' "$@"\n`);
  chmodSync(join(bin, "git"), 0o755);
  // The order's variables as the node keeps them now, renewed since the box started, and the file that sources them.
  const order = join(tmp, "orders-token.sh");
  writeFileSync(order, "export GH_TOKEN=ghu_renewed\n");
  const envFile = join(tmp, "order-env-token.sh");
  writeFileSync(envFile, `if [ -r '${order}' ]; then . '${order}'; fi\n`);
  writeFileSync(join(root + cwd, "b.txt"), "b\n");
  sh(root + cwd, "git add -A && git commit -qm two");
  await syncOut(local, { cwd, session: "s5", base, env: { ...ENV, PATH: `${bin}:${ENV.PATH}`, CLAUDE_ENV_FILE: envFile }, root });
  const tokens = [...new Set(readFileSync(said, "utf8").trim().split("\n"))];
  expect(tokens).toEqual(["ghu_renewed"]);
  expect(readFileSync(join(cwd, "b.txt"), "utf8")).toBe("b\n");
});

test("a box turn whose work is all uncommitted comes back, and so does one that reset to an older commit", async () => {
  const origin = join(tmp, "origin-wip.git");
  sh(tmp, `git init -q --bare -b main ${origin}`);
  const repo = join(tmp, "checkout-wip");
  sh(tmp, `git clone -q ${origin} ${repo}`);
  writeFileSync(join(repo, "a.txt"), "a\n");
  sh(repo, "git add -A && git commit -qm one && git push -q origin HEAD:main");
  const cwd = join(tmp, "worktrees", "T3-wip");
  sh(repo, `git worktree add -q -b fleetd/T3-wip ${cwd} origin/main`);
  writeFileSync(join(cwd, "b.txt"), "b\n");
  sh(cwd, "git add b.txt && git commit -qm two");
  const one = sh(cwd, "git rev-parse HEAD~1");
  const root = join(tmp, "box6");
  const base = await syncIn(local, { cwd, session: "s6", env: ENV, root });
  const there = root + cwd;
  // The box's turn: edits, a new file, no commit. Its HEAD is still the commit it started from.
  writeFileSync(join(there, "a.txt"), "a edited in the box\n");
  writeFileSync(join(there, "new.txt"), "new in the box\n");
  await syncOut(local, { cwd, session: "s6", base, env: ENV, root });
  expect(sh(cwd, "git rev-parse HEAD")).toBe(base);
  expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("a edited in the box\n");
  expect(readFileSync(join(cwd, "new.txt"), "utf8")).toBe("new in the box\n");
  expect(sh(cwd, "git status --porcelain").split("\n").sort()).toEqual([" M a.txt", "?? new.txt"]);
  // The next turn goes back to an older commit (one origin had), still with work of its own.
  sh(there, "git reset -q --hard HEAD~1");
  writeFileSync(join(there, "c.txt"), "c\n");
  await syncOut(local, { cwd, session: "s6", base, env: ENV, root });
  expect(sh(cwd, "git rev-parse HEAD")).toBe(one);
  expect(readFileSync(join(cwd, "c.txt"), "utf8")).toBe("c\n");
  expect(existsSync(join(cwd, "b.txt"))).toBe(false);
  expect(sh(repo, "git for-each-ref refs/fleetd")).toBe("");
});

test("a bring-back that can't set the machine's worktree keeps the box's work here and says where", async () => {
  const origin = join(tmp, "origin-kept.git");
  sh(tmp, `git init -q --bare -b main ${origin}`);
  const repo = join(tmp, "checkout-kept");
  sh(tmp, `git clone -q ${origin} ${repo}`);
  writeFileSync(join(repo, "a.txt"), "a\n");
  sh(repo, "git add -A && git commit -qm one && git push -q origin HEAD:main");
  const cwd = join(tmp, "worktrees", "T4-kept");
  sh(repo, `git worktree add -q -b fleetd/T4-kept ${cwd} origin/main`);
  const root = join(tmp, "box7");
  const base = await syncIn(local, { cwd, session: "s7", env: ENV, root });
  writeFileSync(join(root + cwd, "a.txt"), "a from the box\n");
  // Something else holds the machine's index: git can't change the worktree.
  const lock = join(sh(cwd, "git rev-parse --absolute-git-dir"), "index.lock");
  writeFileSync(lock, "");
  const error = await syncOut(local, { cwd, session: "s7", base, env: ENV, root }).then(() => undefined, (e: Error) => e.message);
  expect(error).toContain("it is kept as refs/fleetd/sync/s7/out-wip");
  expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("a\n");
  expect(sh(repo, "git show refs/fleetd/sync/s7/out-wip:a.txt")).toBe("a from the box");
  // Once git can, the next bring-back sets it and leaves nothing behind.
  rmSync(lock);
  await syncOut(local, { cwd, session: "s7", base, env: ENV, root });
  expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("a from the box\n");
  expect(sh(repo, "git for-each-ref refs/fleetd")).toBe("");
});

test("a chat file comes from the box under the machine's rules: inside the working directory, a plain file", async () => {
  const wd = join(tmp, "wd");
  mkdirSync(join(wd, "out"), { recursive: true });
  writeFileSync(join(wd, "out", "shot.png"), Buffer.from("89504e470d0a1a0a0000", "hex"));
  writeFileSync(join(tmp, "secret.png"), "x");
  const img = await readChatFile(local, wd, "out/shot.png", 0, false);
  expect(img).toMatchObject({ name: "shot.png", mime: "image/png" });
  await expect(readChatFile(local, wd, "../secret.png", 0, false)).rejects.toThrow("outside your working directory");
  await expect(readChatFile(local, wd, "nope.png", 0, false)).rejects.toThrow("not readable here");
  // The session's scratch dir is the agent's too, by its absolute path; another place still isn't.
  const scratch = join(tmp, "box-scratch");
  mkdirSync(scratch, { recursive: true });
  writeFileSync(join(scratch, "proof.png"), Buffer.from("89504e470d0a1a0a0000", "hex"));
  expect(await readChatFile(local, wd, join(scratch, "proof.png"), 0, false, scratch)).toMatchObject({ name: "proof.png", mime: "image/png" });
  await expect(readChatFile(local, wd, join(scratch, "proof.png"), 0, false)).rejects.toThrow("outside your working directory");
  await expect(readChatFile(local, wd, join(tmp, "secret.png"), 0, false, scratch)).rejects.toThrow("outside your working directory");
  // A scratch dir the agent swapped for a link to elsewhere in the box is no root.
  const swapped = join(tmp, "box-scratch-link");
  symlinkSync(tmp, swapped);
  await expect(readChatFile(local, wd, join(swapped, "secret.png"), 0, false, swapped)).rejects.toThrow("outside your working directory");
  expect(await readChatFile(local, wd, join(swapped, "box-scratch", "proof.png"), 0, false, scratch)).toMatchObject({ name: "proof.png" });
});

test("a worktree at a commit origin has goes in too: a reviewer's detached one, a writer's fresh branch", async () => {
  // The bundle leaves out what origin has, and git leaves a ref out of it with its commit: the box then had no
  // `…/head` to check out ("fatal: invalid reference").
  const origin = join(tmp, "origin3.git");
  sh(tmp, `git init -q --bare -b main ${origin}`);
  const seed = join(tmp, "seed3");
  sh(tmp, `git clone -q ${origin} ${seed}`);
  writeFileSync(join(seed, "a.txt"), "a\n");
  sh(seed, "git add -A && git commit -qm one && git push -q origin HEAD:main");
  writeFileSync(join(seed, "pr.txt"), "pr\n");
  sh(seed, "git checkout -qb pr && git add -A && git commit -qm pr && git push -q origin pr");
  const repo = join(tmp, "checkout3");
  sh(tmp, `git clone -q ${origin} ${repo}`);
  const review = join(tmp, "worktrees3", "review");
  sh(repo, `git worktree add -q --detach ${review} origin/pr`);
  const writer = join(tmp, "worktrees3", "T2-fresh");
  sh(repo, `git worktree add -q -b fleetd/T2-fresh ${writer} origin/main`);
  const root = join(tmp, "box3");
  for (const [cwd, session] of [
    [review, "s-review"],
    [writer, "s-writer"],
  ] as const) {
    const head = sh(cwd, "git rev-parse HEAD");
    expect(await syncIn(local, { cwd, session, env: ENV, root })).toBe(head);
    expect(sh(root + cwd, "git rev-parse HEAD")).toBe(head);
    expect(sh(root + cwd, "git status --porcelain")).toBe("");
  }
  expect(sh(root + writer, "git symbolic-ref --short HEAD")).toBe("fleetd/T2-fresh");
  expect(readFileSync(join(root + review, "pr.txt"), "utf8")).toBe("pr\n");
  expect(sh(repo, "git for-each-ref refs/fleetd")).toBe("");
});
