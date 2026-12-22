// End-of-turn guard for writers in session-host: if a writer ends its turn with a running background pre-push check or
// local commits ahead of its pushed remote branch and no armed wake (Monitor / background Bash), fleetd either arms a
// host monitor on the running check so its finish wakes the writer, or resumes the writer immediately to push first.
// Runs in session-host so it covers every harness (Claude, Antigravity, Codex) on both local machines and hosted boxes.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { ThreadItem } from "../../../shared/sessions.ts";
import { branchTask } from "../../../shared/text.ts";
import { CHECKED, DECLARED, GATE_DIR, quoted } from "../../worktree/hook_scripts.ts";
import { statOf } from "../procs.ts";
import { SESSION_MARKER, sweep } from "./reaper.ts";

/** Environment marker set by SessionService for every writer worktree session (including custom branch prefixes). */
export const WRITER_ENV = "FLEETD_WRITER";
/** At most this many immediate "push first" resumes on the exact same HEAD without progress. */
export const MAX_UNPUSHED_RESUMES = 2;
/** Overall cap on automatic unpushed/check wakes per session-host lifetime, so a broken push never loops forever. */
export const MAX_UNPUSHED_SESSION = 6;
/** Per-git-command timeout: every check here is local and offline, normally a few milliseconds. */
const GIT_TIMEOUT_MS = 5_000;
/** Conventional pid file written by scripts/check.sh --background in the worktree's git dir. */
export const CHECK_PID_FILE = "fleetd-check.pid";

export type PrePushConfig = {
  check?: string;
  background?: string;
  wait?: string;
};

export type RunningCheck =
  | { kind: "wait_cmd"; pid: number; command: string }
  | { kind: "pids"; pids: number[] };

export type UnpushedResult =
  | {
      kind: "running_check";
      topLevel: string;
      gitDir: string;
      branch: string;
      headSha: string;
      headTree?: string;
      compareTarget?: string;
      ahead: number;
      prePush?: PrePushConfig;
      runningCheck: RunningCheck;
    }
  | {
      kind: "unpushed";
      topLevel: string;
      gitDir: string;
      branch: string;
      headSha: string;
      headTree?: string;
      treeChecked: boolean;
      compareTarget: string;
      ahead: number;
      prePush?: PrePushConfig;
    };

function gitSync(cwd: string, args: string[], input?: string): string | undefined {
  try {
    const out = Bun.spawnSync(["git", "-C", cwd, ...args], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GIT_ALLOW_PROTOCOL: "" },
      stdin: input ? Buffer.from(input) : "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: GIT_TIMEOUT_MS,
    });
    if (out.exitCode !== 0) return undefined;
    return out.stdout.toString("utf8").trim();
  } catch {
    return undefined;
  }
}

/** Whether `env` carries fleetd's pre-push gate (set on every writer worktree locally and in hosted boxes). */
export function hasPushGate(env: Record<string, string | undefined>): boolean {
  if (env[WRITER_ENV] === "1") return true;
  const suffix = `/${GATE_DIR}/config`;
  for (const [key, value] of Object.entries(env)) {
    if (key.startsWith("GIT_CONFIG_VALUE_") && typeof value === "string" && value.endsWith(suffix)) return true;
  }
  return false;
}

/** Whether this session-host runs a writer worktree. Non-writer sessions (leads, readers, reviewers, plain chats) return
 * false immediately without spawning git. */
export function isWriterSession(cwd: string, env: Record<string, string | undefined>): boolean {
  if (env[WRITER_ENV] === "1") return true;
  const suffix = `/${GATE_DIR}/config`;
  const gateValues: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (key.startsWith("GIT_CONFIG_VALUE_") && typeof value === "string" && value.endsWith(suffix)) {
      gateValues.push(value);
    }
  }
  if (gateValues.length === 0 && !env.FLEETD_THREAD_ID) return false;
  const rawGitDir = gitSync(cwd, ["rev-parse", "--path-format=absolute", "--git-dir"]);
  if (!rawGitDir) return false;
  let realGitDir = rawGitDir;
  try {
    realGitDir = realpathSync(rawGitDir);
  } catch {}
  const expected = join(realGitDir, GATE_DIR, "config");
  if (gateValues.some((v) => v === expected || v === join(rawGitDir, GATE_DIR, "config"))) return true;
  if (!env.FLEETD_THREAD_ID || !existsSync(expected)) return false;
  const branch = gitSync(cwd, ["symbolic-ref", "--short", "HEAD"]);
  return branch !== undefined && branchTask(branch) !== undefined;
}

/** Current HEAD commit SHA at `cwd`, or undefined. */
export function gitHead(cwd: string): string | undefined {
  return gitSync(cwd, ["rev-parse", "--verify", "-q", "HEAD"]) || undefined;
}

/** Reads `.fleetd/pre-push.json` at the repo root, if present and valid JSON. */
export function readPrePush(topLevel: string): PrePushConfig | undefined {
  const path = join(topLevel, DECLARED);
  if (!existsSync(path)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object") return undefined;
    const str = (k: string) => (typeof raw[k] === "string" && raw[k].trim() ? raw[k].trim() : undefined);
    const check = str("check");
    const background = str("background");
    const wait = str("wait");
    if (!check && !background && !wait) return undefined;
    return { ...(check ? { check } : {}), ...(background ? { background } : {}), ...(wait ? { wait } : {}) };
  } catch {
    return undefined;
  }
}

/** Whether `headTree` is recorded in `<gitDir>/fleetd-checked` (exact line match, matching the pre-push gate). */
export function isTreeChecked(gitDir: string, headTree: string | undefined): boolean {
  if (!headTree) return false;
  try {
    const text = readFileSync(join(gitDir, CHECKED), "utf8");
    return text.split("\n").some((line) => line.replace(/\r$/, "") === headTree);
  } catch {
    return false;
  }
}

function procCmdline(pid: number): string[] {
  try {
    const raw = readFileSync(`/proc/${pid}/cmdline`, "utf8");
    return raw.split("\0").filter(Boolean);
  } catch {
    return [];
  }
}

function procHasMarker(pid: number, marker: string): boolean {
  try {
    const raw = readFileSync(`/proc/${pid}/environ`, "latin1");
    return raw.split("\0").includes(`${SESSION_MARKER}=${marker}`);
  } catch {
    return false;
  }
}

/** Whether a process's argv looks like it is running `checkCmd` (and not its `--wait` counterpart). */
export function cmdlineMatchesCheck(args: string[], checkCmd: string, waitCmd?: string): boolean {
  if (args.length === 0) return false;
  const joined = args.join(" ");
  if (waitCmd) {
    const waitTokens = waitCmd.trim().split(/\s+/).filter(Boolean);
    if (waitTokens.length > 0 && waitTokens.every((t) => joined.includes(t))) return false;
  }
  const tokens = checkCmd.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;
  if (tokens.length === 1) {
    const needle = tokens[0]!;
    return args.some((a) => a === needle || a.endsWith(`/${needle}`) || a.includes(needle));
  }
  if (joined.includes(tokens.join(" "))) return true;
  let pos = 0;
  for (const arg of args) {
    if (arg === tokens[pos] || arg.endsWith(`/${tokens[pos]}`)) {
      pos++;
      if (pos === tokens.length) return true;
    }
  }
  return false;
}

function isLiveCheckPid(pid: number, marker: string, prePush: PrePushConfig | undefined): boolean {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return false;
  if (process.platform === "linux") {
    const st = statOf(pid);
    if (!st || st.zombie) return false;
    if (procHasMarker(pid, marker)) return true;
    const args = procCmdline(pid);
    if (prePush?.check && cmdlineMatchesCheck(args, prePush.check, prePush.wait)) return true;
    const joined = args.join(" ");
    return joined.includes("check.sh") || joined.includes("fleetd-heavy") || joined.includes("fleetd-check-slot");
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function recordedCheck(
  gitDir: string,
  prePush: PrePushConfig | undefined,
  sessionPid: number,
  marker: string,
): RunningCheck | undefined {
  const pidPath = join(gitDir, CHECK_PID_FILE);
  if (existsSync(pidPath)) {
    try {
      const pid = Number.parseInt(readFileSync(pidPath, "utf8").trim(), 10);
      if (pid !== sessionPid && isLiveCheckPid(pid, marker, prePush)) {
        if (prePush?.wait) return { kind: "wait_cmd", pid, command: prePush.wait };
        return { kind: "pids", pids: [pid] };
      }
    } catch {}
  }

  return undefined;
}

/** Finds a background pre-push check still running for this worktree/session. */
export function findRunningCheck(
  gitDir: string,
  prePush: PrePushConfig | undefined,
  sessionPid: number,
  marker: string,
): RunningCheck | undefined {
  const recorded = recordedCheck(gitDir, prePush, sessionPid, marker);
  if (recorded) return recorded;
  if (prePush?.check && process.platform === "linux") {
    const found: number[] = [];
    for (const proc of sweep(sessionPid, marker)) {
      if (proc.pid === sessionPid || proc.pid === process.pid) continue;
      const st = statOf(proc.pid);
      if (!st || st.zombie) continue;
      if (cmdlineMatchesCheck(procCmdline(proc.pid), prePush.check, prePush.wait)) {
        found.push(proc.pid);
      }
    }
    if (found.length > 0) return { kind: "pids", pids: found };
  }

  return undefined;
}

function pickRemote(cwd: string): string | undefined {
  const raw = gitSync(cwd, ["remote"]);
  if (!raw) return undefined;
  const remotes = raw.split("\n").map((r) => r.trim()).filter(Boolean);
  if (remotes.includes("origin")) return "origin";
  return remotes.length === 1 ? remotes[0] : undefined;
}

function revListCount(cwd: string, args: string[]): number {
  const out = gitSync(cwd, ["rev-list", "--count", ...args]);
  const n = out !== undefined ? Number.parseInt(out, 10) : 0;
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// A rebase can change patch context and a squash can combine several commits. Find the newest
// local commit whose changes are already present, leaving any later work in the reminder.
function countAfterRebase(cwd: string, head: string, remoteHead: string, ahead: number): number {
  const base = gitSync(cwd, ["merge-base", remoteHead, head]);
  if (!base || base === remoteHead) return ahead;
  const [remoteTree, baseTree] = gitSync(cwd, ["rev-parse", `${remoteHead}^{tree}`, `${base}^{tree}`])?.split("\n") ?? [];
  const local = gitSync(cwd, ["log", "--no-merges", "--format=%H %T", `${remoteHead}..${head}`])
    ?.split("\n").map((line) => line.split(" "));
  if (!remoteTree || !baseTree || local?.length !== ahead) return ahead;

  // Check both the cumulative changes and the commit's own change relative to its parent.
  // A partial revert can look unchanged from the common base while deleting a landed file.
  const input = local.map(([commit]) => `${remoteHead} ${commit}\n${commit}^ -- ${remoteHead} ${commit}\n`).join("");
  const merges = gitSync(cwd, ["merge-tree", "--write-tree", "--stdin", "--no-messages"], input)?.split("\0\0");
  if (merges?.length !== 2 * ahead + 1) return ahead;
  const unchanged = `1\0${remoteTree}`;
  const matched = local.findIndex(([, tree], i) =>
    tree !== baseTree && merges[2 * i] === unchanged && merges[2 * i + 1] === unchanged);
  return matched < 0 ? ahead : matched;
}

function remoteBase(cwd: string, remote: string): { sha: string; name: string } | undefined {
  const sym = gitSync(cwd, ["symbolic-ref", "--short", `refs/remotes/${remote}/HEAD`]);
  if (sym) {
    const sha = gitSync(cwd, ["rev-parse", "--verify", "-q", `refs/remotes/${sym}^{commit}`]);
    if (sha) return { sha, name: sym };
  }
  for (const candidate of ["main", "master"]) {
    const sha = gitSync(cwd, ["rev-parse", "--verify", "-q", `refs/remotes/${remote}/${candidate}^{commit}`]);
    if (sha) return { sha, name: `${remote}/${candidate}` };
  }
  return undefined;
}

export type InspectInput = {
  cwd: string;
  sessionStartHead?: string;
  sessionPid: number;
  marker: string;
};

/** Inspects a writer's worktree at turn end for a running background pre-push check or unpushed local commits. */
export function inspectUnpushed(input: InspectInput): UnpushedResult | undefined {
  const { cwd, sessionStartHead, sessionPid, marker } = input;
  const gitDir = gitSync(cwd, ["rev-parse", "--path-format=absolute", "--git-dir"]);
  if (!gitDir) return undefined;
  const topLevel = gitSync(cwd, ["rev-parse", "--show-toplevel"]) ?? cwd;
  const branch = gitSync(cwd, ["symbolic-ref", "--short", "HEAD"]);
  if (!branch) return undefined;
  const headSha = gitSync(cwd, ["rev-parse", "--verify", "-q", "HEAD"]);
  if (!headSha) return undefined;
  const headTree = gitSync(cwd, ["rev-parse", "--verify", "-q", "HEAD^{tree}"]) || undefined;

  const prePush = readPrePush(topLevel);
  const runningCheck = findRunningCheck(gitDir, prePush, sessionPid, marker);

  const remote = pickRemote(cwd);
  let compareTarget: string | undefined;
  let ahead = 0;

  if (remote) {
    const remoteSha = gitSync(cwd, ["rev-parse", "--verify", "-q", `refs/remotes/${remote}/${branch}^{commit}`]);
    if (remoteSha) {
      compareTarget = `${remote}/${branch}`;
      ahead = headSha === remoteSha ? 0 : revListCount(cwd, [headSha, "--not", `--remotes=${remote}`]);
      if (ahead > 0) ahead = countAfterRebase(cwd, headSha, remoteSha, ahead);
    } else if (headSha !== sessionStartHead || runningCheck !== undefined) {
      const base = remoteBase(cwd, remote);
      if (base) {
        compareTarget = base.name;
        // Count only commits not held by any remote-tracking ref on `remote`, so a takeover writer that pushed
        // `HEAD:<other PR branch>` is not treated as unpushed.
        ahead = headSha === base.sha ? 0 : revListCount(cwd, [headSha, "--not", `--remotes=${remote}`]);
        if (ahead > 0) ahead = countAfterRebase(cwd, headSha, base.sha, ahead);
      }
    }
  }

  if (runningCheck) {
    return {
      kind: "running_check",
      topLevel,
      gitDir,
      branch,
      headSha,
      ...(headTree ? { headTree } : {}),
      ...(compareTarget ? { compareTarget } : {}),
      ahead,
      ...(prePush ? { prePush } : {}),
      runningCheck,
    };
  }

  if (ahead > 0 && compareTarget) {
    return {
      kind: "unpushed",
      topLevel,
      gitDir,
      branch,
      headSha,
      ...(headTree ? { headTree } : {}),
      treeChecked: isTreeChecked(gitDir, headTree),
      compareTarget,
      ahead,
      ...(prePush ? { prePush } : {}),
    };
  }

  return undefined;
}

/** Command, description, and wake note for a HostMonitor watching a running background pre-push check. */
export function runningCheckMonitor(found: Extract<UnpushedResult, { kind: "running_check" }>): {
  command: string;
  description: string;
  wakeNote: string;
} {
  const description = "pre-push check";
  let command: string;
  if (found.runningCheck.kind === "wait_cmd") {
    command = found.runningCheck.command;
  } else {
    const cond = found.runningCheck.pids.map((p) => `kill -0 ${p} 2>/dev/null`).join(" || ");
    const treeCheck = found.headTree
      ? `if grep -qxF ${quoted(found.headTree)} ${quoted(join(found.gitDir, CHECKED))} 2>/dev/null; then echo "pre-push check: passed on ${found.headTree.slice(0, 12)}"; else echo "pre-push check: ended (tree ${found.headTree.slice(0, 12)} not marked passed)"; fi`
      : `echo "pre-push check: ended"`;
    command = `while ${cond}; do sleep 1; done; ${treeCheck}`;
  }
  const shortSha = found.headSha.slice(0, 10);
  const commits = found.ahead === 1 ? "1 unpushed commit" : `${found.ahead} unpushed commits`;
  const wakeNote =
    found.ahead > 0 && found.compareTarget
      ? `Your branch ${found.branch} has ${commits} (${shortSha} ahead of ${found.compareTarget}). If the pre-push check passed, push your branch now; if it failed, fix it, re-run the check, and push.`
      : `Your background pre-push check finished. If it passed, commit and push your changes; if it failed, fix it, re-run the check, and push.`;
  return { command, description, wakeNote };
}

/** Immediate follow-up prompt when a writer ends its turn with unpushed commits and no running background check. */
export function unpushedWakeMessage(found: Extract<UnpushedResult, { kind: "unpushed" }>): string {
  const shortSha = found.headSha.slice(0, 10);
  const commits = found.ahead === 1 ? "1 unpushed commit" : `${found.ahead} unpushed commits`;
  if (found.prePush?.check && !found.treeChecked) {
    return `Your branch ${found.branch} has ${commits} (${shortSha} ahead of ${found.compareTarget}), and ${found.prePush.check} hasn't passed on this tree yet. Run the pre-push check (wait for it in the foreground or with a Monitor), then push your branch before ending your turn.`;
  }
  return `Your branch ${found.branch} has ${commits} (${shortSha} ahead of ${found.compareTarget}). Push your branch before ending your turn.`;
}

/** Synthetic mcp__fleetd__monitor Item emitted before RunEnded so SessionService keeps the session alive until the wake runs. */
export function syntheticMonitorItem(
  id: string,
  runId: string,
  description: string,
  command: string,
  timeoutMs: number,
  output: string,
  at: string = new Date().toISOString(),
): { Item: ThreadItem } {
  return {
    Item: {
      id,
      runId,
      status: "completed",
      title: description,
      startedAt: at,
      completedAt: at,
      updatedAt: at,
      kind: {
        type: "tool",
        toolName: "mcp__fleetd__monitor",
        input: { command, description, timeout_ms: timeoutMs },
        output,
        outputOmitted: false,
        class: { type: "mcp", server: "fleetd", tool: "monitor" },
      },
    },
  };
}
