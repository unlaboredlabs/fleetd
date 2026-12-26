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
import { HostMonitors, sendMonitorRequest } from "../../src/node/runner/host/monitor.ts";
import { HostLink } from "../../src/node/runner/host_link.ts";
import { CHECK_PID_FILE } from "../../src/node/runner/host/unpushed.ts";
import { agentHomeDir } from "../../src/node/agent_home.ts";
import { scratchBusy } from "../../src/node/storage_guard.ts";
import { why } from "../../src/hub/link/guard.ts";
import { diskRoom } from "../../src/hub/slots/sizing.ts";
import { read } from "../../src/node/load/index.ts";
import * as clone from "../../src/node/worktree/clone.ts";
import * as worktree from "../../src/node/worktree/index.ts";
import { keptFile, keptText } from "../../src/shared/share_kept.ts";
import { alive, tempHome } from "../helpers.ts";
import { untilTruthy } from "./session-kit.ts";

// The session host starts twice (sh, then bun), and the repo takes a git process a step: a loaded machine (CI, or a
// busy devbox) takes longer than bun's 5 s default.
setDefaultTimeout(30_000);

const git = (cwd: string, ...args: string[]) => spawnSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });
const until = <T>(what: string, fn: () => T | undefined | false, ms = 10_000) => untilTruthy(what, fn, ms);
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

test("startup claims a pre-upgrade Bun cache even after the last worktree is gone", async () => {
  const kit = await nodeKit();
  const volume = join(kit.node, "worktrees", ".cow");
  const mounted = spyOn(clone, "mounted").mockReturnValue(true);
  const cache = join(volume, "p1", ".bun-cache");
  const unknown = join(volume, "other", ".bun-cache");
  try {
    mkdirSync(cache, { recursive: true });
    mkdirSync(unknown, { recursive: true });
    writeFileSync(join(cache, "package"), Buffer.alloc(8192));
    await kit.reopen();
    await kit.service.housekeep();
    expect(kit.service.storage.entry(cache)?.kind).toBe("bun-cache");
    expect(kit.service.storage.entry(unknown)).toBeNull();
    await kit.service.storage.pruneBunCaches(async () => false, 1);
    expect(existsSync(cache)).toBe(false);
  } finally {
    mounted.mockRestore();
    await kit.service.shutdown();
    kit.home.done();
  }
});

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

test.skipIf(process.platform !== "linux").each([
  ["agent-browser's daemon, with the browser it opened,", false, "AGENT_BROWSER_DAEMON=1 exec -a agent-browser bash -c 'sleep 60 & echo; wait'"],
  ["Codex's own code-mode program", false, "exec -a /opt/codex-code-mode-host bash -c 'echo; read x'"],
  ["a command that only waits", true, "exec -a ssh bash -c 'echo; read x'"],
])("%s keeps the scratch dir of an agent at work, and of a finished one: %p", async (_name, holds, command) => {
  const home = tempHome();
  const left = Bun.spawn(["bash", "-c", command], { env: { HOME: home.dir, PATH: process.env.PATH }, stdin: "pipe", stdout: "pipe", detached: true });
  const host = { protocol: 1, hostPid: process.pid, pid: process.pid, marker: "" };
  try {
    await left.stdout.getReader().read();
    expect(await scratchBusy([home.dir], 0, undefined, host)).toBe(true);
    expect(await scratchBusy([home.dir], 0, undefined, host, true)).toBe(holds);
  } finally {
    process.kill(-left.pid, "SIGKILL");
    await left.exited;
    home.done();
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

test.each(["ignored", "unpushed"])("a retained %s change loses only proven output and gets fresh setup on continuation", async (kind) => {
  const kit = await nodeKit();
  try {
    await kit.call("launch", {
      sessionId: "writer", projectId: "p1", runtimeMode: "full-access", role: "worker",
      workspace: { type: "worktree", baseRef: "main", branch: "fleetd/T1-feature" },
      prompt: "write it", runId: "run", setup: { commands: ['mkdir -p node_modules && echo "$FLEETD_NODE_SOCK" > node_modules/dep'] },
    });
    await until("the writer", kit.done("writer", "run"));
    const path = kit.service.store.session("writer")!.summary.worktreePath!;
    const dep = join(path, "node_modules/dep");
    expect(readFileSync(dep, "utf8").trim()).toBe(join(kit.node, "node.sock"));
    const draft = join(path, "node_modules/draft");
    if (kind === "unpushed") expect(git(path, "commit", "-qm", "local", "--allow-empty").status).toBe(0);
    else writeFileSync(draft, "uncommitted");
    expect((await kit.call("stop", { sessionId: "writer", removeWorktree: true })).result).toMatchObject({ err: { code: "git" } });
    expect(existsSync(dep)).toBe(false);
    await kit.reopen();
    expect((await kit.call("send", { sessionId: "writer", runId: "next", text: "continue" })).result).toMatchObject({ ok: { kind: "sent" } });
    await until("the continuation", kit.done("writer", "next"));
    expect(readFileSync(dep, "utf8").trim()).toBe(join(kit.node, "node.sock"));
    if (kind === "unpushed") expect(git(path, "log", "-1", "--format=%s").stdout.trim()).toBe("local");
    else expect(readFileSync(draft, "utf8")).toBe("uncommitted");
  } finally {
    await kit.service.stopAll();
    kit.home.done();
  }
});

/** A package the agent installed itself, which the worktree's bun.lock names. */
function install(path: string) {
  mkdirSync(join(path, "node_modules/left"), { recursive: true });
  writeFileSync(join(path, "node_modules/left/index.js"), "left");
}

test.each(["writer", "reader"])("a finished %s's worktree goes by itself with the packages its agent installed", async (kind) => {
  const kit = await nodeKit();
  try {
    writeFileSync(join(kit.repo, "bun.lock"), '{ "packages": { "left": ["left@1.0.0"] } }');
    git(kit.repo, "add", "bun.lock");
    git(kit.repo, "commit", "-qm", "lock");
    git(kit.repo, "push", "-q", "origin", "main");
    await kit.launch(kind, "run", kind === "reader" ? { type: "detached", baseRef: "main" } : undefined);
    await until("the run", kit.done(kind, "run"));
    const path = kit.service.store.session(kind)!.summary.worktreePath!;
    install(path);
    expect((await kit.call("stop", { sessionId: kind, removeWorktree: true })).result).toEqual({ ok: { kind: "done" } });
    expect(existsSync(path)).toBe(false);
  } finally {
    await kit.service.stopAll();
    kit.home.done();
  }
});

test.each(["untouched", "edited"])("a finished worktree with a build and the repository a script fetched for it, %s", async (kind) => {
  const kit = await nodeKit();
  try {
    const from = join(kit.home.dir, "from");
    mkdirSync(from);
    git(from, "init", "-q");
    writeFileSync(join(from, "lib.rs"), "theirs");
    git(from, "add", ".");
    git(from, "commit", "-qm", "theirs");
    await kit.launch("reader", "run", { type: "detached", baseRef: "main" });
    await until("the run", kit.done("reader", "run"));
    const path = kit.service.store.session("reader")!.summary.worktreePath!;
    mkdirSync(join(path, "target/debug/.fingerprint"), { recursive: true });
    writeFileSync(join(path, "target/CACHEDIR.TAG"), "Signature: 8a477f597d28d172789f06886806bc55");
    writeFileSync(join(path, "target/debug/tool"), "built");
    // As app/native/rune.sh leaves .rune: one commit, its patches staged, the tree noted, no remote's branches.
    const clone = join(path, "target/fetched");
    git(from, "init", "-q", clone);
    expect(git(clone, "fetch", "-q", "--depth", "1", `file://${from}`, "HEAD").status).toBe(0);
    git(clone, "checkout", "-q", "FETCH_HEAD");
    writeFileSync(join(clone, "lib.rs"), "patched");
    git(clone, "add", ".");
    writeFileSync(join(clone, ".git/fleetd-tree"), git(clone, "write-tree").stdout);
    if (kind === "edited") writeFileSync(join(clone, "lib.rs"), "the agent");
    const { result } = await kit.call("stop", { sessionId: "reader", removeWorktree: true });
    if (kind === "untouched") expect(result).toEqual({ ok: { kind: "done" } });
    else expect(result).toHaveProperty("err");
    expect(existsSync(path)).toBe(kind === "edited");
    if (kind === "edited") expect(readFileSync(join(clone, "lib.rs"), "utf8")).toBe("the agent");
  } finally {
    await kit.service.stopAll();
    kit.home.done();
  }
});

test.each(["changed", "untracked", "unpushed"])("a finished worktree with %s work keeps it and gives its packages back", async (kind) => {
  const kit = await nodeKit();
  try {
    await kit.launch("writer", "run");
    await until("the run", kit.done("writer", "run"));
    const path = kit.service.store.session("writer")!.summary.worktreePath!;
    writeFileSync(join(path, "bun.lock"), "left");
    if (kind !== "untracked") git(path, "add", "bun.lock");
    if (kind === "unpushed") git(path, "commit", "-qm", "local");
    install(path);
    expect((await kit.call("stop", { sessionId: "writer", removeWorktree: true })).result).toMatchObject({ err: { code: "git" } });
    expect(existsSync(join(path, "node_modules/left/index.js"))).toBe(false);
    expect(readFileSync(join(path, "bun.lock"), "utf8")).toBe("left");
    if (kind === "unpushed") expect(git(path, "log", "-1", "--format=%s").stdout.trim()).toBe("local");
  } finally {
    await kit.service.stopAll();
    kit.home.done();
  }
});

test("a removal refused at once touches nothing in the worktree and isn't offered again for an hour", async () => {
  const kit = await nodeKit();
  try {
    await kit.launch("writer", "run");
    await until("the run", kit.done("writer", "run"));
    const path = kit.service.store.session("writer")!.summary.worktreePath!;
    writeFileSync(join(path, "bun.lock"), "left");
    install(path);
    const { storage } = kit.service;
    expect(storage.sessions()).toEqual(["writer"]);
    kit.service.update("writer", (c) => void (c.row.local.monitors = [{ id: "watch", untilMs: Date.now() + 60_000 }]));
    expect((await kit.call("stop", { sessionId: "writer", removeWorktree: true })).result).toHaveProperty("err");
    expect(existsSync(join(path, "node_modules/left/index.js"))).toBe(true);
    expect(storage.sessions()).toEqual([]);
    expect(storage.sessions(32, Date.now() + 61 * 60_000)).toEqual(["writer"]);
  } finally {
    await kit.service.stopAll();
    kit.home.done();
  }
});

test.each(["writer", "reader"])("after seven days a clean local-only %s tip is recoverable without the worktree", async (kind) => {
  const kit = await nodeKit();
  try {
    await kit.launch(kind, "run", kind === "reader" ? { type: "detached", baseRef: "main" } : undefined);
    await until("the run", kit.done(kind, "run"));
    const path = kit.service.store.session(kind)!.summary.worktreePath!;
    writeFileSync(join(path, "Cargo.lock"), "only here");
    expect(git(path, "commit", "-qam", "local").status).toBe(0);
    const tip = git(path, "rev-parse", "HEAD").stdout.trim();
    const remove = () => kit.call("stop", { sessionId: kind, removeWorktree: true });
    const archive = join(kit.home.dir, "archive", kind);
    expect((await remove()).result).toMatchObject({ err: { code: "git" } });
    expect(existsSync(archive)).toBe(false);
    kit.service.storage.db.run("UPDATE storage_ignored SET ended = 0");
    // A project variable refresh must not restart the seven days or bring back a retired home.
    const home = join(kit.node, "homes", scratchName(kind));
    expect(existsSync(home)).toBe(false);
    expect((await kit.call("project_env", { projectId: "p1", set: [{ name: "COLOR", value: "blue" }] })).result).toHaveProperty("ok");
    expect(existsSync(home)).toBe(false);
    expect(kit.service.storage.releaseIgnored(`session:${kind}`)).toBe(true);
    await kit.reopen();
    const draft = join(path, "draft");
    writeFileSync(draft, "keep");
    expect((await remove()).result).toMatchObject({ err: { code: "git" } });
    expect(readFileSync(draft, "utf8")).toBe("keep");
    unlinkSync(draft);
    expect(git(path, "update-index", "--skip-worktree", "Cargo.lock").status).toBe(0);
    expect((await remove()).result).toMatchObject({ err: { code: "git" } });
    expect(git(path, "update-index", "--no-skip-worktree", "Cargo.lock").status).toBe(0);
    expect(existsSync(archive)).toBe(false);
    mkdirSync(join(path, "target"));
    const ignored = join(path, "target", "unknown");
    writeFileSync(ignored, "unverified");
    expect((await remove()).result).toMatchObject({ err: { code: "git" } });
    expect(readFileSync(ignored, "utf8")).toBe("unverified");
    unlinkSync(ignored);
    rmdirSync(join(path, "target"));
    writeFileSync(join(kit.home.dir, "archive"), "blocked");
    expect((await remove()).result).toHaveProperty("err");
    expect(git(path, "rev-parse", "HEAD").stdout.trim()).toBe(tip);
    unlinkSync(join(kit.home.dir, "archive"));
    expect((await remove()).result).toEqual({ ok: { kind: "done" } });
    expect(existsSync(path)).toBe(false);
    const saved = join(archive, fs.readdirSync(archive)[0]!);
    expect(JSON.parse(readFileSync(join(saved, "manifest.json"), "utf8"))).toMatchObject({ head: tip, path });
    const restored = join(kit.home.dir, "restored");
    expect(git(kit.home.dir, "clone", "-q", "origin.git", restored).status).toBe(0);
    expect(git(restored, "fetch", join(saved, "local.bundle"), "HEAD").status).toBe(0);
    expect(git(restored, "rev-parse", "FETCH_HEAD").stdout.trim()).toBe(tip);
    expect(git(restored, "show", "FETCH_HEAD:Cargo.lock").stdout).toBe("only here");
  } finally {
    await kit.service.stopAll();
    kit.home.done();
  }
});

test.each(["local", "remote"])("a changed detached %s tip survives pruning its remote base after retention", async (kind) => {
  const kit = await nodeKit();
  try {
    await kit.launch("reader", "run", { type: "detached", baseRef: "main" });
    await until("the reader", kit.done("reader", "run"));
    const path = kit.service.store.session("reader")!.summary.worktreePath!;
    const feature = "refs/remotes/origin/feature";
    expect(git(path, "commit", "-qm", "feature", "--allow-empty").status).toBe(0);
    expect(git(path, "update-ref", feature, "HEAD").status).toBe(0);
    if (kind === "local") expect(git(path, "commit", "-qm", "local", "--allow-empty").status).toBe(0);
    const tip = git(path, "rev-parse", "HEAD").stdout.trim();
    const remove = () => kit.call("stop", { sessionId: "reader", removeWorktree: true });
    expect((await remove()).result).toMatchObject({ err: { code: "git" } });
    kit.service.storage.db.run("UPDATE storage_ignored SET ended = 0");
    expect((await remove()).result).toEqual({ ok: { kind: "done" } });
    expect(existsSync(path)).toBe(false);
    expect(git(kit.repo, "update-ref", "-d", feature).status).toBe(0);
    expect(git(kit.repo, "reflog", "expire", "--expire=now", "--all").status).toBe(0);
    expect(git(kit.repo, "gc", "--quiet", "--prune=now").status).toBe(0);
    const archive = join(kit.home.dir, "archive", "reader");
    if (kind === "local") {
      const bundle = join(archive, fs.readdirSync(archive)[0]!, "local.bundle");
      expect(git(kit.repo, "fetch", bundle, "HEAD").status).toBe(0);
      expect(git(kit.repo, "rev-parse", "FETCH_HEAD").stdout.trim()).toBe(tip);
    } else expect(existsSync(archive)).toBe(false);
    expect(git(kit.repo, "cat-file", "-e", `${tip}^{commit}`).status).toBe(0);
  } finally {
    await kit.service.stopAll();
    kit.home.done();
  }
});

test("remembers the exact pushed tip after pruning but never accepts a later commit", async () => {
  const branch = "fleetd/T1-feature-2";
  const kit = await nodeKit();
  try {
    await kit.launch("writer", "first");
    await until("the writer", kit.done("writer", "first"));
    const path = kit.service.store.session("writer")!.summary.worktreePath!;
    expect(git(path, "switch", "-c", branch).status).toBe(0);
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
  ["writer", "another branch"],
  ["reader", "another commit"],
  ["reader", "a successful Git no-op"],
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

test("the newest writer cannot release scratch still used by a live intermediate takeover", async () => {
  const kit = await nodeKit();
  const takeover = (id: string, fromSession: string) => kit.launch(id, id, { type: "worktree", baseRef: "main", branch: "fleetd/T1-feature", fromSession });
  const remove = () => kit.call("stop", { sessionId: "last", removeWorktree: true });
  try {
    await kit.launch("first", "one");
    await until("the first run", kit.done("first", "one"));
    await kit.call("stop", { sessionId: "first", superseded: true });
    await takeover("middle", "first");
    await until("the first recovery", kit.done("middle", "middle"));
    await takeover("last", "middle");
    await until("the second recovery", kit.done("last", "last"));
    expect(kit.service.store.session("middle")?.local.pid).toBeDefined();
    expect((await remove()).result).toMatchObject({ err: { code: "invalid" } });
    expect(existsSync(kit.scratch("first"))).toBe(true);
    await kit.call("stop", { sessionId: "middle", superseded: true });
    expect((await remove()).result).toEqual({ ok: { kind: "done" } });
    expect(existsSync(kit.scratch("first"))).toBe(false);
  } finally {
    await kit.service.stopAll();
    kit.home.done();
  }
});

test("a stop refused because the writer works never gets in the way of that work", async () => {
  const kit = await nodeKit();
  try {
    await kit.launch("first", "one");
    await until("the first run", kit.done("first", "one"));
    await kit.call("stop", { sessionId: "first", superseded: true });
    await kit.call("launch", { sessionId: "next", projectId: "p1", runtimeMode: "full-access", role: "worker", prompt: "hang: working", runId: "two",
      workspace: { type: "worktree", baseRef: "main", branch: "fleetd/T1-feature", fromSession: "first" } });
    const run = (id: string) => kit.service.store.runs("next").find((r) => r.id === id);
    await until("the takeover at work", () => run("two")?.status === "running");
    const { cwd } = kit.service.store.session("next")!.local;
    // The writer it took over from, let go late; then its own removal.
    for (const [index, stop] of [{ sessionId: "first", idle: true }, { sessionId: "next", removeWorktree: true }].entries()) {
      const stopped = kit.call("stop", stop);
      // The next thing the node does, before any look at the disk is over.
      await new Promise(process.nextTick);
      expect(kit.service.gatedSession("next")).toBeDefined();
      kit.service.storage.leaseCheckout(cwd, "mac:log");
      kit.service.storage.release("mac:log");
      expect((await kit.call("send", { sessionId: "next", runId: `steer-${index}`, text: "go on" })).result).toMatchObject({ ok: {} });
      expect((await stopped).result).toMatchObject({ err: { code: "invalid" } });
    }
  } finally {
    await kit.service.stopAll();
    kit.home.done();
  }
});

test.each(["timer", "idle", "remove"])("an attached worker MCP server does not block writer cleanup (%s)", async (mode) => {
  const kit = await nodeKit();
  const sessionId = "devbox-mcp";
  // Each idle session is asked every minute whether its check still runs: never on the node's one thread.
  const onThread: string[] = [];
  const spies: { mockRestore(): void }[] = [];
  try {
    await kit.launch(sessionId, "one");
    await until("the writer with its MCP server", kit.done(sessionId, "one"));
    const { cwd } = kit.service.store.session(sessionId)!.local;
    // Its last check is over.
    const ended = Bun.spawn(["true"]);
    await ended.exited;
    writeFileSync(join(git(cwd, "rev-parse", "--absolute-git-dir").stdout.trim(), CHECK_PID_FILE), `${ended.pid}\n`);
    const slow = [join(cwd, ".git"), join(cwd, ".fleetd/pre-push.json")];
    for (const name of ["readFileSync", "statSync", "existsSync"] as const) {
      const real = fs[name] as (...args: unknown[]) => unknown;
      spies.push(spyOn(fs as unknown as Record<string, (...args: unknown[]) => unknown>, name).mockImplementation((...args) => {
        if (slow.includes(String(args[0]))) onThread.push(`${name} ${args[0]}`);
        return real(...args);
      }));
    }
    expect(kit.service.store.session(sessionId)?.local.pid).toBeDefined();
    if (mode === "timer") {
      const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 11 * 60_000);
      try {
        await kit.service.reapIdle();
      } finally {
        clock.mockRestore();
      }
      await until("the idle host's exit", () => !kit.service.store.session(sessionId)?.local.pid);
    } else if (mode === "idle") {
      await kit.call("stop", { sessionId, idle: true });
      expect(kit.service.store.session(sessionId)?.local.pid).toBeUndefined();
    }
    expect((await kit.call("stop", { sessionId, removeWorktree: true })).result).toEqual({ ok: { kind: "done" } });
    expect(existsSync(kit.scratch(sessionId))).toBe(false);
    expect(onThread).toEqual([]);
  } finally {
    for (const spy of spies) spy.mockRestore();
    await kit.service.stopAll();
    kit.home.done();
  }
});

if (process.platform === "linux" || process.platform === "darwin") test.each(["checkout", "private build"])("a detached check keeps the recovered writer's Monitor and git home between turns (%s)", async (kind) => {
  const kit = await nodeKit();
  const scratch = kit.scratch("first");
  const home = join(kit.node, "homes", scratchName("first"));
  const short = fs.mkdtempSync("/tmp/fleetd-mon-test-");
  const remove = () => kit.call("stop", { sessionId: "next", removeWorktree: true });
  try {
    writeFileSync(join(kit.home.dir, ".gitconfig"), "[credential]\n\thelper = test-helper\n");
    await kit.launch("first", "one");
    await until("the first run", kit.done("first", "one"));
    const path = kit.service.store.session("first")!.local.cwd;
    const gitDir = git(path, "rev-parse", "--absolute-git-dir").stdout.trim();
    const env = { HOME: home, TMPDIR: scratch };
    const dir = join(short, "scratch");
    fs.symlinkSync(scratch, dir);
    const monitors = new HostMonitors({ cwd: path, env, dir, marker: "test", onWake() {} });
    const build = join(scratch, "build");
    mkdirSync(build);
    const command = kind === "checkout" ? "read line" : 'cd /; while read line; do echo "$line"; done > "$TMPDIR/build.log"';
    const check = Bun.spawn(["/bin/sh", "-c", command, "check.sh"], {
      cwd: path, env: kind === "checkout" ? env : { HOME: build, TMPDIR: build }, stdin: "pipe", detached: true,
    });
    try {
      if (kind !== "checkout") await until("the build log", () => existsSync(join(build, "build.log")));
      writeFileSync(join(gitDir, CHECK_PID_FILE), `${check.pid}\n`);
      await kit.call("stop", { sessionId: "first", superseded: true });
      await kit.launch("next", "two", { type: "worktree", baseRef: "main", branch: "fleetd/T1-feature", fromSession: "first" });
      await until("the recovery", kit.done("next", "two"));
      await kit.call("stop", { sessionId: "next", idle: true });
      expect(kit.service.store.session("next")?.local.pid).toBeDefined();
      expect((await remove()).result).toMatchObject({ err: { code: "invalid" } });
      unlinkSync(join(gitDir, CHECK_PID_FILE));
      const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 11 * 60_000);
      const commands = spyOn(HostLink.prototype, "send");
      try {
        await kit.service.reapIdle();
        expect(commands).not.toHaveBeenCalledWith({ Shutdown: expect.anything() });
      } finally {
        commands.mockRestore();
        clock.mockRestore();
      }
      await kit.call("stop", { sessionId: "next", idle: true });
      expect(kit.service.store.session("next")?.local.pid).toBeDefined();
      await kit.call("stop", { sessionId: "next" });
      expect((await remove()).result).toMatchObject({ err: { code: "invalid" } });
      expect((await sendMonitorRequest(monitors.sockPath, { command: "true" })).ok).toBe(true);
      if (kind !== "checkout") expect(existsSync(join(build, "build.log"))).toBe(true);
      expect(readFileSync(join(home, ".gitconfig"), "utf8")).toContain("test-helper");
    } finally {
      check.stdin.end();
      await check.exited;
      monitors.stop();
    }
    expect((await remove()).result).toEqual({ ok: { kind: "done" } });
    expect(existsSync(scratch)).toBe(false);
    expect(existsSync(home)).toBe(false);
  } finally {
    fs.rmSync(short, { recursive: true, force: true });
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

test("a send cannot resume a stopped session without a worktree during its scratch scan", async () => {
  const kit = await nodeKit();
  const send = () => kit.call("send", { sessionId: "worker", runId: "resume", text: "continue" });
  const storage = kit.service.storage;
  const drop = storage.dropScratch.bind(storage);
  let duringScan: ReturnType<typeof send> | undefined;
  const scan = spyOn(storage, "dropScratch").mockImplementation((owner) => {
    const pending = drop(owner);
    duringScan = send();
    return pending;
  });
  try {
    await kit.launch("worker", "first", { type: "root" });
    await until("the first run", kit.done("worker", "first"));
    expect(existsSync(kit.scratch("worker"))).toBe(true);
    expect((await kit.call("stop", { sessionId: "worker" })).result).toEqual({ ok: { kind: "done" } });
    expect((await duringScan)?.result).toMatchObject({ err: { code: "invalid", message: expect.stringContaining("removal") } });
    expect(existsSync(kit.scratch("worker"))).toBe(false);
    expect((await send()).result).toMatchObject({ ok: { kind: "sent" } });
    await until("the retry", kit.done("worker", "resume"));
    expect(existsSync(kit.scratch("worker"))).toBe(true);
  } finally {
    scan.mockRestore();
    await kit.service.stopAll();
    kit.home.done();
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

const GONE = "fleetd: Installed packages and build output in your worktree were removed to free disk space: install them again before running checks.";
const installs = { commands: ["mkdir -p node_modules && for i in $(seq 200); do echo pkg > node_modules/dep-$i; done"] };

/** Writers whose turns ended with packages installed by setup and an untracked draft of their own, in this order. */
async function waitingWriters(kit: Awaited<ReturnType<typeof nodeKit>>, ids: string[]) {
  const paths: Record<string, string> = {};
  for (const [index, id] of ids.entries()) {
    await kit.call("launch", {
      sessionId: id, projectId: "p1", runtimeMode: "full-access", role: "worker", workspace: { type: "worktree", baseRef: "main", branch: `fleetd/T${index + 1}-feature` },
      prompt: "write it", runId: `${id}-1`, setup: installs,
    });
    await until("the writer", kit.done(id, `${id}-1`));
    paths[id] = kit.service.store.session(id)!.summary.worktreePath!;
    writeFileSync(join(paths[id]!, "draft"), "only copy");
  }
  return paths;
}
const packages = (path: string) => fs.readdirSync(join(path, "node_modules")).filter((name) => name.startsWith("dep-")).length;
/** Once no process uses a stopped agent's scratch or home, as the node checks before it frees that agent's files. */
async function unused(kit: Awaited<ReturnType<typeof nodeKit>>, id: string) {
  const dirs = [agentHomeDir(kit.node, scratchName(id)), kit.scratch(id)];
  for (const end = Date.now() + 10_000; await scratchBusy(dirs); await Bun.sleep(20)) {
    if (Date.now() > end) throw new Error(`${id}'s scratch is still in use`);
  }
}
/** What the agent was sent for a run, as the stand-in host says it back. */
const heard = (kit: Awaited<ReturnType<typeof nodeKit>>, id: string, run: string) => kit.service.store.message(id, `msg-${run}`)?.text ?? "";

test("a wake stops the clean-up of its worktree: before it deletes, nothing goes; midway, the rest stays and the turn starts with a line", async () => {
  const kit = await nodeKit();
  const freed = kit.service.storage.freed.bind(kit.service.storage);
  let midway: Promise<unknown> | undefined;
  const wake = () => kit.call("interrupt", { sessionId: "writer" });
  const spy = spyOn(kit.service.storage, "freed").mockImplementation((entry, files) => {
    freed(entry, files);
    if (entry.kind === "worktree") midway = wake();
  });
  try {
    const path = (await waitingWriters(kit, ["writer"])).writer!;
    const removal = kit.call("stop", { sessionId: "writer", removeWorktree: true });
    expect((await wake()).result).toEqual({ ok: { kind: "done" } });
    expect((await removal).result).toMatchObject({ err: { message: expect.stringContaining("woken") } });
    expect(packages(path)).toBe(200);
    expect(existsSync(kit.scratch("writer"))).toBe(true);
    await kit.call("send", { sessionId: "writer", runId: "whole", text: "CI passed" });
    await until("the wake", kit.done("writer", "whole"));
    expect(heard(kit, "writer", "whole")).toBe("ok: CI passed");

    expect((await kit.call("stop", { sessionId: "writer", removeWorktree: true })).result).toMatchObject({ err: { message: expect.stringContaining("woken") } });
    await midway;
    expect(packages(path)).toBe(200 - 64);
    await kit.call("send", { sessionId: "writer", runId: "part", text: "CI passed" });
    await until("the wake", kit.done("writer", "part"));
    expect(heard(kit, "writer", "part")).toStartWith(`ok: ${GONE}\n\n`);
    expect(packages(path)).toBe(200);
    expect(readFileSync(join(path, "draft"), "utf8")).toBe("only copy");
  } finally {
    spy.mockRestore();
    await kit.service.stopAll();
    kit.home.done();
  }
});

test.each([
  ["no setup", undefined, "install them again before running checks\\.\n\n"],
  ["a setup that installs nothing", { commands: ["git status --short"] }, "install whatever setup doesn't bring back before running checks\\.\n\nSetup ran .*`git status --short` \\(exited 0 .*\n\n"],
] as const)("a wake that comes as git removes the whole worktree hears that its packages are gone too: %s", async (_, setup, told) => {
  const kit = await nodeKit();
  const freed = kit.service.storage.freed.bind(kit.service.storage);
  let wake: Promise<unknown> | undefined;
  const spy = spyOn(kit.service.storage, "freed").mockImplementation((entry, files) => {
    freed(entry, files);
    if (entry.kind === "worktree") wake = kit.call("interrupt", { sessionId: "writer" });
  });
  try {
    writeFileSync(join(kit.repo, "package.json"), JSON.stringify({ dependencies: { lib: "file:lib" } }));
    mkdirSync(join(kit.repo, "lib"));
    writeFileSync(join(kit.repo, "lib/index.js"), "module.exports = 1");
    git(kit.repo, "add", ".");
    git(kit.repo, "commit", "-q", "-m", "a package of its own");
    git(kit.repo, "push", "-q", "origin", "main");
    await kit.call("launch", {
      sessionId: "writer", projectId: "p1", runtimeMode: "full-access", prompt: "write it", runId: "first", role: "worker",
      workspace: { type: "worktree", baseRef: "main", branch: "fleetd/T1-feature" }, ...(setup ? { setup } : {}),
    });
    await until("the writer", kit.done("writer", "first"));
    const installed = join(kit.service.store.session("writer")!.local.cwd, "node_modules/lib/index.js");
    mkdirSync(join(installed, ".."), { recursive: true });
    writeFileSync(installed, "module.exports = 1");
    expect((await kit.call("stop", { sessionId: "writer", removeWorktree: true })).result).toEqual({ ok: { kind: "done" } });
    expect(await wake).toMatchObject({ result: { ok: { kind: "done" } } });
    await kit.call("send", { sessionId: "writer", runId: "next", text: "CI passed" });
    await until("the wake", kit.done("writer", "next"));
    expect(existsSync(installed)).toBe(false);
    expect(heard(kit, "writer", "next")).toMatch(new RegExp(`^ok: fleetd: your worktree was gone.* Installed packages and build output are gone too: ${told}CI passed$`));
  } finally {
    spy.mockRestore();
    await kit.service.stopAll();
    kit.home.done();
  }
});

test("under disk pressure waiting writers lose only proven output, oldest first, and each hears it once at its next turn", async () => {
  const kit = await nodeKit();
  try {
    const paths = await waitingWriters(kit, ["z-oldest", "a-newer", "m-armed"]);
    for (const id of ["z-oldest", "a-newer", "m-armed"]) await kit.call("stop", { sessionId: id });
    kit.service.update("m-armed", (c) => void (c.row.local.monitors = [{ id: "watch", untilMs: Date.now() + 60_000 }]));
    writeFileSync(join(paths["z-oldest"]!, "node_modules/unknown"), "not from setup");
    const left = () => Object.values(paths).map(packages);
    await kit.service.freeWaiting(() => false);
    expect(left()).toEqual([200, 200, 200]);
    // A stopped agent's last process may still be on its way out, and one still in use is passed over for the next.
    for (const id of Object.keys(paths)) await unused(kit, id);
    // Enough is free once the oldest has given its packages up.
    await kit.service.freeWaiting(() => packages(paths["z-oldest"]!) > 0);
    expect(left()).toEqual([0, 200, 200]);
    expect(readFileSync(join(paths["z-oldest"]!, "node_modules/unknown"), "utf8")).toBe("not from setup");
    expect(existsSync(kit.scratch("z-oldest"))).toBe(true);
    await kit.reopen();
    for (const run of ["next", "after"]) {
      await kit.call("send", { sessionId: "z-oldest", runId: run, text: "CI passed" });
      await until("the wake", kit.done("z-oldest", run));
    }
    expect(heard(kit, "z-oldest", "next")).toStartWith(`ok: ${GONE}\n\n`);
    expect(heard(kit, "z-oldest", "after")).toBe("ok: CI passed");
    // Its agent installs them again; nothing does so by itself on a disk that is still short.
    expect(left()).toEqual([0, 200, 200]);
    // One at work, and one whose own background check may still wake it, are passed over.
    await kit.service.freeWaiting(() => true);
    expect(left()).toEqual([0, 0, 200]);
    for (const path of Object.values(paths)) expect(readFileSync(join(path, "draft"), "utf8")).toBe("only copy");
  } finally {
    await kit.service.stopAll();
    kit.home.done();
  }
});

test("a wake that comes while disk pressure frees a writer's packages stops it and goes on", async () => {
  const kit = await nodeKit();
  try {
    const path = (await waitingWriters(kit, ["writer"])).writer!;
    await kit.call("stop", { sessionId: "writer" });
    const pid = kit.service.store.session("writer")?.local.pid;
    if (pid) await until("its process's exit", () => !alive(pid));
    const freeing = kit.service.freeWaiting(() => true);
    expect((await kit.call("send", { sessionId: "writer", runId: "next", text: "CI passed" })).result).toMatchObject({ ok: { kind: "sent" } });
    await freeing;
    await until("the wake", kit.done("writer", "next"));
    expect(packages(path)).toBe(200);
    expect(heard(kit, "writer", "next")).toBe("ok: CI passed");
  } finally {
    await kit.service.stopAll();
    kit.home.done();
  }
});
