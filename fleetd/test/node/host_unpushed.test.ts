// A writer never leaves committed work unpushed or a background pre-push check unwatched at turn end,
// across every harness (Claude stream-json and Antigravity ACP and Codex app-server).
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunnerEvent } from "../../src/node/runner/host/events.ts";
import { StreamMapper } from "../../src/node/runner/host/mapper.ts";
import { ACP_ENV, startSession } from "../../src/node/runner/host/session.ts";
import { CHECK_PID_FILE, cmdlineMatchesCheck, inspectUnpushed, WRITER_ENV } from "../../src/node/runner/host/unpushed.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import { gate } from "../../src/node/worktree/hooks.ts";
import { CHECKED } from "../../src/node/worktree/hook_scripts.ts";
import { until } from "./session-kit.ts";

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

function git(cwd: string, ...args: string[]): string {
  const out = Bun.spawnSync(["git", "-C", cwd, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "devbox",
      GIT_AUTHOR_EMAIL: "devbox@example.test",
      GIT_COMMITTER_NAME: "devbox",
      GIT_COMMITTER_EMAIL: "devbox@example.test",
      GIT_TERMINAL_PROMPT: "0",
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (out.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${out.stderr.toString("utf8")}`);
  }
  return out.stdout.toString("utf8").trim();
}

/** Creates a bare origin and a writer worktree on `branch` already pushed once (simulating an open PR). */
function makeWriterRepo(branch = "fleetd/T10581-fix") {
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
  writeFileSync(join(mainRepo, "file.txt"), "initial\n");
  git(mainRepo, "add", "-A");
  git(mainRepo, "commit", "-m", "initial");
  git(mainRepo, "push", "-u", "origin", "main");

  git(mainRepo, "worktree", "add", "--no-track", "-b", branch, wt, "origin/main");
  writeFileSync(join(wt, "file.txt"), "pr-round-1\n");
  git(wt, "add", "file.txt");
  git(wt, "commit", "-m", "PR commit 1");
  git(wt, "push", "-u", "origin", branch);

  const gitDir = git(wt, "rev-parse", "--path-format=absolute", "--git-dir");
  return { root, bare, mainRepo, wt, gitDir, branch };
}

function withEnv(patch: Record<string, string | undefined>): () => void {
  const prev = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(patch)) {
    prev.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return () => {
    for (const [k, v] of prev) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

describe("writer unpushed-work guard", () => {
  test("ACP writer ending a turn with a local commit ahead of its PR head while check.sh runs is woken when the check ends and pushes", async () => {
    const repo = makeWriterRepo();
    const specDir = tempDir("fleetd-acp-spec-");
    const specFile = join(specDir, "acp.json");
    const stateFile = join(specDir, "state.json");
    const agentScript = join(specDir, "fake_acp_writer.ts");

    writeFileSync(
      specFile,
      JSON.stringify({
        agent: "antigravity",
        cwd: repo.wt,
        addDirs: [],
        mcpServers: [],
        model: "gemini-2.5-pro",
        effort: "low",
        approval: false,
        deny: [],
        allow: [],
        ask: [],
        stateFile,
      }),
    );

    // Fake ACP writer:
    // - Turn 1: commits a review fix locally, starts scripts/check.sh --background, arms NO Monitor, ends turn.
    // - Turn 2 (woken by fleetd once check.sh finishes): pushes the commit and ends turn.
    writeFileSync(
      agentScript,
      `
import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const cwd = ${JSON.stringify(repo.wt)};
const branch = ${JSON.stringify(repo.branch)};
const rl = createInterface({ input: process.stdin });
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

let turns = 0;
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    out({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    out({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-writer-1", configOptions: [] } });
  } else if (msg.method === "session/prompt") {
    turns++;
    const text = msg.params?.prompt?.[0]?.text ?? "";
    if (turns === 1) {
      writeFileSync(join(cwd, "file.txt"), "review-fix-commit\\n");
      run(["git", "add", "file.txt"]);
      run(["git", "commit", "-m", "Address review finding"]);
      run(["scripts/check.sh", "--background"]);
      out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-writer-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Committed fix, check.sh running in background, waiting on PR." } } } });
      out({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    } else if (turns === 2) {
      const pushed = run(["git", "push", "origin", branch]);
      out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-writer-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Pushed exit=" + pushed.exitCode + " after: " + text } } } });
      out({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
  }
});
`,
    );

    const gateEnv: Record<string, string> = {};
    await gate(repo.wt, gateEnv);
    const restoreEnv = withEnv({ ...gateEnv, [ACP_ENV]: specFile });
    cleanups.push(restoreEnv);

    const events: RunnerEvent[] = [];
    let endedRuns = 0;
    const session = await startSession(process.execPath, ["run", agentScript], "sess-writer-acp", "marker-writer-acp", (ev) => {
      events.push(ev);
      if (typeof ev === "object" && "RunEnded" in ev) endedRuns++;
    });
    cleanups.push(() => session.close());

    session.command({ Send: { run_id: "r1", text: "Fix your PR review findings", mode: "plain" } });
    await until("turn 1 completed", () => endedRuns >= 1);

    // Before the check finishes, fleetd must have auto-armed a host monitor Item right before RunEnded
    // and NOT woken turn 2 yet.
    const autoMonitorIdx = events.findIndex(
      (e) =>
        typeof e === "object" &&
        "Item" in e &&
        e.Item.kind.type === "tool" &&
        e.Item.kind.toolName === "mcp__fleetd__monitor" &&
        e.Item.title === "pre-push check",
    );
    const firstEndIdx = events.findIndex((e) => typeof e === "object" && "RunEnded" in e);
    expect(autoMonitorIdx).toBeGreaterThanOrEqual(0);
    expect(autoMonitorIdx).toBeLessThan(firstEndIdx);
    expect(endedRuns).toBe(1);

    // Now let the background check.sh finish: it writes HEAD^{tree} to fleetd-checked and exits.
    writeFileSync(join(repo.gitDir, "release-check"), "go\n");

    await until("turn 2 woke and completed", () => endedRuns >= 2, 15_000);
    // Remote branch now matches local HEAD (the writer pushed!).
    const localHead = git(repo.wt, "rev-parse", "HEAD");
    const remoteHead = git(repo.wt, "rev-parse", `origin/${repo.branch}`);
    expect(localHead).toBe(remoteHead);

    const turn2Text = events.find(
      (e) => typeof e === "object" && "AssistantText" in e && e.AssistantText.text.includes("Pushed exit=0"),
    );
    expect(turn2Text).toBeDefined();
    expect((turn2Text as { AssistantText: { text: string } }).AssistantText.text).toContain("check.sh: pushable");
    expect((turn2Text as { AssistantText: { text: string } }).AssistantText.text).toContain("push your branch now");

    // No spurious 3rd turn once pushed.
    await Bun.sleep(150);
    expect(endedRuns).toBe(2);
  }, 20_000);

  test("Claude writer ending a turn with unpushed commits and no running check is immediately resumed to push first", async () => {
    const repo = makeWriterRepo("fleetd/T10582-claude");
    const scriptDir = tempDir("fleetd-claude-fake-");
    const fakeClaude = join(scriptDir, "fake-claude.ts");

    // Fake Claude stream-json agent:
    // - Turn 1: commits locally (and marks tree checked), ends turn without pushing.
    // - Turn 2 (resumed by fleetd): pushes and ends turn.
    writeFileSync(
      fakeClaude,
      `
import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const cwd = ${JSON.stringify(repo.wt)};
const gitDir = ${JSON.stringify(repo.gitDir)};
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

out({ type: "system", subtype: "init", claude_code_version: "2.1.314", model: "claude-sonnet", cwd });

let turns = 0;
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== "user") return;
  if (msg.uuid) out({ type: "command_lifecycle", command_uuid: msg.uuid, state: "started" });
  turns++;
  const text = typeof msg.message?.content === "string" ? msg.message.content : "";
  if (turns === 1) {
    writeFileSync(join(cwd, "file.txt"), "claude-fix\\n");
    run(["git", "add", "file.txt"]);
    run(["git", "commit", "-m", "Fix bug"]);
    const tree = run(["git", "rev-parse", "HEAD^{tree}"]).stdout.toString("utf8").trim();
    writeFileSync(join(gitDir, ${JSON.stringify(CHECKED)}), tree + "\\n");
    out({ type: "assistant", message: { id: "m1", content: [{ type: "text", text: "Committed locally." }] } });
    out({ type: "result", subtype: "success", is_error: false, result: "Committed locally." });
  } else if (turns === 2) {
    const pushed = run(["git", "push", "origin", branch]);
    const reply = "Pushed exit=" + pushed.exitCode + " after: " + text;
    out({ type: "assistant", message: { id: "m2", content: [{ type: "text", text: reply }] } });
    out({ type: "result", subtype: "success", is_error: false, result: reply });
  }
});
`,
    );

    const prevCwd = process.cwd();
    process.chdir(repo.wt);
    cleanups.push(() => process.chdir(prevCwd));

    const gateEnv: Record<string, string> = {};
    await gate(repo.wt, gateEnv);
    const restoreEnv = withEnv({ ...gateEnv, [ACP_ENV]: undefined });
    cleanups.push(restoreEnv);

    const events: RunnerEvent[] = [];
    let endedRuns = 0;
    const session = await startSession(
      process.execPath,
      ["run", fakeClaude],
      "sess-writer-claude",
      "marker-writer-claude",
      (ev) => {
        events.push(ev);
        if (typeof ev === "object" && "RunEnded" in ev) endedRuns++;
      },
      new StreamMapper("sess-writer-claude", () => undefined),
    );
    cleanups.push(() => session.close());

    session.command({ Send: { run_id: "r1", text: "Fix the bug", mode: "plain" } });
    await until("turn 2 pushed and completed", () => endedRuns >= 2, 15_000);

    // Before RunEnded(r1), synthetic monitor item was emitted and then WatchEnded after RunEnded(r1),
    // keeping SessionService.#stopIdle from killing Claude before RunStarted(r2).
    const monIdx = events.findIndex(
      (e) => typeof e === "object" && "Item" in e && e.Item.kind.type === "tool" && e.Item.kind.toolName === "mcp__fleetd__monitor",
    );
    const firstEndIdx = events.findIndex((e) => typeof e === "object" && "RunEnded" in e);
    const watchEndIdx = events.findIndex((e) => typeof e === "object" && "WatchEnded" in e);
    expect(monIdx).toBeGreaterThanOrEqual(0);
    expect(monIdx).toBeLessThan(firstEndIdx);
    expect(watchEndIdx).toBeGreaterThan(firstEndIdx);

    const localHead = git(repo.wt, "rev-parse", "HEAD");
    const remoteHead = git(repo.wt, "rev-parse", `origin/${repo.branch}`);
    expect(localHead).toBe(remoteHead);

    const turn2 = events.find(
      (e) => typeof e === "object" && "AssistantText" in e && e.AssistantText.text.includes("Pushed exit=0"),
    );
    expect(turn2).toBeDefined();
    expect((turn2 as { AssistantText: { text: string } }).AssistantText.text).toContain("Push your branch before ending your turn.");

    await Bun.sleep(150);
    expect(endedRuns).toBe(2);
  }, 20_000);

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

  test("does not trigger when already pushed, when ask_lead was called, when non-writer, and caps repeated unpushed turns", async () => {
    const repo = makeWriterRepo("fleetd/T10584-caps");

    // 1. Already in sync with origin/<branch>: inspectUnpushed returns undefined.
    expect(inspectUnpushed({ cwd: repo.wt, sessionPid: process.pid, marker: "m" })).toBeUndefined();

    // 2. Non-writer session (no WRITER_ENV / push gate) with local commits: does not resume.
    writeFileSync(join(repo.wt, "file.txt"), "unpushed-change\n");
    git(repo.wt, "add", "file.txt");
    git(repo.wt, "commit", "-m", "Unpushed commit");
    expect(inspectUnpushed({ cwd: repo.wt, sessionPid: process.pid, marker: "m" })?.kind).toBe("unpushed");

    const scriptDir = tempDir("fleetd-cap-");
    const fakeAgent = join(scriptDir, "never-pushes.ts");
    writeFileSync(
      fakeAgent,
      `
import { createInterface } from "node:readline";
const out = (msg: unknown) => process.stdout.write(JSON.stringify(msg) + "\\n");
out({ type: "system", subtype: "init", claude_code_version: "2.1.314", model: "claude-sonnet", cwd: process.cwd() });
const rl = createInterface({ input: process.stdin });
let n = 0;
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== "user") return;
  n++;
  out({ type: "assistant", message: { id: "m" + n, content: [{ type: "text", text: "still blocked " + n }] } });
  out({ type: "result", subtype: "success", is_error: false, result: "still blocked " + n });
});
`,
    );

    const prevCwd = process.cwd();
    process.chdir(repo.wt);
    cleanups.push(() => process.chdir(prevCwd));

    // 2a. Non-writer: 1 turn only.
    {
      const restore = withEnv({ [WRITER_ENV]: undefined, [ACP_ENV]: undefined, FLEETD_THREAD_ID: undefined });
      let ended = 0;
      const s = await startSession(
        process.execPath,
        ["run", fakeAgent],
        "sess-non-writer",
        "marker-non-writer",
        (ev) => {
          if (typeof ev === "object" && "RunEnded" in ev) ended++;
        },
        new StreamMapper("sess-non-writer", () => undefined),
      );
      try {
        s.command({ Send: { run_id: "r1", text: "hi", mode: "plain" } });
        await until("non-writer turn 1", () => ended === 1);
        await Bun.sleep(150);
        expect(ended).toBe(1);
      } finally {
        s.close();
        restore();
      }
    }

    // 2b. Writer that never pushes: resumes at most MAX_UNPUSHED_RESUMES (2) times, so 3 total turns, never infinite.
    {
      const restore = withEnv({ [WRITER_ENV]: "1", [ACP_ENV]: undefined });
      let ended = 0;
      const s = await startSession(
        process.execPath,
        ["run", fakeAgent],
        "sess-capped-writer",
        "marker-capped-writer",
        (ev) => {
          if (typeof ev === "object" && "RunEnded" in ev) ended++;
        },
        new StreamMapper("sess-capped-writer", () => undefined),
      );
      try {
        s.command({ Send: { run_id: "r1", text: "fix it", mode: "plain" } });
        await until("capped at 3 turns", () => ended === 3, 15_000);
        await Bun.sleep(200);
        expect(ended).toBe(3);
      } finally {
        s.close();
        restore();
      }
    }

    // 2c. Writer that called ask_lead in its turn (and has no running check) is NOT resumed immediately.
    {
      const askScript = join(scriptDir, "ask-lead.ts");
      writeFileSync(
        askScript,
        `
import { createInterface } from "node:readline";
const out = (msg: unknown) => process.stdout.write(JSON.stringify(msg) + "\\n");
out({ type: "system", subtype: "init", claude_code_version: "2.1.314", model: "claude-sonnet", cwd: process.cwd() });
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== "user") return;
  out({ type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "tu-ask", name: "mcp__fleetd__ask_lead", input: { question: "Should I push?" } }] } });
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu-ask", content: "Sent to lead." }] } });
  out({ type: "assistant", message: { id: "m2", content: [{ type: "text", text: "Asked lead." }] } });
  out({ type: "result", subtype: "success", is_error: false, result: "Asked lead." });
});
`,
      );
      const restore = withEnv({ [WRITER_ENV]: "1", [ACP_ENV]: undefined });
      let ended = 0;
      const s = await startSession(
        process.execPath,
        ["run", askScript],
        "sess-ask-lead",
        "marker-ask-lead",
        (ev) => {
          if (typeof ev === "object" && "RunEnded" in ev) ended++;
        },
        new StreamMapper("sess-ask-lead", () => undefined),
      );
      try {
        s.command({ Send: { run_id: "r1", text: "fix it", mode: "plain" } });
        await until("ask_lead turn 1", () => ended === 1);
        await Bun.sleep(150);
        expect(ended).toBe(1);
      } finally {
        s.close();
        restore();
      }
    }

    // 2d. Writer that already armed Claude's Monitor tool is NOT resumed or double-monitored.
    {
      const monScript = join(scriptDir, "armed-monitor.ts");
      writeFileSync(
        monScript,
        `
import { createInterface } from "node:readline";
const out = (msg: unknown) => process.stdout.write(JSON.stringify(msg) + "\\n");
out({ type: "system", subtype: "init", claude_code_version: "2.1.332", model: "claude-sonnet", cwd: process.cwd() });
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== "user") return;
  if (msg.uuid) out({ type: "command_lifecycle", command_uuid: msg.uuid, state: "started" });
  out({ type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "tu-mon", name: "Monitor", input: { command: "scripts/check.sh --wait", description: "wait check", timeout_ms: 60000 } }] } });
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu-mon", content: "Monitor started." }] } });
  out({ type: "assistant", message: { id: "m2", content: [{ type: "text", text: "Waiting on Monitor." }] } });
  out({ type: "result", subtype: "success", is_error: false, result: "Waiting on Monitor." });
});
`,
      );
      const restore = withEnv({ [WRITER_ENV]: "1", [ACP_ENV]: undefined });
      let ended = 0;
      const monEvents: RunnerEvent[] = [];
      const s = await startSession(
        process.execPath,
        ["run", monScript],
        "sess-armed-mon",
        "marker-armed-mon",
        (ev) => {
          monEvents.push(ev);
          if (typeof ev === "object" && "RunEnded" in ev) ended++;
        },
        new StreamMapper("sess-armed-mon", () => undefined),
      );
      try {
        s.command({ Send: { run_id: "r1", text: "fix it", mode: "plain" } });
        await until("armed monitor turn 1", () => ended === 1);
        await Bun.sleep(150);
        expect(ended).toBe(1);
        expect(
          monEvents.some(
            (e) => typeof e === "object" && "Item" in e && e.Item.kind.type === "tool" && e.Item.kind.toolName === "mcp__fleetd__monitor",
          ),
        ).toBe(false);
      } finally {
        s.close();
        restore();
      }
    }

    // 3. cmdlineMatchesCheck ignores --wait while matching check commands.
    expect(cmdlineMatchesCheck(["bash", "/work/scripts/check.sh"], "scripts/check.sh", "scripts/check.sh --wait")).toBe(true);
    expect(cmdlineMatchesCheck(["bash", "/work/scripts/check.sh", "--wait"], "scripts/check.sh", "scripts/check.sh --wait")).toBe(false);
    expect(cmdlineMatchesCheck(["bun", "run", "check"], "bun run check")).toBe(true);
    expect(cmdlineMatchesCheck(["sleep", "300"], "scripts/check.sh")).toBe(false);
  }, 25_000);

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
