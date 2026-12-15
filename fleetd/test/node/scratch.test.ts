// A task restarted fresh goes on with its scratch dir: the files it kept in $TMPDIR (clones, worktrees, drafts) are
// still there in its new session, and through a node restart. They go only when the task can't come back: with its
// worktree's removal (even one refused for unsaved work), or, with none, a while after its last turn.
import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionService, type SessionConfig } from "../../src/node/sessions/index.ts";
import { why } from "../../src/hub/link/guard.ts";
import { diskRoom } from "../../src/hub/slots/sizing.ts";
import { read } from "../../src/node/load/index.ts";
import * as clone from "../../src/node/worktree/clone.ts";
import * as worktree from "../../src/node/worktree/index.ts";
import * as warm from "../../src/node/worktree/warm.ts";
import { keptFile, keptText } from "../../src/shared/share_kept.ts";
import { tempHome } from "../helpers.ts";
import { untilTruthy } from "./session-kit.ts";

// The session host starts twice (sh, then bun), and the repo takes a git process a step: a loaded machine (CI, or a
// busy devbox) takes longer than bun's 5 s default.
setDefaultTimeout(30_000);

const git = (cwd: string, ...args: string[]) => spawnSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });
const until = <T>(what: string, fn: () => T | undefined | false, ms = 10_000) => untilTruthy(what, fn, ms);
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const scratchName = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 16);

/** A node over a repo with an origin, its project p1 upserted. */
async function nodeKit() {
  const home = tempHome();
  const origin = join(home.dir, "origin.git");
  const repo = join(home.dir, "repo");
  spawnSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, ".gitignore"), "/target/\nnode_modules/\n");
  writeFileSync(join(repo, "Cargo.lock"), "lock");
  git(repo, "add", ".gitignore", "Cargo.lock");
  git(repo, "commit", "-q", "-m", "init");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-q", "origin", "main");
  const node = join(home.dir, "node");
  const config: SessionConfig = {
    home: node,
    claudeEnv: join(home.dir, "claude.env"),
    baseEnv: { HOME: home.dir, PATH: process.env.PATH ?? "/usr/bin:/bin", BUN_BIN: process.execPath },
    claudeBin: "/bin/true",
    fleetd: [join(import.meta.dir, "fake-host.sh")],
  };
  const k = {
    home,
    node,
    repo,
    service: await SessionService.start(config),
    scratch: (id: string) => join(node, "tmp", scratchName(id)),
    reopen: async () => {
      await k.service.shutdown();
      k.service = await SessionService.start(config);
    },
    call: (op: string, args: Record<string, unknown>) => k.service.handle({ id: `c${++n}`, call: { op, ...args } as never }),
    done: (id: string, run: string) => () => k.service.store.session(id)?.summary.latestRun?.id === run && k.service.store.session(id)?.summary.latestRun?.status === "completed",
    launch: (sessionId: string, runId: string, workspace: Record<string, unknown> = { type: "worktree", baseRef: "main", branch: "fleetd/T1-feature" }) =>
      k.call("launch", { sessionId, projectId: "p1", runtimeMode: "full-access", workspace, prompt: "write it", runId, role: "worker" }),
    /** The node killed and started again: its sessions' processes go with it, as an automatic update's restart can. */
    restart: async (id: string) => {
      const pid = k.service.store.session(id)!.local.pid!;
      await k.service.shutdown();
      process.kill(pid, "SIGKILL");
      // The kill takes a while to land on a loaded machine: a node started before the host's last thread is gone
      // still reaches its socket and re-adopts it. Its main thread shows as a zombie before then, so the wait is for
      // the host to be reaped (this process started it), when the pid is no more.
      await until("its process's exit", () => !alive(pid));
      k.service = await SessionService.start(config);
    },
  };
  let n = 0;
  await k.call("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: repo });
  return k;
}

test("a full worktree volume pauses starts despite a roomy host and reports ended owners past the old backlog", async () => {
  const kit = await nodeKit();
  const volume = join(kit.node, "worktrees", ".cow");
  const mounted = spyOn(clone, "mounted").mockReturnValue(true);
  const worktrees = spyOn(clone, "worktrees").mockImplementation((_, project) => join(volume, project));
  const statfs = fs.statfsSync;
  let free = 1.3e9;
  let size = 64e9;
  let hostFree = 440e9;
  const space = spyOn(fs, "statfsSync").mockImplementation(((path: string) => ({
    ...statfs(kit.node), bsize: 1, blocks: path === volume ? size : 1800e9, bavail: path === volume ? free : hostFree,
  })) as typeof fs.statfsSync);
  try {
    for (let index = 0; index < 64; index++) {
      const old = join(kit.node, "worktrees", `old-${index}`);
      mkdirSync(old, { recursive: true });
      kit.service.storage.claim(old, "worktree", `session:old-${index}`);
    }
    await kit.launch("writer", "first");
    await until("the writer", kit.done("writer", "first"));
    const path = kit.service.store.session("writer")!.summary.worktreePath!;
    expect(path.startsWith(volume)).toBe(true);
    const beat = () => {
      const { cpus, load1, disk } = read([], kit.node)!;
      return { cpus, load1, disk };
    };
    expect(why(beat(), false)).toContain("worktree volume");
    expect(diskRoom(beat())).toBe(0);
    const owners = kit.service.storageOwners();
    expect(owners).toContain("writer");
    expect(owners.length).toBeLessThanOrEqual(32);
    expect(existsSync(kit.scratch("writer"))).toBe(true);
    expect((await kit.call("stop", { sessionId: "writer", removeWorktree: true })).result).toEqual({ ok: { kind: "done" } });
    expect(existsSync(path)).toBe(false);
    expect(existsSync(kit.scratch("writer"))).toBe(false);
    free = 21e9;
    expect(why(beat(), true)).toContain("22 GB");
    free = 30e9;
    expect(why(beat(), true)).toBeUndefined();
    expect(diskRoom(beat())).toBe(2);
    size = 192 * 2 ** 30;
    free = 26e9;
    hostFree = 99e9;
    expect(why(beat(), false)).toContain("node home");
    expect(diskRoom(beat())).toBe(0);
    hostFree = 108e9;
    expect(diskRoom(beat())).toBe(1);
    expect(why(beat(), false)).toBeUndefined();
    expect(why(beat(), true)).toBe("node home has 108 GB free (resume at 110 GB)");
    hostFree = 110e9;
    expect(why(beat(), true)).toBeUndefined();
  } finally {
    space.mockRestore();
    worktrees.mockRestore();
    mounted.mockRestore();
    await kit.service.stopAll();
    kit.home.done();
  }
});

test("an offline checkout volume cannot be treated as a lost or already removed worktree", async () => {
  const kit = await nodeKit();
  try {
    await kit.launch("writer", "first");
    await until("the writer", kit.done("writer", "first"));
    await kit.call("stop", { sessionId: "writer" });
    const row = kit.service.store.session("writer")!;
    const missing = join(kit.node, "worktrees", ".cow", "p1", "writer");
    row.local.cwd = missing;
    row.summary.worktreePath = missing;
    kit.service.store.commit(row, [], false);
    const listing = await kit.call("project_worktrees", { projectId: "p1" });
    const takeover = await kit.launch("next", "second", { type: "worktree", baseRef: "main", branch: "fleetd/T1-feature", fromSession: "writer" });
    const removal = await kit.call("stop", { sessionId: "writer", removeWorktree: true });
    for (const reply of [listing, takeover, removal]) expect(reply.result).toMatchObject({ err: { message: expect.stringContaining("volume missing") } });
    expect(existsSync(missing)).toBe(false);
    expect(existsSync(kit.scratch("writer"))).toBe(true);
  } finally {
    await kit.service.stopAll();
    kit.home.done();
  }
});

test("an idle writer keeps its checkout until confirmed ended, then resumes at the pushed tip", async () => {
  const kit = await nodeKit();
  try {
    await kit.launch("writer", "first");
    await until("the writer", kit.done("writer", "first"));
    const path = kit.service.store.session("writer")!.summary.worktreePath!;
    const draft = join(kit.scratch("writer"), "draft");
    writeFileSync(draft, "keep");
    writeFileSync(join(path, "feature"), "pushed");
    expect(git(path, "add", "feature").status).toBe(0);
    expect(git(path, "commit", "-qm", "pushed").status).toBe(0);
    expect(git(path, "push", "-q", "origin", "HEAD").status).toBe(0);
    const head = git(path, "rev-parse", "HEAD").stdout;
    expect((await kit.call("stop", { sessionId: "writer", idle: true })).result).toEqual({ ok: { kind: "done" } });
    expect(existsSync(path)).toBe(true);
    await kit.reopen();
    writeFileSync(join(kit.repo, "unrelated"), "not the writer's change");
    expect((await kit.call("changes", { sessionId: "writer" })).result).toMatchObject({ ok: { paths: ["feature"] } });
    expect(readFileSync(draft, "utf8")).toBe("keep");
    expect(kit.service.storageOwners()).toContain("writer");
    expect((await kit.call("stop", { sessionId: "writer", removeWorktree: true })).result).toEqual({ ok: { kind: "done" } });
    expect(existsSync(path)).toBe(false);
    expect(existsSync(draft)).toBe(false);
    expect(kit.service.storageOwners()).not.toContain("writer");
    expect((await kit.call("send", { sessionId: "writer", runId: "next", text: "continue" })).result).toMatchObject({ ok: { kind: "sent" } });
    await until("the resumed writer", kit.done("writer", "next"));
    expect(git(path, "rev-parse", "HEAD").stdout).toBe(head);
    expect(kit.service.storageOwners()).toContain("writer");
  } finally {
    await kit.service.stopAll();
    kit.home.done();
  }
});

test.each(["send", "takeover"])("a %s arriving during idle release continues the writer", async (wake) => {
  const kit = await nodeKit();
  try {
    await kit.launch("writer", "first");
    await until("the writer", kit.done("writer", "first"));
    const path = kit.service.store.session("writer")!.summary.worktreePath!;
    expect(git(path, "push", "-q", "origin", "HEAD").status).toBe(0);
    expect(kit.service.gatedSession("writer")).toBeDefined();
    const stop = kit.call("stop", { sessionId: "writer", idle: true });
    expect(kit.service.gatedSession("writer")).toBeUndefined();
    const next = wake === "send"
      ? kit.call("send", { sessionId: "writer", runId: "next", text: "continue" })
      : kit.launch("successor", "next", { type: "worktree", baseRef: "main", branch: "fleetd/T1-feature", fromSession: "writer" });
    expect((await stop).result).toEqual({ ok: { kind: "done" } });
    expect((await next).result).toMatchObject({ ok: { kind: wake === "send" ? "sent" : "launched" } });
    await until("the continuation", kit.done(wake === "send" ? "writer" : "successor", "next"));
    expect(existsSync(path)).toBe(true);
  } finally {
    await kit.service.stopAll();
    kit.home.done();
  }
});

test.each(["unpushed", "ignored", "dirty"])("an ended writer keeps its %s work and scratch", async (kind) => {
  const kit = await nodeKit();
  try {
    await kit.launch("writer", "first");
    await until("the writer", kit.done("writer", "first"));
    const path = kit.service.store.session("writer")!.summary.worktreePath!;
    expect(git(path, "commit", "-qm", "work", "--allow-empty").status).toBe(0);
    expect(git(path, "push", "-q", "origin", "HEAD").status).toBe(0);
    if (kind === "unpushed") expect(git(path, "commit", "-qm", "local", "--allow-empty").status).toBe(0);
    if (kind === "ignored") mkdirSync(join(path, "target"));
    if (kind !== "unpushed") writeFileSync(join(path, kind === "ignored" ? "target/draft" : "draft"), "uncommitted");
    expect((await kit.call("stop", { sessionId: "writer", idle: true })).result).toEqual({ ok: { kind: "done" } });
    expect(existsSync(path)).toBe(true);
    expect(existsSync(kit.scratch("writer"))).toBe(true);
    expect((await kit.call("stop", { sessionId: "writer", removeWorktree: true })).result).toMatchObject({ err: { code: "git" } });
    if (kind === "ignored") expect(readFileSync(join(path, "target/draft"), "utf8")).toBe("uncommitted");
    expect(kit.service.storageOwners()).not.toContain("writer");
    await kit.reopen();
    expect(kit.service.storageOwners()).not.toContain("writer");
    expect(kit.service.storage.sessions(32, Date.now() + 24 * 60 * 60_000)).toContain("writer");
  } finally {
    await kit.service.stopAll();
    kit.home.done();
  }
});

test("takeover setup cannot claim an existing draft by making it ignored", async () => {
  const kit = await nodeKit();
  try {
    await kit.launch("first", "one");
    await until("the writer", kit.done("first", "one"));
    const path = kit.service.store.session("first")!.summary.worktreePath!;
    mkdirSync(join(path, ".venv"));
    const draft = join(path, ".venv/draft");
    writeFileSync(draft, "only copy");
    await kit.call("stop", { sessionId: "first" });
    await kit.call("launch", {
      sessionId: "next", projectId: "p1", runtimeMode: "full-access", role: "worker",
      workspace: { type: "worktree", baseRef: "main", branch: "fleetd/T1-feature", fromSession: "first" },
      prompt: "continue", runId: "two", setup: { commands: ["echo '*' > .venv/.gitignore"] },
    });
    await until("the successor", kit.done("next", "two"));
    expect(git(path, "check-ignore", ".venv/draft").status).toBe(0);
    expect((await kit.call("stop", { sessionId: "next", removeWorktree: true })).result).toMatchObject({ err: { code: "git" } });
    expect(readFileSync(draft, "utf8")).toBe("only copy");
  } finally {
    await kit.service.stopAll();
    kit.home.done();
  }
});

test.each(["ignored", "tracked", "unpushed"])("a retained %s change loses only proven output and gets fresh setup on continuation", async (kind) => {
  const kit = await nodeKit();
  try {
    await kit.call("launch", {
      sessionId: "writer", projectId: "p1", runtimeMode: "full-access", role: "worker",
      workspace: { type: "worktree", baseRef: "main", branch: "fleetd/T1-feature" },
      prompt: "write it", runId: "run", setup: { commands: ["mkdir -p node_modules && echo dep > node_modules/dep"] },
    });
    await until("the writer", kit.done("writer", "run"));
    const path = kit.service.store.session("writer")!.summary.worktreePath!;
    const dep = join(path, "node_modules/dep");
    expect(existsSync(dep)).toBe(true);
    const draft = join(path, kind === "tracked" ? "Cargo.lock" : "node_modules/draft");
    if (kind === "unpushed") expect(git(path, "commit", "-qm", "local", "--allow-empty").status).toBe(0);
    else writeFileSync(draft, "uncommitted");
    expect((await kit.call("stop", { sessionId: "writer", removeWorktree: true })).result).toMatchObject({ err: { code: "git" } });
    expect(existsSync(dep)).toBe(false);
    await kit.reopen();
    expect((await kit.call("send", { sessionId: "writer", runId: "next", text: "continue" })).result).toMatchObject({ ok: { kind: "sent" } });
    await until("the continuation", kit.done("writer", "next"));
    expect(readFileSync(dep, "utf8")).toBe("dep\n");
    if (kind === "unpushed") expect(git(path, "log", "-1", "--format=%s").stdout.trim()).toBe("local");
    else expect(readFileSync(draft, "utf8")).toBe("uncommitted");
  } finally {
    await kit.service.stopAll();
    kit.home.done();
  }
});

test.each(["tracked", "unpushed"])("an expired ignored file is freed and logged while the %s work stays", async (kind) => {
  const kit = await nodeKit();
  try {
    await kit.launch("writer", "first");
    await until("the writer", kit.done("writer", "first"));
    const path = kit.service.store.session("writer")!.summary.worktreePath!;
    const tracked = join(path, "Cargo.lock");
    writeFileSync(tracked, "edit");
    if (kind === "unpushed") expect(git(path, "commit", "-qam", "local").status).toBe(0);
    mkdirSync(join(path, "target"));
    const draft = join(path, "target/draft");
    writeFileSync(draft, "unknown");
    const remove = () => kit.call("stop", { sessionId: "writer", removeWorktree: true });
    expect((await remove()).result).toMatchObject({ err: { code: "git" } });
    expect(existsSync(draft)).toBe(true);
    const db = kit.service.storage.db;
    db.run("UPDATE storage_ignored SET ended = 0");
    expect((await remove()).result).toMatchObject({ err: { code: "git" } });
    expect(existsSync(draft)).toBe(false);
    expect(readFileSync(tracked, "utf8")).toBe("edit");
    expect(db.query("SELECT path FROM storage_freed WHERE owner = 'session:writer' AND kind = 'worktree'").values()).toEqual([[draft]]);
  } finally {
    await kit.service.stopAll();
    kit.home.done();
  }
});

test.each([false, true])("the ledger records freed setup output and holds only an unknown draft (draft: %s)", async (draft) => {
  const kit = await nodeKit();
  try {
    await kit.call("launch", {
      sessionId: "writer", projectId: "p1", runtimeMode: "full-access", role: "worker",
      workspace: { type: "worktree", baseRef: "main", branch: "fleetd/T1-feature" },
      prompt: "write it", runId: "run", setup: { commands: ["mkdir target && echo build > target/output"] },
    });
    await until("the writer", kit.done("writer", "run"));
    const path = kit.service.store.session("writer")!.summary.worktreePath!;
    expect(existsSync(join(path, "target/output"))).toBe(true);
    const remove = () => kit.call("stop", { sessionId: "writer", removeWorktree: true });
    const freed = () => kit.service.storage.db.query("SELECT path FROM storage_freed WHERE owner = 'session:writer' AND kind = 'worktree' ORDER BY rowid").values();
    if (!draft) {
      expect((await remove()).result).toEqual({ ok: { kind: "done" } });
      expect(freed()).toEqual([[path], [join(path, "target/output")]]);
      return;
    }
    writeFileSync(join(path, "target/draft"), "unknown");
    expect((await remove()).result).toMatchObject({ err: { code: "git" } });
    expect(existsSync(join(path, "target/output"))).toBe(false);
    await kit.reopen();
    expect(readFileSync(join(path, "target/draft"), "utf8")).toBe("unknown");
    expect(freed()).toEqual([[join(path, "target/output")]]);
    kit.service.storage.db.run("UPDATE storage_ignored SET ended = 0");
    expect((await remove()).result).toEqual({ ok: { kind: "done" } });
    expect(existsSync(path)).toBe(false);
    expect(freed()).toEqual([[join(path, "target/output")], [path], [join(path, "target/draft")]]);
  } finally {
    await kit.service.stopAll();
    kit.home.done();
  }
});

test("a reader returns its verified ignored warm target to the next reader", async () => {
  const kit = await nodeKit();
  try {
    const seed = join(kit.home.dir, "seed");
    mkdirSync(join(seed, "target"), { recursive: true });
    writeFileSync(join(seed, "Cargo.lock"), "lock");
    writeFileSync(join(seed, "target/output"), "build");
    await warm.give(kit.node, kit.repo, seed, 1);
    for (const id of ["first", "second"]) {
      await kit.launch(id, "run", { type: "detached", baseRef: "main" });
      await until("the reader", kit.done(id, "run"));
      const path = kit.service.store.session(id)!.summary.worktreePath!;
      expect(readFileSync(join(path, "target/output"), "utf8")).toBe("build");
      expect((await kit.call("stop", { sessionId: id, removeWorktree: true })).result).toEqual({ ok: { kind: "done" } });
      expect(existsSync(path)).toBe(false);
    }
  } finally {
    await kit.service.stopAll();
    kit.home.done();
  }
});

test.each(["fleetd/T1-feature", "fleetd/T1-feature-2"])("remembers the exact pushed tip of %s after pruning but never accepts a later commit", async (branch) => {
  const kit = await nodeKit();
  try {
    await kit.launch("writer", "first");
    await until("the writer", kit.done("writer", "first"));
    const path = kit.service.store.session("writer")!.summary.worktreePath!;
    if (branch.endsWith("-2")) expect(git(path, "switch", "-c", branch).status).toBe(0);
    expect(git(path, "commit", "-qm", "work", "--allow-empty").status).toBe(0);
    expect(git(path, "push", "-q", "origin", "HEAD").status).toBe(0);
    const tip = git(path, "rev-parse", "HEAD").stdout.trim();
    await kit.call("stop", { sessionId: "writer", idle: true });
    await kit.reopen();
    expect(kit.service.store.session("writer")!.local.pushedBranch).toBe(branch);
    expect(git(path, "update-ref", "-d", `refs/remotes/origin/${branch}`).status).toBe(0);
    expect(git(path, "commit", "-qm", "never pushed", "--allow-empty").status).toBe(0);
    const remove = () => kit.call("stop", { sessionId: "writer", removeWorktree: true });
    expect((await remove()).result).toMatchObject({ err: { code: "git" } });
    expect(git(path, "reset", "--soft", tip).status).toBe(0);
    expect(git(path, "update-index", "--skip-worktree", "Cargo.lock").status).toBe(0);
    writeFileSync(join(path, "Cargo.lock"), "hidden");
    expect((await remove()).result).toMatchObject({ err: { code: "git" } });
    expect(readFileSync(join(path, "Cargo.lock"), "utf8")).toBe("hidden");
    expect(git(path, "update-index", "--no-skip-worktree", "Cargo.lock").status).toBe(0);
    expect(git(path, "restore", "Cargo.lock").status).toBe(0);
    expect((await remove()).result).toEqual({ ok: { kind: "done" } });
    expect(existsSync(path)).toBe(false);
    expect(git(kit.repo, "rev-parse", `refs/heads/${branch}`).stdout.trim()).toBe(tip);
    await kit.reopen();
    expect((await kit.call("send", { sessionId: "writer", runId: "next", text: "continue" })).result).toMatchObject({ ok: { kind: "sent" } });
    await until("the resumed writer", kit.done("writer", "next"));
    expect(git(path, "branch", "--show-current").stdout.trim()).toBe(branch);
    expect(git(path, "rev-parse", "HEAD").stdout.trim()).toBe(tip);
  } finally {
    await kit.service.stopAll();
    kit.home.done();
  }
});

// The nightly sweep's removal past the bound: a worktree kept for its unsaved work stays for the person, but the task
// can't come back, so its scratch dir goes (they reach 0.7-6.3 GB each).
test.each(["uncommitted changes", "1 commit(s) not pushed"])("a removal refused for %s keeps the worktree and takes the scratch dir", async (reason) => {
  const k = await nodeKit();
  const { scratch, call, done, launch } = k;
  try {
    const launched = await launch("t1", "r1");
    const path = (launched.result as { ok: { summary: { worktreePath: string } } }).ok.summary.worktreePath;
    await until("the run", done("t1", "r1"));
    writeFileSync(join(scratch("t1"), "build.out"), "big\n");
    if (reason === "uncommitted changes") writeFileSync(join(path, "draft"), "not committed");
    else git(path, "commit", "-q", "--allow-empty", "-m", "never pushed");
    const refused = await call("stop", { sessionId: "t1", removeWorktree: true });
    expect((refused.result as { err?: { message: string } }).err?.message).toContain(reason);
    expect(k.service.store.session("t1")?.summary.worktreePath).toBe(path);
    expect(existsSync(path)).toBe(true);
    expect(existsSync(scratch("t1"))).toBe(false);
  } finally {
    await k.service.stopAll();
    k.home.done();
  }
});

test.each(["writer", "reader"])("an unregistered %s checkout survives until registration is restored without retaining disposable scratch", async (kind) => {
  const kit = await nodeKit();
  try {
    const branch = "fleetd/T1-feature";
    await kit.launch("first", "run", kind === "reader" ? { type: "detached", baseRef: "main" } : undefined);
    await until("the first run", kit.done("first", "run"));
    const path = kit.service.store.session("first")!.summary.worktreePath!;
    const admin = git(path, "rev-parse", "--absolute-git-dir").stdout.trim();
    const saved = join(kit.home.dir, "registration");
    const draft = join(kit.scratch("first"), "draft");
    writeFileSync(draft, "work");
    if (kind === "reader") {
      mkdirSync(join(path, "target"));
      writeFileSync(join(path, "target", "output"), "build");
    }
    renameSync(admin, saved);
    const remove = () => kit.call("stop", { sessionId: "first", removeWorktree: true });
    expect((await remove()).result).toMatchObject({ err: { code: "git" } });
    await kit.reopen();
    expect(kit.service.store.session("first")?.summary.worktreePath).toBe(path);
    expect(existsSync(draft)).toBe(false);
    if (kind === "reader") expect(readFileSync(join(path, "target", "output"), "utf8")).toBe("build");
    else expect(git(kit.repo, "show-ref", "--verify", `refs/heads/${branch}`).status).toBe(0);
    renameSync(saved, admin);
    if (kind === "reader") {
      expect((await remove()).result).toMatchObject({ err: { code: "git" } });
      unlinkSync(join(path, "target/output"));
      rmdirSync(join(path, "target"));
    }
    expect((await remove()).result).toEqual({ ok: { kind: "done" } });
    expect(existsSync(path)).toBe(false);
    expect(existsSync(draft)).toBe(false);
    expect(kit.service.store.session("first")?.summary.worktreePath).toBeUndefined();
    expect((await remove()).result).toEqual({ ok: { kind: "done" } });
  } finally {
    await kit.service.stopAll();
    kit.home.done();
  }
});

test("a dirty detached checkout keeps staged and hidden untracked drafts and warm build, not scratch", async () => {
  const kit = await nodeKit();
  try {
    await kit.launch("reader", "run", { type: "detached", baseRef: "main" });
    await until("the reader", kit.done("reader", "run"));
    const path = kit.service.store.session("reader")!.summary.worktreePath!;
    mkdirSync(join(path, "target"));
    writeFileSync(join(path, "target", "output"), "build");
    writeFileSync(join(path, "draft"), "work");
    expect(git(path, "add", "draft").status).toBe(0);
    const remove = () => kit.call("stop", { sessionId: "reader", removeWorktree: true });
    expect((await remove()).result).toMatchObject({ err: { code: "git", message: expect.stringContaining("uncommitted changes") } });
    expect(kit.service.store.session("reader")?.summary.worktreePath).toBe(path);
    expect(readFileSync(join(path, "draft"), "utf8")).toBe("work");
    expect(readFileSync(join(path, "target", "output"), "utf8")).toBe("build");
    expect(existsSync(kit.scratch("reader"))).toBe(false);
    expect(git(path, "restore", "--staged", "draft").status).toBe(0);
    expect(git(path, "config", "--local", "status.showUntrackedFiles", "no").status).toBe(0);
    expect(git(path, "status", "--porcelain").stdout).toBe("");
    expect((await remove()).result).toMatchObject({ err: { code: "git", message: expect.stringContaining("uncommitted changes") } });
    expect(readFileSync(join(path, "draft"), "utf8")).toBe("work");
    expect(readFileSync(join(path, "target", "output"), "utf8")).toBe("build");
    unlinkSync(join(path, "draft"));
    unlinkSync(join(path, "target/output"));
    rmdirSync(join(path, "target"));
    expect(git(path, "update-index", "--skip-worktree", "Cargo.lock").status).toBe(0);
    writeFileSync(join(path, "Cargo.lock"), "hidden");
    expect((await remove()).result).toMatchObject({ err: { code: "git" } });
    expect(readFileSync(join(path, "Cargo.lock"), "utf8")).toBe("hidden");
    expect(git(path, "update-index", "--no-skip-worktree", "Cargo.lock").status).toBe(0);
    expect(git(path, "restore", "Cargo.lock").status).toBe(0);
    expect((await remove()).result).toEqual({ ok: { kind: "done" } });
  } finally {
    await kit.service.stopAll();
    kit.home.done();
  }
});

test.each([
  ["writer", "another branch"], ["reader", "another branch"],
  ["reader", "another commit"],
  ["writer", "a successful Git no-op"], ["reader", "a successful Git no-op"],
])("a %s removal refuses %s, then retries", async (kind, failure) => {
  const kit = await nodeKit();
  const search = process.env.PATH!;
  try {
    await kit.launch("first", "run", kind === "reader" ? { type: "detached", baseRef: "main" } : undefined);
    await until("the run", kit.done("first", "run"));
    const path = kit.service.store.session("first")!.summary.worktreePath!;
    const draft = join(kit.scratch("first"), "draft");
    writeFileSync(draft, "work");
    const remove = () => kit.call("stop", { sessionId: "first", removeWorktree: true });
    if (failure === "another commit") {
      expect(git(path, "commit", "--allow-empty", "-m", "keep me").status).toBe(0);
    } else if (failure === "another branch") {
      expect(git(path, "switch", "-c", "someone-else").status).toBe(0);
    } else {
      writeFileSync(join(kit.home.dir, "git"), `#!/bin/sh
if [ "$2" = "${kit.repo}" ] && [ "$3 $4" = "worktree remove" ]; then touch "$0.called"; exit 0; fi
PATH=\${PATH#*:} exec git "$@"
`, { mode: 0o755 });
      process.env.PATH = `${kit.home.dir}:${search}`;
    }
    expect((await remove()).result).toMatchObject({ err: { code: "git" } });
    process.env.PATH = search;
    expect(kit.service.store.session("first")?.summary.worktreePath).toBe(path);
    expect(existsSync(path)).toBe(true);
    expect(existsSync(draft)).toBe(false);
    if (failure === "another commit") expect(git(path, "switch", "--detach", "main").status).toBe(0);
    else if (failure === "another branch") expect(git(path, "switch", kind === "reader" ? "--detach" : "fleetd/T1-feature").status).toBe(0);
    else expect(existsSync(join(kit.home.dir, "git.called"))).toBe(true);
    expect((await remove()).result).toEqual({ ok: { kind: "done" } });
    expect(existsSync(path)).toBe(false);
    expect(existsSync(draft)).toBe(false);
  } finally {
    process.env.PATH = search;
    await kit.service.stopAll();
    kit.home.done();
  }
});

test("a verified move retires the superseded worker only after its last local lease ends", async () => {
  const kit = await nodeKit();
  try {
    await kit.launch("first", "run");
    await until("the first run", kit.done("first", "run"));
    const path = kit.service.store.session("first")!.summary.worktreePath!;
    await kit.call("stop", { sessionId: "first", superseded: true });
    const remove = () => kit.call("stop", { sessionId: "first", superseded: true, removeWorktree: true });
    kit.service.storage.leaseCheckout(path, "mac:job");
    await kit.reopen();
    expect((await remove()).result).toMatchObject({ err: { code: "invalid" } });
    expect(existsSync(path)).toBe(true);
    kit.service.storage.release("mac:job");
    expect(kit.service.storageOwners()).toContain("first");
    expect((await remove()).result).toEqual({ ok: { kind: "done" } });
    expect(existsSync(path)).toBe(false);
    expect(existsSync(kit.scratch("first"))).toBe(false);
  } finally {
    await kit.service.stopAll();
    kit.home.done();
  }
});

test("only the successor can remove a taken-over worktree and its shared scratch after restart", async () => {
  const kit = await nodeKit();
  try {
    await kit.launch("first", "one");
    await until("the first run", kit.done("first", "one"));
    const path = kit.service.store.session("first")!.summary.worktreePath!;
    const draft = join(kit.scratch("first"), "draft");
    writeFileSync(draft, "work");
    await kit.call("stop", { sessionId: "first" });
    const remove = (sessionId: string) => kit.call("stop", { sessionId, removeWorktree: true });
    const launch = kit.launch("next", "two", { type: "worktree", baseRef: "main", branch: "fleetd/T1-feature", fromSession: "first" });
    expect((await remove("first")).result).toMatchObject({ err: { code: "invalid" } });
    expect((await launch).result).toMatchObject({ ok: { kind: "launched" } });
    await until("the second run", kit.done("next", "two"));
    await kit.call("stop", { sessionId: "next" });
    await kit.reopen();
    expect((await remove("unknown")).result).toMatchObject({ err: { code: "invalid" } });
    expect((await remove("first")).result).toMatchObject({ err: { code: "invalid" } });
    expect((await kit.call("stop", { sessionId: "first", superseded: true, removeWorktree: true })).result).toMatchObject({ err: { code: "invalid" } });
    expect(readFileSync(draft, "utf8")).toBe("work");
    expect(kit.service.store.session("next")?.summary.worktreePath).toBe(path);
    expect((await remove("next")).result).toEqual({ ok: { kind: "done" } });
    expect(existsSync(path)).toBe(false);
    expect(existsSync(draft)).toBe(false);
  } finally {
    await kit.service.stopAll();
    kit.home.done();
  }
});

test("a predecessor's preview keeps the successor's shared worktree and scratch through restart", async () => {
  const kit = await nodeKit();
  try {
    await kit.launch("first", "one");
    await until("the first run", kit.done("first", "one"));
    const path = kit.service.store.session("first")!.summary.worktreePath!;
    const draft = join(kit.scratch("first"), "cache");
    writeFileSync(draft, "preview");
    const kept = keptFile(join(kit.node, "hosts", "first"));
    writeFileSync(kept, keptText([{ port: 5173, untilMs: Date.now() + 60_000 }]));
    await kit.call("stop", { sessionId: "first", superseded: true });
    await kit.launch("next", "two", { type: "worktree", baseRef: "main", branch: "fleetd/T1-feature", fromSession: "first" });
    await until("the second run", kit.done("next", "two"));
    const remove = () => kit.call("stop", { sessionId: "next", removeWorktree: true });
    expect((await remove()).result).toMatchObject({ err: { code: "invalid" } });
    await kit.reopen();
    expect((await remove()).result).toMatchObject({ err: { code: "invalid", message: expect.stringContaining("share link") } });
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(draft, "utf8")).toBe("preview");
    writeFileSync(kept, keptText([]));
    expect((await remove()).result).toEqual({ ok: { kind: "done" } });
    expect(existsSync(path)).toBe(false);
    expect(existsSync(draft)).toBe(false);
  } finally {
    await kit.service.stopAll();
    kit.home.done();
  }
});

test.each(["skills", "first dispatch"])("a takeover failing at %s does not claim the folder on restart", async (stage) => {
  const kit = await nodeKit();
  try {
    await kit.launch("first", "one");
    await until("the first run", kit.done("first", "one"));
    const path = kit.service.store.session("first")!.summary.worktreePath!;
    await kit.call("stop", { sessionId: "first", superseded: true });
    const collision = join(kit.node, "sessions", "second");
    const workspace = { type: "worktree", baseRef: "main", branch: "fleetd/T1-feature", fromSession: "first" };
    const update = spyOn(kit.service, "update");
    try {
      if (stage === "skills") writeFileSync(collision, "not a directory");
      else update.mockImplementationOnce(() => { throw new Error("cannot record first run"); });
      expect((await kit.launch("second", "two", workspace)).result).toMatchObject({ err: { code: "internal" } });
    } finally {
      update.mockRestore();
    }
    expect(kit.service.store.runs("second")).toHaveLength(0);
    if (stage === "skills") unlinkSync(collision);
    await kit.reopen();
    expect((await kit.launch("third", "three", workspace)).result).toMatchObject({ ok: { summary: { worktreePath: path } } });
    await until("the retry", kit.done("third", "three"));
  } finally {
    await kit.service.stopAll();
    kit.home.done();
  }
});

test("a removal reports an active run to the hub for retry without disturbing it or its files", async () => {
  const k = await nodeKit();
  const { call, scratch, done } = k;
  try {
    await call("launch", {
      sessionId: "t1", projectId: "p1", runtimeMode: "approval-required", role: "worker",
      workspace: { type: "worktree", baseRef: "main", branch: "fleetd/T1-feature" },
      prompt: "ask: may I", runId: "r1",
    });
    const pending = await until("the prompt", () => k.service.store.session("t1")?.summary.pendingPermission);
    const path = k.service.store.session("t1")!.summary.worktreePath!;
    writeFileSync(join(scratch("t1"), "draft"), "work");
    const remove = () => call("stop", { sessionId: "t1", removeWorktree: true });
    expect((await remove()).result).toMatchObject({ err: { code: "invalid", message: expect.stringContaining("active run") } });
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(join(scratch("t1"), "draft"), "utf8")).toBe("work");
    await call("answer", { sessionId: "t1", requestId: pending.requestId, decision: { behavior: "allow" } });
    await until("the answered run", done("t1", "r1"));
    expect((await remove()).result).toEqual({ ok: { kind: "done" } });
    expect(existsSync(path)).toBe(false);
  } finally {
    await k.service.stopAll();
    k.home.done();
  }
});

test("a send cannot start while removal waits for the host or deletes the checkout", async () => {
  const kit = await nodeKit();
  const send = (runId: string) => kit.call("send", { sessionId: "writer", runId, text: "continue" });
  const remove = worktree.remove;
  let duringDeletion: ReturnType<typeof send> | undefined;
  const deletion = spyOn(worktree, "remove").mockImplementation((...args) => {
    duringDeletion = send("during-deletion");
    return remove(...args);
  });
  try {
    await kit.launch("writer", "first");
    await until("the first run", kit.done("writer", "first"));
    const path = kit.service.store.session("writer")!.summary.worktreePath!;
    const removal = kit.call("stop", { sessionId: "writer", removeWorktree: true });
    const duringExit = send("during-exit");
    const takeover = kit.launch("next", "two", { type: "worktree", baseRef: "main", branch: "fleetd/T1-feature", fromSession: "writer" });
    expect((await removal).result).toEqual({ ok: { kind: "done" } });
    for (const reply of [await duringExit, await duringDeletion, await takeover]) {
      expect(reply?.result).toMatchObject({ err: { code: "invalid", message: expect.stringContaining("removal") } });
    }
    expect(kit.service.store.runs("writer").map((run) => run.id)).toEqual(["first"]);
    expect(existsSync(path)).toBe(false);
    expect((await send("during-exit")).result).toMatchObject({ ok: { kind: "sent" } });
    await until("the retry", kit.done("writer", "during-exit"));
    expect(existsSync(path)).toBe(true);
  } finally {
    deletion.mockRestore();
    await kit.service.stopAll();
    kit.home.done();
  }
});

// A Monitor of its own may still continue the task: a merge's removal of its worktree waits, as for a wait_ci.
test("a removal while a Monitor of the session may still fire is refused, keeping the worktree and the scratch dir", async () => {
  const k = await nodeKit();
  const { scratch, call, done, launch } = k;
  try {
    const launched = await launch("t1", "r1");
    const path = (launched.result as { ok: { summary: { worktreePath: string } } }).ok.summary.worktreePath;
    await until("the run", done("t1", "r1"));
    writeFileSync(join(scratch("t1"), "pg.pid"), "4242\n");
    const arm = (untilMs: number) => k.service.update("t1", (c) => void (c.row.local.monitors = [{ id: "m1", description: "CI", untilMs }]));
    arm(Date.now() + 60_000);
    const refused = await call("stop", { sessionId: "t1", removeWorktree: true });
    expect((refused.result as { err?: { message: string } }).err?.message).toContain("a Monitor of its session may still continue it");
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(join(scratch("t1"), "pg.pid"), "utf8")).toBe("4242\n");
    // Past its deadline, nothing of it can: the removal takes both.
    arm(Date.now() - 1);
    expect((await call("stop", { sessionId: "t1", removeWorktree: true })).result).toEqual({ ok: { kind: "done" } });
    expect(existsSync(path)).toBe(false);
    expect(existsSync(scratch("t1"))).toBe(false);
  } finally {
    await k.service.stopAll();
    k.home.done();
  }
});

// A review that asked a person to take over its browser ends with that ask pending: its removal waits, so its claude, and
// the browser with it, stay for the person, as an ended reader's do.
test("a removal while the session holds a browser is refused, keeping its agent", async () => {
  const k = await nodeKit();
  const { call, done, launch } = k;
  try {
    const launched = await launch("t1", "r1");
    const path = (launched.result as { ok: { summary: { worktreePath: string } } }).ok.summary.worktreePath;
    await until("the run", done("t1", "r1"));
    let holds = true;
    k.service.screens = { launched: () => {}, filledSince: () => undefined, holdsScreen: (id) => id === "t1" && holds };
    const refused = await call("stop", { sessionId: "t1", removeWorktree: true });
    expect((refused.result as { err?: { message: string } }).err?.message).toContain("browser is still open");
    expect(existsSync(path)).toBe(true);
    holds = false;
    expect((await call("stop", { sessionId: "t1", removeWorktree: true })).result).toEqual({ ok: { kind: "done" } });
    expect(existsSync(path)).toBe(false);
  } finally {
    await k.service.stopAll();
    k.home.done();
  }
});

// A dev server an open share link keeps runs from the task's worktree and scratch: a merge's removal stops the agent
// but keeps both until the link ends (decision product.share-link-outlives-agent).
test("a removal while a share link keeps the session's dev server stops the agent, keeping the worktree and the scratch dir", async () => {
  const k = await nodeKit();
  const { scratch, call, done, launch } = k;
  try {
    const launched = await launch("t1", "r1");
    const path = (launched.result as { ok: { summary: { worktreePath: string } } }).ok.summary.worktreePath;
    await until("the run", done("t1", "r1"));
    writeFileSync(join(scratch("t1"), "vite.cache"), "x\n");
    const kept = keptFile(join(k.home.dir, "node", "hosts", "t1"));
    writeFileSync(kept, keptText([{ port: 5173, untilMs: Date.now() + 60_000 }]));
    const refused = await call("stop", { sessionId: "t1", removeWorktree: true });
    expect((refused.result as { err?: { message: string } }).err?.message).toContain("a share link keeps its session's dev server running from it");
    expect(k.service.store.session("t1")?.local.pid).toBeUndefined();
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(join(scratch("t1"), "vite.cache"), "utf8")).toBe("x\n");
    // The link ended: the removal takes both.
    writeFileSync(kept, keptText([{ port: 5173, untilMs: Date.now() - 1 }]));
    expect((await call("stop", { sessionId: "t1", removeWorktree: true })).result).toEqual({ ok: { kind: "done" } });
    expect(existsSync(path)).toBe(false);
    expect(existsSync(scratch("t1"))).toBe(false);
  } finally {
    await k.service.stopAll();
    k.home.done();
  }
});
