// A writer never leaves committed work unpushed or a background pre-push check unwatched at turn end.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withPending } from "../../src/hub/tasks/launch.ts";
import { sendMonitorRequest } from "../../src/node/runner/host/monitor.ts";
import { CHECK_PID_FILE, inspectUnpushed } from "../../src/node/runner/host/unpushed.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import { CHECKED } from "../../src/node/worktree/hook_scripts.ts";
import { hubCalls, sessionConfig, until } from "./session-kit.ts";

const dirs: string[] = [];
const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(prefix = "fleetd-unpushed-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

const git = (cwd: string, ...args: string[]): string => gitWith(cwd, args);

function gitWith(cwd: string, args: string[], input?: string): string {
  const out = Bun.spawnSync(["git", "-C", cwd, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "devbox",
      GIT_AUTHOR_EMAIL: "devbox@example.test",
      GIT_COMMITTER_NAME: "devbox",
      GIT_COMMITTER_EMAIL: "devbox@example.test",
      GIT_TERMINAL_PROMPT: "0",
    },
    stdin: input === undefined ? "ignore" : Buffer.from(input),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (out.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${out.stderr.toString("utf8")}`);
  }
  return out.stdout.toString("utf8").trim();
}

/** Creates a bare origin and a writer worktree on `branch` already pushed once (simulating an open PR). */
function makeWriterRepo(branch = "fleetd/T10581-fix", tail = "") {
  const root = tempDir();
  const bare = join(root, "origin.git");
  const mainRepo = join(root, "repo");
  const wt = join(root, "wt");
  mkdirSync(bare);
  git(bare, "init", "--bare", "-b", "main");
  mkdirSync(mainRepo);
  git(mainRepo, "init", "-b", "main");
  git(mainRepo, "remote", "add", "origin", bare);

  mkdirSync(join(mainRepo, ".fleetd"), { recursive: true });
  mkdirSync(join(mainRepo, "scripts"), { recursive: true });
  writeFileSync(
    join(mainRepo, ".fleetd", "pre-push.json"),
    JSON.stringify({ check: "scripts/check.sh", background: "scripts/check.sh --background", wait: "scripts/check.sh --wait" }),
  );
  // Minimal check.sh implementing --background and --wait against a signal file so tests finish deterministically.
  writeFileSync(
    join(mainRepo, "scripts", "check.sh"),
    `#!/usr/bin/env bash
set -uo pipefail
git_dir=$(git rev-parse --path-format=absolute --git-dir)
log="$git_dir/fleetd-check.log"
pid_file="$git_dir/${CHECK_PID_FILE}"
marks="$git_dir/${CHECKED}"
if [ "\${1:-}" = --background ]; then
  setsid nohup "$PWD/scripts/check.sh" >"$log" 2>&1 </dev/null &
  echo $! >"$pid_file"
  echo "check.sh: running in the background (pid $!)"
  exit 0
fi
if [ "\${1:-}" = --wait ]; then
  pid=$(cat "$pid_file" 2>/dev/null)
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    while kill -0 "$pid" 2>/dev/null; do sleep 0.05; done
  fi
  tail -n 1 "$log" 2>/dev/null || echo "check.sh: failed"
  exit 0
fi
release="$git_dir/release-check"
while [ ! -f "$release" ]; do sleep 0.05; done
tree=$(git rev-parse HEAD^{tree})
echo "$tree" >>"$marks"
echo "check.sh: pushable $tree"
`,
  );
  chmodSync(join(mainRepo, "scripts", "check.sh"), 0o755);
  writeFileSync(join(mainRepo, "file.txt"), "initial\n" + tail);
  git(mainRepo, "add", "-A");
  git(mainRepo, "commit", "-m", "initial");
  git(mainRepo, "push", "-u", "origin", "main");

  git(mainRepo, "worktree", "add", "--no-track", "-b", branch, wt, "origin/main");
  writeFileSync(join(wt, "file.txt"), "pr-round-1\n" + tail);
  git(wt, "add", "file.txt");
  git(wt, "commit", "-m", "PR commit 1");
  git(wt, "push", "-u", "origin", branch);

  const gitDir = git(wt, "rev-parse", "--path-format=absolute", "--git-dir");
  return { root, bare, mainRepo, wt, gitDir, branch };
}

type Commit = [ref: string, from: string | undefined, files: Record<string, string>];

/**
 * A writer's repo on `branch` with `commits` in it, oldest first: the ref each goes on, the ref a new one starts from, and
 * the files it writes. One `git fast-import` makes them all, tracking refs too, as a fetch would leave them: with a
 * clone, commits, a rebase, pushes and a fetch instead, a test here started 88 git processes.
 */
function repoOf(branch: string, commits: Commit[]): string {
  const wt = tempDir();
  git(wt, "init", "-b", "main");
  git(wt, "remote", "add", "origin", join(wt, "never-reached.git"));
  const data = (text: string) => `data ${Buffer.byteLength(text)}\n${text}\n`;
  const stream = commits.map(([ref, from, files], i) =>
    `commit ${ref}\ncommitter devbox <devbox@example.test> ${1_700_000_000 + i} +0000\n${data(`commit ${i}`)}` +
    (from === undefined ? "" : `from ${from}\n`) +
    Object.entries(files).map(([path, text]) => `M 100644 inline ${path}\n${data(text)}`).join(""));
  gitWith(wt, ["fast-import", "--quiet"], stream.join(""));
  git(wt, "switch", branch);
  return wt;
}

// A real session host and Git remote. The socket acknowledges each wake like the hub but
// leaves its delivery to the test, so a push can happen while the wake waits for a slot.
async function queuedWriter() {
  const { mainRepo, wt: original, bare, branch } = makeWriterRepo();
  git(mainRepo, "worktree", "remove", original);
  const home = tempDir();
  const prompts = join(home, "prompts");
  const bin = join(home, "fake-claude");
  writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(bin + ".ts")} "$@"\n`, { mode: 0o755 });
  writeFileSync(bin + ".ts", `
import { appendFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
if (process.argv.includes("--version")) { console.log("2.1.332 (Claude Code)"); process.exit(); }
writeFileSync(${JSON.stringify(join(home, "sock"))}, process.env.FLEETD_MONITOR_SOCK);
const out = value => console.log(JSON.stringify(value));
out({ type: "system", subtype: "init", claude_code_version: "2.1.332", model: "claude-sonnet", cwd: process.cwd() });
for await (const line of createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line);
  if (msg.type === "control_request") out({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: {} } });
  if (msg.type !== "user") continue;
  if (msg.message.content === "start check") Bun.spawnSync(["scripts/check.sh", "--background"]);
  appendFileSync(${JSON.stringify(prompts)}, msg.message.content + "\\n");
  if (msg.uuid) out({ type: "command_lifecycle", command_uuid: msg.uuid, state: "started" });
  if (msg.message.content === "start server") {
    // A dev server left up on a port of its own choice, in a session of its own.
    const listen = 'let port = 22000; const s = require("node:net").createServer().on("error", () => s.listen(++port, "127.0.0.1")).on("listening", () => console.log("up")); s.listen(port, "127.0.0.1")';
    writeFileSync(${JSON.stringify(join(home, "server.cjs"))}, listen);
    const shell = Bun.spawn(["sh", "-c", 'setsid "$0" "$1" </dev/null &', process.execPath, ${JSON.stringify(join(home, "server.cjs"))}], { stdin: "ignore", stdout: "pipe" });
    await shell.stdout.getReader().read();
    await shell.exited;
    out({ type: "assistant", message: { id: "serve", content: [{ type: "tool_use", id: "serve", name: "Bash", input: { command: "setsid bun dev &" } }] } });
    out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "serve", content: "" }] } });
  }
  out({ type: "result", subtype: "success", is_error: false, result: "Done" });
}
`);
  const config = sessionConfig(home, { claudeBin: bin, fleetd: [process.execPath, join(import.meta.dir, "../../src/main.ts")] });
  const wakes: { runId: string; text: string }[] = [];
  let service = await SessionService.start(config);
  const server = createServer(socket => socket.once("data", data => {
    const { id, call } = JSON.parse(data.toString());
    const runId = `w-monitor-${call.wake}`;
    wakes.push({ runId, text: call.text });
    socket.end(JSON.stringify({ t: "lead_result", id, result: { op: call.op, runId } }) + "\n");
  }));
  await new Promise<void>(resolve => server.listen(join(config.home, "node.sock"), resolve));
  cleanups.push(async () => { await service.stopAll(); server.close(); });
  service.monitorRelay = { call: async () => { throw new Error("unexpected lost monitor"); } };
  const { ok } = hubCalls(() => service);
  const completed = (id: string) => until(id, () => service.store.run("w", id)?.status === "completed");
  const turn = async (runId: string, text = runId) => {
    await ok("send", { sessionId: "w", runId, text });
    await completed(runId);
  };
  await ok("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: mainRepo });
  const launched = await ok("launch", {
    sessionId: "w", projectId: "p1", runtimeMode: "full-access", role: "worker",
    workspace: { type: "worktree", baseRef: "main", branch }, runId: "start", prompt: "Start",
  });
  const wt = launched.summary.worktreePath;
  await completed("start");
  writeFileSync(join(mainRepo, "other.txt"), "another PR\n");
  git(mainRepo, "add", "other.txt");
  git(mainRepo, "commit", "-m", "Advance main");
  git(mainRepo, "push", "origin", "main");
  const reminders = () => service.store.newestItems("w", 20)[0].filter(item => item.id.startsWith("fleetd-unpushed-"));
  const nextWake = () => until("queued wake", () => wakes.shift());
  const restart = async () => {
    await service.shutdown();
    service = await SessionService.start(config);
  };
  const reap = async () => {
    expect(service.store.session("w")?.local.pid).toBeDefined();
    config.idleReapMs = 0;
    await service.reapIdle();
    await until("idle host exited", () => !service.store.session("w")?.local.pid);
  };
  return { wt, bare, branch, home, turn, restart, reap, nextWake, reminders, prompts: () => readFileSync(prompts, "utf8") };
}

describe("writer unpushed-work guard", () => {
  test.skipIf(process.platform !== "linux")("a dev server left up doesn't let a writer end its turn with a commit it never pushed", async () => {
    const { wt, turn, nextWake, reminders } = await queuedWriter();
    writeFileSync(join(wt, "file.txt"), "follow-up\n");
    git(wt, "commit", "-am", "Follow-up");
    await turn("start server");
    expect((await nextWake()).runId).toStartWith("w-monitor-");
    expect(reminders()).toHaveLength(1);
  }, 30_000);

  test.each(["lease push", "lease push then reap", "model handoff", "train rebase", "unpushed commit", "unpushed rebase"])("recheck a queued push reminder at delivery (%s)", async scenario => {
    const { wt, bare, branch, home, turn, reap, nextWake, reminders, prompts } = await queuedWriter();
    if (scenario === "train rebase" || scenario === "unpushed commit") {
      writeFileSync(join(wt, "file.txt"), "follow-up\n");
      git(wt, "commit", "-am", "Follow-up");
    } else {
      git(wt, "rebase", "origin/main");
    }
    const head = git(wt, "rev-parse", "HEAD");
    expect(head).not.toBe(git(bare, "rev-parse", branch));
    expect(inspectUnpushed({ cwd: wt, sessionPid: process.pid, marker: "m" })).toMatchObject({ kind: "unpushed", ahead: 1, headSha: head });
    await turn("unwatched");
    const wake = await nextWake();

    if (scenario.startsWith("unpushed")) {
      await turn("another wake");
      expect(reminders()).toHaveLength(1);
      await turn(wake.runId, wake.text);
      expect(prompts()).toContain("1 unpushed commit");
      expect(prompts()).toContain(head.slice(0, 10));
      expect(prompts().match(/unpushed commit/g)).toHaveLength(1);
      expect(reminders()).toHaveLength(1);
      return;
    }

    git(wt, "push", "--force-with-lease", "origin", `HEAD:${branch}`);
    expect(git(wt, "rev-parse", `refs/heads/${branch}`)).toBe(head);
    expect(git(wt, "rev-parse", `refs/remotes/origin/${branch}`)).toBe(head);
    expect(git(bare, "rev-parse", `refs/heads/${branch}`)).toBe(head);
    if (scenario === "lease push then reap") await reap();
    if (scenario === "train rebase") {
      const train = join(home, "train");
      git(home, "clone", bare, train);
      git(train, "switch", branch);
      git(train, "rebase", "origin/main");
      git(train, "push", "--force-with-lease", "origin", `HEAD:${branch}`);
      git(wt, "fetch", "origin");
      git(wt, "switch", "-C", branch, `origin/${branch}`);
      expect(git(wt, "rev-parse", "HEAD")).not.toBe(head);
      expect(git(wt, "rev-parse", "HEAD")).toBe(git(bare, "rev-parse", branch));
    }
    if (scenario === "model handoff") {
      // Restoring the preferred model appends pending text to the launch prompt under a new run ID.
      await turn("restored", withPending("Continue the review.", wake.text));
      expect(prompts()).toContain("Continue the review.");
    } else {
      await turn(wake.runId, wake.text);
      expect(prompts()).not.toContain(wake.text);
    }
    expect(prompts()).not.toContain("unpushed commit");
    expect(prompts()).not.toContain(head.slice(0, 10));
    expect(reminders()).toHaveLength(1);
  }, 30_000);

  test("a check started behind a queued reminder reports its result without a stale push instruction", async () => {
    const { wt, bare, branch, turn, nextWake, prompts } = await queuedWriter();
    git(wt, "rebase", "origin/main");
    await turn("unwatched");
    const wake = await nextWake();
    const dir = git(wt, "rev-parse", "--absolute-git-dir");
    await turn("start check");
    expect(readFileSync(join(dir, CHECK_PID_FILE), "utf8")).toMatch(/^\d+/);
    await turn(wake.runId, wake.text);
    writeFileSync(join(dir, "release-check"), "go\n");
    const result = await nextWake();
    const tree = git(wt, "rev-parse", "HEAD^{tree}");
    expect(readFileSync(join(dir, CHECKED), "utf8")).toContain(tree);
    git(wt, "push", "--force-with-lease", "origin", `HEAD:${branch}`);
    const head = git(wt, "rev-parse", "HEAD");
    expect(git(wt, "rev-parse", `origin/${branch}`)).toBe(head);
    expect(git(bare, "rev-parse", branch)).toBe(head);
    await turn(result.runId, result.text);
    expect(prompts()).toContain(`check.sh: pushable ${tree}`);
    expect(prompts()).not.toContain("unpushed commit");
    expect(prompts()).not.toContain("push your branch");
  }, 30_000);

  test("a Monitor defers the push reminder through node restart and while its wake is queued", async () => {
    const { wt, home, turn, restart, nextWake, reminders, prompts } = await queuedWriter();
    git(wt, "rebase", "origin/main");
    const fifo = join(home, "check");
    expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
    const sock = readFileSync(join(home, "sock"), "utf8");
    expect((await sendMonitorRequest(sock, { command: `cat < "${fifo}"`, description: "build" })).ok).toBe(true);
    await turn("watching");
    await restart();
    await turn("adopted");
    await Bun.write(fifo, "passed\n");
    const check = await nextWake();
    expect(check.text).toContain("passed");
    await turn("other background process ended");
    expect(reminders()).toHaveLength(0);
    await turn(check.runId, check.text);
    expect(prompts()).toContain("passed");
    const reminder = await nextWake();
    await turn(reminder.runId, reminder.text);
    expect(prompts()).toContain("1 unpushed commit");
    expect(reminders()).toHaveLength(1);
  }, 30_000);

  test("SessionService.#stopIdle keeps a writer and its background check alive until the auto-armed monitor wakes it", async () => {
    const repo = makeWriterRepo("fleetd/T10583-idle");
    // Free the branch from makeWriterRepo's worktree so SessionService can check it out in its own worktree.
    git(repo.mainRepo, "worktree", "remove", "--force", repo.wt);
    const homeDir = tempDir("fleetd-home-");

    const fakeBin = join(homeDir, "fake-claude.sh");
    const scriptTs = join(homeDir, "fake-claude.ts");
    writeFileSync(
      scriptTs,
      `
import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

if (process.argv.includes("--version")) {
  console.log("2.1.332 (Claude Code)");
  process.exit(0);
}

const cwd = process.cwd();
const branch = ${JSON.stringify(repo.branch)};
const out = (msg: unknown) => process.stdout.write(JSON.stringify(msg) + "\\n");
const run = (cmd: string[]) => Bun.spawnSync(cmd, {
  cwd,
  env: {
    ...process.env,
    GIT_AUTHOR_NAME: "devbox",
    GIT_AUTHOR_EMAIL: "devbox@example.test",
    GIT_COMMITTER_NAME: "devbox",
    GIT_COMMITTER_EMAIL: "devbox@example.test",
  },
  stdout: "pipe",
  stderr: "pipe",
});

out({ type: "system", subtype: "init", claude_code_version: "2.1.332", model: "claude-sonnet", cwd });
let turns = 0;
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "control_request") {
    out({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: {} } });
    return;
  }
  if (msg.type !== "user") return;
  if (msg.uuid) out({ type: "command_lifecycle", command_uuid: msg.uuid, state: "started" });
  turns++;
  if (turns === 1) {
    writeFileSync(join(cwd, "file.txt"), "stop-idle-fix\\n");
    run(["git", "add", "file.txt"]);
    run(["git", "commit", "-m", "Commit while check runs"]);
    run(["scripts/check.sh", "--background"]);
    out({ type: "assistant", message: { id: "m1", content: [{ type: "text", text: "Started check in background." }] } });
    out({ type: "result", subtype: "success", is_error: false, result: "Started check in background." });
  } else if (turns === 2) {
    const pushed = run(["git", "push", "origin", branch]);
    out({ type: "assistant", message: { id: "m2", content: [{ type: "text", text: "Pushed exit=" + pushed.exitCode }] } });
    out({ type: "result", subtype: "success", is_error: false, result: "Pushed exit=" + pushed.exitCode });
  }
});
`,
    );
    writeFileSync(fakeBin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} run ${JSON.stringify(scriptTs)} "$@"\n`);
    chmodSync(fakeBin, 0o755);

    const fleetdMain = join(import.meta.dir, "../../src/main.ts");
    const service = await SessionService.start({
      home: homeDir,
      claudeEnv: join(homeDir, "claude.env"),
      baseEnv: { HOME: process.env.HOME ?? homeDir, PATH: process.env.PATH ?? "/usr/bin:/bin" },
      claudeBin: fakeBin,
      fleetd: [process.execPath, fleetdMain],
      retryScheduleMs: [],
      idleReapMs: 600_000,
    });
    cleanups.push(() => service.stopAll());

    let seq = 0;
    const call = (op: string, args: Record<string, unknown>) => service.handle({ id: `c${++seq}`, call: { op, ...args } as never });
    await call("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: repo.mainRepo });
    const launched = await call("launch", {
      sessionId: "w1",
      projectId: "p1",
      runtimeMode: "full-access",
      workspace: { type: "worktree", baseRef: "main", branch: repo.branch },
      prompt: "Fix PR",
      runId: "r1",
      role: "worker",
    });
    const wtPath = (launched.result as { ok: { summary: { worktreePath: string } } }).ok.summary.worktreePath;
    const wtGitDir = git(wtPath, "rev-parse", "--path-format=absolute", "--git-dir");
    // Ensure remote branch exists at old commit so HEAD is ahead after turn 1 commits.
    await until("turn 1 completed", () => service.store.session("w1")?.summary.latestRun?.status === "completed", 15_000);

    // Hub calls stopIdle right after turn 1 completes: SessionService must NOT stop the session or kill check.sh.
    const stopRes = await call("stop", { sessionId: "w1", idle: true });
    expect(stopRes.result).toMatchObject({ ok: { kind: "done" } });
    expect(service.store.session("w1")?.summary.watchingUntil).toBeDefined();
    const checkPid = Number.parseInt(readFileSync(join(wtGitDir, CHECK_PID_FILE), "utf8").trim(), 10);
    expect(() => process.kill(checkPid, 0)).not.toThrow();

    // Release check.sh: the auto-armed monitor wakes the writer and it pushes.
    writeFileSync(join(wtGitDir, "release-check"), "go\n");
    await until(
      "turn 2 pushed and completed",
      () => {
        const runs = service.store.runs("w1");
        return runs.length >= 2 && runs.at(-1)?.status === "completed";
      },
      15_000,
    );
    expect(git(wtPath, "rev-parse", "HEAD")).toBe(git(wtPath, "rev-parse", `origin/${repo.branch}`));
  }, 25_000);

  test.each([
    "one commit", "two commits", "same file", "nearby edits", "pruned branch", "pruned squash",
    "partial revert", "pruned partial revert",
  ])("only new work needs a push after a train merge (%s)", (scenario) => {
    const branch = "fleetd/T10581-fix";
    const [writer, main, pushed] = [`refs/heads/${branch}`, "refs/remotes/origin/main", `refs/remotes/origin/${branch}`];
    const partialRevert = scenario.endsWith("partial revert");
    const count = scenario === "two commits" || scenario === "pruned squash" || partialRevert ? 2 : 1;
    // file.txt is a first line, the writer's to change, and a tail, which another PR changed in two of these.
    const sameFile = scenario === "same file" || scenario === "nearby edits";
    const tail = sameFile ? "2\n3\n4\n5\n6\nend\n" : "";
    const moved = scenario === "nearby edits" ? "2\nanother PR\n4\n5\n6\nend\n" : sameFile ? "2\n3\n4\n5\n6\nanother PR\n" : "";
    const second = (rest: string): Commit[2] => partialRevert ? { "second.txt": "pr-round-2\n" } : { "file.txt": `pr-round-2\n${rest}` };
    const rounds = (rest: string) => [{ "file.txt": `pr-round-1\n${rest}` }, second(rest)].slice(0, count);
    const onto = (ref: string, base: string, rest: string) => rounds(rest).map((files, i): Commit => [ref, i === 0 ? base : undefined, files]);
    // The writer still has its original commits. Its tracking refs see the train's rebase of them, unless the merged
    // branch was pruned, and their squash on main.
    const wt = repoOf(branch, [
      ["refs/heads/main", undefined, { "file.txt": `initial\n${tail}` }],
      ...onto(writer, "refs/heads/main", tail),
      [main, "refs/heads/main", sameFile ? { "file.txt": `initial\n${moved}` } : { "other.txt": "another PR\n" }],
      ...(scenario.startsWith("pruned") ? [] : onto(pushed, main, moved)),
      [main, undefined, Object.assign({}, ...rounds(moved))],
    ]);
    const input = { cwd: wt, sessionStartHead: git(wt, "rev-parse", "main"), sessionPid: process.pid, marker: "m" };
    expect(git(wt, "rev-list", "--count", "HEAD", "--not", "--remotes=origin")).toBe(String(count));
    expect(inspectUnpushed(input)).toBeUndefined();

    if (partialRevert) {
      git(wt, "revert", "--no-edit", "HEAD");
      expect(git(wt, "diff", "--name-status", "origin/main", "HEAD", "--", "second.txt")).toBe("D\tsecond.txt");
    } else {
      // Reverting the landed edit is also new work, even though it restores the common base.
      writeFileSync(join(wt, "file.txt"), scenario === "pruned squash" ? "initial\n" : "follow-up\n");
      git(wt, "commit", "-am", "Work after merge");
    }
    expect(inspectUnpushed(input)).toMatchObject({ kind: "unpushed", ahead: 1 });
  });

  test("a never-pushed edit to the whitespace in a pushed commit still needs a push", () => {
    const { wt } = makeWriterRepo();
    writeFileSync(join(wt, "file.txt"), "  pr-round-1\n");
    git(wt, "commit", "-a", "--amend", "--no-edit");
    expect(inspectUnpushed({ cwd: wt, sessionPid: process.pid, marker: "m" })).toMatchObject({ kind: "unpushed", ahead: 1 });
  });

  test("takeover writer pushing HEAD to a differently-named PR branch is not treated as unpushed", () => {
    const repo = makeWriterRepo("fleetd/T100-original");
    const takeoverWt = join(repo.root, "takeover-wt");
    const baseSha = git(repo.mainRepo, "rev-parse", "origin/main");
    git(repo.mainRepo, "worktree", "add", "--no-track", "-b", "fleetd/T200-takeover", takeoverWt, `origin/${repo.branch}`);

    // Before push: local commit on fleetd/T200-takeover is unpushed.
    writeFileSync(join(takeoverWt, "file.txt"), "takeover-fix\n");
    git(takeoverWt, "add", "file.txt");
    git(takeoverWt, "commit", "-m", "Takeover review fix");
    expect(
      inspectUnpushed({ cwd: takeoverWt, sessionStartHead: baseSha, sessionPid: process.pid, marker: "m" })?.kind,
    ).toBe("unpushed");

    // Push to the original PR branch (`HEAD:fleetd/T100-original`), not `fleetd/T200-takeover`.
    git(takeoverWt, "push", "origin", `HEAD:${repo.branch}`);
    expect(
      inspectUnpushed({ cwd: takeoverWt, sessionStartHead: baseSha, sessionPid: process.pid, marker: "m" }),
    ).toBeUndefined();
  });

  test("multi-round SessionService wake run IDs never collide across session-host restarts so stopIdle cannot kill round 2 mid-push", async () => {
    const repo = makeWriterRepo("fleetd/T10585-rounds");
    git(repo.mainRepo, "worktree", "remove", "--force", repo.wt);
    const homeDir = tempDir("fleetd-rounds-home-");

    const fakeBin = join(homeDir, "fake-claude.sh");
    const scriptTs = join(homeDir, "fake-claude.ts");
    // Fake Claude that across two separate session-host processes:
    // - On each primary prompt (r1 / r2): commits locally (marks checked) and ends turn without pushing.
    // - On each unpushed wake prompt: waits 150ms (giving hub stopIdle time to race), then pushes and finishes.
    writeFileSync(
      scriptTs,
      `
import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

if (process.argv.includes("--version")) {
  console.log("2.1.332 (Claude Code)");
  process.exit(0);
}

const cwd = process.cwd();
const branch = ${JSON.stringify(repo.branch)};
const out = (msg: unknown) => process.stdout.write(JSON.stringify(msg) + "\\n");
const run = (cmd: string[]) => Bun.spawnSync(cmd, {
  cwd,
  env: {
    ...process.env,
    GIT_AUTHOR_NAME: "devbox",
    GIT_AUTHOR_EMAIL: "devbox@example.test",
    GIT_COMMITTER_NAME: "devbox",
    GIT_COMMITTER_EMAIL: "devbox@example.test",
  },
  stdout: "pipe",
  stderr: "pipe",
});

out({ type: "system", subtype: "init", claude_code_version: "2.1.332", model: "claude-sonnet", cwd });
let n = 0;
const rl = createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "control_request") {
    out({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: {} } });
    return;
  }
  if (msg.type !== "user") return;
  if (msg.uuid) out({ type: "command_lifecycle", command_uuid: msg.uuid, state: "started" });
  n++;
  const text = typeof msg.message?.content === "string" ? msg.message.content : "";
  if (text.includes("Push your branch before ending your turn")) {
    await Bun.sleep(150);
    const pushed = run(["git", "push", "origin", branch]);
    const reply = "Pushed exit=" + pushed.exitCode;
    out({ type: "assistant", message: { id: "m" + n, content: [{ type: "text", text: reply }] } });
    out({ type: "result", subtype: "success", is_error: false, result: reply });
  } else {
    writeFileSync(join(cwd, "file.txt"), "round-" + text + "\\n");
    run(["git", "add", "file.txt"]);
    run(["git", "commit", "-m", "Commit " + text]);
    const gitDir = run(["git", "rev-parse", "--path-format=absolute", "--git-dir"]).stdout.toString("utf8").trim();
    const tree = run(["git", "rev-parse", "HEAD^{tree}"]).stdout.toString("utf8").trim();
    writeFileSync(join(gitDir, ${JSON.stringify(CHECKED)}), tree + "\\n");
    out({ type: "assistant", message: { id: "m" + n, content: [{ type: "text", text: "Committed " + text }] } });
    out({ type: "result", subtype: "success", is_error: false, result: "Committed " + text });
  }
});
`,
    );
    writeFileSync(fakeBin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} run ${JSON.stringify(scriptTs)} "$@"\n`);
    chmodSync(fakeBin, 0o755);

    const fleetdMain = join(import.meta.dir, "../../src/main.ts");
    const service = await SessionService.start({
      home: homeDir,
      claudeEnv: join(homeDir, "claude.env"),
      baseEnv: { HOME: process.env.HOME ?? homeDir, PATH: process.env.PATH ?? "/usr/bin:/bin" },
      claudeBin: fakeBin,
      fleetd: [process.execPath, fleetdMain],
      retryScheduleMs: [],
      idleReapMs: 600_000,
    });
    cleanups.push(() => service.stopAll());

    let seq = 0;
    const call = (op: string, args: Record<string, unknown>) => service.handle({ id: `c${++seq}`, call: { op, ...args } as never });
    await call("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: repo.mainRepo });

    // Round 1: launches session-host #1, commits without pushing, wakes, pushes, then closes idle session-host #1.
    const launched = await call("launch", {
      sessionId: "w2",
      projectId: "p1",
      runtimeMode: "full-access",
      workspace: { type: "worktree", baseRef: "main", branch: repo.branch },
      prompt: "round-1",
      runId: "r1",
      role: "worker",
    });
    const wtPath = (launched.result as { ok: { summary: { worktreePath: string } } }).ok.summary.worktreePath;
    await until(
      "round 1 wake pushed and completed",
      () => {
        const runs = service.store.runs("w2");
        return runs.length >= 2 && runs.every((r) => r.status === "completed");
      },
      15_000,
    );
    expect(git(wtPath, "rev-parse", "HEAD")).toBe(git(wtPath, "rev-parse", `origin/${repo.branch}`));

    // Close idle session-host #1 so round 2 spawns a fresh session-host #2.
    await call("stop", { sessionId: "w2", idle: true });
    expect(service.store.session("w2")?.local.pid).toBeUndefined();

    // Round 2: review fix round on session-host #2.
    await call("send", { sessionId: "w2", runId: "r2", text: "round-2" });
    await until(
      "round 2 primary run completed and wake started",
      () => service.store.runs("w2").some((r) => r.id === "r2" && r.status === "completed"),
      15_000,
    );
    // Simulate hub calling stopIdle immediately after r2 completes while the round 2 wake turn is pushing.
    await call("stop", { sessionId: "w2", idle: true });

    await until(
      "round 2 wake pushed and completed",
      () => {
        const runs = service.store.runs("w2");
        return runs.length >= 4 && runs.every((r) => r.status === "completed");
      },
      15_000,
    );
    const runs = service.store.runs("w2");
    expect(runs.length).toBe(4);
    expect(new Set(runs.map((r) => r.id)).size).toBe(4);
    expect(git(wtPath, "rev-parse", "HEAD")).toBe(git(wtPath, "rev-parse", `origin/${repo.branch}`));
  }, 30_000);
});
