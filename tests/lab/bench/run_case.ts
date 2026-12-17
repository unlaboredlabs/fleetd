// One replay of one case: a throwaway hub and node of the fleetd under test (the variant's, else the one installed on
// this machine), the case's repo at its starting commit behind a local bare origin, and a writer spawned on the case's
// brief with its model, as its lead spawned it. No GitHub (`gh` refuses and says why), no real workspace, train or
// chat: the bench plays the merge train itself, with the hub's own reviewer words run by a read agent on the pushed
// branch, up to three rounds, each blocked one sent back to the writer as the train's fix words. Then the score: did
// the pushed tree pass the repo's check, did the review pass and in how many rounds, how close is it to what merged
// (the merged change's own tests that failed before it, and a judge reading both diffs), and the tokens, cost and time.
// Every process is started here and stopped by the PID captured at spawn, with what it started, and every process left
// in the replay's sandbox: the devbox is shared.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { DatabaseSync } from "node:sqlite";
import { type Body, callToolWith, descendants, fleetdCommand, type Lead, type ProcInfo, realClaude, REPO, scrubbedEnv, sharedCaches, sleep, stillRuns } from "../harness.ts";
import { killAll, mountNamespace, sh, track, trackDir, trackSandbox, untrack, untrackDir, untrackSandbox } from "./procs.ts";
import { startHub } from "../factory/kit.ts";
import type { Case } from "./cases.ts";
import { failToPass, type TestOutcome } from "./hidden_tests.ts";
import { git, mirrorDir, originAt } from "./repos.ts";

const HERE_FACTORY = path.join(REPO, "tests/lab/factory");

/** What a run changes from today's setup. An empty variant is the baseline. */
export interface Variant {
  readonly name: string;
  /** The fleetd binary (hub, node and agents' tools); default the one installed on this machine. */
  readonly fleetd?: string;
  /** Passed as is to the throwaway bot's `project_set` (e.g. `{ "cheapHelpers": true }`). */
  readonly projectSet?: Readonly<Record<string, unknown>>;
  /** The writer's model and reasoning instead of each case's own. */
  readonly model?: string;
  readonly reasoning?: string;
  /** Prompt texts by id, set workspace-wide with `prompt_set` (`task.brief.write`, `review.reviewer`, …). */
  readonly prompts?: Readonly<Record<string, string>>;
  /** Added to the node's environment. */
  readonly env?: Readonly<Record<string, string>>;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
}

export interface RunResult {
  readonly caseId: string;
  readonly rep: number;
  readonly variant: string;
  readonly startedAt: string;
  readonly minutes: number;
  /** The writer pushed a branch. */
  readonly pushed: boolean;
  /** The pushed head's tree passed the repo's check (its pre-push gate's record, or the bench's own run of it). */
  readonly checkPassed: boolean;
  /** Blocking findings of each review round, in order. */
  readonly blockingByRound: ReadonlyArray<number>;
  /** A review passed (within MAX_ROUNDS) on a head whose check passed: the train would have merged it. */
  readonly merged: boolean;
  /** Merged on the first review. */
  readonly mergedClean: boolean;
  /** The merged change's own tests that failed at the starting commit and pass after it: how many pass here. */
  readonly tests: { readonly total: number; readonly passed: number } | null;
  /** A judge's 0 to 10: how much of what merged this change does. */
  readonly judge: number | null;
  readonly judgeWhy: string;
  /** The writer's sessions (its fixes included), and the bench's own reviewer and judge. */
  readonly writer: Usage;
  readonly scoring: Usage;
  /** Nudges the writer needed: an end without a push, or a question nobody here answers. */
  readonly nudges: number;
  readonly error?: string;
}

/** The train's review rounds before it gives up on a PR (fleetd/src/hub/reviews/panel_rules.ts). */
export const MAX_ROUNDS = 3;
/** The model the bench reviews and judges on, whatever the variant: the measure stays put. */
export const REVIEWER = { model: "claude-opus-5-5", reasoning: "high" } as const;
export const JUDGE = { model: "claude-opus-5-5", reasoning: "medium" } as const;
const WRITER_TURN_MS = 150 * 60_000;
const FIX_TURN_MS = 75 * 60_000;
const READ_TURN_MS = 45 * 60_000;
/** An idle writer (its turn over, a Monitor or wait of its own armed) is given this long before it is nudged. */
const IDLE_GRACE_MS = 35 * 60_000;
/** How long a turn's end must hold before it counts. */
const STEADY_MS = 20_000;
/** What a repo checks before a push when its tree has no `.fleetd/pre-push.json`: its docs' command. */
const CHECK: Record<Case["repo"], string | undefined> = { fleetd: undefined, "fleetd-cloud": "bun run check" };
const NUDGE =
  "This is a replay on a machine with no GitHub and nobody to answer: decide yourself, finish the change, run the repo's check, push your branch to origin and end your turn with your result. Opening a PR is not possible here; the pushed branch is the result.";

const empty = (): Usage => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 });
export const addUsage = (a: Usage, b: Partial<Usage>): Usage => ({
  inputTokens: a.inputTokens + (b.inputTokens ?? 0),
  outputTokens: a.outputTokens + (b.outputTokens ?? 0),
  cacheReadTokens: a.cacheReadTokens + (b.cacheReadTokens ?? 0),
  cacheWriteTokens: a.cacheWriteTokens + (b.cacheWriteTokens ?? 0),
  costUsd: a.costUsd + (b.costUsd ?? 0),
});

export { stopAll } from "./procs.ts";

const say = (id: string, line: string) => process.stdout.write(`[${new Date().toISOString().slice(11, 19)}] ${id}: ${line}\n`);

/** The user's claude settings a machine's agents run with today, without their hooks and plugins (which reach the
 * user's own fleetd and tools): its env (the login and the knobs), cache TTLs, model settings. Never printed. */
const claudeSettings = (): Record<string, unknown> => {
  const file = path.join(os.homedir(), ".claude/settings.json");
  const all = fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>) : {};
  const keep = ["env", "apiKeyHelper", "promptCacheTtl", "subagentPromptCacheTtl", "modelSettings", "autoMemoryEnabled", "skipDangerousModePermissionPrompt"];
  return Object.fromEntries(Object.entries(all).filter(([k]) => keep.includes(k)));
};

/**
 * The replay's `gh`: it refuses whatever would reach GitHub. `gh auth token` answers from GH_TOKEN or GITHUB_TOKEN as gh
 * does, since that reaches nothing, and a repo's own tests use it (fleetd-cloud's test/hosted/github.test.ts). Refusing
 * that would fail their check on every replay, the writer's own run and the bench's.
 */
export const GH_SHIM = `#!/bin/sh
if [ "$1 $2" = "auth token" ] && [ -n "\${GH_TOKEN:-\${GITHUB_TOKEN:-}}" ]; then
  echo "\${GH_TOKEN:-\$GITHUB_TOKEN}"
  exit 0
fi
echo "gh: this is a bench replay with no GitHub: nothing on GitHub can be read or opened here. ${NUDGE.replaceAll('"', '\\"')}" >&2
exit 1
`;

interface Machine {
  readonly dir: string;
  readonly home: string;
  readonly root: string;
  readonly origin: string;
  readonly env: Record<string, string>;
  /** What the node runs under: the sandbox's command up to the node's, or none where the devbox can't make one. */
  readonly sandbox: ReadonlyArray<string>;
  /** The replay's HOME as its node and agents see it: the devbox user's own path inside the sandbox, else `home`. */
  readonly homeInside: string;
  /** The repo's root as the node sees it (the project's path on the throwaway hub). */
  readonly rootInside: string;
  /** The node's home, under `home` (and `homeInside`): a name of its own (nodeDirName). */
  readonly nodeDir: string;
}

/** A replay's PATH: the bench's own tools first, then this machine's toolchains, without this session's own fleetd
 * node tools (the replay's node adds its own) or a shell's per-session dirs. */
const replayPath = (bin: string) => {
  const own = path.join(os.homedir(), ".fleetd/node");
  const dirs = (process.env.PATH ?? "").split(":").filter((d) => d !== "" && !d.startsWith(own) && !d.includes("fnm_multishells"));
  return [bin, ...dirs].join(":");
};

/** The object dirs a bare repo's objects borrow (its alternates, and theirs). */
const objectDirs = (objects: string): Array<string> => {
  const file = path.join(objects, "info/alternates");
  const more = fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => path.resolve(objects, l.trim())) : [];
  return [objects, ...more.flatMap(objectDirs)];
};

let sandboxes: boolean | undefined;
/** Whether the devbox lets its user make user and mount namespaces of their own (util-linux's unshare), once. */
const canSandbox = () => {
  if (sandboxes === undefined) {
    sandboxes = spawnSync("unshare", ["--user", "--map-root-user", "--mount", "true"]).status === 0 && spawnSync("setpriv", ["--version"]).status === 0;
    if (!sandboxes) process.stderr.write("bench: this devbox can't make user namespaces, so replays run unsandboxed and a writer could read the bench's mirrors\n");
  }
  return sandboxes;
};

/**
 * The command a replay's node runs under: a mount namespace where the devbox user's home is the replay's own (so its
 * agents' paths, temp dirs and sockets are as long as on a real node), with only what its agents build, test and run
 * with bound in from the real home: the toolchains and their caches, the heavy-run slots, the claude install, the
 * fleetd under test, the git objects its origin borrows (no refs: nothing names a later commit), and the replay's own
 * bin, origin, temp and judge dirs. So a writer can't read the repo's future (the bench's cases and mirrors, the
 * devbox's checkouts and other agents' worktrees), the user's own claude and fleetd, or reach this machine's node.
 * The mounts are made as root of an outer user namespace, then the node runs as the user in an inner one, which can
 * make namespaces of its own (Chrome's sandbox; bwrap's AppArmor profile forbids that on this devbox). Not a pid
 * namespace: the heavy-run slots' systemd scopes need the devbox's pids. Empty where the devbox can't make one.
 */
export const sandboxFor = (c: Case, dir: string, fleetd: ReadonlyArray<string>, nodeDir: string): Array<string> => {
  if (!canSandbox()) return [];
  const real = fs.realpathSync(os.homedir());
  const at = (p: string) => path.join(real, p);
  const binds: Array<{ readonly from: string; readonly to?: string; readonly ro: boolean }> = [
    ...["git", "tmp", "lab"].map((d) => ({ from: path.join(dir, d), ro: false })),
    ...["bin", "judge"].map((d) => ({ from: path.join(dir, d), ro: true })),
    // The devbox's heavy-run slots (lock files) at the replay node's home: its agents' checks take turns with everyone's.
    { from: at(".fleetd/node/heavy-slots"), to: path.join(nodeDir, "heavy-slots"), ro: false },
    ...[".bun/install", ".cache", ".npm", ".cargo", ".local/share/pnpm"].map((p) => ({ from: at(p), ro: false })),
    ...[".bun/bin", ".local/bin", ".local/share/claude", ".local/share/fnm", ".rustup"].map((p) => ({ from: at(p), ro: true })),
    { from: path.dirname(process.execPath), ro: true },
    ...objectDirs(path.join(mirrorDir(c.repo), "objects")).map((from) => ({ from, ro: true })),
    // The fleetd under test: its binary, or a bundle's dir (with its chunks) and the node that runs it.
    ...fleetd
      .filter((p) => path.isAbsolute(p) && fs.existsSync(p))
      .flatMap((p) => [p, fs.realpathSync(p)])
      .map((p) => ({ from: /\.[cm]?js$/u.test(p) ? path.dirname(p) : p, ro: true })),
  ];
  const inside = (p: string) => p === real || p.startsWith(`${real}/`);
  // Only what the replay's home would hide, once each: one inside another bound path comes with it.
  const kept = binds.filter((b, i) => fs.existsSync(b.from) && inside(b.from) && !binds.some((o, j) => j !== i && o.from !== b.from && b.from.startsWith(`${o.from}/`)) && binds.findIndex((o) => o.from === b.from) === i);
  const quote = (p: string) => {
    if (p.includes("'")) throw new Error(`a path with a quote: ${p}`);
    return `'${p}'`;
  };
  const home = path.join(dir, "home");
  const lines = [
    "set -e",
    `bind() { if [ -d "$1" ]; then mkdir -p "$2"; else mkdir -p "$(dirname "$2")"; [ -e "$2" ] || : > "$2"; fi; mount --bind "$1" "$2"; if [ "$3" = ro ]; then mount -o remount,bind,ro "$2"; fi; }`,
    ...kept.map((b) => `bind ${quote(b.from)} ${quote(path.join(home, b.to ?? path.relative(real, b.from)))} ${b.ro ? "ro" : "rw"}`),
    `mount --rbind ${quote(home)} ${quote(real)}`,
    `cd ${quote(real)}`,
    `exec unshare --user --map-user=${process.getuid?.() ?? 1000} --map-group=${process.getgid?.() ?? 1000} -- setpriv --pdeathsig KILL -- "$@"`,
  ];
  return ["unshare", "--user", "--map-root-user", "--mount", "--", "sh", "-c", lines.join("\n"), "bench-sandbox"];
};

/**
 * The replay node's home, under its HOME: `.fleetd/` and four letters of its own, as long as a real node's `.fleetd/node`
 * (so its agents' temp dirs and sockets are as long as on a real node) but never its path. A node stops, as it starts,
 * what sessions under its home left running, found by their TMPDIR among all of the devbox's processes: a replay node at
 * the real node's path would stop the devbox's own sessions' processes, one at another replay's that replay's.
 */
export const nodeDirName = (): string => {
  const letters = "abcdefghijklmnopqrstuvwxyz0123456789";
  for (;;) {
    const name = [...randomBytes(4)].map((b) => letters[b % letters.length]).join("");
    if (name !== "node") return path.join(".fleetd", name);
  }
};

/** The case's machine under `dir`: its HOME (claude login and settings, a bench git identity, no gh login), the repo
 * cloned from its own origin at the starting commit, the tools first on PATH (the fleetd under test, a `gh` that
 * refuses, a `claude` that is the lab's stand-in for the bot's lead), and the sandbox its node runs in. */
const prepare = (c: Case, dir: string, variant: Variant): Machine => {
  const home = path.join(dir, "home");
  const claudeDir = path.join(home, ".claude");
  const nodeDir = nodeDirName();
  const nodeHome = path.join(home, nodeDir);
  fs.mkdirSync(claudeDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(nodeHome, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(dir, "tmp"), { recursive: true });
  fs.writeFileSync(path.join(claudeDir, "settings.json"), JSON.stringify(claudeSettings()), { mode: 0o600 });
  const credentials = path.join(os.homedir(), ".claude/.credentials.json");
  if (fs.existsSync(credentials)) {
    fs.copyFileSync(credentials, path.join(claudeDir, ".credentials.json"));
    fs.chmodSync(path.join(claudeDir, ".credentials.json"), 0o600);
  }
  fs.writeFileSync(path.join(home, ".gitconfig"), "[user]\n\tname = fleetd bench\n\temail = bench@fleetd.invalid\n[init]\n\tdefaultBranch = main\n");
  fs.mkdirSync(path.join(dir, "judge"), { recursive: true });
  // The lab's stand-in for the bot's lead, with the fixtures it reads, copied: the devbox's checkouts are out of sight.
  const lab = path.join(dir, "lab");
  fs.mkdirSync(path.join(lab, "tests/lab/factory"), { recursive: true });
  fs.copyFileSync(path.join(HERE_FACTORY, "fakeClaude.ts"), path.join(lab, "tests/lab/factory/fakeClaude.ts"));
  fs.cpSync(path.join(REPO, "fleetd/test/fixtures/runner"), path.join(lab, "fleetd/test/fixtures/runner"), { recursive: true });
  const origin = originAt(c.repo, c.base, path.join(dir, "git"));
  const root = path.join(home, "src", c.repo);
  fs.mkdirSync(path.dirname(root), { recursive: true });
  git(path.dirname(root), "clone", "-q", origin, root);
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin, { recursive: true });
  const [fleetdBin, prefix] = fleetdCommand([]);
  const sandbox = sandboxFor(c, dir, [fleetdBin, ...prefix], nodeDir);
  const homeInside = sandbox.length > 0 ? fs.realpathSync(os.homedir()) : home;
  const rootInside = sandbox.length > 0 ? path.join(homeInside, "src", c.repo) : fs.realpathSync(root);
  fs.writeFileSync(path.join(bin, "fleetd"), `#!/bin/sh\nexec ${[fleetdBin, ...prefix].map((a) => `'${a}'`).join(" ")} "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "gh"), GH_SHIM, { mode: 0o755 });
  // The bot's lead runs in the project's root, every agent in a worktree of its own: the lead is the lab's stand-in,
  // which answers and does nothing, as a lead that spawned the writer and leaves the rest to the train.
  fs.writeFileSync(
    path.join(bin, "claude"),
    `#!/bin/sh\ncase " $* " in *" --version "*) exec '${realClaude()}' "$@" ;; esac\n[ "$(pwd -P)" = '${rootInside}' ] && FLEETD_LAB_DIR='${lab}' exec '${process.execPath}' '${path.join(lab, "tests/lab/factory/fakeClaude.ts")}' "$@"\nexec '${realClaude()}' "$@"\n`,
    { mode: 0o755 },
  );
  const real = os.homedir();
  const env: Record<string, string> = {
    ...scrubbedEnv(),
    HOME: home,
    PATH: replayPath(bin),
    TMPDIR: path.join(dir, "tmp"),
    ...sharedCaches(),
    // The devbox's own caches, so a replay installs and builds from them instead of downloading again.
    BUN_INSTALL_CACHE_DIR: path.join(real, ".bun/install/cache"),
    npm_config_store_dir: path.join(real, ".local/share/pnpm/store"),
    XDG_CACHE_HOME: path.join(real, ".cache"),
    CARGO_HOME: process.env.CARGO_HOME ?? path.join(real, ".cargo"),
    RUSTUP_HOME: process.env.RUSTUP_HOME ?? path.join(real, ".rustup"),
    GIT_AUTHOR_NAME: "fleetd bench",
    GIT_AUTHOR_EMAIL: "bench@fleetd.invalid",
    GIT_COMMITTER_NAME: "fleetd bench",
    GIT_COMMITTER_EMAIL: "bench@fleetd.invalid",
    ...variant.env,
  };
  return { dir, home, root, origin, env, sandbox, homeInside, rootInside, nodeDir };
};

/** The branches the writer pushed to its origin, newest first. */
const pushed = (origin: string) =>
  git(origin, "for-each-ref", "--sort=-committerdate", "--format=%(refname:short) %(objectname)", "refs/heads/")
    .split("\n")
    .filter(Boolean)
    .map((l) => l.split(" ") as [string, string])
    .filter(([ref]) => ref !== "main");

/** Whether `head`'s tree passed the repo's pre-push check in one of the writer's worktrees (the gate's record, one
 * tree a line); what was looked at goes to `log`. */
const gateRecorded = (root: string, head: string, log: string) => {
  const tree = git(root, "rev-parse", `${head}^{tree}`);
  const worktrees = path.join(root, ".git/worktrees");
  const files = fs.existsSync(worktrees) ? fs.readdirSync(worktrees).map((w) => path.join(worktrees, w, "fleetd-checked")).filter((f) => fs.existsSync(f)) : [];
  const passed = files.some((f) => fs.readFileSync(f, "utf8").split("\n").some((l) => l.trim() === tree));
  fs.appendFileSync(log, `${new Date().toISOString()} ${head} tree ${tree}: ${passed ? "passed" : "not recorded"} in ${files.map((f) => `${f} [${fs.readFileSync(f, "utf8").trim().split("\n").join(", ")}]`).join("; ") || "no record"}\n`);
  return passed;
};

/**
 * Runs `command` in a fresh clone of `head` (on one of the devbox's heavy-run slots), for a repo with no pre-push gate.
 * A failed check runs once more before it counts, as the train re-runs a failed check (fleetd/src/hub/train/flaky.ts
 * FAILED_RERUNS): on a busy devbox a test's timeout fails where CI's own machine wouldn't.
 */
const runCheck = async (m: Machine, head: string, command: string, log: string) => {
  const dir = path.join(m.dir, "check");
  fs.rmSync(dir, { recursive: true, force: true });
  git(m.dir, "clone", "-q", "--shared", "--no-checkout", m.origin, dir);
  git(dir, "checkout", "-q", "--detach", head);
  try {
    const heavy = path.join(os.homedir(), ".fleetd/node/build-slots/bin/fleetd-heavy");
    const run = `${fs.existsSync(heavy) ? `'${heavy}' ` : ""}${command}`;
    const opts = { cwd: dir, env: m.env, log, timeoutMs: 60 * 60_000 };
    if ((await sh(`bun install --frozen-lockfile && ${run}`, opts)) === 0) return true;
    fs.appendFileSync(log, "\nbench: the check failed: once more, as the train re-runs a failed check\n");
    return (await sh(run, opts)) === 0;
  } finally {
    // What the check's tests started and left running (a stand-in login under `script`, its sleeps) ends with it.
    killAll([], [], [dir]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

/**
 * The throwaway bot's lead, in the project's root as the node sees it: in a sandbox of the node's own form (the same
 * files, bound again), since the node knows a session's project by its cwd.
 */
const leadOf = (m: Machine, env: Record<string, string>): Lead => (name, args) => {
  const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } };
  const [bin, argv] = fleetdCommand(["agent-mcp", "--role", "lead"]);
  const [cmd, ...rest] = [...m.sandbox, "sh", "-c", 'cd "$0" && exec "$@"', m.rootInside, bin, ...argv];
  const out = spawnSync(cmd!, rest, { cwd: m.home, encoding: "utf8", env, input: `${JSON.stringify(call)}\n`, timeout: 120_000 });
  const line = (out.stdout ?? "").split("\n")[0] ?? "";
  const answer = line === "" ? undefined : JSON.parse(line).result;
  const text: string = answer?.content?.[0]?.text ?? `${out.stdout ?? ""}${out.stderr ?? ""}`;
  if (answer !== undefined && !answer.isError) return { code: 0, text, result: JSON.parse(text) };
  return { code: text.startsWith("Refused: ") ? 3 : text.startsWith("Invalid arguments") ? 2 : 4, text };
};

/** The hub's text for prompt `id` as it is in effect (a variant's edit included). */
const promptText = async (callTool: ReturnType<typeof callToolWith>, id: string): Promise<string> => {
  const out = (await callTool("prompt_get", { id })).body;
  const text = out.prompt?.effective?.text ?? out.effective?.text ?? out.prompt?.text ?? out.text ?? out.prompt?.default?.text ?? out.default?.text;
  if (typeof text !== "string") throw new Error(`prompt_get ${id}: no text in ${JSON.stringify(out).slice(0, 300)}`);
  return text;
};

/** The reviewer's words, as the train gives them, for a branch on a local origin instead of a PR: the diff from git,
 * earlier findings inline, and the verdict as a last line instead of the `report` tool a review task has. */
export const reviewPrompt = (reviewer: string, c: Case, branch: string, head: string, round: number, earlier: ReadonlyArray<string>) => {
  const words = reviewer
    .replace(/^Review pull request[^\n]*?\. /u, `Review branch ${branch} at head ${head} of this repo's origin. `)
    .replace(/\(`gh pr diff[^`]*`\)/u, `(\`git fetch origin ${branch} && git diff origin/main...${head}\`)`)
    .replace(/ and do not read the PR description or comments\./u, " and do not read its commit messages for claims.")
    .replace(/On a later round, read the earlier rounds' open blocking findings with `review_read`, and/u, "On a later round, take the earlier rounds' blocking findings below, and")
    .replace(/Finish with the `report` tool:[\s\S]*$/u, "")
    .replaceAll(/\{\{[^}]+\}\}/gu, "");
  const prior = earlier.length === 0 ? "" : `\n\n## Earlier rounds' blocking findings\n${earlier.map((f) => `- ${f}`).join("\n")}`;
  return (
    `${words.trim()}\n\nThis is round ${round}. Finish with your verdict as the last line of your result, exactly: VERDICT {"blocking": ["<path:line: the trigger today and what breaks>", …], "nonBlocking": <how many>} (an empty list when nothing blocks).` +
    `${prior}\n\n## The brief (goal and done-when)\n${c.brief}`
  ).slice(0, 8_000);
};

/** The train's fix words, for the branch instead of a PR. */
export const fixPrompt = (fix: string, branch: string, findings: ReadonlyArray<string>) =>
  fix
    .replaceAll("{{pr}}", `branch ${branch}`)
    .replaceAll("{{problem}}", `the review found ${findings.length} blocking finding${findings.length === 1 ? "" : "s"}`)
    .replaceAll("{{findings}}", `\n${findings.map((f) => `- ${f}`).join("\n")}`)
    .replaceAll("{{branch}}", branch)
    .replace(/push to the same PR, and stop\. The train takes[^\n]*/u, "push to the same branch, and stop.")
    .replaceAll(/\{\{[^}]+\}\}/gu, "")
    .slice(0, 8_000);

/** The last `VERDICT {…}` line of a review's result. */
export const parseVerdict = (text: string): { blocking: Array<string>; nonBlocking: number } | undefined => {
  const line = [...text.matchAll(/VERDICT\s*(\{.*\})/gu)].at(-1)?.[1];
  if (line === undefined) return undefined;
  try {
    const v = JSON.parse(line) as { blocking?: unknown; nonBlocking?: unknown };
    const blocking = Array.isArray(v.blocking) ? v.blocking.map(String) : [];
    return { blocking, nonBlocking: typeof v.nonBlocking === "number" ? v.nonBlocking : 0 };
  } catch {
    return undefined;
  }
};

/** The last `SCORE {…}` line of a judge's result. */
export const parseScore = (text: string): { score: number; why: string } | undefined => {
  const line = [...text.matchAll(/SCORE\s*(\{.*\})/gu)].at(-1)?.[1];
  if (line === undefined) return undefined;
  try {
    const v = JSON.parse(line) as { score?: unknown; why?: unknown };
    const score = Number(v.score);
    return Number.isFinite(score) && score >= 0 && score <= 10 ? { score, why: String(v.why ?? "") } : undefined;
  } catch {
    return undefined;
  }
};

/**
 * What the train does with the branch's head after a round sent it back: "review" a head it hasn't reviewed (the first
 * push, or the writer's fix), "recheck" the same head when only its check was missing, or "stop" (no new push: the PR
 * stays blocked). A head's check can pass after it was pushed only where it is the pre-push gate's record (`gate`):
 * a node's backup push (fleetd/src/node/worktree/autopush.ts) goes out without the gate, and the writer's own push after
 * `scripts/check.sh` then finds nothing to push, while the train runs CI on the same head again.
 */
export const afterSendBack = (sha: string, reviewed: string | undefined, checkOnly: boolean, gate: boolean): "review" | "recheck" | "stop" =>
  sha !== reviewed ? "review" : checkOnly && gate ? "recheck" : "stop";

const judgePrompt = (c: Case, merged: string, replay: string) =>
  `Judge how close a change is to the one that really merged for the same brief. Read both diffs, whole: what merged is ${merged}; the change to judge is ${replay}. Don't change, commit or push anything, and don't run the tests: judge by reading.\n` +
  `Score 0 to 10 how much of what the merged change achieves for the brief the judged change achieves too, by behavior, not by its lines: 10 does all of it (another way of doing the same counts in full), 5 about half, 0 none or something else. A part the brief asks for that the merged change left out doesn't count against it; harm the merged change doesn't do (a regression, a broken flow) costs points.\n` +
  `End your result with one line, exactly: SCORE {"score": <0-10>, "why": "<one sentence>"}\n\n## The brief\n${c.brief}`.slice(0, 7_000);

/** Replays `c` once under `dir`; never throws: a failure is in the result's `error`. */
export async function runCase(c: Case, variant: Variant, rep: number, dir: string): Promise<RunResult> {
  const id = `${c.id} #${rep}`;
  const started = Date.now();
  trackDir(dir);
  const procs: Array<ChildProcess> = [];
  const sessions: Array<ProcInfo> = [];
  let client: Client | undefined;
  let hub: Awaited<ReturnType<typeof startHub>> | undefined;
  const writer = empty();
  const scoring = empty();
  let pushedHead: string | undefined;
  let checkPassed = false;
  const blockingByRound: Array<number> = [];
  let tests: RunResult["tests"] = null;
  let judge: number | null = null;
  let judgeWhy = "";
  let nudges = 0;
  let error: string | undefined;
  /** The bench's own reviewers' and judge's sessions: their tokens are the measure's, not the variant's. */
  const ownThreads = new Set<string>();
  /** Every task's session (the writer's, any helper's it started, the bench's own): what isn't one (the throwaway
   * bot's lead) is the bench's overhead, not the variant's. */
  const taskThreads = new Set<string>();
  let noteThreads = async () => undefined as void;
  let sandboxNs: string | undefined;
  fs.mkdirSync(path.join(dir, "logs"), { recursive: true });
  const m = prepare(c, dir, variant);
  try {
    // The hub in a dir of its own: the lab's kit puts a stand-in claude in its dir's bin, which the node must not see.
    hub = await startHub(path.join(dir, "hub-side"));
    track(hub.pid);
    const key = await hub.key({ name: "bench", role: "admin" });
    client = new Client({ name: "fleetd-bench", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${hub.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${key}` } } }) as Transport);
    const callTool = callToolWith(() => client!);
    noteThreads = async () => {
      const out = await callTool("tasks_list", {});
      for (const t of (out.body.tasks ?? []) as Array<Body>) if (typeof t.threadRef?.threadId === "string") taskThreads.add(t.threadRef.threadId);
    };
    const must = async (name: string, args: Record<string, unknown>) => {
      const out = await callTool(name, args);
      if (out.isError) throw new Error(`${name}: ${JSON.stringify(out.body).slice(0, 500)}`);
      return out.body;
    };
    const token = await hub.enrol("bench");
    const nodeHome = path.join(m.homeInside, m.nodeDir);
    const insideEnv = { ...m.env, HOME: m.homeInside };
    const logFd = fs.openSync(path.join(dir, "logs", "node.log"), "a");
    const [bin, argv] = fleetdCommand(["node", "join", "--hub", hub.url, "--token", token, "--machine", "bench", "--home", nodeHome]);
    const [cmd, ...rest] = [...m.sandbox, bin, ...argv];
    const node = spawn(cmd!, rest, { cwd: m.home, env: insideEnv, stdio: ["ignore", logFd, logFd] });
    fs.closeSync(logFd);
    procs.push(node);
    track(node.pid);
    const waitUntil = async <A>(what: string, ms: number, probe: () => Promise<A | undefined>): Promise<A> => {
      const end = Date.now() + ms;
      for (;;) {
        const got = await probe();
        if (got !== undefined) return got;
        if (Date.now() > end) throw new Error(`timed out: ${what}`);
        await sleep(2_000);
      }
    };
    await waitUntil("the node online", 120_000, async () => {
      const s = (await callTool("fleetd_status")).body;
      return (s.machines as Array<Body>).some((x) => x.machineId === "bench" && x.status === "online") ? true : undefined;
    });
    // The sandbox's mount namespace: whatever runs in it at the end (a session's host that left its parent) is swept.
    sandboxNs = node.pid === undefined ? undefined : mountNamespace(node.pid);
    if (sandboxNs !== undefined && sandboxNs !== mountNamespace("self")) trackSandbox(sandboxNs);
    else sandboxNs = undefined;
    const added = await waitUntil("project_add", 120_000, async () => {
      const out = await callTool("project_add", { machineId: "bench", path: m.rootInside, title: c.repo, intro: false });
      return out.isError ? undefined : out.body;
    });
    const ref = { machineId: "bench", projectId: added.projectId as string };
    if (variant.projectSet !== undefined) await must("project_set", { ...ref, ...variant.projectSet });
    for (const [pid, text] of Object.entries(variant.prompts ?? {})) await must("prompt_set", { id: pid, text, scope: "global" });
    const lead = leadOf(m, { HOME: m.homeInside, PATH: m.env.PATH!, TMPDIR: m.env.TMPDIR!, FLEETD_NODE_SOCK: path.join(nodeHome, "node.sock") });
    const leadMust = (name: string, args: Record<string, unknown>) => {
      const out = lead(name, args);
      if (out.code !== 0) throw new Error(`${name}: ${out.text.slice(0, 500)}`);
      return out.result!;
    };
    const workstreamId = leadMust("brief", {
      text: c.title,
      brief: { goal: c.title, why: "A replay of a past order.", pointers: [], constraints: [], doneWhen: ["The change is pushed on the task's branch."] },
    }).workstreamId as string;

    const task = async (taskId: string) => (await must("task_get", { taskId })).task as Body;
    const hubDb = path.join(dir, "hub-side", "hub", "hub.sqlite");
    /** Whether a Monitor the task's agent armed may still wake it: its thread's `watchingUntil` (the hub's own record,
     * which no tool returns) is ahead. A writer ends its turn done while its pre-push check runs under one. */
    const watching = (t: Body) => {
      const threadId = t.threadRef?.threadId;
      if (typeof threadId !== "string" || !fs.existsSync(hubDb)) return false;
      const db = new DatabaseSync(hubDb, { readOnly: true });
      try {
        const row = db.prepare("SELECT json_extract(data, '$.watchingUntil') AS until FROM threads WHERE thread_id = ?").get(threadId) as { until?: string | null } | undefined;
        return typeof row?.until === "string" && row.until > new Date().toISOString();
      } finally {
        db.close();
      }
    };
    /**
     * Waits until the task's turn is over: done, failed or cancelled with no Monitor of its own armed, or idle past the
     * grace. `since`: the result of the turn before a message, which only a later turn's result ends (a message that
     * never wakes it is given up on after a few minutes).
     */
    const settle = async (taskId: string, ms: number, since?: string): Promise<Body> => {
      const started = Date.now();
      const end = started + ms;
      let idleSince: number | undefined;
      let cursor = (await callTool("fleetd_status")).body.cursor as number;
      for (;;) {
        const t = await task(taskId);
        const ended = ["done", "failed", "cancelled"].includes(t.state as string);
        const fresh = since === undefined || String(t.result?.at ?? "") !== since || Date.now() - started > 5 * 60_000;
        if (ended && fresh && (t.state !== "done" || !watching(t))) {
          // An end counts once it holds: a Monitor's wake or a message can start the next turn just after.
          await sleep(STEADY_MS);
          const again = await task(taskId);
          if (again.state === t.state && String(again.result?.at ?? "") === String(t.result?.at ?? "") && (again.state !== "done" || !watching(again))) {
            await noteThreads();
            return again;
          }
          continue;
        }
        idleSince = t.state === "idle" ? (idleSince ?? Date.now()) : undefined;
        if (idleSince !== undefined && Date.now() - idleSince > IDLE_GRACE_MS) return t;
        if (Date.now() > end) {
          lead("stop_agent", { taskId });
          return { ...t, state: "timed out" };
        }
        try {
          cursor = (await callTool("events_wait", { cursor, timeoutSec: 30 })).body.cursor as number;
        } catch {
          // A slow answer from a busy hub: look again.
        }
      }
    };
    const resultText = async (taskId: string) => {
      const t = await task(taskId);
      return String(t.result?.tail ?? "");
    };
    const readAgent = async (title: string, prompt: string, pick: { model: string; reasoning: string }) => {
      const spawned = leadMust("spawn_agent", { workstreamId, title: title.slice(0, 80), kind: "read", model: pick.model, reasoning: pick.reasoning, prompt });
      const taskId = spawned.task.taskId as string;
      await settle(taskId, READ_TURN_MS);
      const threadId = (await task(taskId)).threadRef?.threadId as string | undefined;
      if (threadId !== undefined) ownThreads.add(threadId);
      return { taskId, text: await resultText(taskId) };
    };

    // The writer, as its lead spawned it.
    const model = variant.model ?? c.model;
    const reasoning = variant.reasoning ?? c.reasoning;
    const spawned = leadMust("spawn_agent", { workstreamId, title: c.title.slice(0, 80), kind: "write", model, reasoning, prompt: c.brief, ...(c.paths.length > 0 ? { paths: c.paths } : {}) });
    const writerId = spawned.task.taskId as string;
    say(id, `writer ${writerId} on ${model} ${reasoning}`);
    let t = await settle(writerId, WRITER_TURN_MS);
    const latest = () => pushed(m.origin)[0];
    while (latest() === undefined && nudges < 2 && t.state !== "timed out" && t.state !== "failed") {
      nudges++;
      say(id, `no push (${t.state}): nudge ${nudges}`);
      leadMust("message_agent", { taskId: writerId, message: NUDGE });
      t = await settle(writerId, FIX_TURN_MS, String(t.result?.at ?? ""));
    }
    const reviewer = await promptText(callTool, "review.reviewer");
    const fix = await promptText(callTool, "pr.fix");
    const earlier: Array<string> = [];
    const checkOf = async (sha: string, round: number) =>
      CHECK[c.repo] === undefined ? gateRecorded(m.root, sha, path.join(dir, "logs", "gate.log")) : await runCheck(m, sha, CHECK[c.repo]!, path.join(dir, "logs", `check-${round}.log`));
    let checkOnly = false;
    for (let round = 1; round <= MAX_ROUNDS; round++) {
      const head = latest();
      if (head === undefined) break;
      const [branch, sha] = head;
      const next = afterSendBack(sha, pushedHead, checkOnly, CHECK[c.repo] === undefined);
      if (next === "recheck") {
        checkPassed = await checkOf(sha, round);
        say(id, `round ${round}: the same head ${sha.slice(0, 10)}, check ${checkPassed ? "passed" : "not passed"}`);
      }
      if (next !== "review") break;
      pushedHead = sha;
      git(m.root, "fetch", "-q", "origin", `+refs/heads/*:refs/remotes/origin/*`);
      checkPassed = await checkOf(sha, round);
      say(id, `round ${round}: ${branch} at ${sha.slice(0, 10)}, check ${checkPassed ? "passed" : "not passed"}`);
      const review = await readAgent(`Review round ${round}: ${c.title}`, reviewPrompt(reviewer, c, branch, sha, round, earlier), REVIEWER);
      const verdict = parseVerdict(review.text);
      const blocking = verdict?.blocking ?? ["The review ended without a verdict."];
      blockingByRound.push(verdict === undefined ? -1 : blocking.length);
      say(id, `round ${round}: ${verdict === undefined ? "no verdict" : `${blocking.length} blocking`}`);
      if (verdict !== undefined && blocking.length === 0 && checkPassed) break;
      if (round === MAX_ROUNDS) break;
      checkOnly = verdict !== undefined && blocking.length === 0;
      const findings = checkOnly ? ["The repo's check hasn't passed on the pushed tree."] : blocking;
      earlier.push(...findings);
      leadMust("message_agent", { taskId: writerId, message: fixPrompt(fix, branch, findings) });
      t = await settle(writerId, FIX_TURN_MS, String(t.result?.at ?? ""));
    }

    // How close: the merged change's own tests, then a judge reading both diffs.
    if (pushedHead !== undefined) {
      const outcome: TestOutcome | undefined = await failToPass(c, pushedHead, m.origin, path.join(dir, "tests"), m.env).catch((e: unknown) => {
        say(id, `hidden tests: ${String(e).slice(0, 200)}`);
        return undefined;
      });
      if (outcome !== undefined && outcome.total > 0) tests = outcome;
      const judgeDir = path.join(dir, "judge");
      const mergedDiff = path.join(judgeDir, "merged.diff");
      const replayDiff = path.join(judgeDir, "replay.diff");
      fs.writeFileSync(mergedDiff, git(mirrorDir(c.repo), "show", "--format=", c.history.merged));
      fs.writeFileSync(replayDiff, git(m.origin, "diff", `${c.base}...${pushedHead}`));
      const verdict = await readAgent(`Judge: ${c.title}`, judgePrompt(c, mergedDiff, replayDiff), JUDGE);
      const score = parseScore(verdict.text);
      judge = score?.score ?? null;
      judgeWhy = score?.why ?? "The judge ended without a score.";
    }

  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
    say(id, `error: ${error}`);
  } finally {
    await noteThreads().catch(() => undefined);
    await client?.close().catch(() => undefined);
    for (const p of procs) if (p.pid !== undefined) sessions.push(...descendants(p.pid));
    for (const p of procs) {
      if (p.exitCode === null && p.signalCode === null) {
        const exited = new Promise((r) => p.once("exit", r));
        p.kill("SIGTERM");
        await Promise.race([exited, sleep(20_000)]);
        if (p.exitCode === null && p.signalCode === null) p.kill("SIGKILL");
      }
    }
    await hub?.stop().catch(() => undefined);
    untrack(hub?.pid);
    for (const p of procs) untrack(p.pid);
    killAll(
      sessions.filter(stillRuns).map((p) => p.pid),
      sandboxNs === undefined ? [] : [sandboxNs],
      [dir],
    );
    if (sandboxNs !== undefined) untrackSandbox(sandboxNs);
    untrackDir(dir);
    // Tokens and cost, from the machine's claude transcripts: the writer's (its fixes, any helper agent it started)
    // are the variant's; the bench's own reviews and judge, and the throwaway bot's lead, are the measure's.
    for (const [threadId, u] of transcriptUsage(path.join(m.home, ".claude/projects"))) {
      if (taskThreads.has(threadId) && !ownThreads.has(threadId)) Object.assign(writer, addUsage(writer, u));
      else Object.assign(scoring, addUsage(scoring, u));
    }
    // The copied login goes with the run; the repo and worktrees too (logs and the judge's diffs stay).
    fs.rmSync(path.join(m.home, ".claude/.credentials.json"), { force: true });
    fs.rmSync(path.join(m.home, ".claude/settings.json"), { force: true });
    if (process.env.FLEETD_BENCH_KEEP !== "1") {
      fs.rmSync(path.join(m.home, "src"), { recursive: true, force: true });
      for (const d of ["worktrees", "bin", "browser", "device", "bun-copies", "mac", "tmp"]) fs.rmSync(path.join(m.home, m.nodeDir, d), { recursive: true, force: true });
      fs.rmSync(path.join(dir, "tmp"), { recursive: true, force: true });
    }
  }
  const blocked = blockingByRound.filter((n) => n !== 0);
  const merged = pushedHead !== undefined && checkPassed && blockingByRound.at(-1) === 0;
  return {
    caseId: c.id,
    rep,
    variant: variant.name,
    startedAt: new Date(started).toISOString(),
    minutes: Math.round((Date.now() - started) / 6_000) / 10,
    pushed: pushedHead !== undefined,
    checkPassed,
    blockingByRound,
    merged,
    mergedClean: merged && blockingByRound.length === 1 && blocked.length === 0,
    tests,
    judge,
    judgeWhy,
    writer,
    scoring,
    nudges,
    ...(error === undefined ? {} : { error }),
  };
}

/** Per-million-token USD rates `[input, cache write, cache read, output]`: fleetd's own fallback for a runner that
 * reports no cost (fleetd/src/hub/workspace_usage/read.ts ratesFor), so the bench prices every run alike. */
export const ratesFor = (model: string): readonly [number, number, number, number] => {
  const m = model.toLowerCase();
  if (m.includes("haiku")) return [1, 1.25, 0.1, 5];
  if (m.includes("fable") || m.includes("sonnet")) return [3, 3.75, 0.3, 15];
  return [4, 5, 0.4, 20];
};

/**
 * Each claude session's usage under `projects` (a machine's ~/.claude/projects), by the session's id, which is its
 * fleetd thread's: every assistant message once (claude writes one line per content block, each with the message's
 * usage), a subagent's transcript counted to the session it ran in.
 */
export const transcriptUsage = (projects: string): Map<string, Usage> => {
  const out = new Map<string, Usage>();
  if (!fs.existsSync(projects)) return out;
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
  const walk = (dir: string, session: string | undefined) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const at = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(at, session ?? (uuid.test(entry.name) ? entry.name : undefined));
        continue;
      }
      if (!entry.name.endsWith(".jsonl")) continue;
      const owner = session ?? entry.name.replace(/\.jsonl$/u, "");
      const seen = new Map<string, Body>();
      for (const line of fs.readFileSync(at, "utf8").split("\n")) {
        if (!line.startsWith("{")) continue;
        let e: Body;
        try {
          e = JSON.parse(line) as Body;
        } catch {
          continue;
        }
        if (e.type !== "assistant" || e.message?.usage === undefined) continue;
        seen.set(String(e.message.id ?? e.uuid), e.message);
      }
      for (const msg of seen.values()) {
        const u = msg.usage as Body;
        const tokens = {
          inputTokens: Number(u.input_tokens ?? 0),
          outputTokens: Number(u.output_tokens ?? 0),
          cacheReadTokens: Number(u.cache_read_input_tokens ?? 0),
          cacheWriteTokens: Number(u.cache_creation_input_tokens ?? 0),
        };
        const [inRate, writeRate, readRate, outRate] = ratesFor(String(msg.model ?? ""));
        const costUsd = (tokens.inputTokens * inRate + tokens.cacheWriteTokens * writeRate + tokens.cacheReadTokens * readRate + tokens.outputTokens * outRate) / 1_000_000;
        out.set(owner, addUsage(out.get(owner) ?? empty(), { ...tokens, costUsd }));
      }
    }
  };
  walk(projects, undefined);
  return out;
};
