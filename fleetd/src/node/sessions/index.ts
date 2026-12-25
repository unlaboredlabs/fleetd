// The node's session service: it answers the hub's `session_call`s, starts
// each session's claude under a host of its own (`fleetd session-host`, ../runner/host.ts), applies the
// host's events to `sessions.sqlite` (./store.ts), and streams what changed: the machine stream (projects and session
// summaries, numbered by `seq` for replay) and the thread stream (messages, items, runs and live text) of the
// sessions the hub follows.
//
// Ported: projects, launch (root, worktree, detached and isolated workspaces), send, interrupt, stop, answer,
// withdraw, the streams, windows and item reads, files and attachments, default branch, changes and the runner probe;
// a session that ran on through a node restart is re-adopted from its host; a session's MCP servers, skills, Claude
// account and 1Password token (../actions/). The calls outside sessions are ../actions/calls.ts's. Not ported (each
// answers with a plain refusal, PORT_MAP.md): worktree setup commands, warm builds, steer receipts, the node's own run
// retries and model fallback.
import { AI_SETTINGS, GROK_SETTINGS } from "../../shared/settings_path.ts";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { access, mkdir, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { mkdirPrivate, readConfig } from "../config.ts";
import { Storage } from "../storage.ts";
import { protectStorage, scratchBusy } from "../storage_guard.ts";
import type { ClaudeAccount, ComputerImage } from "../../shared/contracts.ts";
import { modelAccountKey } from "../../shared/account_key.ts";
import { isConnectionModel, keyGiven, type SessionConnection } from "../../shared/connections.ts";
import { withFlags, withVariables } from "../../shared/tool_options.ts";
import { copyPiece } from "../../shared/session_copy.ts";
import { diskFull } from "../../shared/errors.ts";
import { CODE_CHECKOUT, writerBase } from "../../shared/lean_writer.ts";
import { personGroup } from "../../shared/lead_groups.ts";
import type { LoginLimit } from "../../shared/node_link.ts";
import { askRules } from "../../hub/integrations/policy.ts";
import { keptTo, RETRY_MESSAGE, type MachineEvent, type McpSessionConfig, type ModelAccount, type SkillBundle } from "../../shared/sessions.ts";
import type { NodeBoxKey } from "../identity.ts";
import { type LeadRelay, leadSocketPath } from "../lead/index.ts";
import { dispatchMonitor } from "../monitor_wake.ts";
import { isSessionToolServer, parentOf, peerSession, type PeerSession } from "../lead/peer.ts";
import { Masker } from "../mask.ts";
import type { MaskJob } from "./mask-worker.ts";
import { Masking } from "./masking.ts";
import type { Conversation } from "./scrub.ts";
import { COPIED_ROLES, dropStaged, placeRestored, stagedPath, stagePiece, staged } from "./copy.ts";
import { folderCopyOf, restoreFolderPiece } from "./folder_copy.ts";
import { savedRequestMissing, takeSavedRequest } from "./saved_request.ts";
import { advanceCheckout, benchConfig, BenchTurn, PendingCheckouts, PRIVATE_GIT, sessionTurn, type BenchConfig } from "./bench.ts";
import * as claude from "../runner/claude.ts";
import * as grok from "../runner/grok_spec.ts";
import * as grokInstall from "../runner/grok_install.ts";
import * as antigravity from "../runner/antigravity.ts";
import { claudeAt, ensureClaude, installsItself } from "../runner/claude_first.ts";
import { ensureGh, ghMissing, githubCheckout } from "../runner/gh_first.ts";
import * as codex from "../runner/codex_spec.ts";
import { offlineHost } from "./offline_host.ts";
import * as installation from "../runner/codex_install.ts";
import * as opencode from "../runner/opencode.ts";
import * as opencodeDb from "../runner/opencode_db.ts";
import * as opencodeSpec from "../runner/opencode_spec.ts";
import { current as currentScope } from "../runner/scope.ts";
import { type HostLink, LaunchError, marker, readRegistration, shutdown, startOf, type SessionCommand } from "../runner/host.ts";
import { memoryHook, noteFile } from "../runner/host/memory.ts";
import type { SpanWire } from "../runner/host/spans.ts";
import { isCompact, MAX_PASSES } from "../runner/host/lead_inputs.ts";
import { CHECK_PID_FILE, readPrePush, recordedCheck, WRITER_ENV } from "../runner/host/unpushed.ts";
import { keepsOpen } from "../runner/kept.ts";
import { reapLeaked, sweepVm } from "../place/left_vm.ts";
import type { RunnerEvent } from "../runner/host_link.ts";
import { hostDir, isRunner, pick, placeAt, runnerProvider, sweep } from "../place/index.ts";
import { boxEnd, boxPlaces, BoxNotReady, boxPushedHead, boxReadyToPush, checkpoint, hasBox, hostedBox, HostedDown, readRecord, setTranscriptKeeper } from "../place/hosted.ts";
import { type HostedStep, startStep, stepNow, stepped, stepWords, watchSteps } from "../place/hosted_steps.ts";
import { NAMES } from "../../shared/sandbox.ts";
import { PROVIDERS, type ProviderId } from "../../sandbox/providers/index.ts";
import { addToPath, briefLine, slotsHere, writeWrapper } from "../build_slots.ts";
import * as bunCopies from "../bun_copies.ts";
import * as orderTokens from "../order_token.ts";
import * as heavySlots from "../heavy_slots.ts";
import { buildJobsHere } from "../load/index.ts";
import { dropOldWork } from "../device/work.ts";
import { removePartials } from "../repos/index.ts";
import { applyProjectEnv, clearEnvStale, copyProjectEnv, exportable, forgetOrderVars, forgetProjectEnv, markEnvStale, orderEnvFile, orderScriptPath, orderValues, orderVar, orderVarsForSpawn, projectEntries, projectSecrets, projectVars, staleEnvProjects, writeSessionEnv } from "../secrets/env.ts";
import { changesMade, shellQuote, inOrder, writeAtomic, writeFresh, writeSynced } from "../secrets/files.ts";
import { headUtf16, homeDir, nowIso, selfArgv, tailUtf16, type Env } from "../util.ts";
import type { NodeFrame } from "../wire.ts";
import * as worktree from "../worktree/index.ts";
import { changeDetail } from "../worktree/detail.ts";
import * as clone from "../worktree/clone.ts";
import { gitFiles, hasFile, putFile, rank, readProjectFile } from "./files.ts";
import { inspect, projectsRoot, scan } from "../repos/index.ts";
import { accountKey, accountSecrets, accountSettingsEnv, envFor, geminiVars, held, keyFileOf, openaiVars, putOn, tryAccountApi } from "../actions/accounts.ts";
import { connectionKey } from "../actions/connections.ts";
import { type Given, keepSessionVariables, optionsFor, sessionVariables } from "../actions/tool_options.ts";
import { holdsSignin, signinDirFor, signinOf } from "../actions/model_signin.ts";
import { accountMovedNote, keyFallbackPrompt, signedOutNote } from "../../shared/key_fallback.ts";
import { privateByName } from "../place/endpoint.ts";
import { Keeper } from "../share/keep.ts";
import { answers, boxAnswers, serve as servePort } from "../share/serve.ts";
import { nodeTailnet } from "../sandbox/tailnet.ts";
import { handles, nodeCall, type CallContext } from "../actions/calls.ts";
import * as mcp from "../actions/mcp.ts";
import * as reach from "../mcp_reach.ts";
import { fallback as onepasswordFallback } from "../actions/onepassword.ts";
import { CallRefusal } from "../actions/refusal.ts";
import { dropLegacyProfile, signinsKept } from "../actions/signins.ts";
import * as skills from "../actions/skills.ts";
import * as state from "./state.ts";
import { Steers } from "./steers.ts";
import { Stages } from "../../shared/stages.ts";
import { toolMarks, toolsChanged } from "../../cli/agent_mcp/tools.ts";
import { tilde } from "../runner/claude/setup.ts";
import * as setup from "../worktree/setup.ts";
import { images, takesImage } from "../place/image.ts";
import * as hooks from "../worktree/hooks.ts";
import type { LaunchArea, ScreenHooks } from "../api.ts";
import * as warm from "../worktree/warm.ts";
import { beforeSetup, recordSetup } from "../worktree/outputs.ts";
import { AUTOPUSH_EVERY_MS, pushTaskBranch } from "../worktree/autopush.ts";
import { gitCommandEnv } from "../util.ts";
import { IN_MEMORY } from "./disk-ops.ts";
import { ITEMS_KEPT_MS, NodeStore, SPANS_KEPT, yieldTurn, type SessionLocal, type SessionRow } from "./store.ts";
import { Health } from "./health.ts";
import { ownHomeDir, ownHomeEnv } from "../own_homes.ts";
import { agentHomeDir, agentHomeEnv, agentHomesHere, briefLine as homeBriefLine, homeVars, intoHome, NO_XDG, prepareAgentHome, SHELL_HOME_ENV } from "../agent_home.ts";
import { killOrphans, killRecorded } from "./proc.ts";
import { briefNote, compileCacheEnv, jobsEnv } from "./share.ts";
import * as leadOnly from "../lead_only.ts";
import { hookCommand as paceHook } from "../monitor_pace.ts";
import { CLOSED_TEXT } from "../runner/host/acp.ts";
import {
  FOLDER_NOT_EMPTY,
  FOLDER_TAKEN,
  isActive,
  KEY_GONE_MARK,
  SIGNED_OUT_MARK,
  type MachineEventFrame,
  type PendingPermission,
  type RunInfo,
  type RunnerInfo,
  type SessionCallFrame,
  type SessionError,
  type SessionErrorCode,
  type SessionLaunch,
  type SessionOutput,
  type SessionReplyFrame,
  type SessionRole,
  type ThreadEvent,
  type SessionSummary,
  type ThreadItem,
  type ThreadMessage,
  type FailureClass,
} from "./types.ts";
import { GIT_TOKEN_ENV, isGithubToken, isGitToken } from "../repos/github.ts";
import { keptName } from "../../shared/repo_access.ts";

/** The order's GH_TOKEN (hub/github_app/sessions.ts) when it is one GitHub takes, not a placeholder: what the node's
 * own fetches and pushes for the order's sessions go with, so a joined machine needs no GitHub login of its own. */
function orderGithubToken(home: string, projectId: string, orderId: string, read: boolean): string | undefined {
  // For a session that only reads or reviews, the order's read token (shared/repo_access.ts), never its writer's.
  const access = read ? "read" : "write";
  const token = orderVar(home, projectId, orderId, keptName("GH_TOKEN", access));
  if (isGithubToken(token)) return token;
  // An order on GitCafe or Origin holds that host's token instead (shared/git_login.ts).
  const other = orderVar(home, projectId, orderId, keptName(GIT_TOKEN_ENV, access));
  return isGitToken(other) ? other : undefined;
}

/** Whether the session reads its order's variables as one that only reads or reviews (`SessionLaunch.repoAccess`). */
const readsOnly = (row: SessionRow): boolean => row.local.repoAccess === "read";

const SNAPSHOT_WINDOW = IN_MEMORY;
const DELTA_EVERY_MS = 100;
/** How soon a write a full disk refused is tried again. */
const REFUSED_RETRY_MS = 250;
/** A session with nothing under way that nobody asked for in this long goes from the node's memory; the file has it. */
const UNLOAD_AFTER_MS = 3600_000;
/** The calls that change nothing: their answer waits for nothing to be stored. */
const READS: ReadonlySet<string> = new Set(["window", "read_item", "read_file", "list_files", "has_file", "changes", "default_branch", "runner_info", "repo_inspect", "repo_scan", "preview_serve", "project_worktrees"]);
const FILES_FOR_MS = 30_000;
const INTERRUPT_GRACE_MS = 5_000;
/** Then how long an interrupt waits for that process to go: with the grace before it, inside the hub's wait for the answer
 * (READ_TIMEOUT_MS). */
const INTERRUPT_KILL_MS = 8_000;
const STOP_GRACE_MS = 5_000;
const EXIT_WAIT_MS = 20_000;
/** What a stopping node gives the masking under way. */
const SCRUB_STOP_MS = 3_000;
/** How long a launch waits for its session's process to start (`SessionLaunch.confirmStart`), a first install of its
 * program included: within the 120 s the hub waits for a launch's answer (executor/rules.ts PATIENCE_MS). */
const START_CONFIRM_MS = 110_000;
const PROGRESS_EVERY_MS = 10_000;
const SPANS_PER_FRAME = 256;
const WITHDRAW_WAIT_MS = 3_000;
/** How long a mode-`now` send waits for claude's answer to its stop before replying without it. */
const SEND_NOW_WAIT_MS = 2_000;
/** After a wake, how long a run's claude may say nothing before the node takes its stream as lost with the network. */
const WAKE_GRACE_MS = 60_000;
const REAP_GRACE_MS = 10_000;
/** A Monitor's deadline when its call names none, and the longest claude gives one; it may fire a minute past it. */
const MONITOR_DEFAULT_MS = 5 * 60_000;
const MONITOR_MAX_MS = 30 * 60_000;
const MONITOR_GRACE_MS = 60_000;
/** How long a command the agent runs in the background keeps its claude up, as a Monitor's longest time does: one
 * still running then (a dev server) no longer holds it, and its claude is closed with nothing said lost. */
const BACKGROUND_MS = MONITOR_MAX_MS;
/** A node that starts with Monitors lost in its restart wakes their agents once the hub has subscribed (it hands out
 * fresh GitHub tokens first), or after this long with no hub. */
const HELD_WAKE_MS = 60_000;
/** The steps prune: its first run this long after the node starts, then daily, with a pause between its batches. */
const ITEMS_PRUNE_AFTER_START_MS = 10 * 60_000;
const ITEMS_PRUNE_EVERY_MS = 24 * 3600_000;
const ITEMS_PRUNE_PAUSE_MS = 100;

/** What the agent is told when the Monitors (or commands in the background) it waited on were lost `when` its claude
 * went. */
export function monitorsLost(lost: { description?: string; command?: true }[], when: string): string {
  const named = lost.flatMap((m) => (m.description ? [`"${m.description}"`] : []));
  const noun = lost.every((m) => m.command) ? "background command" : lost.some((m) => m.command) ? "Monitor and background command" : "Monitor";
  const [what, were] = lost.length === 1 ? [`Your ${noun}`, "was"] : [`Your ${noun}s`, "were"];
  return `${named.length ? `${what} ${named.join(", ")}` : what} ${were} lost when ${when}. Check what you were waiting for again, and arm a new Monitor if you still need to wait.`;
}

const exitWords = (exit: state.ExitInfo) =>
  exit.why ??
  (exit.signal !== null
    ? `your claude process was killed (signal ${exit.signal})`
    : exit.code !== null
      ? `your claude process exited (code ${exit.code})`
      : "your claude process exited");

class Refusal extends Error {
  constructor(
    readonly code: SessionErrorCode,
    message: string,
    readonly fix?: string,
    /** How a run it fails is classed, when not `other`. */
    readonly failure?: FailureClass,
  ) {
    super(message);
  }
  toError(): SessionError {
    return { code: this.code, message: headUtf16(this.message, 2000) || "failed", ...(this.fix ? { fix: this.fix } : {}) };
  }
}
const invalid = (m: string) => new Refusal("invalid", m);
/** The class of a run that `error` failed. */
const failureOf = (error: unknown): FailureClass => (error instanceof Refusal && error.failure) || "other";
const notFound = (m: string) => new Refusal("not_found", m);
const notPorted = (op: string) =>
  new Refusal("runner_unavailable", `${op} is not ported to the Bun node yet`, "run this machine's node on the Rust fleetd for it");

/** The hub reads this refusal word for word (hub/policy `nodeHasNoProject`): never reword it. */
export const noProject = (projectId: string) => `no project ${projectId} on this machine`;
/** An id that names a file: nothing but letters, digits, `-` and `_`. */
export const pathSafe = (id: string) => /^[A-Za-z0-9_-]+$/.test(id);
const permissionItemId = (requestId: string) => `perm-${requestId}`;

/** HOME, PATH, USER, LANG and the git identity: nothing else of the node's environment reaches claude. */
export function sessionEnv(from: NodeJS.ProcessEnv = process.env): Env {
  const keys = ["HOME", "PATH", "USER", "LANG", "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"];
  return Object.fromEntries(keys.flatMap((k) => (from[k] === undefined ? [] : [[k, from[k]!]])));
}

/** `KEY=VALUE` lines; blank lines, `#` comments, an `export ` prefix and one pair of quotes allowed. */
export function parseEnvFile(text: string): [string, string][] {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .flatMap((l) => {
      const line = l.startsWith("export ") ? l.slice(7) : l;
      const eq = line.indexOf("=");
      if (eq < 0) return [];
      const key = line.slice(0, eq).trim();
      let value = line.slice(eq + 1).trim();
      const m = /^"(.*)"$|^'(.*)'$/.exec(value);
      if (m) value = m[1] ?? m[2] ?? "";
      return key ? [[key, value] as [string, string]] : [];
    });
}

export type SessionConfig = {
  bench?: BenchConfig;
  benchHooks?: import("../lead/channel.ts").LeadSocketHooks;
  /** The node home: `worktrees/`, `sessions/<id>/` and `hosts/<id>/` live here. */
  home: string;
  /** A dedicated `CLAUDE_CONFIG_DIR` for every session; undefined: the user's own claude setup. */
  configDir?: string;
  /** Optional `KEY=VALUE` lines added to every session's environment, re-read per spawn. */
  claudeEnv: string;
  baseEnv: Env;
  /** claude. */
  claudeBin: string;
  /** The command that runs fleetd: each session's host, and fleetd's MCP server and hold hook inside sessions. */
  fleetd: string[];
  boxKey?: NodeBoxKey;
  /** The node's own retries of a run that failed Overloaded or Network, after claude's: retryDelayMs's. */
  retryScheduleMs?: number[];
  /** Idle processes cost RAM: one without an active run this long is closed; the next send resumes it. */
  idleReapMs?: number;
  /** The clock a Monitor's deadline is read on; tests move it past one rather than wait it out. */
  now?: () => number;
  /** How long a node that starts waits for the hub's subscription before it wakes the agents whose Monitors were lost
   * in its restart: HELD_WAKE_MS. */
  heldWakeMs?: number;
  /** When a login Claude refused is tried again on the endpoint's free model list: first, then every: AUTH_CHECK_MS. */
  authCheckMs?: [first: number, every: number];
};

/** A refused login is tried again a minute after the refusal, then every three minutes, until it passes. */
export const AUTH_CHECK_MS: [number, number] = [60_000, 180_000];

export { RETRY_MESSAGE };

/** The provider a session's model runs on, as SessionSummary.keyFallback names it; `connection`: an endpoint a person
 * added, which runs on its own key alone, never an account's. */
const providerOfModel = (model: string): "claude" | "google" | "openai" | "xai" | "connection" =>
  isConnectionModel(model) ? "connection" : antigravity.agyModel(model) !== undefined ? "google" : codex.codexModel(model) !== undefined ? "openai" : grok.grokModel(model) !== undefined ? "xai" : "claude";

type AccountProvider = Exclude<ReturnType<typeof providerOfModel>, "connection">;

/** What a session whose person's sign-in is gone says, by provider: what happened, and what brings it back. */
const SIGNED_OUT_WORDS: Record<AccountProvider, { gone: string; fix: string }> = {
  xai: {
    gone: `The Grok ${SIGNED_OUT_MARK}.`,
    fix: `Sign in with your Grok subscription again in ${GROK_SETTINGS}.`,
  },
  claude: {
    gone: `The Claude ${SIGNED_OUT_MARK}, and the workspace's API key isn't one it may go on on here.`,
    fix: `Sign in with Claude again in ${AI_SETTINGS}, or an admin saves the workspace's API key and lets members use it: the agent then goes on by itself.`,
  },
  google: {
    gone: `The Google ${SIGNED_OUT_MARK}, and the workspace's Gemini key isn't one it may go on on here.`,
    fix: `Sign in with Google again in ${AI_SETTINGS}, or an admin saves the workspace's Gemini key and lets members use it: the agent then goes on by itself.`,
  },
  openai: {
    gone: `The ChatGPT ${SIGNED_OUT_MARK}, and the workspace's OpenAI key isn't one it may go on on here.`,
    fix: `Sign in with ChatGPT again in ${AI_SETTINGS}, or an admin saves the workspace's OpenAI key and lets members use it: the agent then goes on by itself.`,
  },
};

/** About an hour of retries (retryDelayMs): a Claude outage longer than that ends the run, which says why. */
export const MAX_RUN_RETRIES = 30;
/** How long a lead's hosted start waits before its one more try, when its box came up but it couldn't start there
 * (place/hosted.ts BoxNotReady). A task's recovery tries again itself (the hub's `sandbox` class). Tests set it. */
export const HOSTED_RETRY = { ms: 30_000 };

/** The delay before retry `attempt` (1-based): 15 s, 30 s, 1 min, then every 2 min, each ±10% by `unit` in [0, 1),
 * whole seconds. Short, so a lead is back soon after Claude is (the Nov 26 sweep waited 17 minutes on 1, 4 and 15); a
 * new message to the session doesn't wait for it at all (`#retryNow`). */
export function retryDelayMs(attempt: number, unit = Math.random()): number | undefined {
  if (attempt < 1 || attempt > MAX_RUN_RETRIES) return undefined;
  const base = Math.min(15_000 * 2 ** (attempt - 1), 120_000);
  return Math.round((base * (0.9 + 0.2 * Math.min(1, Math.max(0, unit)))) / 1000) * 1000;
}

/** Every retry's delay, each drawn with its jitter. */
const retrySchedule = () => Array.from({ length: MAX_RUN_RETRIES }, (_, i) => retryDelayMs(i + 1)!);

/** The variables that hold claude's own key or token. */
const LOGIN_VARS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"];

const retryable = (cls: FailureClass) => cls === "overloaded" || cls === "network";
/** A CLI's own words for a full disk. */
const DISK_FULL = /ENOSPC|no space left on device|out of disk space|database or disk is full/i;

const expandHome = (dir: string) => (dir === "~" ? homeDir() : dir.startsWith("~/") ? join(homeDir(), dir.slice(2)) : dir);

/** The node's session config, as the Rust node's `SessionConfig::for_node`. */
export function configFor(home: string, fleetdDirPath: string, fleetd: string[], boxKey?: NodeBoxKey): SessionConfig {
  let configured: string | undefined;
  try {
    configured = readConfig(home)?.claudeConfigDir;
  } catch {}
  const fromEnv = process.env.CLAUDE_CONFIG_DIR && expandHome(process.env.CLAUDE_CONFIG_DIR) !== join(fleetdDirPath, "claude") ? process.env.CLAUDE_CONFIG_DIR : undefined;
  const dir = (configured ?? fromEnv)?.trim();
  return {
    home,
    ...(dir ? { configDir: expandHome(dir) } : {}),
    claudeEnv: join(fleetdDirPath, "claude.env"),
    baseEnv: sessionEnv(),
    claudeBin: claude.claudeBinary(),
    fleetd,
    retryScheduleMs: retrySchedule(),
    idleReapMs: 600_000,
    ...(boxKey ? { boxKey } : {}),
  };
}

/** What every claude the node starts gets: the base environment, `claude.env`, defaults, fleetd's own values. */
export function runnerEnv(config: SessionConfig): Env {
  const env: Env = { ...config.baseEnv };
  try {
    const extra = parseEnvFile(readFileSync(config.claudeEnv, "utf8"));
    if (extra.some(([k]) => k === "ANTHROPIC_BASE_URL")) env[claude.FLEETD_ENV_SOURCE] = tilde(config.claudeEnv);
    for (const [k, v] of extra) env[k] = v;
  } catch {}
  for (const [k, v] of claude.DEFAULT_ENV) if (!(k in env)) env[k] = v;
  if (config.configDir) env.CLAUDE_CONFIG_DIR = config.configDir;
  for (const [k, v] of claude.SESSION_ENV) env[k] = v;
  return env;
}

/** fleetd's settings overlay (`--settings`), which claude ranks above the user's own settings. */
export function settingsOverlay(
  extraEnv: Env,
  skillOverrides: Record<string, string>,
  helperModel: string,
  ask: string[],
  fast: boolean,
  heavyLsp: boolean,
  holdHook: string,
  memoryNote?: string,
  compact: Record<string, unknown[]> = {},
  paceHook?: string,
  leadOnlyHook?: ReturnType<typeof leadOnly.hook>,
): string {
  const env: Record<string, string> = { ...claude.subagentsOffSettingsEnv(), ...extraEnv };
  env.DISABLE_AUTOUPDATER = "1";
  env[claude.HELPER_MODEL_ENV] = helperModel;
  env[claude.AUTO_MEMORY_OFF_ENV[0]] = claude.AUTO_MEMORY_OFF_ENV[1];
  const overlay: Record<string, unknown> = {
    env,
    permissions: { deny: claude.ALWAYS_DISALLOWED, ...(ask.length ? { ask } : {}) },
    autoMemoryEnabled: false,
    // fleetd's own hooks below hold whatever a repo's or the person's own settings say: a `disableAllHooks: true`
    // there would switch off the update hold, what a compaction keeps and an agent's refusals with them, and the
    // settings claude is passed outrank those files. A person's own hooks run in a session too, then.
    disableAllHooks: false,
    hooks: {
      PreToolUse: [
        { matcher: "*", hooks: [{ type: "command", command: holdHook, timeout: 6 * 3600 }] },
        // A Monitor's lines wake the agent at most once a minute (../monitor_pace.ts).
        ...(paceHook ? [{ matcher: "Monitor", hooks: [{ type: "command", command: paceHook, timeout: 30 }] }] : []),
        // An agent of a bot that asks leaves a custom connection's sends to its lead (../lead_only.ts): only a tool
        // whose name could be one reaches the hook.
        ...(leadOnlyHook ? [leadOnlyHook] : []),
      ],
      // A process the session's memory cap killed: claude reads which and why beside the next tool result.
      ...(memoryNote
        ? Object.fromEntries(
            (["PostToolUse", "PostToolUseFailure"] as const).map((event) => [event, [{ matcher: "*", hooks: [{ type: "command", command: memoryHook(memoryNote, event), timeout: 10 }] }]]),
          )
        : {}),
      // claude's summary keeps what the role works from (../runner/claude/compact.ts).
      ...compact,
    },
  };
  if (Object.keys(skillOverrides).length) overlay.skillOverrides = skillOverrides;
  if (fast) overlay.fastMode = true;
  if (!heavyLsp) overlay.enabledPlugins = Object.fromEntries(claude.HEAVY_LSP_PLUGINS.map((p) => [p, false]));
  return `${JSON.stringify(overlay)}\n`;
}

const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

/** The hosted provider a place names (the hub's slot board: "local" or a provider), or undefined for this machine. On
 * the hub's runner, which runs nothing on its machine, the provider it puts a session in otherwise. */
const hostedOf = (place: string | undefined): ProviderId | undefined =>
  (PROVIDERS as readonly string[]).includes(place ?? "") ? (place as ProviderId) : runnerProvider();

/** What the hub's runner says of its Claude Code: the one every hosted box's template installs, at the version fleetd
 * was tested with, on the Claude account the hub sealed to it. None held: no agent of its starts, and the person reads
 * why. A machine's own login never comes into it (there is none). An account whose `endpoint` is plainly private (a
 * tailnet or LAN gateway) while the team's tailnet is off (`tailnet`) says what to do: hosted boxes reach no such
 * endpoint until Tailscale is connected. */
export function runnerClaude(account: ClaudeAccount | undefined, endpoint?: string, tailnet = false): RunnerInfo {
  const info: RunnerInfo = { runner: "claude", version: `${claude.TESTED} (Claude Code)`, supported: claude.SUPPORTED, versionOk: true, conformanceOk: true, login: "logged_out" };
  if (account) {
    const on = { ...info, login: "logged_in" as const, loginKind: account.kind === "hub" ? ("api_key" as const) : ("subscription" as const) };
    if (endpoint === undefined || tailnet || !privateByName(endpoint)) return on;
    return {
      ...on,
      problem: `the workspace's Claude endpoint ${endpoint} is on a private network, which hosted sandboxes reach only on the team's tailnet. Fix: connect Tailscale in Connections`,
    };
  }
  return {
    ...info,
    problem:
      "agents in hosted sandboxes run on a Claude account, and none reaches them. Fix: connect the workspace's API key or your Claude subscription in Settings",
  };
}

/** The PreToolUse hook: free while there is no hold, `fleetd update-hold` while there is one (node/hold.rs). */
export const holdHook = (fleetd: string[], home: string) => {
  const hold = quote(join(home, "update", "hold"));
  return `test -e ${hold} || exit 0; exec ${fleetd.map(quote).join(" ")} update-hold ${hold}`;
};

/** Whether a profile's model runs on another program than Claude Code, with no Claude transcript. */
const offClaudeModel = (model: string) => providerOfModel(model) !== "claude";

/** Which of fleetd's tools a session's agent-mcp lists; none for a plain thread. */
const toolsRole = (role: SessionRole) => (role === "lead" || role === "assistant" ? "lead" : role === "worker" ? "worker" : undefined);

/** In a session's directory, for one on OpenCode: its home, and its conversation's id. */
const opencodeHome = (dir: string) => join(dir, "opencode");
const OPENCODE_STATE = "opencode-session";

/** In a session's directory: the marks of fleetd's tools its claude started with (cli/agent_mcp/tools.ts `toolMarks`). */
const TOOLS_FILE = "tools.json";
const PRIVATE = { recursive: true, mode: 0o700 };
/** What an agent hears first in its next turn when its worktree's packages and build output went meanwhile. */
const OUTPUTS_GONE = "fleetd: Installed packages and build output in your worktree were removed to free disk space: install them again before running checks.";
/** The same of a worktree made again at its place, which has neither; what a setup brings back is the agent's to see. */
const recreatedBare = (setup: boolean) =>
  `Installed packages and build output are gone too: install ${setup ? "whatever setup doesn't bring back" : "them again"} before running checks.`;
/** How long until a writer still idle is looked at again for output to free (`freeWaiting`). */
const LOOK_AGAIN_MS = 60 * 60_000;

/** The session's `--mcp-config` entry for fleetd's own MCP server; none for a plain thread. */
export function fleetdServer(fleetd: string[], role: SessionRole, sock: string, sessionId: string, local: Pick<SessionLocal, "cwd" | "branch" | "systemPrompt">) {
  const arg = toolsRole(role);
  if (!arg) return undefined;
  const env: Record<string, string> = { FLEETD_NODE_SOCK: sock, FLEETD_THREAD_ID: sessionId };
  if (arg === "worker" && local.branch && writerBase(local.systemPrompt)) env[CODE_CHECKOUT] = local.cwd;
  return { type: "stdio", command: fleetd[0], args: [...fleetd.slice(1), "agent-mcp", "--role", arg], alwaysLoad: true, env };
}

/** The session's `--mcp-config` entry for a server that signs in with OAuth: `fleetd mcp-relay`, which asks the node
 * for the server's current token at each request (actions/mcp_relay.ts). */
export const relayServer = (fleetd: string[], sock: string, sessionId: string) => (server: string): Record<string, unknown> => ({
  type: "stdio",
  command: fleetd[0],
  args: [...fleetd.slice(1), "mcp-relay", "--server", server],
  env: { FLEETD_NODE_SOCK: sock, FLEETD_THREAD_ID: sessionId },
});

const scratchName = (sessionId: string) => createHash("sha256").update(sessionId).digest("hex").slice(0, 16);
/** The session whose scratch dir `row` uses: the one it took over (`scratchOf`), else its own. */
const scratchOwner = (row: SessionRow) => row.local.scratchOf ?? row.summary.sessionId;
const storageOwner = (row: SessionRow) => `session:${scratchOwner(row)}`;

/** A bot's variables, those of them that are secret, and the names of these. */
type ProjectEnv = { project: [string, string][]; secrets: [string, string][]; secretNames: ReadonlySet<string> };

/** One live session's process, through its host. */
type Live = {
  generation: number;
  pid: number;
  link: HostLink;
  lastActive: number;
  /** Someone asked the process's run to end: an exit then interrupts rather than fails the run. */
  ending?: state.EndCause;
  /** A shutdown was sent: a new command waits for the exit and respawns. */
  closing: boolean;
  /** Closed between turns for fleetd's updated tools (`#takeNewTools`): the run that asked waits for the next start,
   * as does any recorded meanwhile, so its exit ends none. */
  between?: boolean;
  /** Its resume for fleetd's updated tools was declined, and the log said why (`#takeNewTools`). */
  declined?: boolean;
  exited: Promise<void>;
  markExited: () => void;
  secrets: [string, string][];
  /** claude's user-message uuid → fleetd run id, for node retries sent under a fresh uuid. */
  aliases: Map<string, string>;
  /** The run the node interrupted because claude said nothing after the machine woke: it ends as a network failure,
   * so the node's retry resumes it. */
  slept?: string;
  /** The marks of the fleetd tools its claude started on (null: not known) until TOOLS_FILE says them. */
  toolMarks?: Record<string, string> | null;
  /** Its process died under a turn: that turn's end came, its `Exited` follows. A new message waits for the next start. */
  died?: boolean;
  /** A full disk refused one of the node's writes since the last run ended: what its CLI died of too. */
  diskFull?: boolean;
  /** Its tool calls running now, by tool_use id: while there is one, it is mid-step. */
  tools: Set<string>;
  /** Until when each Monitor it armed may still fire (epoch ms): it isn't reaped before the last of them. */
  watching: Map<string, number>;
  /** Queued runs explicitly withdrawn via `withdraw` (`by_stop: false`), so their end doesn't re-queue their message. */
  withdrawn: Set<string>;
  /** Queued runs the node withdrew with a stop (`#stopTurn`): dropped by the stop, not by `withdraw`. */
  stopped: Set<string>;
  /** The account the process was started for (`planOf` its row then, before any fallback to the workspace's key): a run
   * for another never goes to it (`#onItsAccount`). */
  account?: ClaudeAccount;
  /** What the process really runs on (`paidOf`), for its runs' spans; none for one a node from before this started. */
  paid?: "key" | "plan" | undefined;
};

/** Whether `done` holds within `ms`. */
async function within(done: () => boolean, ms: number): Promise<boolean> {
  for (const until = Date.now() + ms; !done(); await Bun.sleep(25)) if (Date.now() >= until) return false;
  return true;
}

/** Whether an end should keep unstarted queued runs in `local.unsent`: crashes, node restarts, and watchdog interrupts — never a person's Stop or an explicit session stop. */
const preservesQueued = (cause: state.EndCause | undefined) =>
  cause !== undefined &&
  (cause.kind !== "requested" || cause.why === "watchdog" || cause.why === "interrupted through fleetd");

type Change = {
  row: SessionRow;
  runs: RunInfo[];
  events: ThreadEvent[];
  steers: Steers;
  at: string;
  announce: boolean;
};

/** The same Claude account: none is the machine's own login. */
const sameAccount = (a: ClaudeAccount | undefined, b: ClaudeAccount | undefined) =>
  (a === undefined ? undefined : accountKey(a)) === (b === undefined ? undefined : accountKey(b));

/** The account a session's turns run on, on its own provider (none: the machine's own sign-in). */
const planOf = (row: SessionRow): ClaudeAccount | undefined => {
  const provider = providerOfModel(row.summary.model);
  if (provider === "connection") return undefined;
  return provider === "claude" ? (row.local.claudeAccount as ClaudeAccount | undefined) : (row.local.modelAccount as ModelAccount | undefined)?.account;
};

/** Whether a process started for `row` runs on the workspace's key (`teamKey`: an Antigravity one was given it with no
 * account chosen) or an added endpoint's, or on a person's account. Undefined on the machine's own sign-in or key: whose
 * it is and what it bills isn't known. */
const paidOf = (row: SessionRow, teamKey = false): "key" | "plan" | undefined => {
  const provider = providerOfModel(row.summary.model);
  const account = planOf(row);
  if (account) return account.kind === "hub" ? "key" : "plan";
  // With no account chosen, Codex and Grok run on the workspace's key alone.
  return provider === "claude" || (provider === "google" && !teamKey) ? undefined : "key";
};

/** The session goes on on run `runId`'s account (`runAccounts`) from its next start, with that turn's leave to go on on
 * the workspace's key, never the account it leaves's: Claude resumes its conversation there; Antigravity and Codex open
 * a new one (`newConversation`), as theirs stays with the account it ran on. */
function takeAccount({ row }: Change, runId: string): void {
  const [, account, fallback] = row.local.runAccounts?.find(([run]) => run === runId) ?? [];
  if (account === undefined) return;
  delete row.summary.keyFallback;
  if (fallback) row.local.keyFallback = true;
  else delete row.local.keyFallback;
  const provider = providerOfModel(row.summary.model);
  if (provider === "claude") row.local.claudeAccount = account;
  else if (provider !== "connection") {
    row.local.modelAccount = { provider, account } satisfies ModelAccount;
    row.local.newConversation = true;
  }
}

function pausedLegacy({ row, runs }: Change): RunInfo[] {
  const held = row.local.legacyWaiting;
  return held ? runs.filter(run => run.status === "failed" && run.failure?.class === "sandbox" && !run.startedAt && held.ids.includes(run.id)) : [];
}

function joinedRuns(runs: RunInfo[], runId: string): RunInfo[] {
  return runs.filter(run => run.joinedTo === runId && isActive(run.status));
}

function markFailed(change: Change, run: RunInfo, cls: FailureClass, message: string): void {
  run.status = "failed";
  run.endedAt = change.at;
  run.failure = { class: cls, message: headUtf16(message, 4000) || "failed", retries: 0 };
  run.end = state.failureEnd(run.failure);
  if (cls === "sandbox" && change.row.local.setup) change.row.local.setupPending = true;
}

export class SessionService {
  readonly #bench: BenchConfig | undefined;
  readonly #offlinePending = new Map<string, BenchTurn>();
  readonly #pendingCheckouts?: PendingCheckouts;
  readonly #verifying = new Map<string, BenchTurn>();
  readonly #benchSends = new Map<string, { runId: string; dispatched: Promise<void> }>();
  readonly store: NodeStore;
  readonly config: SessionConfig;
  #outlet: ((frame: NodeFrame) => void) | undefined;
  #subscribed = false;
  /** The snapshot being read for the hub's subscription, and the events since, which go after it. */
  #reading: { held: MachineEventFrame[] } | undefined;
  /** The newest rewrite of each project's sessions' variables (`#refreshProjectEnv`). */
  readonly #envRefresh = new Map<string, object>();
  #followed = new Set<string>();
  #live = new Map<string, Live>();
  #generation = 0;
  #stopping = false;
  #active = new Set<string>();
  #announced = new Map<string, number>();
  #spawning = new Map<string, Promise<unknown>>();
  /** Worktree removals under way, by storage owner; aborted by an interrupt, as its agent goes on again (`#interrupt`). */
  #removing = new Map<string, AbortController>();
  /** The clean-up `freeWaiting` has under way. */
  #freeing: { owner: string; woken: AbortController; done: Promise<unknown> } | undefined;
  /** `freeWaiting` is going through the sessions. */
  #looking = false;
  /** When `freeWaiting` last looked at a session. */
  #looked = new Map<string, number>();
  #releasing = new Map<string, Promise<SessionOutput>>();
  #takeovers = new Map<string, string[]>();
  /** What a start's `#spec` left out of its MCP servers, for the note its `#spawn` sends ahead (../mcp_reach.ts). */
  #mcpSkipped = new Map<string, string>();
  /** Sessions launched ahead (`SessionLaunch.ahead`) whose claude is still starting: a send meanwhile joins that start. */
  #ahead = new Set<string>();
  readonly #masking = new Masking();
  /** The sessions whose conversations are being masked (`#scrubTranscript`). */
  readonly #scrubs = new Map<string, Promise<unknown>>();
  /** Launches under way, by session: a retry that comes while one fetches or makes its worktree shares its outcome. */
  #launching = new Map<string, { result: Promise<SessionOutput>; assignment?: string; from?: string }>();
  #files = new Map<string, { at: number; paths: string[] }>();
  readonly #health = new Health();
  #probing: Promise<RunnerInfo> | undefined;
  #prober: ReturnType<typeof setTimeout> | undefined;
  /** The next try of a login Claude refused (`#checkLogin`). */
  #loginCheck: ReturnType<typeof setTimeout> | undefined;
  #itemsPruner: ReturnType<typeof setTimeout> | undefined;
  /** Sessions whose Monitors were lost in the restart before this node, woken at the hub's subscription. */
  #held: string[] = [];
  #heldTimer: ReturnType<typeof setTimeout> | undefined;
  #limits = new Map<string, LoginLimit>();
  #spans = { enabled: false, sent: 0 };
  #flushing = false;
  #spansWanted = false;
  #onRunning: ((n: number) => void)[] = [];
  #reaper: ReturnType<typeof setInterval> | undefined;
  #warmPruner: ReturnType<typeof setInterval> | undefined;
  #autoPusher: ReturnType<typeof setInterval> | undefined;
  #pushing = new Map<string, Promise<void>>();
  /** Called for each step stored as completed or failed (node.area("items")). */
  onItemEnded: ((sessionId: string, item: ThreadItem) => void) | undefined;
  monitorRelay?: Pick<LeadRelay, "call">;
  /** What the node's areas add to a lead's or a worker's launch (node.area("launch")). */
  launch: Pick<LaunchArea, "env" | "pluginDirs" | "ended"> | undefined;
  /** What the node's screens are told of its sessions, and asked (node/browser's; Rust's browser `SessionHooks`). */
  screens: ScreenHooks | undefined;
  /** Sessions whose worktree setup still runs: a send waits for it; true once the brief went to claude. */
  #settingUp = new Map<string, Promise<boolean>>();
  /** Ends a session's running setup (its command killed), and the run it is for: only that run's interrupt ends it. */
  #setupCancel = new Map<string, { runId: string; abort: AbortController }>();
  /** Node retries done per run. */
  #retries = new Map<string, number>();
  /** Sends (including retries) not yet handed to a host. An older host exiting cannot close them. */
  #dispatching = new Set<string>();
  /** Sessions whose skills folder is being written again for a message, until it is and each call that came meanwhile has
   * had its turn (`#call`). */
  #skillsUnder = new Map<string, Promise<void>>();
  /** Node retries waiting out their delay, by run: a new message to the session sends its retry at once (`#retryNow`). */
  #retryWaits = new Map<string, { sessionId: string; timer: ReturnType<typeof setTimeout>; fire: () => void }>();
  /** This node's claude refused `--append-system-prompt-file`: until the node restarts, every start passes a session's
   * standing rules at the head of the message it starts with instead. */
  #noPromptFile = false;
  /** Mode-`now` sends waiting on claude's answer to their stop, by run id. */
  #sendNowWaiters = new Map<string, (outcome: string) => void>();
  /** Withdraws waiting on claude's answer, by run id. */
  #withdrawWaiters = new Map<string, (cancelled: boolean) => void>();

  readonly storage: Storage;
  #storageTimer?: ReturnType<typeof setInterval>;
  #storageScan: Promise<void> | undefined;
  #nextCachePrune = 0;
  /** Whether what the nodes before this one left is claimed (`#claimKept`). */
  #claimed = false;

  storageOwners(): string[] {
    return this.storage.sessions(32, this.#now()).map((id) => this.#takeovers.get(id)?.at(-1) ?? id);
  }

  #releaseRetired(): Promise<void> {
    return this.storage.releaseRetired(id => this.#storageBusy(id));
  }

  #storageBusy(id: string): boolean {
    return (this.#takeovers.get(id) ?? [id]).some(session =>
      this.#usingScratch(session) || keepsOpen(hostDir(this.home, session), this.#now()));
  }

  #usingScratch(id: string): boolean {
    return this.#live.has(id) || this.#spawning.has(id) || this.#settingUp.has(id) || this.#launching.has(id) || this.#held.includes(id)
      || this.screens?.holdsScreen(id) === true || (this.store.loaded(id) && (this.store.runs(id).some(run => isActive(run.status))
      || !!this.store.session(id)?.local.monitors?.some(watch => watch.untilMs > this.#now())));
  }

  #checking(row: SessionRow): boolean {
    if (!row.local.branch || !row.local.baseRef || row.local.hosted) return false;
    const dir = setup.gitDir(row.local.cwd);
    if (!dir || !existsSync(join(dir, CHECK_PID_FILE))) return false;
    const live = this.#live.get(row.summary.sessionId);
    return !!recordedCheck(dir, readPrePush(row.local.cwd), live?.pid ?? 0, live?.link.registration.marker ?? "");
  }

  async #writerBusy(row: SessionRow, ended = false): Promise<boolean> {
    if (!row.local.branch || row.local.hosted || keepsOpen(hostDir(this.home, row.summary.sessionId), this.#now())) return false;
    const name = scratchName(scratchOwner(row));
    const paths = [agentHomeDir(this.home, name), join(this.home, "tmp", name)];
    const host = this.#live.get(row.summary.sessionId)?.link.registration;
    return scratchBusy(paths, ended ? 500 : 0, row.local.cwd, host, ended);
  }

  private constructor(store: NodeStore, config: SessionConfig) {
    this.#bench = config.bench ?? benchConfig();
    if (this.#bench) this.#pendingCheckouts = new PendingCheckouts(store.ledger);
    this.store = store;
    this.config = config;
    this.storage = new Storage(config.home, store.ledger);
  }

  get offlineBench() { return !!this.#bench?.offlineSocket; }

  /** Opens the service over `<home>/sessions.sqlite`, settling what a previous node left: sessions whose host still
   * runs are re-adopted; the active runs of the rest close as interrupted. */
  static async start(config: SessionConfig): Promise<SessionService> {
    mkdirPrivate(config.home);
    const service = new SessionService(await NodeStore.open(join(config.home, "sessions.sqlite")), config);
    setTranscriptKeeper((id, bring) => service.#scrubTranscript(id, bring));
    const hosts = join(config.home, "hosts");
    const adopted = new Set<string>();
    // The hosts of re-adopted sessions: the orphan sweep spares them, everything under them and every process carrying
    // their sessions' markers, as it finds them then.
    const adoptedHosts: number[] = [];
    const refreshed: Promise<void>[] = [];
    // Sessions whose claude went with the last node while a Monitor of theirs was kept: woken once the sweep below is
    // done, or it would stop the host each wake starts.
    const lost: string[] = [];
    if (service.offlineBench) {
      if ((await service.store.sessionIds()).length) throw invalid("Offline Bench requires a fresh node");
      return service;
    }
    for (const row of service.store.unsettled()) {
      const id = row.summary.sessionId;
      if (row.local.scratchOf && !row.local.takeoverFailed && (row.local.started || row.summary.latestRun || row.local.unsent))
        service.#takeOver(row.local.scratchOf, id);
      // A wake for lost Monitors the last node recorded but never got to claude: the agent still hasn't been told.
      const active = row.summary.activeRunId;
      const unsent = active?.startsWith(`${id}-monitor-lost-`) && service.store.runs(id).some((r) => r.id === active && (r.status === "queued" || r.status === "starting"));
      if (row.local.pid) {
        const dir = join(hosts, id);
        const place = placeAt(dir);
        try {
          const link = await place.adopt(dir);
          const needsMask = link && !link.registration.liveOrderMask && row.local.orderId && hostedOf(row.local.hosted) === undefined && !offClaudeModel(row.summary.model);
          const needsDone = link && !link.registration.doneAtLastEvent && hostedOf(row.local.hosted) === undefined && isConnectionModel(row.summary.model);
          const outdated = needsMask || needsDone || (link && service.#codexNeedsShellPolicy(id, row));
          if (outdated) console.log(`${nowIso()} INFO a host without ${needsMask ? "live Claude order masking" : needsDone ? "the current OpenCode relay" : "the current Codex shell policy"} is stopped, not re-adopted {"sessionId":"${id}"}`);
          if (link && link.pid === row.local.pid && existsSync(row.local.cwd) && !outdated && !service.#gated(row)) {
            refreshed.push(service.#adopt(row, link));
            adopted.add(id);
            const host = readRegistration(dir)?.hostPid;
            if (host) adoptedHosts.push(host);
            console.log(`${nowIso()} INFO re-adopted a session that ran on through the restart {"sessionId":"${id}","pid":${link.pid}}`);
            continue;
          }
          await link?.detach();
        } catch {}
        if (existsSync(dir)) await place.stop(dir);
      }
      if (row.local.pid && row.local.pidStart) await killRecorded(row.local.pid, row.local.pidStart, id, leadSocketPath(service.home), INTERRUPT_GRACE_MS);
      if (row.local.pid || row.summary.activeRunId || row.summary.pendingPermission) service.#settleRestarted(id);
      if (row.local.legacyWaiting) lost.push(id);
      // Idle, waiting on a Monitor that went with the last node's claude: nothing else would wake it. One kept on the
      // row never told the agent it ended (only a turn after its notice drops it, or after its time ran out), so its
      // deadline passing while the node was away doesn't matter: the agent still waits for it. It stays on the row
      // until the wake's turn starts, so a node gone again before then wakes it at its own start. One mid-run goes:
      // that run's recovery resumes claude, which says itself its Monitor didn't finish.
      const armed = row.local.monitors ?? [];
      if (armed.length && (!active || unsent)) {
        service.update(id, (c) => void (c.row.local.monitors = armed.map((m) => ({ ...m, ended: true as const }))));
        lost.push(id);
      } else if (armed.length) service.update(id, (c) => void delete c.row.local.monitors);
    }
    const stopped = await sweep(hosts, adopted);
    if (stopped) console.warn(`${nowIso()} WARN stopped sessions' hosts no session runs on {"stopped":${stopped}}`);
    const reaped = await reapLeaked(hosts);
    if (reaped) console.warn(`${nowIso()} WARN ended what local VMs left running: agents run on this machine now {"ended":${reaped}}`);
    // The rest of what the VMs left (their tools, disks and homes), now that each one's transcript is back here.
    const vmLeft = sweepVm(config.home);
    if (vmLeft) console.log(`${nowIso()} INFO removed what local VMs left on this machine {"entries":${vmLeft}}`);
    const killed = await killOrphans(config.home, { hosts: adoptedHosts, sessions: adopted, known: (ids) => service.store.known(ids) });
    if (killed) console.warn(`${nowIso()} WARN killed processes sessions of a previous node left running {"killed":${killed}}`);
    else if (process.platform === "linux") console.log(`${nowIso()} INFO swept processes sessions of a previous node left running {"killed":0}`);
    await service.storage.setAside();
    await Promise.all(refreshed);
    const temp = process.env.TMPDIR;
    if (temp?.startsWith(join(config.home, "own-tmp") + "/") && /^[a-f0-9-]{36}$/.test(temp.split("/").at(-1)!))
      service.storage.claim(temp, "node-temp", `node:${process.pid}`);
    // Behind the link: a machine keeps thousands of folders and sessions, and going through them takes minutes.
    service.#nextCachePrune = service.#now() + 10 * 60_000;
    service.#storageTimer = setInterval(() => void service.housekeep(), 60_000);
    void removePartials(homeDir()).then((partials) => {
      if (partials) console.log(`${nowIso()} INFO removed clones a previous node left half done {"removed":${partials}}`);
    });
    service.#reaper = setInterval(() => service.reapIdle().catch(console.warn), Math.min(60_000, Math.max(1_000, service.#idleReapMs / 4)));
    // Once a day every checkout's warm builds are pruned to node.json's `warmBuilds`.
    service.#warmPruner = setInterval(() => void warm.prune(config.home, warm.keep(config.home)), warm.PRUNE_EVERY_MS);
    // Periodically push active writers' own task branches so a machine dropping loses no committed work.
    service.#autoPusher = setInterval(() => void service.#autoPush(), AUTOPUSH_EVERY_MS);
    // Once a day what the database needn't keep goes, the first a while after the node starts.
    const pruneItems = (after: number) => {
      service.#itemsPruner = setTimeout(() => {
        void service
          .pruneItems()
          .catch((error) => console.warn(`${nowIso()} WARN steps not pruned: ${(error as Error).message}`))
          .finally(() => !service.#stopping && pruneItems(ITEMS_PRUNE_EVERY_MS));
      }, after);
    };
    pruneItems(ITEMS_PRUNE_AFTER_START_MS);
    // The runner is probed now, and again every 15 s while it can't run sessions.
    service.#scheduleProbe();
    service.#held = lost;
    if (lost.length) service.#heldTimer = setTimeout(() => service.#wakeHeld(), config.heldWakeMs ?? HELD_WAKE_MS);
    return service;
  }

  /** One pass over what this machine keeps, a little at a time beside the node's other work: folders on their way out,
   * those of ended tasks, and at the node's first pass those a node before it left. A pass under way is shared. */
  housekeep(): Promise<void> {
    return (this.#storageScan ??= this.#housekeep().catch(console.warn).finally(() => {
      this.#storageScan = undefined;
    }));
  }

  async #housekeep(): Promise<void> {
    const stopping = () => this.#stopping;
    // First what a node before this one had no time to finish: the files may hold a removed secret.
    if (!this.#claimed) for (const projectId of staleEnvProjects(this.home)) await (await this.#refreshProjectEnv(projectId)).stopped;
    await this.storage.reconcile(stopping);
    if (!this.#claimed) {
      await this.#claimKept();
      await dropOldWork(this.home, stopping);
      this.#claimed = !this.#stopping;
    }
    if (this.#stopping) return;
    await this.#releaseRetired();
    this.store.unload((id) => this.#usingScratch(id), Date.now() - UNLOAD_AFTER_MS);
    if (this.#stopping || this.#now() < this.#nextCachePrune) return;
    this.#nextCachePrune = this.#now() + 6 * 3600_000;
    await this.storage.pruneBunCaches(async (ids) => {
      await Promise.all(ids.map((id) => this.store.load(id)));
      return this.#stopping || ids.some((id) => {
        const row = this.store.session(id);
        return !row || this.#storageBusy(id) || this.#checking(row);
      });
    });
  }

  /** Claims the folders of a node from before folders had owners. */
  async #claimKept(): Promise<void> {
    const { home } = this;
    const claim = (path: string, kind: "scratch" | "home" | "worktree" | "bun-cache", owner: string) => {
      if (!existsSync(path) || this.storage.entry(path)) return;
      try { this.storage.claim(path, kind, owner); } catch (error) { console.warn(`Storage kept ${path}: ${error}`); }
    };
    const cacheProjects = new Set(this.store.projects().map(project => project.projectId));
    for await (const row of this.store.sessions()) {
      if (this.#stopping) return;
      if (clone.onVolume(home, row.local.cwd)) cacheProjects.add(row.summary.projectId);
      const owner = storageOwner(row);
      const name = scratchName(scratchOwner(row));
      claim(join(home, "tmp", name), "scratch", owner);
      claim(agentHomeDir(home, name), "home", owner);
      if (row.local.baseRef) claim(row.local.cwd, "worktree", owner);
    }
    if (this.#stopping || !clone.mounted(home)) return;
    for (const project of cacheProjects) {
      if (!pathSafe(project)) continue;
      const dir = join(home, "worktrees", ".cow", project);
      claim(join(dir, ".bun-cache"), "bun-cache", `bun-cache:${dir}`);
    }
  }

  /** Wakes, once, each session whose Monitors were lost in the restart before this node: only after the hub has
   * subscribed (which happens after `beforeSubscribe` has stopped any moved/stale threads and renewed GitHub tokens). */
  #wakeHeld(): void {
    clearTimeout(this.#heldTimer);
    if (!this.#subscribed || this.#reading) return;
    for (const id of this.#held.splice(0)) {
      const row = this.store.session(id);
      if (row?.local.legacyWaiting) {
        this.#restartLegacy(id);
        continue;
      }
      const armed = row?.local.monitors ?? [];
      if (!row || !armed.length || row.summary.activeRunId) continue;
      this.#wakeLost(id, armed, "this machine's fleetd node restarted");
    }
  }

  /** Takes over a session that ran on; done once its `env.sh` is written again. */
  #adopt(row: SessionRow, link: HostLink): Promise<void> {
    const id = row.summary.sessionId;
    const live = this.#newLive(link, this.#secrets(row));
    live.account = planOf(row);
    live.paid = row.local.paid;
    for (const [uuid, runId, attempt] of row.local.retryAliases ?? []) {
      live.aliases.set(uuid, runId);
      if (attempt) {
        const owner = this.store.run(id, runId)?.joinedTo ?? runId;
        this.#retries.set(owner, attempt);
      }
    }
    // Its Monitors run on with it, and hold it from the reaper as before.
    for (const m of row.local.monitors ?? []) live.watching.set(m.id, m.untilMs);
    this.#live.set(id, live);
    // Its `env.sh` is as this node writes it from its next command on: one a node from before agents had homes of their
    // own wrote names the person's (../agent_home.ts).
    const refreshed = this.#refreshEnv(row, this.#projectEnv(row.summary.projectId));
    // A previous run may still be in backoff. It is active in the summary, but it does not own
    // the host's next text. Resume each delayed retry only if it hasn't been dispatched yet.
    for (const wait of row.local.retryWaits ?? []) {
      this.#retries.set(wait.runId, wait.attempt);
      this.#resend(id, wait.runId, Math.max(0, wait.atMs - Date.now()), wait.unread);
    }
    void this.#pump(id, live, row.local.pumpRunId ?? row.summary.activeRunId, new Set(row.local.stoppedRetryIds));
    this.update(id, () => {});
    return refreshed;
  }

  #settleRestarted(id: string): void {
    this.update(id, (c) => {
      const runs = this.#hostRuns(c, { kind: "node_restarted" });
      this.#preserveQueuedRuns(id, { ...c, runs }, { kind: "node_restarted" });
      state.closeOut(runs, { kind: "node_restarted" }, c.at);
      this.#cancelPending(c);
      delete c.row.local.pid;
      delete c.row.local.pidStart;
    });
  }

  #newLive(link: HostLink, secrets: [string, string][]): Live {
    let markExited!: () => void;
    const exited = new Promise<void>((r) => (markExited = r));
    link.gate = (write) => this.store.saved(write);
    return { generation: ++this.#generation, pid: link.pid, link, lastActive: Date.now(), closing: false, exited, markExited, secrets, aliases: new Map(), tools: new Set(), watching: new Map(), withdrawn: new Set(), stopped: new Set() };
  }

  /** The original user message stays unchanged for deduplication. A known-unread retry also
   * needs every input the node attached to it, with the original tags still bound to that run. */
  #unreadInput(id: string, runId: string): string | undefined {
    return this.store.session(id)?.local.carriedInputs?.find((input) => input.runId === runId)?.text ?? this.store.message(id, runId)?.text;
  }

  #keepUnsent(c: Change, run: RunInfo, text: string): void {
    const local = c.row.local;
    const prior = local.unsent?.length ? local.unsentRunIds : [];
    local.unsentRunIds = !prior || run.carriedRunIds === null ? null : [...prior, ...(run.carriedRunIds ?? []), run.id];
    (local.unsent ??= []).push(text);
    c.steers.hold(run.id);
  }

  /** Keeps a queued run's message in `local.unsent` so the next send (e.g. a cut-off recovery wake) delivers it. */
  #preserveQueuedRun(id: string, c: Change, run: RunInfo): void {
    const text = this.#unreadInput(id, run.id);
    if (text) this.#keepUnsent(c, run, text);
  }

  /** Preserves every queued run's message in ordinal order before `closeOut` ends them, for crashes, node restarts and watchdog interrupts. */
  #preserveQueuedRuns(id: string, c: Change, cause: state.EndCause, withdrawn?: ReadonlySet<string>): void {
    if (!preservesQueued(cause)) return;
    const queued = c.runs.filter((r) => r.status === "queued" && !withdrawn?.has(r.id)).sort((a, b) => a.ordinal - b.ordinal);
    for (const run of queued) this.#preserveQueuedRun(id, c, run);
  }

  /** The node's retry delays: the config's, else retryDelayMs's, each drawn with its jitter. */
  get #retrySchedule(): number[] {
    return this.config.retryScheduleMs ?? retrySchedule();
  }

  get #idleReapMs(): number {
    return this.config.idleReapMs ?? 600_000;
  }

  #now(): number {
    return (this.config.now ?? Date.now)();
  }

  get home(): string {
    return this.config.home;
  }

  /** What the calls outside sessions (../actions/calls.ts) need of the service. */
  get #calls(): CallContext {
    return {
      home: this.home,
      ...(this.config.boxKey ? { boxKey: this.config.boxKey } : {}),
      claudeBin: this.config.claudeBin,
      projectRoot: (projectId) => this.#projectRoot(projectId),
      sessionCwd: (sessionId) => this.sessionCwd(sessionId),
      sessionScratch: (sessionId) => this.sessionScratch(sessionId),
      runnerEnv: () => runnerEnv(this.config),
      send: (frame) => this.#outlet?.(frame),
      accountChanged: () => this.reprobe(),
    };
  }

  /** How many sessions have an active run (the sleep inhibitor, the heartbeat's busy). */
  running(): number {
    return this.#active.size;
  }

  onRunning(fn: (n: number) => void): void {
    this.#onRunning.push(fn);
  }

  /** The claude.ai usage windows sessions last saw, for the heartbeat. */
  loginLimits() {
    return [...this.#limits.values()];
  }

  /** Which session a process calling the node's socket runs in. */
  peerSession(pid: number): PeerSession {
    const roots = new Map<number, string>();
    for (const [id, live] of this.#live) {
      // A host's own Monitor asks on behalf of its session. Match the exact registered host and its
      // live child, not other descendants of that host or a pid supplied in the frame.
      if (live.link.registration.hostPid === pid && parentOf(live.pid) === pid) return { kind: "session", session: id, host: true };
      // Best-effort check for the session's `fleetd agent-mcp` tool server (stops plain scripts; not a same-OS-user boundary).
      if (isSessionToolServer(pid, live.pid)) return { kind: "session", session: id, toolServer: true };
      roots.set(live.pid, id);
    }
    return peerSession(pid, roots);
  }

  gitTools(sessionId: string) {
    return this.store.session(sessionId)?.local.gitTools;
  }

  /** The tools a session's launch keeps it to (a review's screen check's four), from its own record: undefined for a
   * session kept to nothing. What the node's socket offers and answers it by (lead/channel.ts `keptOut`). */
  only(sessionId: string): readonly string[] | undefined {
    const local = this.store.session(sessionId)?.local;
    return local?.allowedOnly ? (local.allowedTools ?? []) : undefined;
  }

  /** The masker for a session's calls: its project's secrets and its order's. */
  maskFor(sessionId: string): Masker {
    return new Masker(this.secretsFor(sessionId));
  }

  /** The session's secrets themselves: its project's, its order's, its MCP servers' and its account's. */
  secretsFor(sessionId: string): [string, string][] {
    const row = this.store.session(sessionId);
    return row ? this.#secrets(row) : [];
  }

  orderDelivered(projectId: string, orderId: string, name: string): void {
    const value = orderVar(this.home, projectId, orderId, name);
    if (!value) return;
    for (const [id, live] of this.#live) {
      const row = this.store.session(id);
      if (row?.summary.projectId === projectId && row.local.orderId === orderId) live.secrets = [...live.secrets, [name, value]];
    }
  }

  /** A bot's variables as its image's build gets them (setup's, with no order's), and its secrets' values. */
  imageVars(projectId: string): { env: Record<string, string>; secrets: string[] } {
    const env: Record<string, string> = { ...gitCommandEnv() } as Record<string, string>;
    for (const [k, v] of projectVars(this.home, projectId)) if (exportable(k) && !(k in env)) env[k] = v;
    return { env, secrets: projectSecrets(this.home, projectId) };
  }

  /** A hosted box's work didn't come back (place/hosted.ts `boxWork`): the server this runner links to (fleetd's cloud)
   * tells the task's lead. */
  boxWork(e: Omit<Extract<MachineEvent, { type: "box_work" }>, "type">): void {
    this.#machine(this.store.appendEvent({ type: "box_work", ...e }));
  }

  /** A checkout's computer image changed: the hub hears it, and tells its apps. */
  imageChanged(projectId: string, image: ComputerImage): void {
    this.#machine(this.store.appendEvent({ type: "image", projectId, image }));
  }

  /** A checkout's directory on this machine, if the node has the project. */
  projectRootOf(projectId: string): string | undefined {
    return this.store.project(projectId)?.workspaceRoot;
  }

  #projectEnv(projectId: string): ProjectEnv {
    const entries = projectEntries(this.home, projectId);
    const project: [string, string][] = entries.map(({ name, value }) => [name, value]);
    const secretValues = new Set(entries.filter((entry) => entry.secret).map((entry) => entry.value));
    const secrets = project.filter(([, value]) => secretValues.has(value));
    return { project, secrets, secretNames: new Set(secrets.map(([name]) => name)) };
  }

  #secrets(row: SessionRow, project = this.#projectEnv(row.summary.projectId).secrets): [string, string][] {
    const out = [...project];
    if (row.local.orderId) out.push(...orderValues(this.home, row.summary.projectId, row.local.orderId));
    out.push(...mcp.sessionSecrets(this.home, join(this.home, "sessions", row.summary.sessionId)));
    out.push(...sessionVariables(join(this.home, "sessions", row.summary.sessionId)));
    const account = row.local.claudeAccount as ClaudeAccount | undefined;
    if (account) {
      try {
        out.push(...accountSecrets(this.home, account));
      } catch {}
    }
    try {
      out.push(...onepasswordFallback(this.home, row.local.onepassword as string | undefined, out));
    } catch {}
    // The team's Gemini and OpenAI keys, masked wherever they could show.
    try {
      out.push(...geminiVars(this.home).filter(([n]) => n === antigravity.KEY_ENV));
    } catch {}
    try {
      const xai = keyFileOf(this.home, "xai");
      if (xai) out.push([grok.KEY_ENV, xai.value]);
    } catch {}
    const chosen = row.local.modelAccount as ModelAccount | undefined;
    if (chosen?.provider === "xai" && chosen.account.kind === "person") {
      const text = signinOf(this.home, "xai", accountKey(chosen.account));
      if (text) out.push(...grok.signinSecrets(text));
    }
    try {
      out.push(...openaiVars(this.home).filter(([n]) => n === codex.KEY_ENV));
    } catch {}
    if (row.local.connection) {
      try {
        const key = keyGiven(connectionKey(this.home, row.local.connection.id)?.value);
        if (key) out.push(["ENDPOINT_KEY", key]);
      } catch {}
    }
    return out;
  }

  /** The person's home on this machine: the node's own HOME. */
  #userHome(): string {
    return this.config.baseEnv.HOME ?? homeDir();
  }

  /** The home of its own a session's commands run with on this machine (../agent_home.ts), made and linked here;
   * undefined for one in a hosted box, whose home is the box's, and where agents get none (Windows). */
  async #agentHome(row: SessionRow, prepare = true): Promise<string | undefined> {
    if (!agentHomesHere() || hostedOf(row.local.hosted) !== undefined) return undefined;
    const dir = agentHomeDir(this.home, scratchName(scratchOwner(row)));
    if (!prepare) return dir;
    await this.storage.left(dir);
    await prepareAgentHome(dir, this.#userHome());
    this.storage.claim(dir, "home", storageOwner(row));
    return dir;
  }

  /** What a session's `env.sh` sets its commands' HOME with, ahead of the bot's and the order's variables. A lead
   * whose project kept a HOME of its own still runs its commands there, with what it installed there on the PATH
   * (D234, kept by D310); every other session on this machine runs them in a home of its own, never the person's. */
  async #ownHome(row: SessionRow, prepare = true): Promise<string | undefined> {
    const role = row.local.role ?? "plain";
    const kept = role === "lead" || role === "assistant" ? ownHomeEnv(this.home, row.summary.projectId, homeDir()) : undefined;
    if (kept !== undefined) return kept;
    const home = await this.#agentHome(row, prepare);
    return home === undefined ? undefined : agentHomeEnv(home);
  }

  /** Writes a session's `env.sh` with the bot's variables `env`: one after another, so what a start or a change read
   * first never lands on what a later one wrote. */
  #writeEnv(row: SessionRow, env: ProjectEnv, prepare = true, again = false): Promise<void> {
    const envFile = join(this.home, "sessions", row.summary.sessionId, "env.sh");
    return inOrder(`${envFile} vars`, async () => {
      if (again && !existsSync(envFile)) return;
      const orderScript = row.local.orderId ? orderEnvFile(this.home, row.summary.projectId, row.local.orderId, readsOnly(row)) : undefined;
      await writeSessionEnv(envFile, env.project, orderScript, await this.#ownHome(row, prepare), env.secretNames);
    });
  }

  /** Writes again the `env.sh` a session already has, with the bot's variables `env` as they are now. */
  #refreshEnv(row: SessionRow, env: ProjectEnv): Promise<void> {
    // Project updates also refresh stopped sessions. Claiming their homes again would recreate them
    // and reset the owner's worktree retention clock. A new host prepares its home at launch.
    return this.#writeEnv(row, env, this.#live.has(row.summary.sessionId), true).catch(() => {});
  }

  /** Updates sessions' `env.sh` and live secret maskers after a bot's variables change, so already-running or
   * starting leads and agents pick up added, edited or removed variables on their very next shell command: done once
   * those have them, and `stopped` once the stopped ones do too. */
  async #refreshProjectEnv(projectId: string): Promise<{ stopped: Promise<void> }> {
    const env = this.#projectEnv(projectId);
    const refresh = (row: SessionRow | undefined) => {
      if (row?.summary.projectId !== projectId) return;
      const live = this.#live.get(row.summary.sessionId);
      if (live) live.secrets = this.#secrets(row, env.secrets);
      return this.#refreshEnv(row, env);
    };
    const running = new Set([...this.#live.keys(), ...this.#spawning.keys(), ...this.#launching.keys(), ...this.#settingUp.keys()]);
    const refreshed = Promise.all([...running].map((id) => refresh(this.store.session(id))));
    // The stopped ones keep no old value either, but there may be thousands: behind the answer, one at a time.
    const turn = {};
    this.#envRefresh.set(projectId, turn);
    const over = () => this.#stopping || this.#envRefresh.get(projectId) !== turn;
    const stopped = (async () => {
      for await (const row of this.store.sessions(projectId)) {
        if (over()) return;
        if (running.has(row.summary.sessionId)) continue;
        await refresh(row);
        await yieldTurn();
      }
      await refreshed;
      if (!over()) clearEnvStale(this.home, projectId);
    })().catch(console.warn);
    await refreshed;
    return { stopped };
  }

  /** A welcomed link: the streams go through `send` until the returned function detaches it. The hub hears of nothing
   * that isn't stored yet: a node that starts again would have less than it told. */
  attach(send: (frame: NodeFrame) => void): () => void {
    const outlet = (frame: NodeFrame) => this.store.saved(() => void (this.#outlet === outlet && send(frame)));
    this.#outlet = outlet;
    return () => {
      if (this.#outlet !== outlet) return;
      this.#outlet = undefined;
      this.#subscribed = false;
      this.#reading = undefined;
      this.#followed.clear();
      this.#spans.enabled = false;
    };
  }

  #machine(frame: MachineEventFrame): void {
    if (frame.event.type === "session_updated") this.#announced.set(frame.event.sessionId, Date.now());
    if (this.#reading) this.#reading.held.push(frame);
    else if (this.#subscribed) this.#outlet?.({ t: "machine_event", ...frame });
  }

  #thread(sessionId: string, event: ThreadEvent): void {
    if (this.#followed.has(sessionId)) this.#outlet?.({ t: "thread_event", sessionId, at: nowIso(), event });
  }

  #session(id: string): SessionRow {
    const row = this.store.session(id);
    if (!row) throw notFound(`no session ${id} on this machine`);
    return row;
  }

  #projectRoot(projectId: string): string {
    const project = this.store.project(projectId);
    if (!project) throw notFound(noProject(projectId));
    return project.workspaceRoot;
  }

  /** The working directory this node started a session in. */
  sessionCwd(id: string): string | undefined {
    return this.store.session(id)?.local.cwd;
  }

  gatedSession(id: string): SessionRow | undefined {
    const row = this.store.session(id);
    return row && !this.#removing.has(scratchOwner(row)) ? row : undefined;
  }

  /** What the session runs on the Linux desktop its agent opens (SessionLaunch.desktopStart). */
  desktopStart(id: string): string | undefined {
    return this.store.session(id)?.local.desktopStart;
  }

  /** The scratch dir ($TMPDIR) a session's runs get. */
  sessionScratch(id: string): string | undefined {
    const row = this.store.session(id);
    return row === undefined ? undefined : join(this.home, "tmp", scratchName(scratchOwner(row)));
  }

  /** Loads a session and its runs, applies `f`, settles the summary and commits, then sends what changed. */
  update<R>(id: string, f: (c: Change) => R, turnId?: string): R {
    // One transaction: the change's own rows (a message, an item) and the session's with its runs land together, so a
    // node that dies part way through finds the change made or not, never a message whose run was never stored.
    const receipts: MachineEventFrame[] = [];
    const { c, out, changed, frame } = this.store.tx(() => {
      const row = this.#session(id);
      const runs = turnId === undefined ? this.store.runs(id) : this.store.turnRuns(id, turnId);
      const before = { summary: JSON.stringify({ ...row.summary, updatedAt: "" }), runs: runs.map((r) => JSON.stringify(r)), updatedAt: row.summary.updatedAt };
      // The receipt log and the pending tags advance together. An adopting node sees both or neither.
      const steers = new Steers((r) => receipts.push(this.store.appendEvent({ type: "steer", ...r })), row.local.steerTracks);
      const c: Change = { row, runs, events: [], steers, at: nowIso(), announce: false };
      const out = f(c);
      // The hub reads the session's armed Monitors off its summary: an order with a finished agent one may wake stays open.
      const monitors = (c.row.local.monitors ?? []).filter((m) => !m.command || m.waitForExit);
      const until = Math.max(...monitors.map((m) => m.untilMs));
      if (Number.isFinite(until)) {
        c.row.summary.watchingUntil = new Date(until).toISOString();
        c.row.summary.watching = monitors.map((m) => m.description ?? "a Monitor");
      } else {
        delete c.row.summary.watchingUntil;
        delete c.row.summary.watching;
      }
      // Its commands in the background are told apart: an agent that ends its turn saying it waits while one runs is
      // woken by its exit, so the hub, or the cloud reading the summary alone, doesn't tell it nothing will wake it.
      // One that exited stays kept until the turn that tells the agent starts (`#dropRunOut`), so it counts till then:
      // its exit during the turn's last answer still wakes the agent.
      const background = Math.max(...(c.row.local.monitors ?? []).filter((m) => m.command).map((m) => m.untilMs));
      if (Number.isFinite(background)) c.row.summary.backgroundUntil = new Date(background).toISOString();
      else delete c.row.summary.backgroundUntil;
      state.settle(c.row.summary, c.runs, c.at);
      const plan = planOf(c.row);
      if (plan) c.row.summary.usageAccount = modelAccountKey(providerOfModel(c.row.summary.model) as AccountProvider, plan);
      else delete c.row.summary.usageAccount;
      if (!c.row.summary.pendingPermission) delete c.row.local.queuedPrompts;
      const changed = c.runs.filter((r, i) => before.runs[i] !== JSON.stringify(r));
      const paused = pausedLegacy(c);
      for (const r of changed) if (!isActive(r.status) && !paused.includes(r)) steers.ended(r.id, r.status === "completed", r.failure?.message);
      if (steers.tracks.length) row.local.steerTracks = steers.tracks;
      else delete row.local.steerTracks;
      if (changed.length && row.local.carriedInputs) {
        row.local.carriedInputs = row.local.carriedInputs.filter((input) => !changed.some((r) => r.id === input.runId && r.status !== "queued" && r.status !== "starting"));
        if (!row.local.carriedInputs.length) delete row.local.carriedInputs;
      }
      if (changed.length && (row.local.leadGroups || row.local.runAccounts || row.local.legacyWaiting || row.local.queuedSteers || row.local.retryAliases || row.local.retryWaits || row.local.pumpRunId || row.local.stoppedFor)) {
        const active = new Set(runs.filter((r) => isActive(r.status)).map((r) => r.id));
        for (const run of paused) active.add(run.id);
        const waiting = row.local.legacyWaiting;
        if (waiting) {
          waiting.ids = waiting.ids.filter(run => active.has(run));
          if (!waiting.ids.length) delete row.local.legacyWaiting;
        }
        if (row.local.leadGroups) row.local.leadGroups = row.local.leadGroups.filter(([id]) => active.has(id));
        if (!row.local.leadGroups?.length) delete row.local.leadGroups;
        if (row.local.runAccounts) row.local.runAccounts = row.local.runAccounts.filter(([id]) => active.has(id));
        if (!row.local.runAccounts?.length) delete row.local.runAccounts;
        if (row.local.pumpRunId && !active.has(row.local.pumpRunId)) delete row.local.pumpRunId;
        if (row.local.retryWaits) row.local.retryWaits = row.local.retryWaits.filter((w) => active.has(w.runId));
        if (!row.local.retryWaits?.length) delete row.local.retryWaits;
        const stop = row.local.stoppedFor;
        if (stop && (!active.has(stop.run) || !active.has(stop.next))) delete row.local.stoppedFor;
        if (row.local.queuedSteers) row.local.queuedSteers = row.local.queuedSteers.filter((id) => active.has(id));
        if (row.local.retryAliases) row.local.retryAliases = row.local.retryAliases.filter(([, id]) => active.has(id));
        if (!row.local.queuedSteers?.length) delete row.local.queuedSteers;
        if (!row.local.retryAliases?.length) delete row.local.retryAliases;
      }
      const sameSummary = JSON.stringify({ ...c.row.summary, updatedAt: "" }) === before.summary;
      const progress = !c.announce && changed.length === 0 && sameSummary;
      const quiet = progress && c.events.length === 0;
      if (quiet) c.row.summary.updatedAt = before.updatedAt;
      // Progress alone, soon after the last summary went out: stored now, its summary sent with the next change.
      const held = progress && !quiet && Date.now() - (this.#announced.get(id) ?? 0) < PROGRESS_EVERY_MS;
      return { c, out, changed, frame: this.store.commit(c.row, changed, !quiet && !held) };
    });
    for (const receipt of receipts) this.#machine(receipt);
    for (const e of c.events) this.#thread(id, e);
    for (const r of changed) this.#thread(id, { type: "run", ...r });
    if (frame) this.#machine(frame);
    const wasActive = this.#active.size;
    if (c.row.summary.activeRunId) this.#active.add(id);
    else this.#active.delete(id);
    if (this.#active.size !== wasActive) for (const fn of this.#onRunning) fn(this.#active.size);
    if (c.row.local.legacyWaiting && c.row.summary.activeRunId) this.#releaseLegacy(id, c);
    return out;
  }

  #putItem(c: Change, item: ThreadItem): void {
    this.store.putItem(c.row.summary.sessionId, item);
    c.events.push({ type: "item", ...state.bounded(item) });
  }

  #putMessage(c: Change, message: ThreadMessage): void {
    this.store.putMessage(c.row.summary.sessionId, message);
    c.events.push({ type: "message", ...message });
  }

  #cancelPrompt(c: Change, requestId: string): void {
    const item = this.store.item(c.row.summary.sessionId, permissionItemId(requestId));
    if (item?.status === "running") this.#putItem(c, { ...item, status: "cancelled", completedAt: c.at, updatedAt: c.at });
  }

  #cancelPending(c: Change): void {
    const pending = c.row.summary.pendingPermission;
    if (pending) {
      delete c.row.summary.pendingPermission;
      this.#cancelPrompt(c, pending.requestId);
    }
    for (const q of c.row.local.queuedPrompts ?? []) this.#cancelPrompt(c, q.requestId);
    delete c.row.local.queuedPrompts;
  }

  #nextPrompt(c: Change): void {
    const queued = c.row.local.queuedPrompts ?? [];
    const next = queued.shift();
    if (next) c.row.summary.pendingPermission = next;
    else delete c.row.summary.pendingPermission;
    if (!queued.length) delete c.row.local.queuedPrompts;
    if (next) return;
    for (const r of c.runs) if (r.status === "waiting") r.status = "running";
  }

  /** Answers one `session_call`. */
  async handle(frame: SessionCallFrame): Promise<SessionReplyFrame> {
    try {
      const c = frame.call as Record<string, any>;
      for (const id of [c.sessionId, c.thread, c.workspace?.fromSession, c.benchAdvance?.sessionId]) if (this.store.away(id)) await this.store.load(id);
      const ok = await this.#call(frame.call);
      // What it did is stored before the hub counts on it.
      if (!READS.has(c.op) || c.pushed || c.resumeAutoPush) await this.store.flushed();
      return { id: frame.id, result: { ok } };
    } catch (error) {
      const refusal =
        error instanceof Refusal
          ? error
          : error instanceof CallRefusal
            ? new Refusal(error.code, error.message, error.fix)
            : error instanceof worktree.GitError
            ? new Refusal("git", error.message)
            : new Refusal("internal", (error as Error).message ?? String(error));
      return { id: frame.id, result: { err: refusal.toError() } };
    }
  }

  async #call(call: SessionCallFrame["call"]): Promise<SessionOutput> {
    const c = call as Record<string, any>;
    if (this.#bench?.offlineSocket) {
      const assigned = this.#bench.projects.has(c.projectId);
      if (assigned && call.op === "default_branch") {
        if (!await worktree.refSha(this.#projectRoot(c.projectId), "refs/heads/main")) throw invalid("Offline Bench main is not staged");
        return { kind: "default_branch", branch: "main" };
      }
      const policy = assigned && call.op === "read_file" && c.path === ".fleetd/policy.yaml";
      if ((c.projectId && !assigned) || (!policy &&
        !["project_upsert", "launch", "send", "withdraw", "interrupt", "stop", "answer", "subscribe", "follow", "release", "window", "read_item"].includes(call.op))) {
        throw invalid("Not available in offline Bench");
      }
    }
    const resume = call.op === "launch" ? c.workspace.fromSession : call.op === "send" || call.op === "changes" ? c.sessionId : undefined;
    // The agent reads the skills that come with a message, so it is taken once they are there. It is recorded only then:
    // one a stopping node hasn't recorded, the hub sends the next. Every call for the session keeps its place after it.
    if (call.op === "send" && c.skills) this.#refreshSkills(c.sessionId, c.skills);
    const held = call.op === "launch" ? c.workspace.fromSession : c.sessionId;
    const skillsUnder = this.#skillsUnder.get(held);
    if (skillsUnder) {
      // The next one's turn comes once this one is under way, as when each comes in a frame of its own.
      this.#holdCalls(held, skillsUnder.then(() => new Promise((next) => setImmediate(next))));
      await skillsUnder;
      if (this.#stopping) throw new Refusal("runner_unavailable", "the node is stopping");
    }
    while (resume && this.#releasing.has(resume)) await this.#releasing.get(resume)!.catch(() => undefined);
    switch (call.op) {
      case "project_upsert":
        return this.#projectUpsert(c.projectId, c.title, c.workspaceRoot);
      case "project_remove":
        return this.#projectRemove(c.projectId, !!c.removeWorktrees, !!c.erase, !!c.removeFolder);
      case "project_env": {
        this.#projectRoot(c.projectId);
        let secrets: { name: string; fingerprint: string }[];
        try {
          markEnvStale(this.home, c.projectId);
          secrets = applyProjectEnv(this.home, c.projectId, c.set ?? [], c.remove ?? [], this.config.boxKey);
        } catch (error) {
          throw invalid((error as Error).message);
        }
        await this.#refreshProjectEnv(c.projectId);
        return { kind: "project_env", secrets };
      }
      case "project_env_copy":
        this.#projectRoot(c.from);
        this.#projectRoot(c.to);
        try {
          markEnvStale(this.home, c.to);
          copyProjectEnv(this.home, c.from, c.to);
        } catch (error) {
          throw invalid((error as Error).message);
        }
        await this.#refreshProjectEnv(c.to);
        return { kind: "done" };
      case "order_env_drop":
        try {
          await forgetOrderVars(this.home, c.projectId, c.orderId, c.name, c.fingerprint);
        } catch (error) {
          throw invalid((error as Error).message);
        }
        return { kind: "done" };
      case "project_worktrees":
        return this.#projectWorktrees(c.projectId);
      case "project_image": {
        this.#projectRoot(c.projectId);
        const imgs = images();
        if (!imgs) return { kind: "project_image", image: { state: "none" } };
        return { kind: "project_image", image: c.rebuild ? imgs.ensure(c.projectId, c.setup ?? {}, true, c.base) : imgs.status(c.projectId, c.setup ?? {}, c.base) };
      }
      case "launch":
        return this.#launchOnce(c as unknown as SessionLaunch);
      case "send": {
        if (c.mcp) this.#refreshMcp(c.sessionId, c.mcp);
        // The hub's word on where its claude starts, if none runs: a live one, or a box still there, stays where it is
        // (and the hub, told so by `places`, counts it there).
        if (c.place !== undefined && this.store.session(c.sessionId) && !this.#live.has(c.sessionId) && !hasBox(c.sessionId))
          this.update(c.sessionId, (x) => {
            const h = hostedOf(c.place);
            if (h) x.row.local.hosted = h;
            else delete x.row.local.hosted;
            if (c.size) x.row.local.size = { cpu: c.size.cpu, memGb: c.size.memGb };
            else delete x.row.local.size;
          });
        const mode = c.mode ?? "plain";
        const answered = mode === "now" ? new Promise<string>((resolve) => this.#sendNowWaiters.set(c.runId, resolve)) : undefined;
        try {
          // The turn's account on the session's own provider; one for another provider is no move.
          const row = this.store.session(c.sessionId);
          const provider = row ? providerOfModel(row.summary.model) : "claude";
          const account = provider === "claude" ? c.claudeAccount : c.modelAccount?.provider === provider ? c.modelAccount.account : undefined;
          let text = c.text;
          if (c.usageRetry && provider === "google" && row && account) {
            const previous = planOf(row);
            const last = row.summary.latestRun;
            if (previous?.kind === "person" && (account.kind === "hub" || account.personId === previous.personId) && !sameAccount(account, previous) && last?.failure && last.ordinal > 1) {
              const request = this.store.message(c.sessionId, last.id)?.text;
              if (request) text = `${text}\n\n${request}`;
            }
          }
          const accepted = await this.#beginRun(c.sessionId, c.runId, text, mode, c.steer, c.leadGroup, {
            startRetry: c.startRetry, account, keyFallback: account && c.keyFallback, attempt: c.taskAttempt,
          });
          const sendNow = answered && accepted.queued ? await Promise.race([answered, Bun.sleep(SEND_NOW_WAIT_MS).then(() => undefined)]) : undefined;
          return { kind: "sent", runId: c.runId, ...accepted, ...(sendNow ? { sendNow } : {}) } as SessionOutput;
        } finally {
          this.#sendNowWaiters.delete(c.runId);
        }
      }
      case "withdraw":
        return this.#withdraw(c.sessionId, c.runId);
      case "interrupt":
        return this.#interrupt(c.sessionId, c.runId, c.reason);
      case "start_now":
        // A hosted start here tries its box again at once, by itself, never waiting between tries: none waits now.
        throw notFound(`no start waits for session ${c.sessionId}`);
      case "stop":
        return c.idle
          ? this.#stopIdle(c.sessionId)
          : this.#stop(c.sessionId, !!c.removeWorktree, c.superseded ? "superseded" : "stopped", !!c.superseded);
      case "answer":
        return this.#answer(c.sessionId, c.requestId, c.decision, c.by);
      case "subscribe":
        return this.#subscribe(c.after, c.spansAfter, !!c.caughtUp, c.receiptsAfter);
      case "follow": {
        const snapshot = this.#snapshot(c.sessionId, c.since);
        this.#followed.add(c.sessionId);
        this.#thread(c.sessionId, { type: "snapshot", ...snapshot });
        return { kind: "done" };
      }
      case "release":
        this.#followed.delete(c.sessionId);
        return { kind: "done" };
      case "window": {
        const [entries, focus] = await this.store.window(c.sessionId, c.itemId, c.before, c.after);
        return { kind: "window", entries, ...(focus === undefined ? {} : { focus }) };
      }
      case "session_copy":
        return this.#sessionCopy(c.sessionId, c.offset, c.sha256);
      case "session_restore": {
        if (typeof c.sessionId !== "string" || !pathSafe(c.sessionId)) throw invalid(`session id ${c.sessionId} has characters a path can't hold`);
        if (this.store.session(c.sessionId)) throw invalid(`session ${c.sessionId} has started: a copy is staged for a launch still to come`);
        try {
          stagePiece(this.home, c.sessionId, c.offset, Buffer.from(String(c.dataB64 ?? ""), "base64"));
        } catch (error) {
          throw invalid((error as Error).message);
        }
        return { kind: "done" };
      }
      case "folder_copy": {
        const root = this.#projectRoot(c.projectId);
        const held =
          typeof c.sha256 === "string"
            ? { ...(typeof c.offset === "number" ? { offset: c.offset } : {}), sha256: c.sha256 }
            : undefined;
        try {
          return { kind: "folder_copy", ...await folderCopyOf(c.projectId, root, held) };
        } catch (error) {
          throw invalid((error as Error).message);
        }
      }
      case "folder_restore": {
        if (typeof c.projectId !== "string" || !pathSafe(c.projectId)) throw invalid(`bot id ${c.projectId} has characters a path can't hold`);
        if (typeof c.path !== "string" || c.path === "") throw invalid("path is required");
        const dir = expandHome(c.path);
        if (!isAbsolute(dir) || dir.split("/").some((p) => p === "." || p === "..")) throw invalid(`${c.path} is not a full path: start it with / or ~/`);
        if (typeof c.sha256 !== "string") throw invalid("sha256 is required");
        try {
          restoreFolderPiece(this.home, {
            projectId: c.projectId,
            path: dir,
            offset: c.offset,
            sha256: c.sha256,
            data: Buffer.from(String(c.dataB64 ?? ""), "base64"),
            more: Boolean(c.more),
            ...(typeof c.stripPrefix === "string" && c.stripPrefix !== "" ? { stripPrefix: c.stripPrefix } : {}),
          });
        } catch (error) {
          throw invalid((error as Error).message);
        }
        return { kind: "done" };
      }
      case "read_item": {
        const item = await this.store.readItem(c.sessionId, c.itemId);
        if (!item) throw notFound(`no item ${c.itemId} in session ${c.sessionId}`);
        return { kind: "item", item };
      }
      case "read_file": {
        const root = this.#projectRoot(c.projectId);
        try {
          const contents = await readProjectFile(root, c.path);
          return { kind: "file", ...(contents === undefined ? {} : { contents }) };
        } catch (error) {
          throw (error as { code?: string }).code === "invalid" ? invalid((error as Error).message) : new Refusal("internal", (error as Error).message);
        }
      }
      case "default_branch": {
        const root = this.#projectRoot(c.projectId);
        const branch = (await worktree.hasCommit(root)) ? await worktree.defaultBranch(root) : undefined;
        return { kind: "default_branch", ...(branch ? { branch } : {}) };
      }
      case "changes": {
        const row = this.#session(c.sessionId);
        if (call.resumeAutoPush) {
          if (!row.local.superseded && row.local.branch === call.resumeAutoPush)
            this.update(c.sessionId, change => { change.row.local.stopAutoPush = false; });
          return { kind: "changes", paths: [] };
        }
        if (call.pushed) {
          const { workspaceRoot, cwd, branch } = row.local;
          if (!branch || row.local.superseded) return { kind: "changes", paths: [] };
          // The PR tool requires this proof before opening a PR on GitCafe or Origin.
          // Pause before the first await. A resume after a hub timeout must win
          // even if this read is still queued behind another worktree operation.
          this.update(c.sessionId, change => { change.row.local.stopAutoPush = true; });
          await this.#pushing.get(c.sessionId);
          const pushed = row.local.hosted || hasBox(c.sessionId)
            ? await boxPushedHead(c.sessionId, branch)
            : await worktree.pushedHead(workspaceRoot, cwd, branch);
          return { kind: "changes", paths: [], ...(pushed ? { pushed } : {}) };
        }
        const live = existsSync(row.local.cwd);
        const dir = live ? row.local.cwd : row.local.workspaceRoot;
        const head = live ? "HEAD" : row.local.pushedHead;
        const base = row.local.baseRef ? await worktree.changesBase(row.local.workspaceRoot, row.local.baseRef) : undefined;
        const detail = call.detail && base && head ? await changeDetail((args) => worktree.git(dir, args), base, head).catch(() => undefined) : undefined;
        let paths: string[] = [];
        if (detail) paths = detail.paths;
        else if (live) {
          paths = await worktree.changes(row.local.cwd, base);
        } else if (row.summary.worktreePath && base && row.local.pushedHead) {
          paths = await worktree.committedChanges(row.local.workspaceRoot, base, row.local.pushedHead);
        }
        return {
          kind: "changes",
          ...(row.summary.branch ? { branch: row.summary.branch } : {}),
          ...(row.summary.worktreePath ? { worktreePath: row.summary.worktreePath } : {}),
          ...detail,
          paths,
        };
      }
      case "runner_info":
        return { kind: "runner_info", ...(this.#health.info() ?? await this.runnerInfo()) };
      case "list_files": {
        const all = await this.#projectFiles(c.projectId);
        const [paths, truncated] = rank(all, c.query ?? "", c.limit);
        return { kind: "files", paths, truncated };
      }
      case "put_file": {
        const root = this.#projectRoot(c.projectId);
        try {
          await putFile(root, c.relPath, Buffer.from(c.dataB64, "base64"));
        } catch (error) {
          throw invalid((error as Error).message);
        }
        return { kind: "done" };
      }
      case "preview_serve": {
        // A shared port's server (../share/serve.ts): checked, and started by fleetd when asked. A hosted box's port is
        // checked in the box; its server is whoever drives the box's to start.
        if (!Number.isInteger(c.port) || c.port < 1 || c.port > 65535) throw invalid("port: 1 to 65535");
        // A person's link names no session: its port is only checked. The hub's runner runs nothing on its machine, so
        // its own loopback says nothing of a link's: it can't say.
        if (c.thread === undefined) {
          if (isRunner()) throw invalid("thread: the hub's runner checks a port only in a session's box");
          return { kind: "preview_serve", answering: await answers(c.port) };
        }
        if (typeof c.thread !== "string" || !pathSafe(c.thread)) throw invalid("thread: a session id");
        // A hosted session's server is in its box, live or gone: never on this machine, where the agent's command would
        // run outside its sandbox. A box that is gone takes its server with it: stopped, and only the agent can share
        // it again.
        if (isRunner() || hasBox(c.thread) || hostedOf(this.store.session(c.thread)?.local.hosted) !== undefined || readRecord(hostDir(this.home, c.thread)) !== undefined) {
          const answering = hasBox(c.thread) && (await boxAnswers(c.thread, c.port));
          const why = !hasBox(c.thread)
            ? "The agent's hosted computer has stopped, and its server with it: ask the agent to share it again."
            : "Its server runs in the agent's hosted computer, which starts it itself.";
          return { kind: "preview_serve", answering, ...(c.start && !answering ? { why } : {}) };
        }
        const sharer = this.store.session(c.thread);
        if (c.start === true && (this.#verifying.has(c.thread) || this.#pendingCheckouts?.get(c.thread) || (sharer && this.#gated(sharer)))) throw invalid("Bench previews cannot start independent commands");
        // A session this machine no longer has (its bot erased, its folder kept) has no home to run its server in, and
        // the person's is never an agent's command's: its server isn't started.
        if (c.start === true && !sharer && agentHomesHere()) {
          const answering = await answers(c.port);
          return { kind: "preview_serve", answering, ...(answering ? {} : { why: "The agent that shared it is gone from this machine, and its server isn't started without it." }) };
        }
        const cwd = c.cwd ?? sharer?.local.cwd;
        // The agent's server runs as its commands do: in the agent's own home (../agent_home.ts).
        const serveHome = c.start === true && sharer ? await this.#agentHome(sharer) : undefined;
        const out = await servePort(join(this.home, "hosts"), {
          thread: c.thread,
          port: c.port,
          start: c.start === true,
          ...(c.command !== undefined ? { command: c.command } : {}),
          ...(cwd !== undefined ? { cwd } : {}),
          ...(c.untilMs !== undefined ? { untilMs: c.untilMs } : {}),
          ...(serveHome !== undefined ? { home: serveHome } : {}),
        });
        return { kind: "preview_serve", ...out, ...(cwd !== undefined ? { cwd } : {}) };
      }
      case "has_file":
        return { kind: "has_file", has: await hasFile(this.#projectRoot(c.projectId), c.relPath, c.sha256) };
      case "folder_make":
        return await this.#folderMake(c.path, !!c.gitInit, !!c.dryRun);
      case "repo_inspect":
        return { kind: "repo_facts", ...(await inspect(c.path)) };
      case "repo_scan": {
        // The hub's runner keeps its bots' checkouts in its own home, never among the hub machine's own.
        const base = isRunner() ? this.home : homeDir();
        const { cloneRoot, repos } = await scan(base);
        return { kind: "repos", cloneRoot, repos, projectsRoot: projectsRoot(base) };
      }
      default:
        if (handles(call.op)) return nodeCall(this.#calls, call as Parameters<typeof nodeCall>[1]);
        throw notPorted(call.op);
    }
  }

  async #projectFiles(projectId: string): Promise<string[]> {
    const cached = this.#files.get(projectId);
    if (cached && Date.now() - cached.at < FILES_FOR_MS) return cached.paths;
    const root = this.#projectRoot(projectId);
    let paths: string[];
    try {
      paths = await gitFiles(root);
    } catch (error) {
      throw new Refusal("git", (error as Error).message);
    }
    this.#files.set(projectId, { at: Date.now(), paths });
    return paths;
  }

  #projectUpsert(projectId: string, title: string, root: string): SessionOutput {
    if (!pathSafe(projectId)) throw invalid(`bot id ${projectId} has characters a path can't hold`);
    // A relative root is a folder of the node's own, made when missing.
    const folder = !isAbsolute(root) && !root.startsWith("~") && pathSafe(root.replaceAll("/", "_")) ? join(this.home, root) : undefined;
    let workspaceRoot = root;
    if (folder) {
      const ours = this.store.project(projectId)?.workspaceRoot === folder;
      try {
        mkdirSync(join(folder, ".."), { recursive: true });
        mkdirSync(folder);
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code !== "EEXIST") throw invalid(`${folder} was not made: ${(error as Error).message}`);
        if (!ours) throw invalid(`${FOLDER_TAKEN}${folder}`);
      }
      workspaceRoot = folder;
    }
    if (!isAbsolute(workspaceRoot) || !existsSync(workspaceRoot) || !statSync(workspaceRoot).isDirectory())
      throw invalid(`${workspaceRoot} is not a directory on this machine`);
    if (isRunner() && !workspaceRoot.startsWith(`${this.home}/`))
      throw invalid(`a bot that runs in hosted sandboxes is cloned from GitHub, not added from a folder of the workspace's machine (${workspaceRoot})`);
    this.#machine(this.store.upsertProject({ projectId, title, workspaceRoot, updatedAt: nowIso() }));
    return folder ? { kind: "folder", path: workspaceRoot } : { kind: "done" };
  }

  #worktreesDir(projectId: string): string {
    return clone.worktrees(this.home, projectId);
  }

  /** A project's sessions, whether at work or not. */
  async #rows(projectId: string): Promise<SessionRow[]> {
    const rows: SessionRow[] = [];
    for await (const row of this.store.sessions(projectId)) rows.push(row);
    return rows;
  }

  async #projectWorktrees(projectId: string): Promise<SessionOutput> {
    const root = this.#projectRoot(projectId);
    const retained = (await this.#rows(projectId)).filter((r) => r.local.baseRef && r.summary.worktreePath);
    if (retained.some((row) => clone.onVolume(this.home, row.local.cwd)) && !clone.mounted(this.home))
      throw invalid("worktree volume missing: mount it before checking this bot's worktrees");
    const held = [];
    for (const row of retained) {
      if (await access(row.local.cwd).then(() => true, () => false)) held.push(row);
    }
    const [dirty, baseBranch] = await Promise.all([
      worktree.uncommittedAll(held.map((r) => r.local.cwd)),
      worktree.hasCommit(root).then((has) => (has ? worktree.knownDefaultBranch(root) : undefined)),
    ]);
    const worktrees = held.map((r, i) => ({
      sessionId: r.summary.sessionId,
      path: r.local.cwd,
      ...(r.local.branch ? { branch: r.local.branch } : {}),
      uncommitted: dirty[i] as boolean,
    }));
    return { kind: "project_worktrees", dir: this.#worktreesDir(projectId), ...(baseBranch ? { baseBranch } : {}), worktrees, signinsKept: signinsKept(this.home, projectId) };
  }

  async #projectRemove(projectId: string, removeWorktrees: boolean, erase: boolean, removeFolder: boolean): Promise<SessionOutput> {
    if ([...this.#verifying.values()].some(turn => turn.identity.projectId === projectId)) throw invalid("Bench checkout verification in progress");
    if (removeWorktrees) {
      for (const { session } of this.#pendingCheckouts?.sessions(projectId) ?? []) {
        await this.store.load(session);
        await this.#stop(session, true);
      }
    }
    const project = this.store.project(projectId);
    const ids = await this.#rows(projectId);
    if (removeWorktrees && ids.some((row) => clone.onVolume(this.home, row.local.cwd)) && !clone.mounted(this.home))
      throw invalid("worktree volume missing: mount it before removing this bot's worktrees");
    // All at once: a busy agent's claude takes its few seconds' grace to stop, and one after another a bot with many
    // took that many times as long.
    const stopping = ids.filter((row) => this.#live.has(row.summary.sessionId)).map((row) => this.#stop(row.summary.sessionId, false, "the bot was removed"));
    const stopped = await Promise.allSettled(stopping);
    const failed = stopped.find((s): s is PromiseRejectedResult => s.status === "rejected");
    if (failed) throw failed.reason;
    // Its agents' tasks end with it, and what their sessions left running too: after the answer, one at a time, so a
    // bot with hundreds of agents' sessions answers its delete at once rather than past the hub's wait.
    // Its worktrees and folder go after them, as before.
    const workers = ids.filter((row) => row.local.role === "worker").map((row) => hostDir(this.home, row.summary.sessionId));
    const worktreeDirs = [join(this.home, "worktrees", projectId)];
    if (clone.mounted(this.home)) worktreeDirs.push(join(this.home, "worktrees", ".cow", projectId));
    if (erase) this.store.tx(() => {
      for (const [owner, rows] of Map.groupBy(ids, storageOwner)) this.storage.retire(owner, rows.map((row) => row.summary.sessionId));
      this.store.forgetSessions(projectId, ids.map((row) => row.summary.sessionId));
    });
    void (async () => {
      for (const dir of workers) {
        try {
          await placeAt(dir).end(dir);
        } catch (error) {
          console.warn(`${nowIso()} WARN a removed bot's agent's place wasn't ended: ${(error as Error).message} {"project":"${projectId}"}`);
        }
      }
      if (erase && !this.#stopping) await this.#releaseRetired().catch(console.warn);
      try {
        if (removeWorktrees && project) {
          for (const dir of worktreeDirs) {
            try {
              await worktree.removeAll(project.workspaceRoot, dir);
            } catch {}
            await rm(dir, { recursive: true, force: true });
          }
          await warm.dropPool(this.home, project.workspaceRoot);
        }
        if (erase && removeFolder && project) await rm(project.workspaceRoot, { recursive: true, force: true });
        if (this.#bench?.projects.has(projectId)) {
          for (const row of ids) {
            if (row.local.bench && (row.local.baseRef ? removeWorktrees : erase && removeFolder)) await sessionTurn(this.#bench, row).teardown();
          }
        }
      } catch (error) {
        console.warn(`${nowIso()} WARN a removed bot's files weren't all removed: ${(error as Error).message} {"project":"${projectId}"}`);
      }
    })();
    // Its browser profile from before, not imported yet, goes with it (its sign-ins in the workspace go with the bot
    // there).
    try {
      dropLegacyProfile(this.home, projectId);
    } catch (error) {
      console.warn(`${nowIso()} WARN ${(error as Error).message} {"project":"${projectId}"}`);
    }
    await images()?.removeProject(projectId);
    forgetProjectEnv(this.home, projectId);
    mcp.forgetSecrets(this.home, projectId);
    // The HOME of its own it kept from before D310, if it has one (own_homes.ts).
    await rm(ownHomeDir(this.home, projectId), { recursive: true, force: true });
    const frame = this.store.removeProject(projectId);
    if (frame) this.#machine(frame);
    return { kind: "done" };
  }

  async #folderMake(path: string, gitInit: boolean, dryRun: boolean): Promise<SessionOutput> {
    const dir = expandHome(path);
    if (!isAbsolute(dir) || dir.split("/").some((p) => p === "." || p === "..")) throw invalid(`${path} is not a full path: start it with / or ~/`);
    if (existsSync(dir)) {
      if (!statSync(dir).isDirectory()) throw invalid(`${dir} is a file`);
      if (readdirSync(dir).length) throw invalid(`${FOLDER_NOT_EMPTY}${dir}`);
    }
    if (!dryRun) {
      await mkdir(dir, { recursive: true });
      if (gitInit) await worktree.initWithCommit(dir);
    }
    return { kind: "folder", path: dir };
  }

  /** Keeps a session's MCP servers in its directory for its next start: for one its launch keeps to a few tools
   * (`local`, its own record), only the ones its list names (shared/sessions.ts `keptTo`). With `mcp.keep` they are kept
   * when this returns. */
  async #keepMcp(id: string, kept: mcp.Kept, local: Pick<SessionRow["local"], "allowedOnly" | "allowedTools" | "asking">, keep: typeof mcp.keep | typeof mcp.keepFirst): Promise<void> {
    try {
      if (local.allowedOnly) {
        const config = keptTo(kept.config, local.allowedTools ?? [], local.asking);
        // Remember the launch's exact names for permission requests and later server refreshes.
        local.asking ??= (config.servers ?? []).map(({ name }) => ({ name }));
        kept = { ...kept, config };
      }
      await keep(join(this.home, "sessions", id), kept);
    } catch (error) {
      console.log(`${nowIso()} WARN the session's MCP servers were not kept: ${(error as Error).message} {"session":"${id}"}`);
    }
  }

  /** What the session's agent leaves to its lead, from the servers kept for this start; none for a lead, a plain
   * thread or a bot on Never (../lead_only.ts). */
  #leadOnly(dir: string): leadOnly.LeadOnly | undefined {
    const kept = mcp.kept(dir);
    return leadOnly.leadOnly(kept?.role, kept?.config);
  }

  /** The hub's MCP servers for a session changed: kept for its next start (a running claude keeps the servers it
   * started with). A session from before MCP servers takes its role from what it is; a plain thread gets none. */
  #refreshMcp(id: string, config: McpSessionConfig): void {
    const row = this.store.session(id);
    if (!row) return;
    const role = mcp.kept(join(this.home, "sessions", id))?.role ?? mcp.roleOf(row.local.role, row.local.branch);
    if (role) void this.#keepMcp(id, { role, config }, row.local, mcp.keep);
  }

  /** The hub's skills for a session changed: kept for its next start, and its skills folder written again now, so a
   * running session reads a new one there (FLEETD_SKILLS_DIR) before its next start lists it. */
  #refreshSkills(id: string, bundles: SkillBundle[]): void {
    const row = this.store.session(id);
    if (!row) return;
    const dir = join(this.home, "sessions", id);
    const written = Promise.all([this.#skillsUnder.get(id), skills.keepSkills(dir, bundles), skills.prepare(dir, row.local.cwd)]).then(() => {}, (error) => {
      console.log(`${nowIso()} WARN the session's skills were not refreshed: ${(error as Error).message} {"session":"${id}"}`);
    });
    this.#holdCalls(id, written);
  }

  #holdCalls(id: string, until: Promise<void>): void {
    this.#skillsUnder.set(id, until);
    void until.then(() => void (this.#skillsUnder.get(id) === until && this.#skillsUnder.delete(id)));
  }

  #takeOver(owner: string, id: string): void {
    const chain = this.#takeovers.get(owner) ?? [owner];
    chain.push(id);
    this.#takeovers.set(owner, chain);
  }

  #hasSuccessor(row: SessionRow, except?: string): boolean {
    const owner = scratchOwner(row);
    const id = row.summary.sessionId;
    return (this.#takeovers.get(owner)?.at(-1) ?? owner) !== id || [...this.#launching].some(([next, launch]) => next !== except && launch.from === id);
  }

  #gated(row: SessionRow): boolean {
    return !!row.local.bench || !!this.#bench?.projects.has(row.summary.projectId);
  }

  #abortEvidence(row: SessionRow, runId: string): void {
    if (row.local.bench && this.#bench) {
      void sessionTurn(this.#bench, row, runId).record("aborted").catch(error => console.warn(`Bench abort not confirmed: ${error}`));
    }
  }

  async #exclusive<Result>(turn: BenchTurn, start: () => Promise<Result>): Promise<Result> {
    const { sessionId, path, runId } = turn.identity;
    if ([...this.#verifying.values()].some(other => other.identity.path === path || other.identity.sessionId === sessionId)) {
      throw invalid("Bench checkout verification already in progress");
    }
    this.#verifying.set(sessionId, turn);
    const previous = this.#live.get(sessionId);
    try {
      await turn.record("intent", turn.carry ? { continues: turn.carry.dispatchId } : {});
      if (this.offlineBench) this.#offlinePending.set(sessionId, turn);
      turn.abort.signal.throwIfAborted();
      const sharing: SessionRow[] = [];
      for await (const row of this.store.sessions()) if (row.local.cwd === path) sharing.push(row);
      for (const row of sharing) {
        const id = row.summary.sessionId;
        if (this.#removing.has(scratchOwner(row)) || this.#spawning.has(id) || this.#settingUp.has(id) ||
            (id !== sessionId && this.#live.has(id)) || this.store.loaded(id) && this.store.runs(id).some(run => isActive(run.status) && (id !== sessionId || run.id !== runId))) {
          throw invalid("Bench checkout is in use");
        }
      }
      return await worktree.withoutCheckoutHooks(start);
    } catch (error) {
      const live = this.#live.get(sessionId);
      if (live && live !== previous) await this.#stopSession(sessionId, false, "Bench handoff failed", false);
      await turn.record(turn.abort.signal.aborted ? "aborted" : "failed");
      if (!turn.awaitingVerifier && this.#pendingCheckouts?.get(sessionId)?.identity.generation === turn.identity.generation) await this.#teardown(turn);
      throw error;
    } finally {
      if (!turn.awaitingVerifier) this.#verifying.delete(sessionId);
    }
  }

  async #startLaunch(launch: SessionLaunch): Promise<SessionOutput> {
    const { projectId, sessionId, workspace } = launch;
    const config = this.#bench;
    if (config?.offlineSocket && (!config.projects.has(projectId) || launch.setup?.commands?.length || launch.restore || launch.desktopStart)) {
      throw invalid("Offline Bench requires a staged project without session setup or restore");
    }
    const pending = this.#pendingCheckouts?.get(sessionId);
    if (pending && (pending.identity.projectId !== projectId || workspace.type === "root" ||
      (workspace.type === "worktree" ? workspace.fromSession || workspace.branch !== pending.branch : pending.branch !== undefined))) {
      throw invalid("Bench checkout assignment changed");
    }
    if (!config?.projects.has(projectId) || this.store.session(sessionId)) return this.#launch(launch);
    const from = workspace.type === "worktree" && workspace.fromSession ? this.store.session(workspace.fromSession) : undefined;
    const path = from?.local.cwd ?? (workspace.type === "root" ? this.store.project(projectId)?.workspaceRoot ?? "" : join(this.#worktreesDir(projectId), sessionId));
    let prior = from;
    if (!prior && workspace.type === "root") for await (const row of this.store.sessions()) if (row.local.cwd === path && row.local.bench) { prior = row; break; }
    if (pending && (this.#removing.has(sessionId) || pending.identity.path !== path || !existsSync(path) || pending.root !== this.store.project(projectId)?.workspaceRoot)) {
      throw invalid("Pending Bench checkout is not available");
    }
    const generation = pending?.identity.generation ?? (prior?.local.bench && existsSync(path) ? prior.local.bench.generation : crypto.randomUUID());
    const turn = new BenchTurn(config, projectId, sessionId, launch.ahead ? null : launch.runId, path, { generation, task: launch.task });
    return this.#exclusive(turn, async () => {
      if (hostedOf(launch.place) || launch.isolated) throw invalid("Bench requires a native checkout");
      if (workspace.type === "worktree" && workspace.fromSession && (!from?.local.bench || from.summary.projectId !== projectId || from.local.branch !== workspace.branch)) {
        throw invalid("Unknown Bench takeover lineage");
      }
      if (!prior && !pending && workspace.type !== "root" && existsSync(path)) throw invalid("Unknown Bench checkout generation");
      return this.#launch(launch, turn, !!prior || !!pending);
    });
  }

  #launchOnce(launch: SessionLaunch): Promise<SessionOutput> {
    const id = launch.sessionId;
    const assignment = launch.exactReview || launch.exactModel ? JSON.stringify([launch.exactModel, launch.model, launch.effort, launch.fast, launch.ultrafast,
      launch.workspace.type === "detached" ? launch.workspace.head : undefined]) : undefined;
    const running = this.#launching.get(id);
    if (running) {
      if (running.assignment !== assignment) throw invalid("The review assignment changed.");
      return running.result;
    }
    const from = launch.workspace.type === "worktree" ? launch.workspace.fromSession : undefined;
    const taking = from && !this.store.session(id);
    const next = this.#startLaunch(launch).catch((error) => {
      const row = taking && this.store.session(id);
      if (row && row.local.scratchOf && !row.summary.latestRun?.startedAt) {
        const chain = this.#takeovers.get(row.local.scratchOf);
        if (chain?.at(-1) === id) {
          chain.pop();
          row.local.takeoverFailed = true;
          this.store.commit(row, [], false);
        }
      }
      throw error;
    }).finally(() => this.#launching.delete(id));
    this.#launching.set(id, { result: next, assignment, from });
    return next;
  }

  async #launch(launch: SessionLaunch, turn?: BenchTurn, reused = false): Promise<SessionOutput> {
    const id = launch.sessionId;
    const stages = new Stages("node launch", id);
    const existing = this.store.session(id);
    if (launch.exactReview && (!launch.model || !launch.effort)) throw invalid("A review assignment needs a model and effort.");
    if (launch.exactModel && (!launch.model || !launch.effort)) throw invalid("A model chip needs a model and effort.");
    const assignedHead = launch.workspace.type === "detached" ? launch.workspace.head : undefined;
    if (launch.exactReview && (!assignedHead || !/^[0-9a-f]{40}$/u.test(assignedHead))) {
      throw invalid("A review requires a detached checkout of the assigned head.");
    }
    if (existing) {
      if (this.#gated(existing) && !launch.ahead && !existing.local.bench?.ready) throw invalid("Bench launch did not reach handoff");
      if (existing.local.takeoverFailed) throw invalid(`session ${id} failed to take over its working folder`);
      if (launch.exactModel !== existing.local.exactModel || (launch.exactModel && (launch.model !== existing.summary.model ||
          launch.effort !== existing.summary.effort || !!launch.fast !== !!existing.local.fast || !!launch.ultrafast !== !!existing.local.ultrafast))) {
        throw invalid("The assigned model chip changed.");
      }
      if ((launch.exactReview || existing.local.exactReview) && (launch.exactReview !== existing.local.exactReview ||
          launch.model !== existing.summary.model || launch.effort !== existing.summary.effort ||
          assignedHead !== existing.local.baseRef)) throw invalid("The review assignment changed.");
      // A launch sent again: one that stored its session and died before it let its staged copy go lets it go now.
      if (launch.restore) dropStaged(this.home, id);
      return { kind: "launched", summary: existing.summary };
    }
    if (!pathSafe(id)) throw invalid(`session id ${id} has characters a path can't hold`);
    // A lead moved from another computer resumes the copy staged for it, or doesn't start: never a conversation afresh.
    if (launch.restore && !staged(this.home, id)) throw invalid(`no copy of a session is staged for ${id}: send it with session_restore first`);
    const root = this.#projectRoot(launch.projectId);
    const ws = launch.workspace;
    // A session taking over an earlier one of the same branch (a task restarted fresh) works in that one's worktree as
    // it was left, uncommitted changes included, with its scratch dir; a worktree that is gone comes back first.
    const earlier = ws.type === "worktree" && ws.fromSession ? this.store.session(ws.fromSession) : undefined;
    const taken = earlier?.local.baseRef && ws.type === "worktree" && earlier.local.branch === ws.branch ? earlier : undefined;
    if (taken) {
      const freeing = this.#stopFreeing(taken);
      if (freeing) await freeing;
      if (this.#removing.has(scratchOwner(taken))) throw invalid(`worktree removal is in progress for ${taken.summary.sessionId}`);
      if (this.#hasSuccessor(taken, id)) throw invalid(`another session took over the working folder of ${taken.summary.sessionId}`);
      if (this.#gated(taken) && !turn) throw invalid("Bench takeover requires verification");
    }
    stages.done("checks");
    // The order's GitHub token, which the workspace hands this machine at the task's launch: its fetches go with it, so
    // a private repo's base is fresh on a machine with no GitHub login of its own.
    const offline = !!this.#bench?.offlineSocket;
    const githubToken = !offline && launch.orderId ? orderGithubToken(this.home, launch.projectId, launch.orderId, launch.repoAccess === "read") : undefined;
    // A review reads its PR's head when the remote publishes it, else the base; its prompt has it check. The head the
    // hub named needs no remote when this machine has its commit (its writer pushed from here); else the remote is
    // asked while the base fetches.
    const head =
      !offline && ws.type === "detached" && ws.pr
        ? Promise.resolve(ws.head ? worktree.knownCommit(root, ws.head) : undefined)
            .then((known) => known ?? worktree.prHead(root, ws.pr!, githubToken, ws.head))
            .catch((error: Error) => {
              console.warn(`${nowIso()} WARN worktree at the base, not ${ws.pr}'s head {"sessionId":"${id}","error":${JSON.stringify(error.message)}}`);
              return undefined;
            })
        : undefined;
    // Whether the writer's branch was pushed already is asked beside the base's fetch, never after it.
    const pushed = !offline && !taken && ws.type === "worktree" ? worktree.pushedElsewhere(root, ws.branch, githubToken) : undefined;
    let base: worktree.Base | undefined;
    if (ws.type !== "root" && !taken) {
      if (offline) {
        const sha = await worktree.refSha(root, ws.baseRef);
        if (!sha) throw invalid("Offline Bench base is not staged");
        base = { baseRef: ws.baseRef, sha };
      } else base = await worktree.freshBase(root, ws.baseRef, undefined, githubToken);
    }
    const prHead = await head;
    stages.done("fetch");
    // A retry that arrived while this one fetched.
    const raced = this.store.session(id);
    if (raced) return { kind: "launched", summary: raced.summary };
    const path = join(this.#worktreesDir(launch.projectId), id);
    let prompt = launch.prompt;
    let readerPlan: setup.Plan | undefined;
    let cwd = root;
    let addDirs: string[] = [];
    let baseRef: string | undefined;
    let branch: string | undefined;
    let recreatedFrom: worktree.Source["kind"] | undefined;
    if (taken) {
      const lost = await this.#lostWorktree(taken);
      if (lost && taken.local.branch) {
        const restore = taken.local.restoreBranch ?? taken.local.branch;
        await worktree.restore(taken.local.workspaceRoot, taken.local.cwd, restore, lost);
        this.storage.forget(taken.local.cwd);
        console.log(`${nowIso()} INFO recreated a lost worktree to take over {"sessionId":"${id}","from":"${lost.kind}"}`);
        recreatedFrom = lost.kind;
        // Rebuilt, it has none of what setup made there before.
        await setup.record(taken.local.cwd, undefined);
        prompt = `${worktree.sourceNote(lost, restore)}\n\n${prompt}`;
      }
      [cwd, addDirs, baseRef, branch] = [taken.local.cwd, taken.local.addDirs, taken.local.baseRef, taken.local.branch];
    } else if (ws.type === "worktree" && base) {
      if (offline && launch.benchAdvance) {
        const previous = this.store.session(launch.benchAdvance.sessionId);
        if (this.#bench?.profile !== PRIVATE_GIT || !previous) throw invalid("Unknown private Bench checkout");
        await advanceCheckout(root, previous, launch);
        base.sha = (await worktree.refSha(root, ws.baseRef))!;
      }
      if (offline) await worktree.ensure(root, path, ws.branch, base.sha);
      else await worktree.ensureFromRemoteOrBase(root, path, ws.branch, base.sha, githubToken, pushed);
      [cwd, addDirs, baseRef, branch] = [path, [root], base.baseRef, ws.branch];
    } else if (ws.type === "detached" && base) {
      const fetched = prHead ?? (ws.head && (await worktree.knownCommit(root, ws.head)));
      if (launch.exactReview && fetched !== assignedHead) throw invalid("The review could not fetch its assigned head.");
      const sha = fetched || base.sha;
      await worktree.ensureDetached(root, path, sha);
      if (launch.exactReview && await worktree.refSha(path, "HEAD") !== assignedHead) throw invalid("The checkout is not at the assigned head.");
      [cwd, addDirs, baseRef] = [path, [root], sha];
      // A reader's setup: its project's, time-boxed and never stopping it, else installs for the apps it touches.
      if (!offline) {
        readerPlan = await warm.readerSetup(launch.setup, path, base.sha);
        if (!reused && await warm.take(this.home, root, path)) prompt = `${prompt.trimEnd()}\n\n${warm.WARM_NOTE}`;
      }
    } else if (launch.isolated) {
      cwd = join(this.home, "isolated");
      await mkdir(cwd, PRIVATE);
    }
    stages.done("worktree");
    if (turn) {
      if (cwd !== turn.identity.path) throw invalid("Bench checkout changed");
      if (baseRef && !taken) this.#pendingCheckouts!.keep({ identity: turn.identity, root, baseRef, branch });
      await turn.check(recreatedFrom || launch.restore ? "restore" : taken ? "takeover" : reused ? "reuse" : "fresh");
    }
    if (baseRef) this.storage.claim(cwd, "worktree", taken ? storageOwner(taken) : `session:${id}`);
    const at = nowIso();
    const profile = launch.profile ?? claude.profileOf(launch.model ?? "", launch.effort ?? "high");
    const own = claude.profileModel(profile);
    const asked = launch.profile || launch.exactReview || launch.exactModel || launch.connection;
    const model = asked ? (launch.model ?? own.model) : own.model;
    const effort = asked ? (launch.effort ?? own.effort) : own.effort;
    const title = launch.title ?? [...(launch.prompt.split("\n")[0] ?? "")].slice(0, 80).join("");
    // A task's share of the machine is a standing rule like its brief's: it joins the system prompt.
    const ownHomeNote = agentHomesHere() && hostedOf(launch.place) === undefined ? homeBriefLine(this.#userHome()) : "";
    const machineNote = launch.role === "worker" ? this.#machineNote() + ownHomeNote : undefined;
    const systemPrompt = launch.systemPrompt && machineNote ? `${launch.systemPrompt.trimEnd()}\n\n${machineNote}` : (launch.systemPrompt ?? machineNote);
    const row: SessionRow = {
      summary: {
        sessionId: id,
        projectId: launch.projectId,
        title,
        status: "idle",
        model,
        effort,
        runtimeMode: launch.runtimeMode,
        ...(branch ? { branch } : {}),
        ...(baseRef ? { worktreePath: cwd } : {}),
        ...(recreatedFrom ? { recreatedFrom, recreatedAt: at } : {}),
        createdAt: at,
        updatedAt: at,
      },
      local: {
        cwd,
        addDirs,
        configDir: claude.configDir(runnerEnv(this.config)),
        workspaceRoot: root,
        ...(turn ? { bench: turn.state } : {}),
        ...(baseRef ? { baseRef } : {}),
        ...(branch ? { branch } : {}),
        started: false,
        allowedTools: launch.allowedTools ?? [],
        disallowedTools: launch.disallowedTools ?? [],
        ...(launch.gitTools ? { gitTools: launch.gitTools } : {}),
        ...(ws.type === "worktree" && { stopAutoPush: ws.stopAutoPush }),
        ...(launch.allowedOnly ? { allowedOnly: true } : {}),
        ...(launch.asking?.length ? { asking: launch.asking } : {}),
        role: launch.role ?? "plain",
        ...(launch.usageBotId ? { usageBotId: launch.usageBotId } : {}),
        ...(launch.orderId ? { orderId: launch.orderId } : {}),
        ...(launch.orderId && launch.repoAccess === "read" ? { repoAccess: "read" as const } : {}),
        profile,
        ...(launch.fast ? { fast: true } : {}),
        ...(launch.ultrafast ? { ultrafast: true } : {}),
        ...(systemPrompt ? { systemPrompt } : {}),
        ...(launch.claudeAccount ? { claudeAccount: launch.claudeAccount } : {}),
        ...(launch.modelAccount ? { modelAccount: launch.modelAccount } : {}),
        ...(launch.connection ? { connection: launch.connection } : {}),
        ...(launch.exactReview ? { exactReview: true } : {}),
        ...(launch.exactModel ? { exactModel: true } : {}),
        ...(launch.keyFallback ? { keyFallback: true } : {}),
        ...(launch.onepassword ? { onepassword: launch.onepassword } : {}),
        ...(hostedOf(launch.place) ? { hosted: hostedOf(launch.place) } : {}),
        ...(launch.size ? { size: { cpu: launch.size.cpu, memGb: launch.size.memGb } } : {}),
        ...(taken ? { scratchOf: scratchOwner(taken) } : {}),
        ...(launch.desktopStart ? { desktopStart: launch.desktopStart } : {}),
      },
    };
    // Setup applies to a session in a worktree of its own.
    const chosen = readerPlan ?? launch.setup;
    const plan = chosen && (chosen.commands ?? []).length && baseRef ? chosen : undefined;
    if (plan) {
      row.local.setup = plan;
      row.local.setupPending = true;
    }
    // Started ahead of its first turn: no run, and claude gets the prompt with the first send.
    if (launch.ahead) {
      row.local.unsent = [prompt];
      row.local.unsentRunIds = [];
    }
    const dir = join(this.home, "sessions", id);
    if (launch.restore && launch.connection) {
      try {
        const conversation = opencodeDb.place(stagedPath(this.home, id), opencodeHome(dir), cwd);
        await writeSynced(join(dir, OPENCODE_STATE), conversation);
      } catch (error) {
        throw invalid(`the copy staged for ${id} can't be put where OpenCode reads it: ${(error as Error).message}`);
      }
      stages.done("restore");
    } else if (launch.restore) {
      const file = claude.sessionFile(row.local.configDir, cwd, id);
      if (!file || !placeRestored(this.home, id, file)) throw invalid(`the copy staged for ${id} can't be put where claude reads it`);
      stages.done("restore");
    }
    if (launch.mcpRole && launch.mcp) await this.#keepMcp(id, { role: launch.mcpRole, config: launch.mcp }, row.local, mcp.keepFirst);
    try {
      await skills.keepSkills(dir, launch.skills ?? []);
    } catch (error) {
      throw new Refusal("internal", `cannot keep the session's skills: ${(error as Error).message}`);
    }
    stages.done("record");
    if (turn) this.store.tx(() => {
      this.store.commit(row, [], false);
      this.#pendingCheckouts!.forget(id);
    });
    else this.store.commit(row, [], false);
    if (taken) this.#takeOver(scratchOwner(taken), id);
    if (launch.restore) dropStaged(this.home, id);
    stages.done("store");
    // A new worktree is set up first, while the run shows as starting; the brief goes to claude once it is done. One
    // started ahead starts claude now, unasked: a start that fails says nothing, and the first send starts it again.
    if (launch.ahead) {
      if (!plan && !turn) {
        this.#ahead.add(id);
        const start = this.#ensureLive(id, true);
        void start
          .catch((error: Error) => console.log(`${nowIso()} INFO a session started ahead didn't start; its first send starts it {"sessionId":"${id}","error":${JSON.stringify(error.message)}}`))
          .finally(() => this.#ahead.delete(id));
        if (launch.confirmStart) await this.#confirmStart(id, start);
      }
      stages.done("ahead");
    } else if (plan && !launch.steer && !turn) {
      if (this.#recordRun(id, launch.runId, prompt, launch.leadGroup)) this.#setUpThenSend(id, launch.runId, prompt, "plain", plan);
      stages.done("setup queued");
    } else {
      // A tagged handoff goes through the normal receipt path, including any setup still due.
      await this.#beginRun(id, launch.runId, prompt, "plain", launch.steer, launch.leadGroup, { turn });
      stages.done("run");
    }
    stages.end();
    const reported = base && { ref: base.baseRef, sha: base.sha, ...(base.fetchedAt ? { fetchedAt: base.fetchedAt } : {}), ...(base.error ? { error: base.error } : {}) };
    return { kind: "launched", summary: this.#session(id).summary, ...(reported ? { base: reported } : {}) };
  }

  /** Refuses the launch whose session's process didn't start in time, in words for the person who asked for it (the log
   * has the error), and leaves that session nothing to come back for: a start that ends later is shut down (`#attach`). */
  async #confirmStart(id: string, start: Promise<unknown>): Promise<void> {
    const outcome = await Promise.race([
      start.then(() => "started" as const, () => "failed" as const),
      Bun.sleep(START_CONFIRM_MS).then(() => "late" as const),
    ]);
    if (outcome === "started") return;
    this.update(id, (c) => void (c.row.local.superseded = true));
    throw outcome === "late"
      ? new Refusal("runner_unavailable", "the program that runs this model is still being set up", "Select the model again in a few minutes.")
      : new Refusal("runner_unavailable", "the program that runs this model didn't start", "Check the computer and account, then select the model again.");
  }

  /** Records a run and its user message, then hands it to the session's process. Whether it waits behind an active
   * run. Idempotent on `runId`. */
  /** What a worker's standing rules say about its share of this machine: build jobs, test workers, scratch and build
   * turns. */
  #machineNote(): string {
    const n = buildJobsHere();
    const slots = slotsHere(this.home);
    const heavy = heavySlots.slotsHere(this.home);
    return briefNote(jobsEnv(runnerEnv(this.config), n), n) + (slots === undefined ? "" : briefLine(slots)) + (heavy === undefined ? "" : heavySlots.briefLine(heavy));
  }

  /** Records a run and its user message; false when it was recorded before (a retry). */
  #recordRun(id: string, runId: string, text: string, leadGroup?: string): boolean {
    return this.update(id, (c) => {
      if (c.runs.some((r) => r.id === runId)) return false;
      const queued = c.runs.some((r) => isActive(r.status));
      const track = c.row.local.role === "lead" || c.row.local.role === "assistant";
      if (track && leadGroup) (c.row.local.leadGroups ??= []).push([runId, leadGroup]);
      c.runs.push({ id: runId, status: queued ? "queued" : "starting", ordinal: c.runs.length + 1, queuedAt: c.at, ...(track ? { carriedRunIds: [] } : {}) });
      this.#putMessage(c, { id: runId, runId, role: "user", text, createdAt: c.at });
      return true;
    });
  }

  async #beginRun(id: string, runId: string, text: string, mode: "plain" | "boundary" | "now", steer?: { id: string; riders?: string[] }, leadGroup?: string,
    options: { startRetry?: true; account?: ClaudeAccount; keyFallback?: true; attempt?: number; turn?: BenchTurn | undefined } = {},
  ): Promise<{ queued: boolean; differentText?: true }> {
    const { startRetry, account, keyFallback, attempt, turn } = options;
    const pending = this.#benchSends.get(id);
    if (pending?.runId === runId) await pending.dispatched;
    const freeing = this.#stopFreeing(this.store.session(id));
    if (freeing) await freeing;
    const session = this.store.session(id);
    if (session && this.#removing.has(scratchOwner(session))) throw invalid(`session ${id} is waiting for worktree removal; retry the send after removal finishes`);
    if (session && (session.local.superseded || this.#hasSuccessor(session))) throw invalid(`session ${id} was superseded by a newer thread`);
    const live = this.#live.get(id);
    let moved = false;
    const recorded = this.update(id, (c): { again: boolean } | { queued: boolean; held?: true } => {
      const known = c.runs.find((r) => r.id === runId);
      if (known && this.#gated(c.row) && (known.status === "failed" || known.status === "interrupted")) throw invalid("Bench run failed or was interrupted");
      if (known) return { again: known.status === "queued" };
      if (this.#gated(c.row) && (c.runs.some(run => isActive(run.status)) || this.#verifying.get(id) !== turn)) throw invalid("Bench checkout is in use");
      // A turn for another account than the session's process runs on: started on it, between turns.
      const other = account !== undefined && !sameAccount(account, planOf(c.row));
      for (const run of pausedLegacy(c)) {
        run.status = "queued";
        delete run.failure;
        delete run.end;
        delete run.endedAt;
      }
      const queued = c.runs.some((r) => isActive(r.status));
      const track = c.row.local.role === "lead" || c.row.local.role === "assistant";
      if (track && leadGroup) (c.row.local.leadGroups ??= []).push([runId, leadGroup]);
      if (account !== undefined) (c.row.local.runAccounts ??= []).push(keyFallback ? [runId, account, true] : [runId, account]);
      if (other && !queued) {
        takeAccount(c, runId);
        moved = true;
      }
      c.runs.push({ id: runId, status: queued ? "queued" : "starting", ordinal: this.store.nextOrdinal(id), queuedAt: c.at, ...(track ? { carriedRunIds: [] } : {}) });
      this.#putMessage(c, { id: runId, runId, role: "user", text, createdAt: c.at });
      const retry = startRetry && track && !steer && !leadGroup && mode === "plain";
      if (retry && !c.row.local.legacyWaiting && (!c.row.local.unsent?.length || c.row.local.unsentRunIds?.length === 0)) {
        state.closeOut([c.runs.at(-1)!], { kind: "requested", why: "no pending start" }, c.at);
        return { again: false };
      }
      if (steer) for (const steerId of [...(steer.riders ?? []), steer.id]) c.steers.track(id, runId, steerId, queued);
      if (queued && mode !== "plain") (c.row.local.queuedSteers ??= []).push(runId);
      // A lead's turn for another account waits for the turn under way, then for a process on its account.
      if (queued && track && (c.row.local.legacyWaiting || other || (live && !live.link.registration.leadGroup && !offClaudeModel(c.row.summary.model)))) {
        const local = c.row.local;
        const groups = new Map(local.leadGroups);
        if (local.legacyWaiting || other || !personGroup(leadGroup) || c.runs.some(run => isActive(run.status) && groups.get(run.id) !== leadGroup)) {
          const waiting = local.legacyWaiting ??= { ids: [], passes: 0 };
          if (retry) (waiting.startRetries ??= []).push(runId);
          if (mode === "now") {
            waiting.ids.unshift(runId);
            waiting.passes = MAX_PASSES;
          } else waiting.ids.push(runId);
          return { queued, held: true };
        }
      }
      return { queued };
    }, runId);
    if ("again" in recorded) {
      const same = this.store.message(id, runId)?.text === text;
      return { queued: recorded.again, ...(same ? {} : { differentText: true }) };
    }
    if (!recorded.queued) {
      if (moved) this.#closeForAccount(id);
      this.#takeNewTools(id, runId);
      this.#closeSignedOut(id);
    }
    // A run waiting out a node retry goes again now, ahead of this message, rather than hold it behind the wait.
    this.#retryNow(id);
    if (session && this.#gated(session)) {
      const dispatched = this.#dispatch(id, { Send: { run_id: runId, text, mode } }, undefined, turn, attempt);
      this.#benchSends.set(id, { runId, dispatched });
      try {
        await dispatched;
        return recorded;
      } catch (error) {
        this.#failRun(id, runId, failureOf(error), (error as Error).message);
        throw error;
      } finally {
        this.#benchSends.delete(id);
      }
    }
    if (recorded.held) {
      if (!session?.summary.activeRunId) this.#restartLegacy(id);
      if (mode === "now" && live) this.#stopTurn(id, live);
      return { queued: true };
    }
    // The worktree is still being set up: the message goes once that has ended and the brief has gone.
    const settingUp = this.#settingUp.get(id);
    if (settingUp) {
      void settingUp.then(async (started) => {
        if (started) await this.#dispatch(id, { Send: { run_id: runId, text, mode } }).catch((e) => this.#failRun(id, runId, failureOf(e), (e as Error).message));
        else {
          const why = "the session did not start: its worktree setup failed or was stopped";
          this.#failRun(id, runId, "other", why);
        }
      });
      return recorded;
    }
    // Setup is due (the node stopped before it ended): it runs again first, and the message goes once it has ended.
    const due = this.#setupDue(id);
    if (!recorded.queued && due) {
      this.#setUpThenSend(id, runId, text, mode, due);
      return recorded;
    }
    const row = this.store.session(id);
    const send = async () => {
      try {
        await this.#dispatch(id, { Send: { run_id: runId, text, mode } });
      } catch (error) {
        const message = error instanceof Refusal ? error.message : (error as Error).message;
        this.#failRun(id, runId, failureOf(error), message);
        throw error;
      }
    };
    // A hosted session with no claude running makes its box first (a template's first build takes minutes): the
    // launch or send answers now, and the run fails with the provider's words if no box comes up. A send while its
    // start ahead still makes the box shows that start's steps, from the one it is at.
    const provider = hostedOf(row?.local.hosted);
    const joining = this.#ahead.has(id);
    if (!this.#live.has(id) && provider !== undefined && (joining || !hasBox(id))) {
      const end = this.#hostedProgress(id, runId, provider, joining ? stepNow(id) : undefined);
      void send().then(
        () => end(true),
        () => end(false),
      );
      return recorded;
    }
    // A start that first installs its agent program on this machine (the first Claude, Antigravity or OpenAI session
    // since it joined without it) says so while it does, as a hosted start says its steps.
    const installing = !this.#live.has(id) && provider === undefined && row !== undefined ? this.#installing(row.summary.model, row.local.cwd) : undefined;
    if (installing !== undefined) {
      const end = this.#installProgress(id, runId, installing);
      void send().then(
        () => end(true),
        () => end(false),
      );
      return recorded;
    }
    await send();
    return recorded;
  }

  /** What a local start of `model` in the checkout `cwd` installs first, by name: its agent program, and gh for a
   * GitHub checkout (#spawn); undefined when all is here (or can't be installed). */
  #installing(model: string | undefined, cwd: string): string | undefined {
    const agent =
      model !== undefined && isConnectionModel(model)
        ? opencode.found() === undefined
          ? "OpenCode"
          : undefined
        : model !== undefined && antigravity.agyModel(model) !== undefined
        ? antigravity.found() === undefined
          ? "Antigravity"
          : undefined
        : model !== undefined && codex.codexModel(model) !== undefined
          ? installation.foundCodex() === undefined
            ? "Codex for OpenAI's models"
            : undefined
          : model && grok.grokModel(model) ? (existsSync(grokInstall.pinnedPath()) ? undefined : "Grok Build")
          : claudeAt(this.config.claudeBin) === undefined && installsItself()
            ? "Claude Code"
            : undefined;
    const gh = ghMissing() && githubCheckout(cwd) ? "gh" : undefined;
    return agent !== undefined && gh !== undefined ? `${agent} and gh` : (agent ?? gh);
  }

  /** The run's progress line while its start installs `what` on this machine (#installing), as #hostedProgress's. */
  #installProgress(id: string, runId: string, what: string): (started: boolean) => void {
    const itemId = `starting-${runId}`;
    const startedAt = nowIso();
    const text = `Installing ${what} on this machine (first time)`;
    const put = (status: "running" | "completed" | "failed") => {
      try {
        this.update(id, (c) =>
          this.#putItem(c, {
            id: itemId,
            runId,
            status,
            title: "Starting",
            startedAt,
            ...(status === "running" ? {} : { completedAt: c.at }),
            updatedAt: c.at,
            kind: { type: "starting", text, step: "session", startedAt },
          }),
        );
      } catch {}
    };
    put("running");
    let ended = false;
    return (started) => {
      if (ended) return;
      ended = true;
      put(started ? "completed" : "failed");
    };
  }

  /** The run's progress line while the session's hosted computer starts (place/hosted_steps.ts): one item whose words
   * follow each step, which the chat shows under the lead's "working" and the agents panel on the agent; `end` once
   * claude started there or the start failed. */
  #hostedProgress(id: string, runId: string, provider: ProviderId, at?: HostedStep): (started: boolean) => void {
    const itemId = `starting-${runId}`;
    const startedAt = nowIso();
    const put = (text: string, step: HostedStep, status: "running" | "completed" | "failed") => {
      try {
        this.update(id, (c) =>
          this.#putItem(c, {
            id: itemId,
            runId,
            status,
            title: "Starting",
            startedAt,
            ...(status === "running" ? {} : { completedAt: c.at }),
            updatedAt: c.at,
            kind: { type: "starting", text, step: startStep(step), startedAt },
          }),
        );
      } catch {}
    };
    let now: HostedStep = at ?? "computer";
    let text = stepWords(now, provider);
    put(text, now, "running");
    const unwatch = watchSteps(id, (step) => {
      now = step;
      text = stepWords(step, provider);
      put(text, step, "running");
    });
    let ended = false;
    return (started) => {
      if (ended) return;
      ended = true;
      unwatch();
      put(text, now, started ? "completed" : "failed");
    };
  }

  /** `unsent`: what a `sandbox` failure kept for claude's next start, else the run's own message. */
  #failRun(id: string, runId: string, cls: FailureClass, message: string, unsent?: string): void {
    try {
      const text = cls === "sandbox" ? (unsent ?? this.#unreadInput(id, runId)) : undefined;
      this.update(id, (c) => {
        const run = c.runs.find((r) => r.id === runId && isActive(r.status));
        if (!run) return;
        markFailed(c, run, cls, message);
        for (const joined of joinedRuns(c.runs, runId)) markFailed(c, joined, cls, message);
        // Its hosted box didn't come up, so claude never got the message: the recovery's resume, wherever it runs,
        // brings it along; and setup, which ran in no box, is due again.
        if (text) this.#keepUnsent(c, run, text);
      });
    } catch {}
  }

  #hostRuns({ row, runs }: Change, cause: state.EndCause): RunInfo[] {
    const waiting = row.local.legacyWaiting;
    return waiting && preservesQueued(cause) && !row.local.superseded ? runs.filter(run => !waiting.ids.includes(run.id)) : runs;
  }

  #restartLegacy(id: string): void {
    if (this.#stopping || this.#live.has(id)) return;
    const row = this.store.session(id);
    if (!row?.local.legacyWaiting || !row.summary.activeRunId || row.local.superseded || this.#hasSuccessor(row)) return;
    const waiting = row.local.legacyWaiting;
    if (this.store.runs(id).some(run => isActive(run.status) && !waiting.ids.includes(run.id))) return;
    void this.#ensureLive(id, true).then(() => {
      if (!this.#stopping) this.update(id, () => {});
    }, error => {
      if (this.#stopping) return;
      this.update(id, change => {
        const held = change.row.local.legacyWaiting;
        if (!held) return;
        for (const run of change.runs) {
          if (!held.ids.includes(run.id) || run.status !== "queued") continue;
          markFailed(change, run, failureOf(error), (error as Error).message);
        }
      });
    });
  }

  #releaseLegacy(id: string, { row, runs }: Change): void {
    const live = this.#live.get(id);
    const waiting = row.local.legacyWaiting!;
    if (!live || live.closing || live.link.ending || this.#stopping || row.local.superseded || runs.some(run => isActive(run.status) && !waiting.ids.includes(run.id))) return;
    const retries = waiting.startRetries;
    if (retries?.length && (!row.local.unsent?.length || row.local.unsentRunIds?.length === 0)) {
      this.update(id, change => {
        delete change.row.local.legacyWaiting!.startRetries;
        state.closeOut(change.runs.filter(run => retries.includes(run.id)), { kind: "requested", why: "sandbox started" }, change.at);
      });
      return;
    }
    const groups = new Map(row.local.leadGroups);
    const first = waiting.passes < MAX_PASSES ? Math.max(0, waiting.ids.findIndex(run => personGroup(groups.get(run)) || isCompact(this.store.message(id, run)?.text ?? ""))) : 0;
    const runId = waiting.ids[first]!;
    // Held for another account: its process ends first, and the next one, on that account, takes it.
    if (!this.#onItsAccount(id, live, runId)) return;
    this.update(id, change => {
      const held = change.row.local.legacyWaiting!;
      held.ids.splice(first, 1);
      held.passes = first > 0 ? held.passes + 1 : 0;
      if (!held.ids.length) delete change.row.local.legacyWaiting;
    });
    try {
      const text = this.store.message(id, runId)?.text;
      if (!text) throw notFound(`no message for ${runId}`);
      this.#handoff(id, live, runId, { Send: { run_id: runId, text, mode: "plain" } });
      this.#sendNowWaiters.get(runId)?.("delivering");
    } catch (error) {
      this.#failRun(id, runId, failureOf(error), (error as Error).message);
    }
  }

  async #dispatch(id: string, command: Extract<SessionCommand, { Send: unknown }>, alias?: [uuid: string, runId: string], turn?: BenchTurn, attempt?: number): Promise<void> {
    const row = this.#session(id);
    if (!this.#gated(row)) return this.#deliver(id, command, alias);
    if (!this.#bench || row.local.hosted) throw invalid("Bench requires a verified native checkout");
    const runId = alias?.[1] ?? command.Send.run_id;
    if (!turn) {
      const reuse = sessionTurn(this.#bench, row, runId, attempt);
      if (alias) reuse.alias = alias[0];
      const lost = !existsSync(row.local.cwd);
      if (lost) {
        reuse.state.generation = reuse.identity.generation = crypto.randomUUID();
        delete reuse.state.ready;
      }
      return this.#exclusive(reuse, async () => {
        if (this.#hasSuccessor(row) || row.local.superseded || (lost && this.#live.has(id))) throw invalid("Bench checkout is no longer available");
        const [recreated, note] = await this.#restoreWorktree(id, row);
        if (recreated !== lost) throw invalid("Bench checkout changed during restore");
        if (recreated) this.#saveWorktree(row);
        this.update(id, change => { change.row.local.bench = reuse.state; });
        await reuse.check(recreated ? "restore" : "reuse");
        if (note) command.Send.text = `${note}\n\n${command.Send.text}`;
        return this.#dispatch(id, command, alias, reuse);
      });
    }
    const due = this.#setupDue(id);
    if (due) {
      if (this.#bench.offlineSocket) throw invalid("Offline Bench requires staged dependencies");
      if (alias) throw invalid("Bench retry needs a new setup");
      const started = await this.#setUp(id, runId, command.Send.text, command.Send.mode ?? "plain", due, turn.abort.signal, turn);
      if (!started) throw invalid("Bench setup did not start the session");
    } else await this.#deliver(id, command, alias, turn);
  }

  async #deliver(id: string, command: Extract<SessionCommand, { Send: unknown }>, alias?: [uuid: string, runId: string], turn?: BenchTurn): Promise<void> {
    const runId = alias?.[1] ?? command.Send.run_id;
    this.#dispatching.add(runId);
    const [live, note] = await this.#ensureLive(id, false, turn).finally(() => this.#dispatching.delete(runId));
    turn?.abort.signal.throwIfAborted();
    if (this.#session(id).local.superseded) throw invalid(`session ${id} was superseded by a newer thread`);
    // Stopped while the process started: it never goes.
    if (!this.store.runs(id).some((run) => run.id === runId && isActive(run.status))) return;
    live.lastActive = Date.now();
    if (alias) {
      const active = this.update(id, (c) => {
        if (!c.runs.some((run) => run.id === runId && isActive(run.status))) return false;
        (c.row.local.retryAliases ??= []).push([...alias, this.#retries.get(runId)]);
        if (c.row.local.retryWaits) c.row.local.retryWaits = c.row.local.retryWaits.filter((w) => w.runId !== alias[1]);
        return true;
      });
      if (!active) return;
      live.aliases.set(alias[0], alias[1]);
    }
    if (!this.#onItsAccount(id, live, runId, note)) {
      if (turn) throw invalid("Bench handoff account changed");
      return;
    }
    if (turn) {
      await turn.record("ready");
      turn.abort.signal.throwIfAborted();
    }
    this.#handoff(id, live, runId, command, note, turn);
    if (turn?.config.offlineSocket) {
      if (!turn.accepted) throw invalid("Missing protected Bench host");
      await turn.accepted;
    }
    if (turn) this.update(id, change => { change.row.local.bench!.ready = true; });
  }

  /**
   * Whether run `runId` may go to process `live`: one for another account than the process was started on
   * (`send.claudeAccount`, `send.modelAccount`) never does, whether it is fresh, was queued, or came while the session
   * was starting. The process closes first (so a release re-entered by the update below hands it nothing), the session
   * takes the run's account, and the run waits for the next start, on that account (`#releaseLegacy`). `note`: what
   * this start had to tell the run, kept for the next.
   */
  #onItsAccount(id: string, live: Live, runId: string, note?: string): boolean {
    const account = this.store.session(id)?.local.runAccounts?.find(([run]) => run === runId)?.[1];
    if (account === undefined || sameAccount(account, live.account)) return true;
    this.#closeForAccount(id);
    this.update(id, (c) => {
      if (!sameAccount(account, planOf(c.row))) takeAccount(c, runId);
      const waiting = (c.row.local.legacyWaiting ??= { ids: [], passes: 0 });
      if (!waiting.ids.includes(runId)) waiting.ids.unshift(runId);
      if (note) {
        if (!c.row.local.unsent?.length) c.row.local.unsentRunIds = [];
        c.row.local.unsent = [note, ...(c.row.local.unsent ?? [])];
      }
    });
    void live.exited.then(() => this.#restartLegacy(id));
    return false;
  }

  #handoff(id: string, live: Live, runId: string, command: Extract<SessionCommand, { Send: unknown }>, note?: string, turn?: BenchTurn): void {
    if (this.#gated(this.#session(id)) && !turn) throw invalid("Bench handoff requires verification");
    // A claude without the system prompt file gets the rules with the message its start sends; what runs whose box
    // didn't come up or whose session died before starting never sent goes before this one.
    const { local, summary } = this.#session(id);
    const group = local.leadGroups?.find(([id]) => id === runId)?.[1];
    const unsent = personGroup(group) && local.unsentRunIds?.length !== 0 ? [] : local.unsent ?? [];
    if (group && (personGroup(group) || live.link.registration.routineJoins)) command.Send.leadGroup = group;
    if ((local.role === "lead" || local.role === "assistant") && command.Send.mode === "boundary" && !live.link.registration.leadGroup && offClaudeModel(summary.model)) {
      const groups = new Map(local.leadGroups);
      if (!group || !summary.turnRunIds?.length || summary.turnRunIds.some(input => groups.get(input) !== group) ||
        this.store.runs(id).some(run => isActive(run.status) && groups.get(run.id) !== group)) command.Send.mode = "plain";
    }
    if (command.Send.mode === "boundary" && this.#cutsForBoundary(id, live)) command.Send.mode = "plain";
    const ahead = [note, ...unsent].filter((t): t is string => !!t);
    const sent = ahead.length ? { Send: { ...command.Send, text: [...ahead, command.Send.text].join("\n\n") } } : command;
    // Record provenance before handoff: a replacement node can adopt the host immediately after send.
    if (unsent.length) {
      this.update(id, (c) => {
        const run = c.runs.find((r) => r.id === runId);
        if (!run) throw notFound(`no run ${runId}`);
        const prior = c.row.local.unsentRunIds;
        run.carriedRunIds = !prior || run.carriedRunIds === null ? null : [...new Set([...prior, ...(run.carriedRunIds ?? [])])];
      });
    }
    if (!live.link.send(sent)) throw new Refusal("internal", "the session's claude process ended");
    if (unsent.length) {
      this.update(id, (c) => {
        c.steers.carry(runId);
        const text = [...unsent, command.Send.text].join("\n\n");
        c.row.local.carriedInputs = [...(c.row.local.carriedInputs ?? []).filter((input) => input.runId !== runId), { runId, text }];
        delete c.row.local.unsent;
        delete c.row.local.unsentRunIds;
      });
    }
  }

  /** A Claude host an older fleetd started, which runs on through an update: its `boundary` ends the turn and drops its
   * calls, so such a message goes to it as `plain`, which its Claude reads right after the calls. */
  #cutsForBoundary(id: string, live: Live): boolean {
    return !live.link.registration.boundaryJoins && !offClaudeModel(this.#session(id).summary.model);
  }

  /** Ends the running turn, and with it the messages that wait on it. A host's stop withdraws those itself, except the
   * ones an older host got as `plain` (`#cutsForBoundary`): the node withdraws them. */
  #stopTurn(id: string, live: Live): void {
    // A full disk stores nothing until somebody makes room: the agent stops before that.
    live.link.send("Interrupt", !!this.store.disk.refused);
    if (!this.#cutsForBoundary(id, live)) return;
    const steers = this.#session(id).local.queuedSteers ?? [];
    for (const run of this.store.runs(id)) {
      if (run.status !== "queued" || !steers.includes(run.id)) continue;
      live.stopped.add(run.id);
      live.link.send({ Withdraw: { run_id: this.#sentAs(live, run.id) } });
    }
  }

  /** The uuid `runId` waits under in the agent: a run sent again (`#resend`) waits under its newest. */
  #sentAs(live: Live, runId: string): string {
    return [...live.aliases].findLast(([, run]) => run === runId)?.[0] ?? runId;
  }

  /** The fleetd run id of claude's user-message uuid. */
  #resolve(live: Live, uuid: string): string {
    return live.aliases.get(uuid) ?? uuid;
  }

  /** The live process, spawning (first start) or resuming the session when there is none. One spawn per session at a
   * time, so two sends never start two processes. */
  #ensureLive(id: string, ahead = false, turn?: BenchTurn): Promise<[Live, string | undefined]> {
    const stages = new Stages("node spawn", id);
    const prior = this.#spawning.get(id) ?? Promise.resolve();
    const next = prior
      .catch(() => {})
      .then(() => {
        stages.done("spawn lock");
        return this.#spawn(id, stages, ahead, turn);
      }).finally(() => {
        if (this.#spawning.get(id) === next) this.#spawning.delete(id);
      });
    this.#spawning.set(id, next);
    return next;
  }

  /** `ahead`: started with no send (`SessionLaunch.ahead`), so its note waits with the launch's prompt for the first. */
  async #spawn(id: string, stages: Stages, ahead = false, turn?: BenchTurn): Promise<[Live, string | undefined]> {
    if (this.#session(id).local.superseded) throw invalid(`session ${id} was superseded by a newer thread`);
    if (this.#gated(this.#session(id)) && !turn) throw invalid("Bench start requires verification");
    const current = this.#live.get(id);
    // `ending`: its process is gone, and the pump has yet to come to the exit.
    if (current && !current.closing && !current.died && !current.link.ending && !this.#bench?.offlineSocket) {
      if (turn) await turn.check("handoff");
      return [current, undefined];
    }
    if (current) {
      await Promise.race([current.exited, Bun.sleep(EXIT_WAIT_MS)]);
      stages.done("exit wait");
    }
    await this.#scrubs.get(id);
    if (this.#stopping) throw new Refusal("runner_unavailable", "the node is stopping");
    if (this.#bench?.offlineSocket) {
      if (!turn || this.#live.has(id) || ahead) throw invalid("Offline Bench needs a fresh verified dispatch");
      const row = this.#session(id);
      await turn.check("handoff");
      turn.startingHost = true;
      const link = await offlineHost(this.#bench.offlineSocket, turn, row, turn.carry ? undefined : await this.#conversation(id), this.config.benchHooks);
      if (turn.abort.signal.aborted || this.#stopping) {
        link.send(shutdown(0));
        throw invalid("Offline Bench dispatch interrupted");
      }
      return this.#attach(id, link, planOf(row), paidOf(row), stages);
    }
    // A person's own sign-in removed since its last start: the workspace's key from now on where that is theirs to use,
    // else a plain refusal (`#signedOut`).
    // The account this start is for: a fallback to the workspace's key below still runs that account's turns.
    const startedFor = planOf(this.#session(id));
    const signedOut = this.#signedOut(this.#session(id));
    const moved = this.#newConversation(id, signedOut === undefined);
    const row = this.#session(id);
    const env = runnerEnv(this.config);
    // A profile on an Antigravity model runs `agy acp`, one on an OpenAI model `codex app-server`; its conversation resumes from
    // the id its host keeps.
    const agy = antigravity.agyModel(row.summary.model) !== undefined;
    const onCodex = !agy && codex.codexModel(row.summary.model) !== undefined;
    const onGrok = grok.grokModel(row.summary.model) !== undefined;
    const connection = isConnectionModel(row.summary.model) ? row.local.connection : undefined;
    const offClaude = offClaudeModel(row.summary.model);
    const tools = toolsRole(row.local.role ?? "plain");
    const fresh = !tools || this.#freshTools(id, row, offClaude, current);
    let resume = false;
    try {
      if (!offClaude) resume = state.startMode(row.local, claude.configDir(env), id, existsSync);
    } catch (error) {
      throw new Refusal("runner_unavailable", (error as Error).message);
    }
    // A worktree that is gone (a crash, a stop that removed it, a person) comes back first, at the same path.
    const [recreated, rebuilt] = turn ? [false, undefined] : await this.#restoreWorktree(id, row);
    if (recreated) this.#saveWorktree(row);
    stages.done("worktree");
    if (!existsSync(row.local.cwd)) throw invalid(`the session's workspace ${row.local.cwd} is missing`);
    // A GitHub repo added after this machine joined without gh: the agent's gh (order_token.ts) needs one to run, so its
    // first session installs it (the chat shows it, #send), before the session's PATH is read. Not fatal: the agent's
    // other work goes on, and its gh says it isn't there.
    if (hostedOf(row.local.hosted) === undefined && ghMissing() && githubCheckout(row.local.cwd)) {
      await ensureGh().then(
        () => stages.done("gh install"),
        (error: Error) => console.warn(`${nowIso()} WARN ${error.message}`),
      );
    }
    // The flags and variables an admin gave this tool, those it takes: under everything fleetd starts it with.
    const codingTool = isConnectionModel(row.summary.model) ? "opencode" : agy ? "antigravity" : onGrok ? "grok" : onCodex ? "codex" : "claude";
    const given: Given = turn || hostedOf(row.local.hosted) !== undefined ? { flags: [], variables: [] } : await optionsFor(this.home, codingTool, this.config.claudeBin, env);
    delete row.summary.toolOptions;
    if (given.start) row.summary.toolOptions = given.start;
    if (given.start) stages.done("tool options");
    Object.assign(env, Object.fromEntries(given.variables));
    const spec = await this.#spec(row, resume, env);
    await keepSessionVariables(join(this.home, "sessions", id), given.variables);
    // The agent hears that its worktree was rebuilt before anything else, so it checks what is left; and a claude
    // without the system prompt file, its rules; then which MCP servers this start left out (`#spec`).
    const skipped = this.#mcpSkipped.get(id);
    this.#mcpSkipped.delete(id);
    let note = [signedOut, moved, rebuilt, skipped].filter((t): t is string => !!t).join("\n\n") || undefined;
    // Antigravity and Codex take the system prompt at startup, never in a note.
    if (this.#noPromptFile && row.local.systemPrompt && !offClaude) {
      delete spec.systemPrompt;
      note = note ? `${row.local.systemPrompt.trimEnd()}\n\n${note}` : row.local.systemPrompt.trimEnd();
    }
    const file = offClaude ? undefined : claude.sessionFile(claude.configDir(spec.env), spec.cwd, id);
    if (file) spec.resume = existsSync(file);
    stages.done("spec");
    const mark = marker(id);
    const provider = hostedOf(row.local.hosted);
    if (agy && provider !== undefined) throw new Refusal("runner_unavailable", "Antigravity agents run on this workspace's own machines, not in hosted sandboxes yet");
    if (onCodex && provider !== undefined) throw new Refusal("runner_unavailable", "OpenAI agents run on this workspace's own machines, not in hosted sandboxes yet");
    if (onGrok && provider !== undefined) throw new Refusal("runner_unavailable", "Grok Build needs a linked machine on this workspace.");
    if (isConnectionModel(row.summary.model) && !connection) throw new Refusal("runner_unavailable", "This work was started without its model's endpoint. Start it again.");
    if (connection && provider !== undefined) throw new Refusal("runner_unavailable", `Work on ${connection.name} needs a linked machine on this workspace.`);
    const agent: { program: string; args: string[]; env: Env; teamKey?: boolean } | undefined = connection ? await this.#opencode(row, connection, spec, mark) : agy || onGrok ? await this.#acp(row, spec, mark, onGrok) : onCodex ? await this.#codex(row, spec, mark) : undefined;
    // A machine that joined with only what its workspace's models needed has no Claude Code: its first Claude session
    // installs it (the chat shows it, #send), never a command for the person to copy.
    if (!agent && provider === undefined) {
      const found = claudeAt(this.config.claudeBin);
      if (found === undefined && installsItself()) {
        try {
          this.config.claudeBin = await ensureClaude(this.config.claudeBin);
        } catch (error) {
          throw new Refusal("runner_unavailable", (error as Error).message);
        }
        stages.done("claude install");
        void this.runnerInfo().catch(() => {});
      } else if (found !== undefined && found !== this.config.claudeBin && !this.config.claudeBin.includes("/")) {
        // The node started before the join installed it: the bare `claude` it looked for is a path now.
        this.config.claudeBin = found;
      }
    }
    const place = pick({ sessionId: id, dir: spec.hostDir!, role: row.local.role ?? "plain", account: !!row.local.claudeAccount, ...(provider ? { hosted: provider } : {}), ...(row.local.size ? { size: row.local.size } : {}) });
    const launch = {
      fleetd: this.config.fleetd,
      dir: spec.hostDir!,
      sessionId: id,
      program: agent?.program ?? this.config.claudeBin,
      args: withFlags(codingTool, agent?.args ?? claude.args(spec), given.flags),
      cwd: spec.cwd,
      env: withVariables(agent?.env ?? claude.spawnEnv(spec, mark), given.variables),
      // A binary that isn't there is reported as missing below, not as a scope that failed to start it.
      ...(existsSync(agent?.program ?? this.config.claudeBin) ? { scope: await currentScope() } : {}),
    };
    // A hosted box that came up but where the session couldn't start (Claude out of its reach, fleetd's host not up in
    // it, the box gone meanwhile): a lead tries once more in a new box after a while; a task's recovery does that.
    const notReady = (error: unknown) => provider !== undefined && (error instanceof BoxNotReady || !(error instanceof LaunchError));
    let link: HostLink;
    if (turn) {
      launch.env.FLEETD_BENCH_GATE = "1";
      await turn.check("handoff");
      turn.startingHost = true;
    } else delete launch.env.FLEETD_BENCH_GATE;
    try {
      link = await place.start(launch).catch(async (error: unknown) => {
        if (!notReady(error) || row.local.role !== "lead") throw error;
        console.warn(`${nowIso()} WARN a lead's hosted start failed; it is tried once more {"sessionId":"${id}","inMs":${HOSTED_RETRY.ms},"error":${JSON.stringify((error as Error).message)}}`);
        await Bun.sleep(HOSTED_RETRY.ms);
        stepped(id, "again");
        return place.start(launch);
      });
    } catch (error) {
      if (!agent && error instanceof LaunchError && error.refused?.missing && !existsSync(this.config.claudeBin))
        throw new Refusal("runner_unavailable", `${this.config.claudeBin} was not found on PATH`, `install Claude Code: curl -fsSL https://claude.ai/install.sh | bash`);
      // Hosted: the provider's or the box's own words, which never name this machine's claude or paths; recovery starts
      // a run whose box didn't come up again, wherever the slot board then puts it.
      if (provider !== undefined) {
        const said = error instanceof LaunchError ? error.message : `its ${NAMES[provider]} sandbox came up, but the agent couldn't start in it`;
        if (!(error instanceof LaunchError)) console.warn(`${nowIso()} WARN a hosted session didn't start in its box {"sessionId":"${id}","error":${JSON.stringify((error as Error).message)}}`);
        throw new Refusal("runner_unavailable", said, undefined, error instanceof HostedDown || notReady(error) ? "sandbox" : undefined);
      }
      throw new Refusal("runner_unavailable", `could not start ${agent?.program ?? this.config.claudeBin}: ${(error as Error).message} (cwd ${spec.cwd})`);
    }
    stages.done("session host");
    if (turn?.abort.signal.aborted) {
      link.send(shutdown(0));
      await place.stop(launch.dir);
      turn.abort.signal.throwIfAborted();
    }
    return this.#attach(id, link, startedFor, paidOf(row, agent?.teamKey), stages, note, ahead, tools, fresh, row);
  }

  #attach(id: string, link: HostLink, startedFor: ReturnType<typeof planOf>, paid: ReturnType<typeof paidOf>, stages: Stages, note?: string, ahead = false,
    tools?: ReturnType<typeof toolsRole>, fresh = false, row = this.#session(id)): [Live, string | undefined] {
    // A send may have queued during startup. Commit only this spawn's fields onto the current row.
    const latest = this.#session(id);
    // A replacement may have retired this thread while its program installed or its box started.
    if (latest.local.superseded) {
      link.send(shutdown(0));
      throw invalid(`session ${id} was superseded by a newer thread`);
    }
    latest.local.started = true;
    if (paid) latest.local.paid = paid;
    else delete latest.local.paid;
    delete latest.local.stoppedRetryIds;
    latest.local.pid = link.pid;
    const start = startOf(link.pid);
    if (start !== undefined) latest.local.pidStart = String(start);
    else delete latest.local.pidStart;
    for (const key of ["mcpSkipped", "mcpChange", "mcpSkippedAt", "toolOptions"] as const) {
      if (row.summary[key] === undefined) delete latest.summary[key];
      else Object.assign(latest.summary, { [key]: row.summary[key] });
    }
    this.store.commit(latest, [], false);
    const live = this.#newLive(link, this.#secrets(latest));
    live.account = startedFor;
    live.paid = paid;
    this.#live.set(id, live);
    void this.#pump(id, live, undefined);
    // Marks only for a claude known to start on the tools as they are now; else none, so its next turn resumes it once.
    if (tools) {
      const marks = join(this.home, "sessions", id, TOOLS_FILE);
      live.toolMarks = fresh ? toolMarks(tools) : null;
      const kept = live.toolMarks ? writeFresh(marks, JSON.stringify(live.toolMarks)) : inOrder(marks, () => rm(marks, { force: true }));
      kept.catch((error) => {
        console.warn(`${nowIso()} WARN the marks of the session's fleetd tools were not kept {"sessionId":"${id}","error":${JSON.stringify(String(error))}}`);
      }).finally(() => delete live.toolMarks);
    }
    stages.end();
    if (ahead && note) {
      this.update(id, (c) => {
        if (!c.row.local.unsent?.length) c.row.local.unsentRunIds = [];
        c.row.local.unsent = [note, ...(c.row.local.unsent ?? [])];
      });
      return [live, undefined];
    }
    return [live, note];
  }

  /** The launch of a session on an endpoint a person added: OpenCode (installed first when the machine has none), in a
   * home of the session's own, never where the machine's own OpenCode settings would reach it. Its host's relay reads
   * the endpoint's key (runner/host/opencode_relay.ts). */
  async #opencode(row: SessionRow, connection: SessionConnection, spec: claude.SessionSpec, mark: string): Promise<{ program: string; args: string[]; env: Env }> {
    const settings = opencode.managed();
    if (settings !== undefined) throw new Refusal("runner_unavailable", settings);
    let program: string;
    try {
      program = await opencode.ensure();
    } catch (error) {
      throw new Refusal("runner_unavailable", (error as Error).message);
    }
    const dir = join(this.home, "sessions", row.summary.sessionId);
    const home = opencodeHome(dir);
    const stateFile = join(dir, OPENCODE_STATE);
    const { [claude.ORDER_ENV_FILE_ENV]: envFile, ...own } = spec.env;
    // Only for when OpenCode can't open the conversation it has, as after an update of its own.
    const history = existsSync(stateFile) ? await this.#conversation(row.summary.sessionId) : undefined;
    const acp = opencodeSpec.spec({
      ...this.#acpOptions(row, spec, stateFile),
      home,
      connection,
      env: own,
      ...(envFile ? { envFile } : {}),
      ...(history ? { history } : {}),
    });
    await writeFresh(join(dir, "acp.json"), JSON.stringify(acp));
    return { program, args: opencodeSpec.args(), env: this.#acpEnv(row, opencodeSpec.spawnEnv(own, home), mark) };
  }

  /** What the host's ACP driver runs every such agent with. */
  #acpOptions(row: SessionRow, spec: claude.SessionSpec, stateFile: string) {
    return {
      exactReview: row.local.exactReview ?? row.local.exactModel,
      cwd: spec.cwd,
      addDirs: spec.addDirs,
      mcpConfig: readFileSync(spec.mcpConfig!, "utf8"),
      ...(row.local.systemPrompt ? { systemPrompt: row.local.systemPrompt } : {}),
      effort: spec.effort,
      approval: spec.runtimeMode === "approval-required" || !!row.local.allowedOnly,
      deny: spec.disallowedTools,
      allow: spec.allowedTools,
      ask: row.local.allowedOnly ? [] : claude.roleAsk(row.local.role ?? "plain", spec.runtimeMode),
      stateFile,
      role: row.local.role ?? "plain",
      leadOnly: this.#leadOnly(join(this.home, "sessions", row.summary.sessionId)),
    };
  }

  /** `env` with what such an agent's host reads: its mark, its spec, and whose secrets it masks. */
  #acpEnv(row: SessionRow, env: Env, mark: string): Env {
    env[claude.SESSION_MARKER] = mark;
    env[antigravity.ACP_ENV] = join(this.home, "sessions", row.summary.sessionId, "acp.json");
    if (hostedOf(row.local.hosted) === undefined) env.FLEETD_MASK_HOME = this.home;
    env.FLEETD_MASK_PROJECT = row.summary.projectId;
    if (row.local.orderId) env.FLEETD_MASK_ORDER = row.local.orderId;
    return env;
  }

  /** An Antigravity session's launch: agy (installed first when the machine has none), on the account the workspace
   * chose (a person's own sign-in, node/actions/model_signin.ts, or the team's key), else the team's key
   * (`gemini_key`) unless an endpoint the machine set would get it, else signed in as the machine's agy is, and the
   * ACP spec its host drives it with (runner/host/acp.ts). Bot and order variables reach shell commands through
   * `BASH_ENV` (never agy's own auth). */
  async #acp(row: SessionRow, spec: claude.SessionSpec, mark: string, onGrok: boolean): Promise<{ program: string; args: string[]; env: Env; teamKey: boolean }> {
    let program: string;
    try {
      program = onGrok ? await grokInstall.ensure() : await antigravity.ensure();
    } catch (error) {
      throw new Refusal("runner_unavailable", (error as Error).message);
    }
    const dir = join(this.home, "sessions", row.summary.sessionId);
    // The account the workspace chose for it (the person's own Google sign-in, or the team's key); none: the team's
    // key where this machine holds one, else the machine's own sign-in. A bot's own GEMINI_API_KEY /
    // GOOGLE_GEMINI_BASE_URL reaches its shell commands only, never agy's login.
    const chosen = row.local.modelAccount as ModelAccount | undefined;
    const authEnv: Env = { ...spec.env };
    if (chosen) {
      delete authEnv[antigravity.KEY_ENV];
      delete authEnv[antigravity.ENDPOINT_ENV];
    }
    let signinDir: string | undefined;
    let teamKey = false;
    if (chosen && chosen.provider !== (onGrok ? "xai" : "google")) throw invalid("The sign-in doesn't match the model provider.");
    if (chosen?.account.kind === "person") {
      try {
        signinDir = signinDirFor(this.home, chosen.provider, accountKey(chosen.account));
      } catch (error) {
        throw new Refusal("runner_unavailable", (error as Error).message);
      }
      delete authEnv[antigravity.ENDPOINT_ENV];
    } else if (!onGrok && !authEnv[antigravity.KEY_ENV] && !authEnv[antigravity.ENDPOINT_ENV]) {
      // The team's key goes only to Google's own endpoint or the one its admins saved with it: never to an endpoint
      // the machine's environment set.
      let team: [string, string][];
      try {
        team = geminiVars(this.home);
      } catch (error) {
        throw new Refusal("runner_unavailable", (error as Error).message);
      }
      if (chosen?.account.kind === "hub" && team.length === 0) {
        // Signed out, as a removed sign-in is: the hub waits for the key on this machine, then starts the work afresh.
        throw new Refusal(
          "runner_unavailable",
          `this machine ${KEY_GONE_MARK}: an admin saves the workspace's Gemini key again in ${AI_SETTINGS} while it is online, and the agent then goes on by itself.`,
          undefined,
          "signed_out",
        );
      }
      for (const [k, v] of team) authEnv[k] = v;
      teamKey = team.length > 0;
    }
    let xai: grok.Auth | undefined;
    if (onGrok) {
      if (signinDir) xai = { kind: "signin", path: join(signinDir, grok.ACCESS_FILE) };
      else {
        const saved = keyFileOf(this.home, "xai");
        if (!saved) throw new Refusal("runner_unavailable", `This machine ${KEY_GONE_MARK}: reconnect Grok Build in ${GROK_SETTINGS}.`, undefined, "signed_out");
        xai = { kind: "key", key: "linked", endpoint: saved.endpoint };
      }
    }
    const options = { ...this.#acpOptions(row, spec, join(dir, onGrok ? "grok-session" : "agy-session")), model: spec.model };
    const auth = antigravity.authOf(authEnv);
    const acp = xai ? grok.spec({ ...options, auth: xai }) : antigravity.spec({ ...options, auth });
    // It holds the MCP servers' secrets, as mcp.json does.
    await writeFresh(join(dir, "acp.json"), JSON.stringify(acp));
    const env = xai ? grok.spawnEnv(spec.env, xai, join(dir, "grok")) : antigravity.spawnEnv(spec.env, auth);
    if (!xai) Object.assign(env, antigravity.compactEnv(row.local.role ?? "plain", env));
    const envFile = spec.env[claude.ORDER_ENV_FILE_ENV];
    if (envFile) {
      env.BASH_ENV = envFile;
      env.SHELL = "/bin/bash";
    }
    delete env[claude.ORDER_ENV_FILE_ENV];
    this.#acpEnv(row, env, mark);
    return { program, args: onGrok ? grok.args(spec.model, spec.effort) : signinDir !== undefined ? ["acp", "--gemini-dir", signinDir] : antigravity.args(auth, join(dir, "agy")), env, teamKey };
  }

  /** A node keeps the chat independently of the harness. Carry the original brief and recent settled messages
   * into the first Codex turn only. Don't resend any pending messages, or interpret old tool calls as actions. */
  async #conversation(id: string): Promise<string | undefined> {
    const runs = this.store.runs(id);
    const done = new Set(runs.filter((r) => !isActive(r.status) && r.startedAt).map((r) => r.id));
    if (!done.size) return undefined;
    const messages = await this.store.lastMessages(id);
    const brief = runs[0] && done.has(runs[0].id) ? this.store.message(id, runs[0].id) : undefined;
    const parts: string[] = [];
    let left = 120_000;
    for (const m of messages.reverse()) {
      if (m.id === brief?.id || !m.runId || !done.has(m.runId)) continue;
      const part = `${m.role}: ${m.text}`.slice(-left);
      parts.unshift(part);
      left -= part.length;
      if (!left) break;
    }
    if (brief) parts.unshift(`user: ${brief.text.slice(0, 40_000)}`);
    return parts.length ? parts.join("\n\n") : undefined;
  }

  /** A fresh private home even for a subscription. Only the session host reads the chosen credential. */
  async #codex(row: SessionRow, spec: claude.SessionSpec, mark: string): Promise<{ program: string; args: string[]; env: Env }> {
    const id = row.summary.sessionId;
    const dir = join(this.home, "sessions", id);
    const chosen = row.local.modelAccount as ModelAccount | undefined;
    let signinDir: string | undefined;
    let auth: codex.Auth;
    if (chosen?.account.kind === "person") {
      try {
        signinDir = signinDirFor(this.home, "openai", accountKey(chosen.account));
      } catch {
        throw new Refusal("runner_unavailable", codex.SIGNIN_MISSING_TEXT, undefined, "auth");
      }
      auth = { kind: "signin" };
    } else {
      // A key only goes to the endpoint saved alongside it. Neither the machine's nor a bot's shell variables
      // can redirect workspace requests or override a person's choice.
      auth = codex.authOf(Object.fromEntries(openaiVars(this.home)));
      if (auth.kind !== "key") throw new Refusal("runner_unavailable", codex.KEY_MISSING_TEXT, undefined, "auth");
      const problem = auth.endpoint ? codex.endpointProblem(auth.endpoint) : undefined;
      if (problem) throw new Refusal("runner_unavailable", `the OpenAI endpoint ${problem}`);
    }
    let program: string;
    try {
      program = await installation.ensureCodex();
    } catch (error) {
      throw new Refusal("runner_unavailable", (error as Error).message);
    }
    const home = join(dir, "codex");
    await mkdir(home, PRIVATE);
    const shellHome = await this.#agentHome(row);
    const startup = join(dir, ".zshenv");
    await writeFresh(startup, [
      "unset BASH_ENV ZDOTDIR",
      'if [ -n "${ZSH_VERSION:-}" ] && [ -r "$HOME/.zshenv" ]; then . "$HOME/.zshenv"; fi',
      `. ${shellQuote(spec.env[claude.ORDER_ENV_FILE_ENV]!)}`,
      "",
    ].join("\n"));
    const stateFile = join(dir, "codex-thread");
    const speed = codex.speedOn(auth, row.local.ultrafast ? "ultrafast" : row.local.fast ? "fast" : undefined);
    const history = row.summary.keyFallback || existsSync(stateFile) ? undefined : await this.#conversation(id);
    const launch = codex.spec({
      exactReview: row.local.exactReview ?? row.local.exactModel,
      cwd: spec.cwd,
      addDirs: spec.addDirs,
      mcpConfig: readFileSync(spec.mcpConfig!, "utf8"),
      ...(row.local.systemPrompt ? { systemPrompt: row.local.systemPrompt } : {}),
      model: spec.model,
      effort: spec.effort,
      approval: spec.runtimeMode === "approval-required" || !!row.local.allowedOnly,
      allowedOnly: spec.allowedOnly,
      deny: spec.disallowedTools,
      allow: spec.allowedTools,
      ask: row.local.allowedOnly ? [] : claude.roleAsk(row.local.role ?? "plain", spec.runtimeMode),
      leadOnly: this.#leadOnly(dir),
      stateFile,
      apiKey: auth.kind === "key",
      ...(auth.kind === "key" && auth.endpoint ? { endpoint: auth.endpoint } : {}),
      ...(signinDir ? { signinDir } : {}),
      ...(speed ? { speed } : {}),
      ...(history ? { history } : {}),
      shellEnv: { ...(shellHome ? homeVars(shellHome) : {}), BASH_ENV: startup, ZDOTDIR: dir },
    });
    const config = join(dir, "codex.json");
    await writeFresh(config, JSON.stringify(launch));
    const env = codex.spawnEnv(spec.env, auth, home);
    const shellBin = join(dir, "shell");
    writeWrapper(this.home, "sh", `#!/bin/sh
if [ "\${BASH_ENV:-}" = ${shellQuote(startup)} ]; then . "$BASH_ENV"; fi
exec /bin/sh "$@"
`, shellBin);
    env.PATH = `${shellBin}:${env.PATH ?? "/usr/bin:/bin"}`;
    // The local host opens the credential itself on each request. No key even in the host's starting environment.
    delete env[codex.AUTH_ENV];
    delete env.BASH_ENV;
    // Codex's commands inherit its environment: no XDG folder the machine's file names stays in it.
    if (shellHome) for (const k of NO_XDG) delete env[k];
    if (shellHome) env[SHELL_HOME_ENV] = shellHome;
    env[claude.SESSION_MARKER] = mark;
    env[codex.SPEC_ENV] = config;
    return { program, args: codex.args(), env };
  }

  /** The text of the session's first run: an agent's brief. */
  #firstMessage(id: string): string | undefined {
    const first = this.store.runs(id)[0];
    return first ? this.store.message(id, first.id)?.text : undefined;
  }

  /** Writes the session's files and builds its spec (sessions/mod.rs `spec`): MCP config, settings overlay, system
   * prompt, and the environment. */
  async #spec(row: SessionRow, resume: boolean, base: Env): Promise<claude.SessionSpec> {
    const id = row.summary.sessionId;
    const sessionsDir = join(this.home, "sessions");
    await mkdir(sessionsDir, PRIVATE);
    const ignore = join(sessionsDir, ".ignore");
    if (!existsSync(ignore)) await writeFile(ignore, "# fleetd: sessions' files; searches skip them.\n*\n", { mode: 0o600 });
    const dir = join(sessionsDir, id);
    await mkdir(dir, PRIVATE);
    const sock = leadSocketPath(this.home);
    const role = row.local.role ?? "plain";
    const env: Env = { ...base };
    // The session's Claude account in place of the machine's own login and gateway, read at each start. One the node
    // no longer holds fails the start: it never runs on the machine's login instead. The machine's own settings' `env`
    // would win over the environment, so the account's endpoint, and the other credentials emptied, go in the
    // session's settings overlay too, which outranks them.
    const account = row.local.claudeAccount as ClaudeAccount | undefined;
    let accountSettings: Env = {};
    if (account) {
      try {
        const vars = envFor(this.home, account).vars;
        putOn(env, vars);
        accountSettings = accountSettingsEnv(vars);
      } catch (error) {
        throw new Refusal("runner_unavailable", (error as Error).message);
      }
    }
    // Bot and order variables go to shell commands only (through `env.sh`), never into the harness's process env,
    // so a bot's ANTHROPIC_API_KEY / ANTHROPIC_BASE_URL / etc. can never hijack the harness's model login.
    // Only HEAVY_LANGUAGE_SERVERS is read here for Claude's settings overlay.
    const order = row.local.orderId ? orderVarsForSpawn(this.home, row.summary.projectId, row.local.orderId, readsOnly(row)).vars : [];
    const projectEnv = this.#projectEnv(row.summary.projectId);
    const { project } = projectEnv;
    const botEnv: Env = Object.fromEntries([...project, ...order].filter(([k]) => exportable(k)));
    const envFile = join(dir, "env.sh");
    await this.#writeEnv(row, projectEnv);
    // Configured stdio MCP servers get the bot's and order's variables (which no longer sit in the harness process env)
    // and never inherit workspace or machine model credentials. Direct launches (Claude Code, and ACP sessions without
    // fleetd's own server) run through a 0600 shell wrapper that unsets HARNESS_AUTH_VARS at the OS level and sources
    // `env.sh`, avoiding Claude Code's `${VAR}` expansion in `mcp.json`, `~/.claude/settings.json` / `--settings` env
    // inheritance, and empty-string `""` clears. Gated ACP sessions route configured servers through `fleetd mcp-gateway`,
    // which strips HARNESS_AUTH_VARS at the OS level, does not expand `${VAR}`, and masks their values on error.
    const fleetdEntry = fleetdServer(this.config.fleetd, role, sock, id, row.local);
    const stdio: mcp.StdioLaunch = offClaudeModel(row.summary.model) && fleetdEntry !== undefined
      ? { kind: "env", vars: botEnv }
      : { kind: "wrap", dir: join(dir, mcp.MCP_RUN_DIR), envFile };
    // The configured servers of the session's role, their secrets resolved here, then fleetd's own. The file holds
    // secrets, so it is written as the node's secret files are (0600).
    const kept = mcp.kept(dir);
    const sessionMcp = await mcp.sessionConfig(this.home, kept, fleetdEntry, id, relayServer(this.config.fleetd, sock, id), stdio);
    const mcpConfig = join(dir, "mcp.json");
    // A server reached by address that doesn't answer from here is left out of this start, rather than claude waiting
    // 30 s on it before its first request, and the agent hears it with its next message (../mcp_reach.ts). Not for a
    // hosted session: its claude runs in a box, whose reach isn't this machine's.
    let mcpJson = sessionMcp.json;
    if (hostedOf(row.local.hosted) === undefined) {
      const servers = (JSON.parse(sessionMcp.json) as { mcpServers: Record<string, { type: string; env?: Env }> }).mcpServers;
      if (row.local.branch) {
        for (const server of Object.values(servers)) {
          if (server.type === "stdio") server.env = { ...server.env, FLEETD_STDIO_MCP: "1" };
        }
      }
      const skipped = await reach.unanswered(servers);
      // A lead's summary says what each start left out, none included, and what changed from the start before it,
      // which the hub's chat line says (src/hub/leads/loops.ts `mcpSkipped`); any other agent hears it with its next
      // message.
      const before = row.summary.mcpSkipped ?? [];
      delete row.summary.mcpSkipped;
      delete row.summary.mcpChange;
      delete row.summary.mcpSkippedAt;
      if (role === "lead" || role === "assistant") {
        row.summary.mcpSkipped = skipped;
        row.summary.mcpChange = reach.startChange(before, skipped, reach.addressed(servers).map((s) => s.name));
        row.summary.mcpSkippedAt = nowIso();
      } else if (skipped.length) this.#mcpSkipped.set(id, reach.skippedNote(skipped));
      if (row.local.branch || skipped.length) mcpJson = `${JSON.stringify({ mcpServers: reach.without(servers, skipped) })}\n`;
      if (skipped.length) {
        console.log(`${nowIso()} WARN MCP server left out of this start: it didn't answer within ${reach.MCP_REACH_MS / 1000} s {"session":"${id}","servers":${JSON.stringify(skipped)}}`);
      }
    }
    await writeFresh(mcpConfig, mcpJson);
    const roleVars: Env = {};
    for (const v of claude.PROMPT_CACHE_TTL_VARS) roleVars[v] = env[v] ?? claude.defaultCacheTtl(role);
    Object.assign(roleVars, claude.roleEnv(role, env), claude.compactEnv(role, env));
    Object.assign(env, roleVars, claude.coldCompactEnv(role, env));
    let systemPrompt: string | undefined;
    if (row.local.systemPrompt) {
      systemPrompt = join(dir, "system-prompt.md");
      await writeFresh(systemPrompt, row.local.systemPrompt);
    }
    const prepared = await skills.prepare(dir, row.local.cwd);
    env[skills.DIR_ENV] = skills.skillsDir(dir);
    const settings = join(dir, "settings.json");
    const helperModel = claude.helperModelOf(row.summary.model);
    // A lead of a bot that asks is asked for every tool of its connections, above whatever allows them: an allow rule
    // in a settings file of its folder would let a send through with no approval otherwise.
    // A watcher asks for every tool of its kept connections too. The node answers from its list without a card.
    const ask = row.local.allowedOnly
      ? askRules(kept?.config.servers ?? [])
      : [...claude.roleAsk(role, row.summary.runtimeMode), ...askRules(claude.roleAsking(role, row.summary.runtimeMode, row.local.asking))];
    // A writer or reviewer of a bot that asks: the sends through its custom connections are its lead's (../lead_only.ts).
    const held = this.#leadOnly(dir);
    // What a compaction keeps: the role's instructions, and an agent's first message (its brief) back after it.
    const compact = claude.compactHooks(role, role === "worker" ? this.#firstMessage(id) : undefined);
    await writeFresh(settings, settingsOverlay({ ...accountSettings, ...roleVars }, skills.overrides(prepared), helperModel, ask, !!row.local.fast, claude.heavyLspOn({ ...botEnv, ...env }), holdHook(this.config.fleetd, this.home), noteFile(hostDir(this.home, id)), compact, paceHook(this.config.fleetd), held ? leadOnly.hook(this.config.fleetd, held) : undefined));
    env.FLEETD_NODE_SOCK = sock;
    env.FLEETD_THREAD_ID = id;
    if (role === "worker" && this.monitorRelay) env.FLEETD_TASK_MONITORS = "1";
    env.FLEETD_PROJECT_ID = row.summary.projectId;
    if (row.local.usageBotId) env.FLEETD_USAGE_BOT = row.local.usageBotId;
    else delete env.FLEETD_USAGE_BOT;
    if (hostedOf(row.local.hosted) === undefined) env.FLEETD_MASK_HOME = this.home;
    env.FLEETD_MASK_PROJECT = row.summary.projectId;
    if (row.local.orderId) env.FLEETD_MASK_ORDER = row.local.orderId;
    env[claude.ORDER_ENV_FILE_ENV] = envFile;
    env[claude.AUTO_MEMORY_OFF_ENV[0]] = claude.AUTO_MEMORY_OFF_ENV[1];
    for (const [k, v] of compileCacheEnv(env)) env[k] = v;
    // A writer's commits name its task, so its work merged by hand is found from git alone, and it pushes only a tree
    // its repo's pre-push check passed on.
    if (role === "worker" && row.local.branch) {
      env[WRITER_ENV] = "1";
      env.FLEETD_WRITER_CWD = row.local.cwd;
    }
    const task = row.local.branch ? hooks.branchTask(row.local.branch) : undefined;
    if (task && existsSync(row.local.cwd)) {
      try {
        await hooks.trailerHooks(row.local.cwd, task);
      } catch (error) {
        console.warn(`${nowIso()} WARN commits won't name their task {"sessionId":"${id}","error":${JSON.stringify(String(error))}}`);
      }
      try {
        await hooks.gate(row.local.cwd, env);
      } catch (error) {
        console.warn(`${nowIso()} WARN pushes won't wait for the repo's pre-push check {"sessionId":"${id}","error":${JSON.stringify(String(error))}}`);
      }
    }
    // Its builds and test runners held to its share of the CPUs, its cargo builds taking turns for the machine's
    // build slots and its heavy runs (a repo's full check, a whole suite) for the heavy-run slots. Its bun installs copy
    // packages, so an edit under its node_modules never reaches bun's shared cache or another worktree.
    for (const [k, v] of jobsEnv(env, buildJobsHere())) env[k] = v;
    addToPath(this.home, selfArgv(), env);
    bunCopies.addToPath(this.home, env, row.local.hosted ? undefined : row.local.cwd);
    // Its git and gh read the order's GitHub token as it is at each call, whatever harness runs them.
    const orderToken = row.local.orderId ? orderScriptPath(this.home, row.summary.projectId, row.local.orderId, readsOnly(row)) : undefined;
    if (orderToken) orderTokens.addToPath(this.home, env, orderToken, selfArgv());
    try {
      heavySlots.install(this.home, selfArgv());
    } catch (error) {
      console.warn(`${nowIso()} WARN heavy runs won't take turns: the heavy-run wrapper was not written: ${(error as Error).message}`);
    }
    const scratch = join(this.home, "tmp", scratchName(scratchOwner(row)));
    await this.storage.left(scratch);
    await mkdir(scratch, PRIVATE);
    this.storage.claim(scratch, "scratch", storageOwner(row));
    for (const k of ["TMPDIR", "TMP", "TEMP", "CLAUDE_CODE_TMPDIR"]) env[k] = scratch;
    // The screens' areas: an agent's session gets their tools' variables and skills (Rust's browser SessionHooks).
    const pluginDirs = prepared.pluginDir ? [prepared.pluginDir] : [];
    if (this.launch && role !== "plain") {
      for (const [k, v] of this.launch.env(id, env.PATH)) env[k] = v;
      for (const d of this.launch.pluginDirs()) if (!pluginDirs.includes(d)) pluginDirs.push(d);
    }
    // Every project's lead keeps its browser's sign-ins between sessions, on the profile its project keeps (D221, D310).
    if (role === "lead" || role === "assistant") this.screens?.launched(id, role, row.summary.projectId);
    const allowed = [...(row.local.allowedTools ?? [])];
    // A session kept to its list takes none of its role's: a nightly memory refresh is a lead's, in manual mode, and a
    // lead's own (Read, Edit, Write, all of fleetd's tools) would run for it unasked.
    if (!row.local.allowedOnly) for (const t of claude.roleAllowed(role, row.summary.runtimeMode)) if (!allowed.includes(t)) allowed.push(t);
    return {
      sessionId: id,
      resume,
      mustResume: false,
      cwd: row.local.cwd,
      addDirs: row.local.addDirs ?? [],
      model: row.summary.model,
      effort: row.summary.effort,
      runtimeMode: row.summary.runtimeMode,
      allowedTools: allowed,
      allowedOnly: !!row.local.allowedOnly,
      ...(systemPrompt ? { systemPrompt } : {}),
      disallowedTools: [...claude.ALWAYS_DISALLOWED, ...claude.roleDisallowed(role), ...(row.local.disallowedTools ?? []), ...(this.#gated(row) ? ["Monitor"] : [])],
      mcpConfig,
      // A session kept to a few tools reads no server but the ones written for it, kept servers or none.
      strictMcp: sessionMcp.strict || !!row.local.allowedOnly,
      settings,
      pluginDirs,
      env,
      hostDir: hostDir(this.home, id),
      isolated: row.local.cwd === join(this.home, "isolated"),
    };
  }

  /** Applies one process's events in order until it exits. Text deltas go only to followers, at most one frame per
   * DELTA_EVERY_MS. */
  async #pump(id: string, live: Live, startRun: string | undefined, stoppedRetryIds?: Set<string>): Promise<void> {
    let runId = startRun;
    let delta: { messageId: string; text: string } | undefined;
    let deltaTimer: ReturnType<typeof setTimeout> | undefined;
    let secrets = live.secrets;
    // The values filled into its browsers from 1Password: masked in what it reports from the fill on.
    let filled: [string, string][] = [];
    const maskerNow = () => (filled.length ? new Masker(secrets).and(Masker.thorough(filled)) : new Masker(secrets));
    let masker = maskerNow();
    const flushDelta = (hold: boolean) => {
      if (!delta) return;
      const keep = hold ? masker.held(delta.text) : 0;
      const out = delta.text.slice(0, delta.text.length - keep);
      const kept = delta.text.slice(delta.text.length - keep);
      const messageId = delta.messageId;
      delta = keep ? { messageId, text: kept } : undefined;
      if (out) this.#thread(id, { type: "delta", messageId, ...(runId ? { runId } : {}), append: masker.text(out) });
    };
    for (;;) {
      let raw = await live.link.next();
      if (raw === undefined) {
        if (live.link.detached) break;
        // A hosted session's box that stopped says so, in place of the link's silence.
        const why = boxEnd(id);
        raw = { Exited: { code: null, signal: null, stderr_tail: why ?? "the runner stopped reporting on claude", ...(why ? { why } : {}) } };
      }
      // While a full disk takes no writes the event waits, before it changes anything. It isn't acknowledged either: a node
      // that stops meanwhile gets it again from the host.
      const written = !(typeof raw === "object" && raw !== null && "Delta" in raw);
      while (written && this.store.disk.refused && !live.link.detached) {
        if (diskFull(this.store.disk.refused)) live.diskFull = true;
        await Bun.sleep(REFUSED_RETRY_MS);
      }
      if (written && this.store.disk.refused) break;
      const more = this.screens?.filledSince(id, filled.length);
      if (more || live.secrets !== secrets) {
        if (more) filled = more;
        secrets = live.secrets;
        masker = maskerNow();
      }
      // Live text is masked as it goes out (flushDelta), whole across its pieces: a form or a key's block cut between
      // two Deltas matches in neither.
      const event = typeof raw === "object" && raw !== null && "Delta" in raw ? raw : masker.value(raw);
      live.lastActive = Date.now();
      try {
        if (typeof event === "string") continue;
        const [kind, body] = Object.entries(event)[0] as [string, any];
        if ((kind === "RunStarted" || kind === "Joined" || kind === "RunEnded") && stoppedRetryIds?.has(body.run_id)) continue;
        switch (kind) {
          case "Delta":
            if (!this.#followed.has(id)) break;
            if (delta && delta.messageId !== body.message_id) flushDelta(false);
            delta = delta ? { messageId: delta.messageId, text: delta.text + body.append } : { messageId: body.message_id, text: body.append };
            if (!deltaTimer)
              deltaTimer = setTimeout(() => {
                deltaTimer = undefined;
                flushDelta(true);
              }, DELTA_EVERY_MS);
            break;
          case "Exited":
            clearTimeout(deltaTimer);
            this.#exited(id, live, body);
            live.link.applied++;
            live.markExited();
            return;
          case "Init": {
            const { local, summary } = this.#session(id);
            if (local.role !== "lead" && local.role !== "assistant") break;
            const model = summary.model;
            const expected = antigravity.agyModel(model) ?? codex.codexModel(model) ?? grok.grokModel(model) ?? model;
            // ACP speaks bare model ids. Keep the provider prefix from the session when they match.
            if (body.model) this.update(id, (c) => {
              c.row.summary.leadModel = body.model === expected ? model : body.model;
            });
            break;
          }
          case "RunStarted": {
            const started = this.#resolve(live, body.run_id);
            runId = started;
            secrets = live.secrets = this.#secrets(this.#session(id));
            masker = maskerNow();
            live.ending = undefined;
            this.update(id, (c) => {
              c.row.local.pumpRunId = started;
              c.steers.started(started, started, providerOfModel(c.row.summary.model) === "openai");
              let run = c.runs.find((r) => r.id === started);
              // A turn claude started by itself (a Monitor's notice): a run of the session's from here.
              if (!run) {
                run = { id: started, status: "running", ordinal: this.store.nextOrdinal(id), startedAt: c.at };
                c.runs.push(run);
              }
              state.started(c.runs, run, c.at);
              this.#dropRunOut(c, live);
            }, started);
            break;
          }
          case "Joined":
            this.update(id, (c) => {
              const joined = this.#resolve(live, body.run_id);
              c.steers.started(joined, runId ?? joined, false);
              const run = c.runs.find((r) => r.id === joined);
              if (run && (run.status === "queued" || run.status === "starting")) {
                run.status = "running";
                run.startedAt ??= c.at;
              }
              if (run && isActive(run.status) && runId && runId !== joined && providerOfModel(c.row.summary.model) === "claude") {
                run.joinedTo = runId;
                for (const member of joinedRuns(c.runs, joined)) member.joinedTo = runId;
                const attempt = this.#retries.get(joined);
                if (attempt !== undefined) {
                  this.#retries.set(runId, Math.max(attempt, this.#retries.get(runId) ?? 0));
                  this.#retries.delete(joined);
                }
              }
            });
            break;
          case "AssistantText":
            if (delta?.messageId === body.message_id) delta = undefined;
            this.update(id, (c) => {
              const prior = this.store.message(id, body.message_id);
              if (!prior || prior.runId === runId) c.steers.text(runId, body.message_id, body.text);
              const message: ThreadMessage = prior
                ? { ...prior, text: `${prior.text}\n\n${body.text}` }
                : { id: body.message_id, ...(runId ? { runId } : {}), role: "assistant", text: body.text, createdAt: c.at };
              c.row.summary.latestAssistantTail = state.assistantTail(message.text);
              this.#putMessage(c, message);
            }, runId);
            break;
          case "Item": {
            const item = body as ThreadItem;
            if (item.kind.type === "permission") {
              const requestId = item.kind.requestId;
              this.update(id, (c) => {
                this.#cancelPrompt(c, requestId);
                c.row.local.queuedPrompts = (c.row.local.queuedPrompts ?? []).filter((p) => p.requestId !== requestId);
                if (c.row.summary.pendingPermission?.requestId === requestId) this.#nextPrompt(c);
              });
            } else {
              this.#step(live, item);
              this.#watching(id, live, item);
              this.update(id, (c) => this.#putItem(c, item), runId);
              if (item.status === "completed" || item.status === "failed") this.onItemEnded?.(id, item);
            }
            break;
          }
          case "WatchEnded":
            // Its notice is queued in claude, so nothing more of it can fire; but only a turn that starts after it, or
            // one that asks the model again after it, tells the agent. A claude killed first (the Monitor's script went
            // with it, as when the whole machine's session stops) never did, so it stays kept for the wake that says it
            // was lost. `"*"` means all host-side monitors (`mcp__fleetd__monitor`) ended.
            if (body.tool_use_id === "*") {
              this.update(id, (c) => {
                c.row.local.monitors = (c.row.local.monitors ?? []).map((m) => {
                  if (!m.host) return m;
                  live.watching.delete(m.id);
                  return { ...m, ended: true as const };
                });
              });
            } else {
              live.watching.delete(body.tool_use_id);
              this.update(id, (c) => {
                c.row.local.monitors = (c.row.local.monitors ?? []).map((m) => (m.id === body.tool_use_id ? { ...m, ended: true as const } : m));
              });
            }
            break;
          case "Compacting":
            this.update(id, (c) => void (c.announce = true));
            break;
          case "PermissionRequest":
            this.#permission(id, live, body.request_id, body.tool_name, body.input, body.summary, runId);
            break;
          case "RunEnded": {
            const ended = this.#resolve(live, body.run_id);
            // A call cut off with its run never reports its end.
            live.tools.clear();
            if (body.exited) live.died = true;
            this.#runEnded(id, live, ended, body.outcome, body.usage, body.untold_watches ?? [], body.tool_calls);
            break;
          }
          case "Seen":
            if (this.store.session(id)?.local.steerTracks) this.update(id, (c) => c.steers.seen((body.run_ids as string[]).map((r) => this.#resolve(live, r))));
            break;
          case "SendNow": {
            const run = this.#resolve(live, body.run_id);
            // Commit before acknowledging the receipt: a replacement node may see only RunEnded.
            if (body.outcome === "stopped" && runId) {
              const stop = { run: runId, next: run };
              this.update(id, (c) => void (c.row.local.stoppedFor = stop));
            }
            this.#sendNowWaiters.get(run)?.(body.outcome);
            this.#sendNowWaiters.delete(run);
            this.update(id, (c) => c.steers.sendNow(run, body.outcome, body.stopped_tool ?? undefined));
            break;
          }
          case "Usage":
            if (this.#followed.has(id)) this.#thread(id, { type: "usage", runId: this.#resolve(live, body.run_id), usage: body.usage });
            break;
          case "RateLimit":
            if (body.limit_type) {
              const account = live.account && modelAccountKey(providerOfModel(this.#session(id).summary.model) as AccountProvider, live.account);
              const key = `${account ?? ""}/${body.limit_type}`;
              this.#limits.delete(key);
              this.#limits.set(key, {
                ...(account ? { account } : {}),
                limitType: body.limit_type,
                status: body.status,
                observedAt: nowIso(),
                ...(body.utilization === null || body.utilization === undefined ? {} : { utilization: body.utilization }),
                ...(body.resets_at ? { resetsAt: new Date(body.resets_at * 1000).toISOString() } : {}),
              });
              if (this.#limits.size > 256) this.#limits.delete(this.#limits.keys().next().value!);
            }
            break;
          case "Spans":
            this.store.putSpans(
              (body as SpanWire[]).map((s) => ({
                ...s,
                sessionId: s.sessionId ?? id,
                ...(s.kind === "run" && live.paid ? { extra: { ...s.extra, paid: live.paid } } : {}),
              })),
              Date.now(),
              SPANS_KEPT,
              this.#spans.sent,
            );
            void this.#flushSpans();
            break;
          case "Withdrawn": {
            const run = this.#resolve(live, body.run_id);
            const byStop = live.stopped.delete(run) || !!body.by_stop;
            if (body.cancelled && !byStop) live.withdrawn.add(run);
            this.#withdrawWaiters.get(run)?.(!!body.cancelled);
            this.#withdrawWaiters.delete(run);
            this.update(id, (c) => c.steers.withdrawn(run, !!body.cancelled, byStop));
            break;
          }
          default:
            // Queued: nothing to apply.
            break;
        }
      } catch (error) {
        console.warn(`${nowIso()} WARN session event not applied {"sessionId":"${id}","error":${JSON.stringify(String(error))}}`);
      } finally {
        live.link.applied++;
      }
    }
    clearTimeout(deltaTimer);
    live.markExited();
  }

  #permission(id: string, live: Live, requestId: string, toolName: string, input: unknown, summary: string, runId: string | undefined): void {
    if (this.#session(id).local.superseded) return;
    const decision = this.update(id, (c) => {
      const decision = state.autoAnswer(c.row.summary.runtimeMode, !!c.row.local.allowedOnly, toolName, input, c.row.local.asking, c.row.local);
      this.#putItem(c, {
        id: permissionItemId(requestId),
        ...(runId ? { runId } : {}),
        status: decision ? "completed" : "running",
        title: `Permission: ${toolName}`,
        startedAt: c.at,
        ...(decision ? { completedAt: c.at } : {}),
        updatedAt: c.at,
        kind: { type: "permission", requestId, toolName, summary, ...(decision ? { decision } : {}) },
      });
      if (!decision) {
        const prompt: PendingPermission = {
          requestId: requestId || "?",
          toolName: toolName || "?",
          summary: tailUtf16(summary, 2000),
          ...(JSON.stringify(input).length <= 64 * 1024 ? { input } : {}),
        };
        if (c.row.summary.pendingPermission) (c.row.local.queuedPrompts ??= []).push(prompt);
        else c.row.summary.pendingPermission = prompt;
        const active = c.runs.find((r) => isActive(r.status));
        if (active) active.status = "waiting";
      }
      return decision;
    });
    if (decision) live.link.send({ Answer: { request_id: requestId, decision, by: "policy" } });
  }

  #runEnded(id: string, live: Live, runId: string, outcome: state.RunOutcome, usage: unknown, untold: string[] = [], toolCalls?: number): void {
    if (this.offlineBench) live.closing = live.between = true;
    const ended = this.store.run(id, runId);
    if (ended?.joinedTo || this.#retryWaits.get(runId)?.sessionId === id) return;
    // A hosted session's turn ended: its box's work comes back to the machine, then any new commits on its task
    // branch are pushed (only if the box is cleanly on the task branch); a local writer pushes right away before
    // stopIdle can remove it from #live.
    this.#pushSession(id, { fromTurnEnd: true });
    // The node cut it after the machine woke: a network failure, which the node's retry resumes.
    if (live.slept === runId) {
      live.slept = undefined;
      live.ending = undefined;
      if (outcome === "Interrupted" || (typeof outcome === "object" && "Failed" in outcome))
        outcome = { Failed: { class: "network", message: "the machine slept, and claude's stream did not come back after it woke", retries: 0 } };
    }
    let retries = 0;
    const filledUp = live.diskFull;
    live.diskFull = undefined;
    if (typeof outcome === "object" && "Failed" in outcome) {
      const failure = outcome.Failed;
      const { dispatchId, threadId } = this.offlineBench ? this.#offlinePending.get(id) ?? {} : {};
      if (dispatchId && threadId) this.update(id, (c) => { if (c.row.local.bench) c.row.local.bench.carry = { dispatchId, threadId }; });
      // claude never said `started` and no API call answered: it never took the message in, so a retry sends the
      // message itself.
      const unread = failure.apiStatus === undefined && ended?.status === "starting";
      if (unread && claude.sessionInUse(failure.message) && this.#resendRefused(id, live, runId)) return;
      // The agent's process ended for the subagent the turn before it ran (host/acp.ts): its message goes again at once,
      // in a new one, as the same run. As often as that happens: each time a turn ran a subagent, not a retry's count.
      const waiting = ended?.status === "queued" || ended?.status === "starting";
      if (waiting && failure.message.includes(CLOSED_TEXT)) {
        // Held as a retry only until it is sent (so the old process's exit doesn't close it out), never counted.
        this.#retries.set(runId, 0);
        live.closing = true;
        this.#resend(id, runId, 0, true, undefined, true);
        return;
      }
      // A claude older than the flag: the start goes again, the rules in the message.
      if (unread && claude.promptFileUnknown(failure.message)) {
        this.#noPromptFile = true;
        if (this.#resendRefused(id, live, runId)) return;
      }
      if (this.#fallBack(id, live, runId, failure, unread)) return;
      if (this.#keyFallBack(id, live, runId, failure, unread)) return;
      // A CLI that a full disk ended goes on once there is room, as after a provider's fault.
      if (retryable(failure.class) || (failure.class === "other" && (filledUp || DISK_FULL.test(failure.message)))) {
        // One that did a step since it went again got through: a long run's faults don't add up to its end.
        const attempt = (toolCalls ? 0 : this.#retries.get(runId) ?? 0) + 1;
        const delay = this.#retrySchedule[attempt - 1];
        if (delay !== undefined) {
          this.#scheduleRetry(id, runId, attempt, delay, failure, unread);
          this.#retries.set(runId, attempt);
          return;
        }
        retries = attempt - 1;
      }
    }
    const retried = this.#retries.delete(runId);
    const model = this.store.session(id)?.summary.model;
    const offClaude = model !== undefined && offClaudeModel(model);
    if (typeof outcome === "object" && "Failed" in outcome && outcome.Failed.class === "auth" && offClaude) {
      // Antigravity or Codex refused its own sign-in or key: the machine's Claude login is fine. The turn fails in the
      // agent's words; the agent goes once no other turn is under way, so the next one starts on the account as it is
      // then (a key saved again, a sign-in renewed), and a message already sent fails in the same words, not lost.
      const others = this.store.runs(id).some((r) => r.id !== runId && isActive(r.status));
      if (!others) {
        // Closed between turns: a message sent while it exits waits for the next start rather than end with it.
        live.closing = true;
        live.between = true;
        live.link.send(shutdown(REAP_GRACE_MS));
      }
    } else if (typeof outcome === "object" && "Failed" in outcome && outcome.Failed.class === "auth") {
      this.#healthChanged((h) => h.authFailed(outcome.Failed.message, Date.now(), this.#loginKey()));
      this.#scheduleLoginCheck(true);
      // Claude refused the sign-in it was started with: this claude goes, so the next turn's start reads the session's
      // account again (one reconnected meanwhile), as an idle one goes.
      live.closing = true;
      live.link.send(shutdown(REAP_GRACE_MS));
    } else if (typeof outcome === "object" && "Failed" in outcome && outcome.Failed.class === "refused") {
      // The model declined the turn, and this claude holds the refused request: it would send it again with every
      // later message. It goes, so the next message resumes the conversation without that turn (runner/host/refused.ts).
      console.warn(`${nowIso()} WARN the model refused a turn; its claude closes so the next message resumes without it {"sessionId":"${id}","runId":"${runId}"}`);
      live.closing = true;
      live.link.send(shutdown(REAP_GRACE_MS));
    } else if (typeof outcome === "object" && "Completed" in outcome) this.#healthChanged((h) => h.runCompleted());
    const cause = live.ending ?? (this.#stopping ? ({ kind: "node_stopping" } as const) : undefined);
    const end = state.runEnd(outcome, cause, false);
    const endedBy = cause && state.causeEndedBy(cause);
    this.update(id, (c) => {
      const at = state.ending(c.runs, runId);
      const root = at === undefined ? undefined : c.runs[at];
      const turn = root ? [root, ...joinedRuns(c.runs, root.id)] : [];
      if (turn.length > 1 && retried) {
        const members = new Set(turn);
        const settled = c.runs.filter(run => !isActive(run.status) || members.has(run));
        const slots = settled.map(run => run.ordinal);
        settled.sort((left, right) => Number(members.has(left)) - Number(members.has(right)));
        settled.forEach((run, index) => run.ordinal = slots[index]!);
      }
      for (const run of turn) {
        // A queued run never reached the agent: keep its message for the next send on process death, node restart, or watchdog interrupt.
        if (
          run.status === "queued" &&
          !live.withdrawn.has(run.id) &&
          (typeof outcome === "object" && "Failed" in outcome
            ? true
            : outcome === "Interrupted" && preservesQueued(cause))
        ) {
          this.#preserveQueuedRun(id, c, run);
        }
        live.withdrawn.delete(run.id);
        delete run.failure;
        if (typeof outcome === "object" && "Completed" in outcome) run.status = "completed";
        else if (outcome === "Interrupted") {
          run.status = "interrupted";
          if (cause) run.failure = state.endedBy(state.causeMessage(cause));
        } else if (typeof outcome === "object" && "Superseded" in outcome) {
          run.status = "interrupted";
          run.supersededBy = this.#resolve(live, outcome.Superseded.by);
          const stop = c.row.local.stoppedFor;
          if (stop?.run === (run.joinedTo ?? run.id) && stop.next === run.supersededBy) run.supersededByStop = true;
        } else {
          run.status = "failed";
          run.failure = { ...(outcome as { Failed: NonNullable<RunInfo["failure"]> }).Failed, retries };
        }
        run.endedAt = c.at;
        if (usage && run === root) run.usage = usage as RunInfo["usage"];
        run.end = end;
        if (endedBy && end === "requested") run.endedBy = endedBy;
        else delete run.endedBy;
        if (toolCalls !== undefined) run.toolCalls = run === root ? toolCalls : 0;
      }
      if (!c.runs.some((r) => isActive(r.status))) live.ending = undefined;
      // A turn that went through to its end took in the notice of a Monitor whose time ran out during it, unless the
      // Monitor ended after the turn's last request: that notice starts a turn of its own, which the task's end must
      // not cut off, so it stays kept until that turn starts.
      if (typeof outcome === "object" && "Completed" in outcome) this.#dropRunOut(c, live, untold);
      if (!c.runs.some((r) => isActive(r.status))) this.#cancelPending(c);
    }, retried ? undefined : runId);
  }

  #exited(id: string, live: Live, exit: state.ExitInfo): void {
    if (this.#live.get(id) !== live) return;
    this.#live.delete(id);
    // Claude has let go of its conversation's file: what its commands printed of a secret goes from it too, before
    // a next start resumes it (`#spawn` waits for that).
    void this.#scrubTranscript(id);
    // Its agent-browser and its tools went with the process: so do its screens, here or elsewhere.
    this.launch?.ended(id);
    const cause: state.EndCause = live.ending ?? (this.#stopping ? { kind: "node_stopping" } : { kind: "exited", exit });
    // A run the node is retrying outlives an exit nobody asked for: the retry resumes the session.
    const requested = state.asked(cause);
    let closed: string[] = [];
    let lost: { id: string; description?: string; untilMs: number }[] = [];
    try {
      this.update(id, (c) => {
        // The node stopping keeps them for the next node, which wakes the session for them. Any other exit nobody asked
        // for wakes it now: each one kept never told the agent it ended, whether it could still fire, its notice was
        // queued as claude died, or its time ran out with no notice (the reaper closes an idle claude only once every
        // deadline has passed). They stay kept, ended, until the wake's turn starts: a wake that never reaches claude
        // (the node goes too) leaves them for the next node's start.
        if (cause.kind !== "node_stopping") {
          // A command in the background still running at its deadline (a dev server) was no longer waited on: its
          // claude closed with nothing lost.
          const now = this.#now();
          const armed = (c.row.local.monitors ?? []).filter((m) => !m.command || m.untilMs > now);
          if (cause.kind === "exited" && !c.runs.some((r) => isActive(r.status))) lost = armed;
          if (lost.length) c.row.local.monitors = lost.map((m) => ({ ...m, ended: true as const }));
          else delete c.row.local.monitors;
        }
        if (!live.between) {
          // A pending retry or send outlives the host. A different turn still working in the dead
          // process has no timer to bring it back, even if it had previously retried itself.
          const runs = this.#hostRuns(c, cause);
          const lostRuns = requested ? runs : runs.filter((r) => !this.#retryWaits.has(r.joinedTo ?? r.id) && !this.#dispatching.has(r.joinedTo ?? r.id));
          this.#preserveQueuedRuns(id, { ...c, runs: lostRuns }, cause, live.withdrawn);
          closed = state.closeOut(lostRuns, cause, c.at).map((i) => lostRuns[i]!.id);
        }
        this.#cancelPending(c);
        if (c.row.local.pid === live.pid) {
          delete c.row.local.pid;
          delete c.row.local.pidStart;
        }
      });
    } catch {}
    for (const run of closed) this.#retries.delete(run);
    live.markExited();
    if (preservesQueued(cause)) this.#restartLegacy(id);
    if (cause.kind === "exited" && lost.length) {
      const reaped = live.closing && !live.ending;
      this.#wakeLost(id, lost, reaped ? "it ran out its time and no notice of it reached you" : exitWords(cause.exit));
    }
  }

  /** A lead's transcript, masked, from where the workspace's copy of it ends (./copy.ts). */
  async #sessionCopy(id: string, offset: unknown, sha256: unknown): Promise<SessionOutput> {
    const row = this.store.session(id);
    if (!row) throw notFound(`no session ${id} on this machine`);
    if (!COPIED_ROLES.includes(row.local.role ?? "plain")) throw invalid(`session ${id} is no lead's: only a lead's session is copied`);
    const held = typeof offset === "number" && typeof sha256 === "string" ? { offset, sha256 } : undefined;
    if (row.local.connection) return { kind: "session_copy", sessionId: id, projectId: row.summary.projectId, cwd: row.local.cwd, ...(await this.#opencodeCopy(row, held)) };
    if (offClaudeModel(row.summary.model)) throw notFound(`session ${id} runs on ${codex.codexModel(row.summary.model) !== undefined ? "OpenAI" : grok.grokModel(row.summary.model) ? "Grok Build" : "Antigravity"}, which keeps no Claude transcript`);
    const copy = await this.#masking.run({
      copy: { sessionId: id, projectId: row.summary.projectId, cwd: row.local.cwd, configDir: row.local.configDir },
      held,
      secrets: this.#secrets(row),
      filled: this.screens?.filledSince(id, 0) ?? [],
    });
    return { kind: "session_copy", ...copy! };
  }

  /** The same for one on OpenCode, whose conversation is a database: copied whole anew by a process of its own, masked
   * here, and kept while its pieces go. */
  async #opencodeCopy(row: SessionRow, held: { offset: number; sha256: string } | undefined) {
    const id = row.summary.sessionId;
    const dir = join(this.home, "sessions", id);
    const [home, file] = [opencodeHome(dir), join(dir, "opencode-copy.db")];
    const read = () => (existsSync(file) ? new Uint8Array(readFileSync(file)) : new Uint8Array());
    let copy = held ? read() : new Uint8Array();
    let piece = copyPiece(copy, held);
    if (piece.offset === 0 || !(piece.end > piece.offset)) {
      await rm(file, { force: true });
      if (existsSync(join(home, opencodeSpec.DATABASE))) {
        const made = Bun.spawn([...this.config.fleetd, "opencode-snapshot", "--home", home, "--out", file], { stdin: "ignore", stdout: "ignore", stderr: "pipe", env: process.env });
        const [said, code] = await Promise.all([new Response(made.stderr).text(), made.exited]);
        if (code !== 0) throw new Refusal("internal", said.trim() || "the OpenCode conversation couldn't be copied");
        await this.#masking.run({ scrub: { opencode: file, shapes: true }, secrets: this.#secrets(row), filled: this.screens?.filledSince(id, 0) ?? [] });
      }
      copy = read();
      piece = copyPiece(copy, held);
    }
    if (!piece.more) await rm(file, { force: true });
    return { offset: piece.offset, size: copy.length, sha256: piece.sha256, dataB64: Buffer.from(copy.subarray(piece.offset, piece.end)).toString("base64"), more: piece.more };
  }

  /** Masks what the session's harness keeps of its conversation (./scrub.ts), off this thread and after whatever is
   * under way on it; `first`, done before, is let have it alone as well. Nothing starts the session meanwhile. */
  #scrubTranscript(id: string, first?: () => Promise<unknown>): Promise<void> {
    const failed = (error: unknown) => console.warn(`${nowIso()} WARN couldn't scrub a session's transcript {"sessionId":"${id}","error":${JSON.stringify(String(error))}}`);
    const job = (): MaskJob | undefined => {
      try {
        const row = this.store.session(id);
        return row && { scrub: this.#conversationAt(row), secrets: this.#secrets(row), filled: this.screens?.filledSince(id, 0) ?? [] };
      } catch (error) {
        failed(error);
      }
    };
    // As the session is now: once its claude has exited, its screens go and forget what was filled in.
    const now = first ? undefined : job();
    const run = (this.#scrubs.get(id) ?? Promise.resolve()).then(async () => {
      await first?.();
      const todo = first ? job() : now;
      if (todo) await this.#masking.run(todo).catch(failed);
    });
    const settled = run.catch(() => {}).finally(() => this.#scrubs.get(id) === settled && this.#scrubs.delete(id));
    this.#scrubs.set(id, settled);
    return run;
  }

  #conversationAt({ summary, local }: SessionRow): Conversation {
    const id = summary.sessionId;
    if (!offClaudeModel(summary.model)) return { claude: { configDir: local.configDir, cwd: local.cwd, id } };
    const dir = join(this.home, "sessions", id);
    if (local.connection) return { opencode: join(opencodeHome(dir), opencodeSpec.DATABASE) };
    if (grok.grokModel(summary.model)) return { grok: join(dir, "grok", "agent-host") };
    // Antigravity: per-session dir, person sign-in dir, or machine `~/.gemini`.
    const agy = [join(dir, "agy")];
    const chosen = local.modelAccount as ModelAccount | undefined;
    if (chosen?.account.kind === "person" && chosen.provider === "gemini") {
      try {
        agy.push(signinDirFor(this.home, chosen.provider, accountKey(chosen.account)));
      } catch {}
    }
    agy.push(join(homeDir(), ".gemini"));
    // A Codex session has a home of its own regardless of account. Never walk a user's Codex home.
    return { agy, named: join(dir, "agy-session"), codex: join(dir, "codex", "sessions") };
  }

  /** Keeps Live.tools as the session's tool calls start and end. */
  #step(live: Live, item: ThreadItem): void {
    if (item.kind.type !== "command" && item.kind.type !== "file_change" && item.kind.type !== "tool") return;
    if (item.status === "running") live.tools.add(item.id);
    else live.tools.delete(item.id);
  }

  /** A Monitor the agent armed keeps its claude up until its own deadline, and is kept on the session's row, so a
   * claude lost before then wakes the session to say so. So does a command claude runs in the background (its end
   * comes as a notice the same way, and wakes the agent), for up to BACKGROUND_MS: an agent that ends its turn on one,
   * with no Monitor on it, is still woken when it exits. */
  #watching(id: string, live: Live, item: ThreadItem): void {
    if (item.status !== "completed") return;
    let ms: number;
    let description: unknown;
    let command: true | undefined;
    let waitForExit: true | undefined;
    let host: true | undefined;
    if (item.kind.type === "tool" && (item.kind.toolName === "Monitor" || item.kind.toolName === "mcp__fleetd__monitor")) {
      const input = (item.kind.input ?? {}) as { timeout_ms?: unknown; description?: unknown };
      ms = typeof input.timeout_ms === "number" && Number.isFinite(input.timeout_ms) && input.timeout_ms >= 0 ? Math.round(input.timeout_ms) : MONITOR_DEFAULT_MS;
      description = input.description;
      if (item.kind.toolName === "mcp__fleetd__monitor") host = true;
    } else if (item.kind.type === "command" && item.kind.background) {
      ms = BACKGROUND_MS;
      // Its title is the call's description, else its command.
      description = item.title;
      command = true;
      waitForExit = item.kind.waitForExit;
    } else return;
    // From the call's start, before claude starts its clock: a turn past `untilMs - MONITOR_GRACE_MS` is past its time.
    const started = Date.parse(item.startedAt ?? "");
    const now = this.#now();
    const untilMs = Math.min(now, Number.isFinite(started) ? started : now) + Math.min(ms, MONITOR_MAX_MS) + MONITOR_GRACE_MS;
    live.watching.set(item.id, untilMs);
    const armed = { id: item.id, ...(typeof description === "string" && description !== "" ? { description } : {}), untilMs, ...(command ? { command } : {}), ...(waitForExit ? { waitForExit } : {}), ...(host ? { host } : {}) };
    this.update(id, (c) => {
      c.row.local.monitors = [...(c.row.local.monitors ?? []).filter((m) => m.id !== armed.id), armed];
    });
  }

  /** A turn starting, or completing, once a Monitor ended or its time ran out carries claude's notice of it (claude
   * gives a notice not yet given in the turn under way or the next one), and a wake's turn says it was lost: the
   * agent has been told, so that Monitor goes from the row and wakes nobody later. Those in `untold` ended after the
   * completing turn's last request: their notice comes in the next turn, and they stay till it starts. */
  #dropRunOut(c: Change, live: Live, untold: string[] = []): void {
    const now = this.#now();
    const kept = (c.row.local.monitors ?? []).filter((m) => (!m.ended || untold.includes(m.id)) && m.untilMs - MONITOR_GRACE_MS > now);
    for (const m of c.row.local.monitors ?? []) if (!kept.includes(m)) live.watching.delete(m.id);
    if (kept.length) c.row.local.monitors = kept;
    else delete c.row.local.monitors;
  }

  /** Wakes a session whose Monitors were lost with its claude, once, with a message as a lead's goes. */
  #wakeLost(id: string, lost: { description?: string }[], when: string): void {
    console.log(`${nowIso()} INFO a Monitor was lost when ${when}: waking the session {"sessionId":"${id}"}`);
    const row = this.store.session(id);
    const relay = this.monitorRelay;
    if (row?.local.role === "worker" && relay) {
      const wake = `${crypto.randomUUID().slice(0, 8)}-1`;
      void dispatchMonitor(id, row.local.cwd, wake, monitorsLost(lost, when),
        (frame) => relay.call({ ...frame, call: this.maskFor(id).value(frame.call) }),
        () => !this.#stopping && !!this.store.session(id)?.local.monitors?.length);
      return;
    }
    const runId = `${id}-monitor-lost-${Date.now()}`;
    void this.#beginRun(id, runId, monitorsLost(lost, when), "plain").catch((error) =>
      console.warn(`${nowIso()} WARN cannot wake a session whose Monitor was lost {"sessionId":"${id}","error":${JSON.stringify(String(error))}}`),
    );
  }

  /** A turn starts on a claude that runs between turns: when one of fleetd's tools it started with changed since (an
   * update), it is closed first, and the turn resumes it on the tools as they are now. Not while a Monitor may still
   * fire or it holds a screen: a later turn does it. claude keeps a tool's first definition (tools.ts `toolsChanged`).
   * Not a hosted session: its box goes with its claude, and a box is never started for this. Its new tools reach it
   * through tools/list_changed, a changed one at its box's next start. Nor one whose conversation doesn't hold claude's
   * saved request as expected: the resume takes that out (`#freshTools`), or claude would send its old tools again. */
  #takeNewTools(id: string, runId: string): void {
    if (this.offlineBench) return;
    const live = this.#live.get(id);
    const row = this.store.session(id);
    if (!live || live.closing || !row || hostedOf(row.local.hosted) !== undefined) return;
    const tools = toolsRole(row.local.role ?? "plain");
    const openai = codex.codexModel(row.summary.model) !== undefined;
    // Let an adopted legacy host drain its running turn and Monitors. Switch at the first idle boundary,
    // before delivering the next message, including a Codex host from before shells read the live variables.
    const dir = join(this.home, "sessions", id);
    const upgrade = openai && (!existsSync(join(dir, "codex.json")) || !existsSync(join(dir, ".zshenv")));
    if (!tools && !upgrade) return;
    // None: started by a node from before the marks, with tools unknown, so it starts again once.
    let started = live.toolMarks ?? undefined;
    if (live.toolMarks === undefined) try {
      started = JSON.parse(readFileSync(join(dir, TOOLS_FILE), "utf8")) as Record<string, string>;
    } catch {}
    if (!upgrade && tools && started && !toolsChanged(started, toolMarks(tools))) return;
    if ([...live.watching.values()].some((until) => until > this.#now())) return;
    if ((row.local.monitors ?? []).some((m) => m.untilMs > this.#now())) return;
    if (this.screens?.holdsScreen(id)) return;
    // Said once per claude: a Claude Code that writes its conversation differently shows in the log, not as resumes that
    // quietly stopped.
    const file = claude.sessionFile(row.local.configDir, row.local.cwd, id);
    const missing = file ? savedRequestMissing(file) : "it has no conversation file";
    if (!openai && missing !== undefined) {
      if (!live.declined)
        console.warn(`${nowIso()} WARN a session's claude isn't resumed for fleetd's updated tools: its conversation doesn't hold claude's saved request as expected {"sessionId":"${id}","why":${JSON.stringify(missing)}}`);
      live.declined = true;
      return;
    }
    console.log(`${nowIso()} INFO resuming a session for fleetd's updated tools {"sessionId":"${id}"}`);
    this.update(id, (c) =>
      this.#putItem(c, {
        id: `tools-${runId}`,
        runId,
        status: "completed",
        title: "Updated tools",
        startedAt: c.at,
        completedAt: c.at,
        updatedAt: c.at,
        kind: { type: "starting", text: "Picked up fleetd's updated tools" },
      }),
    );
    live.closing = true;
    live.between = true;
    live.link.send(shutdown(REAP_GRACE_MS));
  }

  /** Codex reads its shell policy only at launch. Its next start gets an agent home and live order variables. */
  #codexNeedsShellPolicy(id: string, row: SessionRow): boolean {
    if (!agentHomesHere() || hostedOf(row.local.hosted) !== undefined || codex.codexModel(row.summary.model) === undefined) return false;
    try {
      const spec = JSON.parse(readFileSync(join(this.home, "sessions", id, "codex.json"), "utf8")) as { config?: { shell_environment_policy?: { set?: Record<string, string> } } };
      const shell = spec.config?.shell_environment_policy?.set;
      return !shell?.HOME || (!!row.local.orderId && (!shell.BASH_ENV || !shell.ZDOTDIR));
    } catch {
      return false;
    }
  }

  /** Whether a start of the session's claude gets fleetd's tools as they are now. A resume (any: after an idle reap, a
   * crash, a node restart, or for updated tools) sends the tools its conversation saved, unless claude's saved request
   * comes out of it first (./saved_request.ts), once no claude of the session runs; said in the log either way. A
   * hosted session's conversation is its box's, and an Antigravity one keeps none of claude's. */
  #freshTools(id: string, row: SessionRow, agy: boolean, before: Live | undefined): boolean {
    if (agy || hostedOf(row.local.hosted) !== undefined) return true;
    const file = claude.sessionFile(row.local.configDir, row.local.cwd, id);
    if (!file || !existsSync(file)) return true;
    let why: string | undefined;
    if (before && this.#live.get(id) === before) why = "its last claude hasn't exited";
    else {
      try {
        const taken = takeSavedRequest(file);
        if (taken !== undefined) {
          console.log(`${nowIso()} INFO claude's saved request came out of a session's conversation before it resumes {"sessionId":"${id}","records":${taken}}`);
          return true;
        }
        why = savedRequestMissing(file) ?? "it changed while it was read";
      } catch (error) {
        why = String(error);
      }
    }
    console.warn(`${nowIso()} WARN a session's claude resumes on the tools its conversation saved: claude's saved request didn't come out {"sessionId":"${id}","why":${JSON.stringify(why)}}`);
    return false;
  }

  /** Closes the processes idle for idleReapMs (60 min for local leads, matching LEAD_FRESH_AFTER_MS); one with a
   * Monitor that may still fire waits for its deadline. */
  async reapIdle(): Promise<void> {
    for (const [id, live] of this.#live) {
      const idle = () => {
        if (this.#stopping || this.#live.get(id) !== live || live.closing) return;
        const row = this.store.session(id);
        if (!row || row.summary.activeRunId) return;
        const limitMs = state.idleReapLimitMs(this.config.idleReapMs, this.#idleReapMs, hostedOf(row.local.hosted) !== undefined, row.local.role);
        if (Date.now() - live.lastActive < limitMs || this.#checking(row) || this.screens?.holdsScreen(id)) return;
        if ([...live.watching.values()].some(until => until > this.#now())) return;
        return row;
      };
      const row = idle();
      if (!row || await this.#writerBusy(row) || !idle()) continue;
      console.log(`${nowIso()} INFO reaping an idle claude process {"sessionId":"${id}"}`);
      live.closing = true;
      live.link.send(shutdown(REAP_GRACE_MS));
    }
  }

  /** The setup due before the session's claude next starts: one the node stopped in the middle of, or that failed. */
  #setupDue(id: string): setup.Plan | undefined {
    const row = this.store.session(id);
    const lost = !!row?.local.baseRef && !existsSync(row.local.cwd);
    // A hosted session's next start is in a new box, which has none of what setup made in the last one.
    const freshBox = !!row && hostedOf(row.local.hosted) !== undefined && !hasBox(id) && !this.#live.has(id);
    return row && (row.local.setupPending || lost || freshBox) ? row.local.setup : undefined;
  }

  /** Where a writer's worktree that is gone comes back from, fetched with its order's GitHub token; undefined while it
   * is there, or for a session in the root. */
  async #lostWorktree(row: SessionRow): Promise<worktree.Source | undefined> {
    const { baseRef, branch, cwd, workspaceRoot, orderId } = row.local;
    if (this.#bench?.offlineSocket && !existsSync(cwd)) throw invalid("Offline Bench checkout is missing");
    if (baseRef && clone.onVolume(this.home, cwd) && !clone.mounted(this.home)) throw invalid(`worktree volume missing for ${cwd}`);
    if (!baseRef || !branch || existsSync(cwd)) return undefined;
    return worktree.source(workspaceRoot, row.local.restoreBranch ?? branch, baseRef, orderId ? orderGithubToken(this.home, row.summary.projectId, orderId, readsOnly(row)) : undefined);
  }

  /** Brings back a session's worktree that is gone, at the same path, so the session still resumes from what is left
   * of its branch; a reader's detached one at the same commit. Whether it did, and what the agent is told. A rebuilt
   * worktree has none of what setup made: setup runs again before its agent goes on. One that is there is locked. */
  async #restoreWorktree(id: string, row: SessionRow): Promise<[boolean, string | undefined]> {
    let recreated = false;
    let note: string | undefined;
    const from = await this.#lostWorktree(row);
    if (from && row.local.branch) {
      const branch = row.local.restoreBranch ?? row.local.branch;
      await worktree.restore(row.local.workspaceRoot, row.local.cwd, branch, from);
      console.log(`${nowIso()} INFO recreated a lost worktree {"sessionId":"${id}","from":"${from.kind}"}`);
      note = worktree.sourceNote(from, branch);
      row.summary.recreatedFrom = from.kind;
      row.summary.recreatedAt = nowIso();
      row.summary.worktreePath = row.local.cwd;
      row.summary.branch = branch;
      recreated = true;
    }
    if (row.local.baseRef && !row.local.branch && !existsSync(row.local.cwd)) {
      await worktree.ensureDetached(row.local.workspaceRoot, row.local.cwd, row.local.baseRef);
      row.summary.worktreePath = row.local.cwd;
      recreated = true;
    }
    if (row.local.exactReview && (!row.local.baseRef || await worktree.refSha(row.local.cwd, "HEAD") !== row.local.baseRef)) {
      throw invalid("The resumed review checkout is not at the assigned head.");
    }
    if (recreated) {
      this.storage.forget(row.local.cwd);
      this.storage.claim(row.local.cwd, "worktree", storageOwner(row));
      if (!row.local.branch && await warm.take(this.home, row.local.workspaceRoot, row.local.cwd)) note = warm.WARM_NOTE;
      if (row.local.branch && !row.local.unsent?.includes(OUTPUTS_GONE)) note = `${note} ${recreatedBare(!!row.local.setup)}`;
      await setup.record(row.local.cwd, undefined);
      if (row.local.setup) row.local.setupPending = true;
    }
    // One made before worktrees were locked is locked now, for the rest of its session.
    if (row.local.baseRef && existsSync(row.local.cwd)) await worktree.lock(row.local.workspaceRoot, row.local.cwd);
    return [recreated, note];
  }

  /** A worktree restore can run concurrently with incoming sends, just like a host start. */
  #saveWorktree(row: SessionRow): void {
    this.update(row.summary.sessionId, (c) => {
      const { worktreePath, recreatedFrom, recreatedAt, branch } = row.summary;
      Object.assign(c.row.summary, { worktreePath, recreatedFrom, recreatedAt, branch });
      if (row.local.setupPending) c.row.local.setupPending = true;
      c.announce = true;
    });
  }

  /** Ends the session's running setup (only `runId`'s, when given); what to wait on for it to have ended. */
  #cancelSetup(id: string, runId?: string): Promise<boolean> | undefined {
    const running = this.#setupCancel.get(id);
    if (!running || (runId && runId !== running.runId)) return undefined;
    running.abort.abort();
    return this.#settingUp.get(id);
  }

  /** Runs setup in the background, then sends the recorded run's message; sends that come meanwhile wait for it. */
  #setUpThenSend(id: string, runId: string, text: string, mode: "plain" | "boundary" | "now", plan: setup.Plan): void {
    const abort = new AbortController();
    this.#setupCancel.set(id, { runId, abort });
    // Setup's first command makes a hosted session's box: the progress line runs from there until claude starts.
    const provider = hostedOf(this.store.session(id)?.local.hosted);
    const end = provider !== undefined && !hasBox(id) && !this.#live.has(id) ? this.#hostedProgress(id, runId, provider) : undefined;
    const done = this.#setUp(id, runId, text, mode, plan, abort.signal).then(
      (started) => {
        end?.(started);
        return started;
      },
      (error: unknown) => {
        end?.(false);
        throw error;
      },
    ).finally(() => {
      this.#settingUp.delete(id);
      this.#setupCancel.delete(id);
    });
    this.#settingUp.set(id, done);
  }

  /** Runs the setup commands, each shown as an item of the run, then sends the run's message with what setup did;
   * true once it went to claude. Setup is due again until it has run to its end. */
  async #setUp(id: string, runId: string, text: string, mode: "plain" | "boundary" | "now", plan: setup.Plan, signal: AbortSignal, turn?: BenchTurn): Promise<boolean> {
    const row = this.store.session(id);
    if (!row) return false;
    // A worktree that is gone comes back first: setup runs in it.
    let rebuilt: string | undefined;
    try {
      const [recreated, note] = turn ? [false, undefined] : await this.#restoreWorktree(id, row);
      if (recreated) {
        this.#saveWorktree(row);
        rebuilt = note;
      }
    } catch (error) {
      this.#failRun(id, runId, "other", (error as Error).message);
      return false;
    }
    const first = this.store.runs(id)[0]?.id === runId;
    const secrets = this.#secrets(row);
    const masker = new Masker(secrets);
    const timeoutSec = setup.timeoutOf(plan);
    const env: Env = { ...gitCommandEnv() };
    const order = row.local.orderId ? orderVarsForSpawn(this.home, row.summary.projectId, row.local.orderId, readsOnly(row)).vars : [];
    const vars = [...projectVars(this.home, row.summary.projectId).filter(([n]) => !order.some(([o]) => o === n)), ...order];
    for (const [k, v] of vars) if (exportable(k) && !(k in env)) env[k] = v;
    const scratch = join(this.home, "tmp", scratchName(scratchOwner(row)));
    await this.storage.left(scratch);
    await mkdir(scratch, PRIVATE);
    this.storage.claim(scratch, "scratch", storageOwner(row));
    for (const k of ["TMPDIR", "TMP", "TEMP", "CLAUDE_CODE_TMPDIR"]) env[k] = scratch;
    const commands = plan.commands ?? [];
    const startedAt: string[] = [];
    const item = (i: number, ran: setup.Ran | undefined, cancelled = false) => {
      const at = nowIso();
      const command = masker.text(commands[i] ?? "");
      this.update(id, (c) =>
        this.#putItem(c, {
          id: `setup-${runId}-${i}`,
          runId,
          status: cancelled ? "cancelled" : !ran ? "running" : ran.exitCode === 0 ? "completed" : "failed",
          title: headUtf16(`Setup: ${command}`, 200),
          startedAt: startedAt[i] ?? at,
          ...(ran || cancelled ? { completedAt: at } : {}),
          updatedAt: at,
          kind: {
            type: "command",
            command,
            timeoutMs: timeoutSec * 1000,
            ...(ran ? { output: masker.text(ran.outputTail) } : {}),
            ...(ran?.exitCode !== null && ran?.exitCode !== undefined ? { exitCode: ran.exitCode } : {}),
          },
        }),
      );
    };
    const place = pick({ sessionId: id, dir: hostDir(this.home, id), role: row.local.role ?? "plain", account: !!row.local.claudeAccount, ...(hostedOf(row.local.hosted) ? { hosted: hostedOf(row.local.hosted)! } : {}), ...(row.local.size ? { size: row.local.size } : {}) });
    // Installs on this machine copy packages out of bun's shared cache, as the agent's own do (bun_copies.ts).
    if (place.kind === "process") {
      env[claude.SESSION_MARKER] = marker(id);
      env.FLEETD_NODE_SOCK = leadSocketPath(this.home);
      bunCopies.addToPath(this.home, env, row.local.cwd);
    }
    // Setup runs where the agent's commands will: in the agent's own home, not the person's (../agent_home.ts).
    const setupHome = place.kind === "process" ? await this.#agentHome(row) : undefined;
    if (setupHome !== undefined) intoHome(env, setupHome);
    // A box starts from its bot's computer image where one is ready for this setup (place/image.ts): its setup ran there.
    const image = place.kind === "process" || !takesImage(row.local) ? undefined : images()?.use(row.summary.projectId, plan, row.local.cwd, id, hostedOf(row.local.hosted), row.local.baseRef);
    const before = place.kind === "process" ? await beforeSetup(row.local.cwd).catch(console.warn) : undefined;
    const outcome = await setup.run(
      place,
      plan,
      row.local.cwd,
      env,
      secrets.map(([, v]) => v),
      (i) => {
        startedAt[i] = nowIso();
        item(i, undefined);
      },
      (i, ran) => item(i, ran),
      signal,
      image,
    );
    // An interrupt or stop ended setup: its command was killed, and setup stays due.
    if (signal.aborted) {
      if (startedAt.length) item(startedAt.length - 1, undefined, true);
      console.log(`${nowIso()} INFO worktree setup stopped: the agent does not start {"sessionId":"${id}"}`);
      return false;
    }
    if (before && outcome.kind === "done") await recordSetup(row.local.cwd, before).catch(console.warn);
    this.update(id, (c) => void delete c.row.local.setupPending);
    const said = setup.note(outcome, timeoutSec, !first);
    let message = text;
    if (said && first) {
      // The brief: what setup did goes after it, and the stored message is what claude is sent.
      message = `${text.trimEnd()}\n\n## Setup\n${masker.text(said)}\n`;
      const stored = this.store.message(id, runId);
      if (stored) this.update(id, (c) => this.#putMessage(c, { ...stored, text: message }));
    } else if (said) message = `${masker.text(said)}\n\n${text}`;
    if (rebuilt) message = `${rebuilt}\n\n${message}`;
    if (!this.store.runs(id).some((r) => r.id === runId && isActive(r.status))) return false;
    try {
      await this.#deliver(id, { Send: { run_id: runId, text: message, mode } }, undefined, turn);
      return true;
    } catch (error) {
      // Setup's note says only that its box didn't come up: the next start's setup says what it did.
      this.#failRun(id, runId, failureOf(error), (error as Error).message, rebuilt ? `${rebuilt}\n\n${text}` : text);
      return false;
    }
  }

  /** How many sessions are mid-step: a tool call of theirs runs that the hold didn't stop from starting. */
  midStep(): number {
    let held = new Set<string>();
    try {
      held = new Set(readdirSync(join(this.home, "update", "held")));
    } catch {}
    return [...this.#live.values()].filter((l) => [...l.tools].some((t) => !held.has(t))).length;
  }

  /** claude refused a first start because it already has the session: the message goes again, once, to a respawn. */
  #resendRefused(id: string, live: Live, runId: string): boolean {
    if (this.#retries.has(runId)) return false;
    this.#retries.set(runId, 0);
    live.closing = true;
    this.#resend(id, runId, 0, true);
    return true;
  }

  /** claude refused the model a profile's setting chose, or the gateway has that model cooling down: the session goes
   * on on its profile's own model, once, in a new process. A refusal says so (`modelRefused`), which flags the
   * profiles; a cooldown flags nothing, as the model comes back at its reset. */
  #fallBack(id: string, live: Live, runId: string, failure: NonNullable<RunInfo["failure"]>, unread: boolean): boolean {
    const row = this.store.session(id);
    if (!row || row.local.role === "lead" || row.local.role === "assistant") return false;
    if (row.local.connection || codex.codexModel(row.summary.model) !== undefined || grok.grokModel(row.summary.model) !== undefined) return false;
    const refused = state.isModelRefused(failure, row.summary.model);
    const cooling = !refused && state.isModelCooling(failure, row.summary.model);
    if ((!refused && !cooling) || !row.local.profile || row.local.exactReview || row.local.exactModel) return false;
    const own = claude.profileModel(row.local.profile);
    if (row.summary.model === own.model || this.#retries.has(runId)) return false;
    this.#retries.set(runId, 0);
    live.closing = true;
    const why = refused ? "claude refused the model" : "the gateway has the model cooling down";
    console.warn(`${nowIso()} WARN ${why}; the session runs on ${own.model} instead {"sessionId":"${id}","model":"${row.summary.model}"}`);
    this.update(id, (c) => {
      if (refused) c.row.summary.modelRefused = c.row.summary.model;
      c.row.summary.model = own.model;
    });
    live.link.send(shutdown(10_000));
    this.#scheduleRetry(id, runId, 1, 0, failure, unread);
    return true;
  }

  /**
   * A turn on a person's own plan hit the plan's usage limit, and the workspace's key for that provider is theirs to use
   * and held here (SessionLaunch.keyFallback): the session goes on on the key from now on, in a new process, and its
   * summary says so (`keyFallback`), which the hub records for Usage. Claude resumes the same conversation on the key.
   * Antigravity and Codex keep their conversations with the sign-in, so there the turn goes again in a new conversation,
   * with the agent's brief first.
   */
  #keyFallBack(id: string, live: Live, runId: string, failure: NonNullable<RunInfo["failure"]>, unread: boolean): boolean {
    const row = this.store.session(id);
    if (!row || failure.class !== "usage_limit") return false;
    const turn = row.local.runAccounts?.find(([run]) => run === runId);
    if ((turn ? turn[2] : row.local.keyFallback) !== true) return false;
    const provider = providerOfModel(row.summary.model);
    const plan = planOf(row);
    if (provider === "connection" || plan?.kind !== "person") return false;
    if (!this.#keyHeld(provider)) return false;
    // Once: the launch's leave to fall back goes with it, so the key's own limit fails the turn as any limit does.
    if (!this.#retries.has(runId)) this.#retries.set(runId, 0);
    live.closing = true;
    console.warn(`${nowIso()} WARN a plan hit its usage limit; the session goes on on the workspace's key {"sessionId":"${id}","provider":"${provider}"}`);
    this.update(id, (c) => {
      if (provider === "claude") c.row.local.claudeAccount = { kind: "hub" };
      else c.row.local.modelAccount = { provider, account: { kind: "hub" } };
      delete c.row.local.keyFallback;
      // This run now goes on the key: its next start is on the account it is for (`#onItsAccount`), never back on the plan.
      const runs = c.row.local.runAccounts;
      if (runs) c.row.local.runAccounts = runs.map((entry) => (entry[0] === runId ? [runId, { kind: "hub" }] : entry));
      c.row.summary.keyFallback = { provider, personId: plan.personId, at: c.at };
    });
    live.link.send(shutdown(10_000));
    if (provider === "claude") {
      this.#resend(id, runId, 0, unread);
      return true;
    }
    // The conversation stays with the sign-in: a new one starts on the key, told what it is doing.
    const dir = join(this.home, "sessions", id);
    for (const f of ["agy-session", "grok-session", "codex-thread"]) rmSync(join(dir, f), { force: true });
    this.#resend(id, runId, 0, unread, keyFallbackPrompt(this.#firstMessage(id), this.store.message(id, runId)?.text));
    return true;
  }

  /** The person's own sign-in a session runs on, when this machine no longer holds it (`#signedOut`). */
  #signinGone(row: SessionRow): { provider: AccountProvider; plan: { kind: "person"; personId: string } } | undefined {
    const provider = providerOfModel(row.summary.model);
    const plan = planOf(row);
    if (provider === "connection" || plan?.kind !== "person") return undefined;
    try {
      const holds = provider === "claude" ? accountSecrets(this.home, plan).length > 0 : holdsSignin(this.home, provider, accountKey(plan));
      return holds ? undefined : { provider, plan };
    } catch {
      // Unreadable is not removed: the start says what failed, as before.
      return undefined;
    }
  }

  /** The session's process runs on another account than its next turn's (`send.claudeAccount`, `send.modelAccount`): it
   * ends between turns, and the turn resumes the same conversation on the turn's account (Claude), or opens a new one
   * there (Antigravity, Codex: `#newConversation`). */
  #closeForAccount(id: string): void {
    const live = this.#live.get(id);
    if (!live || live.closing) return;
    console.log(`${nowIso()} INFO a session's next turn runs on another account; its process starts again on it {"sessionId":"${id}"}`);
    live.closing = true;
    live.between = true;
    live.link.send(shutdown(REAP_GRACE_MS));
  }

  /** A turn for a session whose process still runs on a person's sign-in removed since: that process ends between
   * turns, so the turn's start goes through `#signedOut` (the workspace's key, or a plain refusal), never to a process
   * whose sign-in is gone. */
  #closeSignedOut(id: string): void {
    const live = this.#live.get(id);
    const row = this.store.session(id);
    if (!live || live.closing || !row || this.#signinGone(row) === undefined) return;
    console.warn(`${nowIso()} WARN a session's process runs on a sign-in no longer here; it ends before the next turn {"sessionId":"${id}"}`);
    live.closing = true;
    live.between = true;
    live.link.send(shutdown(REAP_GRACE_MS));
  }

  /**
   * A session on Antigravity or Codex moved to another account (`takeAccount`): its conversation stayed with the one it
   * ran on, so this start opens a new one, which hears why with its brief (`note`: unless the start already says so).
   */
  #newConversation(id: string, note: boolean): string | undefined {
    if (this.#session(id).local.newConversation !== true) return undefined;
    const dir = join(this.home, "sessions", id);
    for (const f of ["agy-session", "grok-session", "codex-thread"]) rmSync(join(dir, f), { force: true });
    this.update(id, (c) => void delete c.row.local.newConversation);
    return note ? accountMovedNote(this.#firstMessage(id)) : undefined;
  }

  /** Whether this machine holds the workspace's key for `provider`. */
  #keyHeld(provider: AccountProvider): boolean {
    try {
      if (provider === "xai") return keyFileOf(this.home, "xai") !== undefined;
      return (provider === "claude" ? accountSecrets(this.home, { kind: "hub" }) : provider === "google" ? geminiVars(this.home) : openaiVars(this.home)).length > 0;
    } catch {
      return false;
    }
  }

  /**
   * A session on a person's own sign-in (Claude's, Google's or ChatGPT's) that this machine no longer holds: they
   * removed it, or it never came here. Where the workspace's key for that provider is theirs to use and held here
   * (SessionLaunch.keyFallback, the leave a plan at its limit goes on with), the session moves to the key for good and
   * its summary says so (`keyFallback`, `why: signed_out`), which the hub records for Usage: Claude resumes the same
   * conversation; Antigravity and Codex start a new one, which opens with the note this answers, the brief and then the
   * message under way. Else its start is refused as `signed_out`, in plain words, never run on the key or the machine's
   * own sign-in: the hub restarts it once a sign-in or the key is there for it.
   */
  #signedOut(row: SessionRow): string | undefined {
    const gone = this.#signinGone(row);
    if (gone === undefined) return undefined;
    const { provider, plan } = gone;
    const id = row.summary.sessionId;
    const words = SIGNED_OUT_WORDS[provider];
    if (row.local.keyFallback !== true || !this.#keyHeld(provider)) {
      throw new Refusal("runner_unavailable", `${words.gone} ${words.fix}`, undefined, "signed_out");
    }
    console.warn(`${nowIso()} WARN a person's sign-in is no longer here; the session goes on on the workspace's key {"sessionId":"${id}","provider":"${provider}"}`);
    this.update(id, (c) => {
      if (provider === "claude") c.row.local.claudeAccount = { kind: "hub" };
      else c.row.local.modelAccount = { provider, account: { kind: "hub" } };
      delete c.row.local.keyFallback;
      c.row.summary.keyFallback = { provider, personId: plan.personId, at: c.at, why: "signed_out" };
    });
    if (provider === "claude") return undefined;
    // The conversation stayed with the sign-in: a new one starts on the key, told what it is doing.
    const dir = join(this.home, "sessions", id);
    for (const f of ["agy-session", "grok-session", "codex-thread"]) rmSync(join(dir, f), { force: true });
    return signedOutNote(this.#firstMessage(id));
  }

  /** The run stays active while the node waits, with a `node_retry` item saying why it is slow. */
  #scheduleRetry(id: string, runId: string, attempt: number, delayMs: number, failure: NonNullable<RunInfo["failure"]>, unread: boolean): void {
    this.update(id, (c) => {
      const atMs = Date.parse(c.at) + delayMs;
      (c.row.local.retryWaits ??= []).push({ runId, atMs, attempt, unread });
      let n = attempt;
      while (this.store.item(id, `node-retry-${runId}-${n}`)) n++;
      this.#putItem(c, {
        id: `node-retry-${runId}-${n}`,
        runId,
        status: "completed",
        title: "Node retry",
        startedAt: c.at,
        completedAt: c.at,
        updatedAt: c.at,
        kind: { type: "node_retry", attempt, of: this.#retrySchedule.length, delayMs, retryAt: new Date(atMs).toISOString(), reason: failure },
      });
    });
    this.#resend(id, runId, delayMs, unread);
  }

  /** After `delayMs`, unless the run ended meanwhile, the session gets the run's message again (`unread`) or
   * RETRY_MESSAGE, under a fresh uuid that maps back to the run. `uncounted`: its retry entry goes once it is sent. */
  #resend(id: string, runId: string, delayMs: number, unread: boolean, instead?: string, uncounted = false): void {
    const fire = async () => {
      this.#retryWaits.delete(runId);
      if (this.store.disk.refused) return this.#resend(id, runId, REFUSED_RETRY_MS, unread, instead, uncounted);
      if (!this.store.runs(id).some((r) => r.id === runId && isActive(r.status))) return;
      const text = instead ?? (unread ? this.#unreadInput(id, runId) : RETRY_MESSAGE);
      try {
        if (text === undefined) throw notFound(`run ${runId} has no message`);
        // A continuation is not the original input. Neither its Seen nor its answer can confirm
        // that input; leave already-observed delivery intact, and do not replay uncertain work.
        if (!unread && instead === undefined) this.update(id, (c) => {
          c.steers.ended(runId, false);
          for (const joined of joinedRuns(c.runs, runId)) c.steers.ended(joined.id, false);
        });
        const uuid = crypto.randomUUID();
        // Unstarted sends from a closed host keep their place against new steers. Never replay a stop.
        const steer = uncounted && this.store.session(id)?.local.queuedSteers?.includes(runId);
        await this.#dispatch(id, { Send: { run_id: uuid, text, mode: steer ? "boundary" : "plain" } }, [uuid, runId]);
        // Sent: it runs as any message from here, and goes again the next time its process ends for a subagent.
        if (uncounted) this.#retries.delete(runId);
      } catch (error) {
        if (diskFull(error)) return this.#resend(id, runId, REFUSED_RETRY_MS, unread, instead, uncounted);
        this.#retries.delete(runId);
        this.#failRun(id, runId, failureOf(error), (error as Error).message);
      }
    };
    this.#retryWaits.set(runId, { sessionId: id, timer: setTimeout(() => void fire(), delayMs), fire: () => void fire() });
  }

  /** Each of the session's runs waiting out a node retry goes again now: someone wrote to it (a message, a wake), so
   * nobody waits out a delay Claude may be back well before. One that fails again waits its next delay. */
  #retryNow(id: string): void {
    // A copy: one that can't be stored yet is set to wait again at once.
    for (const [runId, wait] of [...this.#retryWaits]) {
      if (wait.sessionId !== id) continue;
      clearTimeout(wait.timer);
      this.#retryWaits.delete(runId);
      wait.fire();
    }
  }

  #withdrawLegacy(id: string, runId?: string): boolean {
    const held = this.#session(id).local.legacyWaiting;
    if (!held || (runId && !held.ids.includes(runId))) return false;
    this.update(id, change => {
      const all = !runId || held.ids.every(id => id === runId || held.startRetries?.includes(id));
      const targets = change.runs.filter(run => all ? held.ids.includes(run.id) : run.id === runId);
      for (const run of pausedLegacy(change)) if (targets.includes(run)) run.status = "queued";
      for (const run of targets) change.steers.withdrawn(run.id, true, !runId);
      state.closeOut(targets, { kind: "requested", why: runId ? "withdrawn" : "interrupted" }, change.at);
    });
    return true;
  }

  /** Drops a send claude still holds queued; a no-op once it has started. Waits up to WITHDRAW_WAIT_MS for claude. */
  async #withdraw(id: string, runId: string): Promise<SessionOutput> {
    this.#session(id);
    const queued = this.store.runs(id).some((r) => r.id === runId && r.status === "queued");
    const live = this.#live.get(id);
    if (this.#withdrawLegacy(id, runId)) return { kind: "withdrawn", cancelled: true };
    if (!live || !queued) return { kind: "withdrawn", cancelled: false };
    const answered = new Promise<boolean>((resolve) => this.#withdrawWaiters.set(runId, resolve));
    const cancelled = live.link.send({ Withdraw: { run_id: this.#sentAs(live, runId) } })
      ? await Promise.race([answered, Bun.sleep(WITHDRAW_WAIT_MS).then(() => false)])
      : false;
    this.#withdrawWaiters.delete(runId);
    return { kind: "withdrawn", cancelled };
  }

  async #interrupt(id: string, runId: string | undefined, reason: string | undefined): Promise<SessionOutput> {
    const turn = this.#verifying.get(id);
    if (turn && (!runId || turn.identity.runId === runId)) {
      turn.abort.abort();
      if (turn.startingHost) {
        await this.#spawning.get(id)?.catch(() => undefined);
        if (this.#live.has(id)) return this.#stopSession(id, false, "Bench handoff interrupted", false);
      }
      if (!this.store.session(id)) return { kind: "done" };
    }
    const session = this.#session(id);
    // A wake for an agent whose worktree is being removed comes as an interrupt first (the hub's `stopRemoval`).
    this.#removing.get(scratchOwner(session))?.abort(invalid(`session ${id} not removed: its agent was woken`));
    const { retryWaits } = session.local;
    let active = this.store.runs(id).find((r) => isActive(r.status));
    const why = reason?.trim() ? reason : "interrupted";
    const cause: state.EndCause = { kind: "requested", why };
    if (!active && !preservesQueued(cause)) this.#withdrawLegacy(id, runId);
    if (!active || (runId && runId !== active.id)) return { kind: "done" };
    const row = this.#session(id);
    // Between a failed dispatch and its retry there is none to abort.
    if (!turn && !(this.offlineBench && retryWaits?.length)) this.#abortEvidence(row, active.id);
    if (retryWaits?.length && !runId && !preservesQueued(cause)) {
      this.#withdrawLegacy(id);
      const pending = new Set(retryWaits.map((wait) => wait.runId));
      active = this.update(id, (c) => {
        for (const run of c.runs) if (run.joinedTo && pending.has(run.joinedTo)) pending.add(run.id);
        const stopped = new Set([...(c.row.local.stoppedRetryIds ?? []), ...pending]);
        for (const [alias, run] of c.row.local.retryAliases ?? []) if (pending.has(run)) stopped.add(alias);
        c.row.local.stoppedRetryIds = [...stopped];
        state.closeOut(c.runs.filter((run) => pending.has(run.id)), cause, c.at);
        if (!c.runs.some((run) => isActive(run.status))) this.#cancelPending(c);
        return c.runs.find((run) => isActive(run.status) && run.status !== "queued");
      });
      for (const run of pending) {
        clearTimeout(this.#retryWaits.get(run)?.timer);
        this.#retryWaits.delete(run);
        this.#retries.delete(run);
      }
      if (!active) return { kind: "done" };
    }
    // A run still in its worktree's setup: the setup ends, its command killed, and no claude starts for it.
    const settingUp = this.#cancelSetup(id, active.id);
    const live = this.#live.get(id);
    if (!live) {
      this.update(id, (c) => {
        const runs = this.#hostRuns(c, cause);
        this.#preserveQueuedRuns(id, { ...c, runs }, cause);
        state.closeOut(runs, cause, c.at);
        this.#cancelPending(c);
      });
      if (settingUp) await Promise.race([settingUp, Bun.sleep(EXIT_WAIT_MS)]);
      return { kind: "done" };
    }
    live.ending = cause;
    if (!preservesQueued(live.ending)) this.#withdrawLegacy(id);
    // Everything the stop ends: the turn, and what waits on it unless that goes on by itself.
    const ending = preservesQueued(cause) ? [active.id] : this.store.runs(id).flatMap((r) => (isActive(r.status) ? [r.id] : []));
    const ended = () => !this.store.runs(id).some((r) => ending.includes(r.id) && isActive(r.status));
    this.#stopTurn(id, live);
    // Answered once it has stopped, so whoever asked can say so. An agent that goes on is ended with its process.
    if (await within(ended, INTERRUPT_GRACE_MS)) return { kind: "done" };
    if (this.#live.get(id) === live) {
      live.closing = true;
      live.link.send(shutdown(0), true);
    }
    if (await within(ended, INTERRUPT_KILL_MS)) return { kind: "done" };
    throw new Refusal("internal", "the agent did not stop");
  }

  /** The task ended: its agent's claude goes now unless it may still go on by itself (a run under way, a Monitor that
   * may fire, a screen it holds), as the idle reap would close it later. A hosted box goes with it, rather than running
   * on for the idle reap's 10 minutes. */
  async #stopIdle(id: string): Promise<SessionOutput> {
    const live = this.#live.get(id);
    const row = this.store.session(id);
    if (!row) return { kind: "done" };
    if (this.store.runs(id).some((r) => isActive(r.status))) return { kind: "done" };
    if (live && [...live.watching.values()].some((until) => until > this.#now())) return { kind: "done" };
    if ((this.#session(id).local.monitors ?? []).some((m) => m.untilMs > this.#now())) return { kind: "done" };
    if (this.screens?.holdsScreen(id) || this.#checking(row)) return { kind: "done" };
    const release = row.local.role === "worker" && row.local.branch && row.local.baseRef && !row.local.hosted && row.summary.worktreePath === row.local.cwd;
    if (!release) return this.#stop(id, false, "its task ended");
    const pending = this.#releasing.get(id);
    if (pending) return pending;
    const stop = this.#stop(id, "release", "its task ended").finally(() => this.#releasing.delete(id));
    this.#releasing.set(id, stop);
    return stop;
  }

  /** Before a worktree that stays loses its packages and build output: the agent hears it first thing in its next turn. */
  #outputsGone(id: string, { local }: SessionRow): void {
    setup.invalidate(local.cwd);
    this.update(id, (c) => {
      if (c.row.local.unsent?.includes(OUTPUTS_GONE)) return;
      if (!c.row.local.unsent?.length) c.row.local.unsentRunIds = [];
      c.row.local.unsent = [OUTPUTS_GONE, ...(c.row.local.unsent ?? [])];
    });
  }

  /** While the disk is low (`low`, asked of each worktree), writers whose turn is over give up the packages and build
   * output proven to be theirs, the longest idle first; unknown files, edits and scratch stay. */
  async freeWaiting(low: (cwd: string) => boolean): Promise<void> {
    if (this.#looking || this.offlineBench) return;
    this.#looking = true;
    try {
      const idleSince = (summary: SessionSummary) => summary.latestRun?.endedAt ?? summary.updatedAt;
      const waiting: SessionSummary[] = [];
      for await (const summary of this.store.summaries()) if (summary.worktreePath) waiting.push(summary);
      for (const listed of waiting.sort((a, b) => idleSince(a).localeCompare(idleSince(b)))) {
        const id = listed.sessionId;
        await yieldTurn();
        if (this.#stopping) return;
        const idle = Date.parse(idleSince(listed));
        const looked = this.#looked.get(id) ?? 0;
        if ((looked > idle && looked > this.#now() - LOOK_AGAIN_MS) || !existsSync(listed.worktreePath!) || !low(listed.worktreePath!)) continue;
        await this.store.load(id);
        const row = this.store.session(id);
        if (!row) continue;
        const { local, summary } = row;
        if (local.role !== "worker" || !local.branch || !local.baseRef || local.hosted || local.superseded || summary.worktreePath !== local.cwd) continue;
        const { cwd, workspaceRoot } = local;
        const owner = scratchOwner(row);
        const busy = () => this.#removing.has(owner) || this.storage.held(storageOwner(row)) || this.#storageBusy(owner) || this.#storageBusy(id) || this.#checking(row) || this.#hasSuccessor(row);
        if (busy()) continue;
        const woken = new AbortController();
        const done = (async () => {
          if (await this.#writerBusy(row)) return;
          this.#looked.set(id, this.#now());
          await protectStorage(cwd, true);
          if (busy()) return;
          await worktree.freeOutputs(workspaceRoot, cwd, () => this.#outputsGone(id, row), woken.signal);
        })().catch((error) => console.info(`Storage kept ${cwd}: ${(error as Error).message}`));
        this.#freeing = { owner, woken, done };
        await done;
        this.#freeing = undefined;
      }
    } finally {
      this.#looking = false;
    }
  }

  /** The session goes on: the clean-up `freeWaiting` has under way there stops first. */
  #stopFreeing(row: SessionRow | undefined): Promise<unknown> | undefined {
    if (!row || this.#freeing?.owner !== scratchOwner(row)) return undefined;
    this.#freeing.woken.abort(new Error("its agent was woken"));
    return this.#freeing.done;
  }

  async #teardown(turn: BenchTurn) {
    const id = turn.identity.sessionId;
    if (!this.offlineBench) return turn.teardown();
    const pending = this.#offlinePending.get(id);
    if (!pending || pending.identity.generation !== turn.identity.generation) return;
    this.#offlinePending.delete(id);
    await pending.teardown();
  }

  async #stop(id: string, removeWorktree: boolean | "release", why = "stopped", superseded = false): Promise<SessionOutput> {
    const row = this.store.session(id);
    const turn = this.#verifying.get(id);
    if (turn && !removeWorktree) {
      turn.abort.abort();
      if (turn.startingHost) await this.#spawning.get(id)?.catch(() => undefined);
      if (!row) return { kind: "done" };
    }
    if (row && removeWorktree && [...this.#verifying.values()].some(other => other.identity.path === row.local.cwd)) throw invalid("Bench checkout verification in progress");
    if (!turn && !removeWorktree && row?.summary.activeRunId) this.#abortEvidence(row, row.summary.activeRunId);
    if (!row && removeWorktree === true && this.#bench && this.#pendingCheckouts) {
      const pending = this.#pendingCheckouts.get(id);
      if (pending) {
        if (turn || this.#removing.has(id)) throw invalid("Bench checkout is in use");
        const { identity, root, baseRef, branch } = pending;
        const { projectId, runId, path, generation, taskId, attempt, parentTaskId } = identity;
        if (clone.onVolume(this.home, path) && !clone.mounted(this.home)) throw invalid(`worktree volume missing for ${path}`);
        const task = taskId && attempt !== null ? { taskId, attempt, ...(parentTaskId ? { parentTaskId } : {}) } : undefined;
        const owner = new BenchTurn(this.#bench, projectId, id, runId, path, { generation, task });
        this.#removing.set(id, new AbortController());
        try {
          await worktree.withoutCheckoutHooks(async () => {
            const cleanup = { owner: `session:${id}`, nested: await protectStorage(path, true), invalidate: () => setup.invalidate(path) };
            if (branch) await worktree.remove(root, path, branch, baseRef, undefined, branch, undefined, cleanup);
            else await worktree.removeDetached(root, path, baseRef, undefined, cleanup);
            worktree.requireAbsent(path);
          });
          this.storage.forget(path);
          await this.#teardown(owner);
          this.#pendingCheckouts.forget(id);
          return { kind: "done" };
        } catch (error) {
          if (error instanceof worktree.KeptWork) await this.#teardown(owner);
          throw error;
        } finally {
          this.#removing.delete(id);
        }
      }
    }
    if (!removeWorktree && (!row || row.local.baseRef)) return this.#stopSession(id, false, why, superseded);
    if (!row) throw invalid(`session ${id} not removed: cannot verify its working folder`);
    const owner = scratchOwner(row);
    if (this.#removing.has(owner)) throw invalid(`session ${id} already has a worktree removal in progress`);
    const woken = new AbortController();
    this.#removing.set(owner, woken);
    if (removeWorktree === true) {
      this.storage.removing.add(storageOwner(row));
      // A removal refused at once (a command still runs there) comes round again too, but not with every heartbeat.
      this.storage.deferScan(storageOwner(row), this.#now(), 1);
    }
    try {
      const result = await this.#stopSession(id, removeWorktree, why, superseded, removeWorktree === true ? woken.signal : undefined);
      if (removeWorktree === true && row.local.bench && this.#bench) {
        await this.#teardown(sessionTurn(this.#bench, row));
      }
      return result;
    } catch (error) {
      if (error instanceof worktree.KeptWork && row.local.bench && this.#bench) await this.#teardown(sessionTurn(this.#bench, row));
      throw error;
    } finally {
      this.#removing.delete(owner);
      if (removeWorktree === true) {
        this.storage.removing.delete(storageOwner(row));
        this.storage.scanned(storageOwner(row));
      }
    }
  }

  async #stopSession(id: string, removeWorktree: boolean | "release", why: string, superseded: boolean, woken?: AbortSignal): Promise<SessionOutput> {
    // Removal is cleanup, not cancellation. A success tells the hub never to retry, so refuse before touching setup
    // or a pending recovery wake, and check again after waiting for the agent to exit.
    const checkRemoval = () => {
      if (!removeWorktree) return;
      woken?.throwIfAborted();
      const session = this.#session(id);
      if (this.storage.held(storageOwner(session))) throw invalid(`session ${id} is still in use`);
      if (clone.onVolume(this.home, session.local.cwd) && !clone.mounted(this.home)) throw invalid(`worktree volume missing for ${session.local.cwd}`);
      if (session.summary.worktreePath && (!session.local.baseRef || session.summary.worktreePath !== session.local.cwd))
        throw invalid(`session ${id} not removed: cannot verify its working folder`);
      if ((session.local.superseded && !superseded) || this.#hasSuccessor(session))
        throw invalid(`session ${id} not removed: a newer session took over its working folder`);
      const shared = this.#takeovers.get(scratchOwner(session));
      if (shared?.some(other => other !== id && this.#usingScratch(other)))
        throw invalid(`session ${id} not removed: another session is still using its scratch directory`);
      if (this.#checking(session)) throw invalid(`session ${id} not removed: a pre-push check is still running`);
      if (this.#settingUp.has(id) || this.store.runs(id).some((r) => isActive(r.status)))
        throw invalid(`session ${id} not removed: it has an active run`);
      if (this.#held.includes(id)) throw invalid(`session ${id} not removed: a Monitor wake is pending`);
    };
    checkRemoval();
    if (removeWorktree && this.#live.has(id)) {
      if (await this.#writerBusy(this.#session(id), removeWorktree === true)) {
        if (removeWorktree === "release") return { kind: "done" };
        throw invalid(`session ${id} not removed: a command is still using its home`);
      }
      checkRemoval();
    }
    // A stopped session (e.g. a moved task's stale thread stopped on reconnect) must never be woken by Monitor-lost recovery.
    this.#held = this.#held.filter((h) => h !== id);
    // A run still in its worktree's setup ends with it: its command is killed and no claude starts.
    const settingUp = this.#cancelSetup(id);
    if (settingUp) {
      this.update(id, (c) => {
        state.closeOut(c.runs, { kind: "requested", why }, c.at);
        this.#cancelPending(c);
      });
      await Promise.race([settingUp, Bun.sleep(EXIT_WAIT_MS)]);
    }
    const row = this.#session(id);
    // A Monitor of its own may still continue the task there: its worktree and scratch stay, and the hub's removal is
    // tried again by the nightly sweep, long after any Monitor's deadline.
    if (removeWorktree && (row.local.monitors ?? []).some((m) => m.untilMs > this.#now()))
      throw invalid(`${row.local.cwd} not removed: a Monitor of its session may still continue it`);
    // So may a screen it holds (a takeover it asked for, a person driving it): its claude stays for the hand-back, the
    // idle reap closes it once the screen ends, and the nightly sweep removes the worktree after.
    if (removeWorktree && this.screens?.holdsScreen(id))
      throw invalid(`${row.local.cwd} not removed: its session's browser is still open, maybe for a person to take over`);
    // Cancel any pending network-retry timers for this session so it never restarts after being stopped.
    for (const [runId, wait] of this.#retryWaits) {
      if (wait.sessionId === id) {
        clearTimeout(wait.timer);
        this.#retryWaits.delete(runId);
      }
    }
    if (!row.summary.activeRunId && row.local.legacyWaiting) this.#withdrawLegacy(id);
    // Mark superseded before sending shutdown/awaiting exit so RunEnded, #autoPush, or send during shutdown cannot push or run it.
    if (superseded && !row.local.superseded) {
      this.update(id, (c) => {
        c.row.local.superseded = true;
        this.#cancelPending(c);
      });
    }
    const live = this.#live.get(id);
    if (live) {
      live.ending = { kind: "requested", why };
      live.closing = true;
      live.link.send(shutdown(STOP_GRACE_MS));
      const exited = await Promise.race([live.exited.then(() => true), Bun.sleep(EXIT_WAIT_MS).then(() => false)]);
      if (!exited && !this.offlineBench) {
        try {
          process.kill(-live.pid, "SIGKILL");
        } catch {}
        await Promise.race([live.exited, Bun.sleep(5_000)]);
      }
    }
    // Clear armed Monitors and close any remaining active runs (e.g. a stopped stale session with no live host).
    if ((row.local.monitors?.length ?? 0) > 0 || (!live && this.store.runs(id).some((r) => isActive(r.status)))) {
      this.update(id, (c) => {
        c.row.local.monitors = undefined;
        if (!live && c.runs.some((r) => isActive(r.status))) {
          state.closeOut(c.runs, { kind: "requested", why }, c.at);
          this.#cancelPending(c);
        }
      });
    }
    // A task's stop is its end: what its session's tree left running in any of its turns goes now.
    if (row.local.role === "worker" && !this.offlineBench) {
      const dir = hostDir(this.home, id);
      const ended = await placeAt(dir).end(dir);
      if (ended) console.log(`${nowIso()} INFO ended processes its session left running {"sessionId":"${id}","ended":${ended}}`);
    }
    // A dev server an open share link keeps runs from its worktree and scratch: both stay, the agent having ended, and
    // the hub's removal is tried again by the nightly sweep, days after any link's end (runner/kept.ts).
    const shared = removeWorktree && row.local.scratchOf ? this.#takeovers.get(row.local.scratchOf) : undefined;
    if ((shared ?? [id]).some((session) => keepsOpen(hostDir(this.home, session), this.#now()))) {
      if (removeWorktree === true && row.local.baseRef) throw invalid(`${row.local.cwd} not removed: a share link keeps its session's dev server running from it`);
      return { kind: "done" };
    }
    checkRemoval();
    if (removeWorktree === "release") {
      const { workspaceRoot, cwd, branch } = row.local;
      if (branch && !this.offlineBench && !this.#live.has(id)) {
        await this.#rememberPush(id, workspaceRoot, cwd, branch);
      }
      return { kind: "done" };
    }
    if (this.#live.has(id) || this.#settingUp.has(id) || this.#spawning.has(id)) throw invalid(`session ${id} is still running`);
    if (removeWorktree || !row.local.baseRef) {
      const dropped = await this.storage.dropScratch(storageOwner(row), () => !!woken?.aborted || (shared ?? [id]).some(session => this.#usingScratch(session))).catch(error => {
        console.warn(`Storage kept scratch for ${id}: ${error}`);
      });
      if (dropped === false && removeWorktree) throw invalid(`session ${id} not removed: its scratch directory is still in use`);
    }
    if (removeWorktree) this.storage.deferScan(storageOwner(row), this.#now());
    if (removeWorktree && row.local.baseRef) {
      const { workspaceRoot, cwd, branch, baseRef } = row.local;
      const cleanup = {
        owner: storageOwner(row),
        nested: await protectStorage(cwd, true),
        invalidate: () => {
          this.#outputsGone(id, row);
          if (row.local.setup) this.update(id, (change) => { change.row.local.setupPending = true; });
        },
        ...(woken ? { woken } : {}),
      };
      checkRemoval();
      let deleted = false;
      if (branch) {
        deleted = await worktree.remove(workspaceRoot, cwd, branch, baseRef, row.local.pushedHead, row.local.pushedBranch, (actual) => {
          this.update(id, (change) => { change.row.local.restoreBranch = actual; });
        }, cleanup);
      } else {
        // Its build goes on to the next reader of the checkout.
        await worktree.removeDetached(workspaceRoot, cwd, baseRef, () => warm.give(this.home, workspaceRoot, cwd, warm.keep(this.home)), cleanup);
      }
      worktree.requireAbsent(cwd);
      this.storage.forget(cwd);
      this.update(id, (c) => {
        delete c.row.summary.worktreePath;
        if (deleted) delete c.row.summary.branch;
      });
    }
    return { kind: "done" };
  }

  async #answer(id: string, requestId: string, decision: unknown, by: string | undefined): Promise<SessionOutput> {
    const row = this.#session(id);
    if (row.local.superseded || row.summary.pendingPermission?.requestId !== requestId) throw notFound(`no permission request ${requestId} is waiting in session ${id}`);
    const live = this.#live.get(id);
    if (!live || !live.link.send({ Answer: { request_id: requestId, decision, by: by ?? null } })) throw notFound("the run that asked has ended");
    this.update(id, (c) => {
      const item = this.store.item(id, permissionItemId(requestId));
      if (item && item.kind.type === "permission") {
        this.#putItem(c, { ...item, kind: { ...item.kind, decision: decision as never }, status: "completed", completedAt: c.at, updatedAt: c.at });
      }
      this.#nextPrompt(c);
    });
    return { kind: "done" };
  }

  /** Accepts the hub's subscription. The events after `after` go before the answer, up to `caught_up`: the hub judges by
   * them, once it has the answer, whether it can go on from there. The snapshot it gets without a cursor, or when they are
   * no longer all kept, goes behind it: reading that takes a while. */
  async #subscribe(after: number | undefined, spansAfter: number | undefined, caughtUp: boolean, receiptsAfter?: number): Promise<SessionOutput> {
    this.#subscribed = true;
    const mine = (this.#reading = { held: [] as MachineEventFrame[] });
    const outlet = this.#outlet;
    const wanted = () => this.#reading === mine && this.#outlet === outlet && !this.#stopping;
    const replayed = after !== undefined && after !== null && (await this.#sendEvents(after, mine.held, wanted));
    void (async () => {
      if (!replayed) await this.#sendSnapshot(receiptsAfter ?? undefined, mine.held, wanted);
      // Undone meanwhile: the link went, or the hub subscribed again.
      if (this.#reading || this.#outlet !== outlet || this.#stopping) return;
      if (caughtUp) this.#machine({ seq: this.store.latestSeq(), at: nowIso(), event: { type: "caught_up" } });
      // After the replay: the hub reads the wakes' runs as they start.
      queueMicrotask(() => this.#wakeHeld());
      if (spansAfter === undefined || spansAfter === null) return;
      // A cursor past every row this outbox ever had is from a reset database: send all of it.
      const head = await this.store.spansHead();
      if (this.#outlet !== outlet) return;
      this.#spans = { enabled: true, sent: spansAfter > head ? 0 : spansAfter };
      await this.#flushSpans();
    })().catch((error) => this.#stopping || console.error(`${nowIso()} ERROR the workspace's subscription failed: ${(error as Error).message}`));
    return { kind: "done" };
  }

  /** The events after `after`, then those `held` since; false when they are no longer all kept, or `after` is one that was
   * lost with the computer's power. */
  async #sendEvents(after: number, held: MachineEventFrame[], wanted: () => boolean): Promise<boolean> {
    const replay = await this.store.eventsAfter(after).catch((error) => {
      console.warn(`${nowIso()} WARN the events weren't read for the workspace, which gets every session anew: ${(error as Error).message}`);
      return undefined;
    });
    if (!wanted()) return true;
    if (!replay) return false;
    this.#reading = undefined;
    for (const f of replay) this.#machine(f);
    const last = replay.at(-1)?.seq ?? after;
    for (const f of held) if (f.seq > last) this.#machine(f);
    return true;
  }

  async #sendSnapshot(receiptsAfter: number | undefined, held: MachineEventFrame[], wanted: () => boolean): Promise<void> {
    while (wanted()) {
      try {
        // A snapshot carries no steer receipts: those stored past the hub's cursor go first.
        const receipts = receiptsAfter === undefined ? [] : await this.store.steerEventsAfter(receiptsAfter);
        const snapshot = await this.store.snapshot(wanted);
        if (!snapshot || !wanted()) return;
        const { seq, projects, sessions } = snapshot;
        const last = receipts.at(-1)?.seq ?? 0;
        this.#reading = undefined;
        for (const f of receipts) this.#machine(f);
        for (const f of held) if (receiptsAfter !== undefined && f.event.type === "steer" && f.seq > last && f.seq <= seq) this.#machine(f);
        this.#machine({ seq, at: nowIso(), event: { type: "snapshot", projects, sessions } });
        // Of the events before it, those it doesn't show.
        const shown = ({ seq: at, event: { type } }: MachineEventFrame) =>
          at <= seq && (type === "steer" ? receiptsAfter !== undefined : type === "session_updated" || type === "project_upserted" || type === "project_removed");
        for (const f of held) if (!shown(f)) this.#machine(f);
        return;
      } catch (error) {
        console.error(`${nowIso()} ERROR the sessions weren't read for the workspace; reading them again: ${(error as Error).message}`);
        await Bun.sleep(1_000);
      }
    }
  }

  /** Sends the hub the spans it doesn't have, one read at a time. */
  async #flushSpans(): Promise<void> {
    this.#spansWanted = true;
    if (this.#flushing) return;
    this.#flushing = true;
    try {
      while (this.#spansWanted) {
        this.#spansWanted = false;
        const [spans, outlet] = [this.#spans, this.#outlet];
        const { sent } = spans;
        if (!spans.enabled || !outlet) return;
        const rows = await this.store.spansAfter(sent, SPANS_PER_FRAME);
        // From another place now: the hub subscribed again, or asked to go back.
        this.#spansWanted ||= rows.length > 0 || this.#spans !== spans || spans.sent !== sent;
        if (!rows.length || this.#spans !== spans || spans.sent !== sent || this.#outlet !== outlet) continue;
        const toRid = rows.at(-1)![0];
        outlet({ t: "spans", fromRid: rows[0]![0], toRid, spans: rows.map(([, span]) => span) });
        spans.sent = toRid;
      }
    } catch (error) {
      if (!this.#stopping) console.warn(`${nowIso()} WARN the timings weren't read for the workspace: ${(error as Error).message}`);
    } finally {
      this.#flushing = false;
    }
  }

  /** `spans_ack`: the hub stored every row up to `upto`; with `rewind`, send again from it. */
  spansAcked(upto: number, rewind: boolean): void {
    this.store.spansAcked(upto);
    if (rewind) {
      this.#spans.sent = upto;
      void this.#flushSpans();
    }
  }

  /** The thread's newest window; with `since`, only what changed in it from then (and what a live view needs whatever
   * its age: the running items, the active run and its messages). */
  #snapshot(id: string, since?: string) {
    const row = this.#session(id);
    let [messages, olderMessages] = this.store.newestMessages(id, SNAPSHOT_WINDOW);
    let [items, olderItems] = this.store.newestItems(id, SNAPSHOT_WINDOW);
    let runs = this.store.runs(id);
    const truncated = olderMessages || olderItems;
    if (since === undefined) return { summary: row.summary, messages, items: items.map(state.bounded), runs, truncated };
    const active = row.summary.activeRunId;
    messages = messages.filter((m) => m.createdAt >= since || (active !== undefined && m.runId === active));
    items = items.filter((i) => i.updatedAt >= since || i.status === "running");
    runs = runs.filter((r) => r.id === active || r.status === "running" || r.status === "queued" || [r.queuedAt, r.startedAt, r.endedAt].some((at) => at !== undefined && at >= since));
    return { summary: row.summary, messages, items: items.map(state.bounded), runs, truncated, since };
  }

  /** `runner_info`: the last probe, unless the next one is due (Health.nextProbeIn). */
  async runnerInfo(): Promise<RunnerInfo> {
    const cached = this.#health.nextProbeIn(Date.now()) === 0 ? undefined : this.#health.info();
    return cached ?? this.#probing ?? this.reprobe();
  }

  /** Probes the runner now, whatever the last probe said (after Claude Code was installed). One probe at a time. */
  reprobe(): Promise<RunnerInfo> {
    const next = (this.#probing ?? Promise.resolve()).catch(() => undefined).then(() => this.#probe()).finally(() => {
      if (this.#probing === next) this.#probing = undefined;
    });
    this.#probing = next;
    return next;
  }

  async #probe(): Promise<RunnerInfo> {
    const started = Date.now();
    if (isRunner()) {
      const account = held(this.home);
      let endpoint: string | undefined;
      try {
        endpoint = account ? envFor(this.home, account).vars.find(([k]) => k === "ANTHROPIC_BASE_URL")?.[1] : undefined;
      } catch {}
      const info = runnerClaude(account, endpoint, nodeTailnet()?.on === true);
      this.#healthChanged((h) => h.probed(info, started, this.#loginKey()));
      return this.#health.info() ?? info;
    }
    const env = runnerEnv(this.config);
    const key = this.#loginKey();
    let info = await claude.probe(this.config.claudeBin, env);
    const file = this.#loginFile();
    if (file !== undefined) info.loginFile = file;
    // Logged out here: the runner as a session on the Claude account the hub sealed to this node runs it. Read as
    // logged out, the machine would be degraded and every message to its agents refused.
    const account = info.login === "logged_out" ? held(this.home) : undefined;
    if (account) {
      try {
        putOn(env, envFor(this.home, account).vars);
        const onAccount = await claude.probe(this.config.claudeBin, env);
        if (onAccount.login === "logged_in") info = onAccount;
      } catch {}
    }
    // No Claude Code here (the machine joined for another company's models, or before `fleetd init --join` installed
    // it). With a Claude account the workspace sealed it, its first Claude session installs Claude Code and runs on
    // that account, so nothing holds it back now. Without one, what it lacks is a Claude login, not a command to run:
    // read as logged out, the apps ask to connect a model (hub/link/server.ts verdictOf).
    if (info.version === undefined && installsItself() && claudeAt(this.config.claudeBin) === undefined) {
      if (held(this.home)) info.installsOnUse = true;
      else {
        info.login = "logged_out";
        delete info.problem;
      }
    }
    // Behind a proxy the login is the proxy's, fixed where nothing here changes: any probe that finds it logged in
    // clears a refusal, as before.
    this.#healthChanged((h) => h.probed(info, started, info.proxy === undefined ? key : undefined));
    return this.#health.info() ?? info;
  }

  /** Tries a refused login again after AUTH_CHECK_MS (`first`: the first wait), while the refusal stands. */
  #scheduleLoginCheck(first: boolean): void {
    clearTimeout(this.#loginCheck);
    this.#loginCheck = undefined;
    if (this.#stopping || !this.#health.refused()) return;
    const [firstMs, everyMs] = this.config.authCheckMs ?? AUTH_CHECK_MS;
    this.#loginCheck = setTimeout(() => void this.#checkLogin(), first ? firstMs : everyMs);
  }

  /** The login a refused run ran on, tried as its Test tries it (`tryAccountApi`: the model list, and a key's one-token
   * message): the refusal clears when it answers. One it refuses, one that doesn't answer, or a login the node can't read (a Mac keychain) is tried again
   * later; a changed login clears it at the next probe meanwhile. */
  async #checkLogin(): Promise<void> {
    this.#loginCheck = undefined;
    if (!this.#health.refused()) return;
    const env = this.#loginEnv();
    if (env !== undefined) {
      try {
        await tryAccountApi(env);
        console.log(`${nowIso()} INFO the refused Claude login works again`);
        this.#healthChanged((h) => h.runCompleted());
        return;
      } catch {}
    }
    this.#scheduleLoginCheck(false);
  }

  /** The variables of the login the node's sessions start on: its own (claude.env, the environment), else the account
   * the workspace sealed to it, else claude's own sign-in in its credentials file. Undefined when there is none to read. */
  #loginEnv(): Env | undefined {
    const env = runnerEnv(this.config);
    if (LOGIN_VARS.some((k) => env[k])) return env;
    const account = held(this.home);
    if (account) {
      try {
        putOn(env, envFor(this.home, account).vars);
        return env;
      } catch {}
    }
    try {
      const signedIn = JSON.parse(readFileSync(join(claude.configDir(env), ".credentials.json"), "utf8")) as { claudeAiOauth?: { accessToken?: unknown } };
      const token = signedIn.claudeAiOauth?.accessToken;
      if (typeof token === "string" && token !== "") return { ...env, CLAUDE_CODE_OAUTH_TOKEN: token };
    } catch {}
    return undefined;
  }

  /** `claude.env` when it sets the machine's Claude key or token, as `~/…`: a refused key is replaced there. */
  #loginFile(): string | undefined {
    try {
      const set = parseEnvFile(readFileSync(this.config.claudeEnv, "utf8")).some(([k, v]) => LOGIN_VARS.includes(k) && v !== "");
      return set ? tilde(this.config.claudeEnv) : undefined;
    } catch {
      return undefined;
    }
  }

  /** A digest of the Claude login the node's sessions start on now: its variables (claude.env's, the account the
   * workspace sealed to this node), claude's credentials and settings files, and on a Mac its keychain entry's change
   * time. A refusal stands until it changes (Health). No secret leaves it. */
  #loginKey(): string {
    const env = runnerEnv(this.config);
    const parts = LOGIN_VARS.concat("ANTHROPIC_BASE_URL").map((k) => `${k}=${env[k] ?? ""}`);
    const account = held(this.home);
    try {
      if (account) parts.push(...envFor(this.home, account).vars.map(([k, v]) => `held ${k}=${v}`));
    } catch {}
    for (const file of [".credentials.json", "settings.json"].map((f) => join(claude.configDir(env), f))) {
      try {
        const st = statSync(file);
        parts.push(`${file} ${st.mtimeMs} ${st.size}`);
      } catch {}
    }
    if (process.platform === "darwin") {
      // Its attributes only, never the secret (that would take -w or -g).
      const out = Bun.spawnSync(["security", "find-generic-password", "-s", "Claude Code-credentials"], { stdout: "pipe", stderr: "ignore", timeout: 5_000 });
      parts.push(/"mdat"<timedate>=(\S+)/.exec(out.stdout.toString())?.[1] ?? "");
    }
    return createHash("sha256").update(parts.join("\n")).digest("hex");
  }

  /** Applies `f` to the runner's health and pushes `runner_info` when what it reports changed; the prober then
   * reckons its next probe again. */
  #healthChanged(f: (h: Health) => void): void {
    const before = JSON.stringify(this.#health.info());
    f(this.#health);
    const after = this.#health.info();
    if (after && JSON.stringify(after) !== before) {
      console.log(`${nowIso()} INFO runner_info changed {"login":"${after.login}","problem":${JSON.stringify(after.problem ?? "")}}`);
      this.#machine(this.store.appendEvent({ type: "runner_info", ...after }));
    }
    this.#scheduleProbe();
  }

  /** Probes whenever Health.nextProbeIn says so: at start, then every 15 s while the runner is unusable. */
  #scheduleProbe(): void {
    if (this.offlineBench) return;
    clearTimeout(this.#prober);
    this.#prober = undefined;
    if (this.#stopping) return;
    const wait = this.#health.nextProbeIn(Date.now());
    if (wait === undefined) return;
    this.#prober = setTimeout(() => {
      this.#prober = undefined;
      void this.runnerInfo().catch((error) => console.warn(`${nowIso()} WARN the runner was not probed: ${(error as Error).message}`));
    }, wait);
  }

  /** Prunes the steps and, past what a chat shows, the messages older than ITEMS_KEPT_MS, a batch at a time with a pause
   * between, so sends never queue behind it. How many steps went. */
  async pruneItems(pauseMs = ITEMS_PRUNE_PAUSE_MS): Promise<number> {
    const before = new Date(Date.now() - ITEMS_KEPT_MS).toISOString();
    let gone = 0;
    let after: number | undefined = 0;
    while (after !== undefined && !this.#stopping) {
      const [n, next]: [number, number | undefined] = await this.store.pruneItems(after, before);
      gone += n;
      after = next;
      await Bun.sleep(pauseMs);
    }
    if (gone) console.log(`${nowIso()} INFO pruned steps older than 30 days {"gone":${gone}}`);
    if (this.#stopping) return gone;
    const messages = await this.store.pruneMessages(before, () => Bun.sleep(pauseMs));
    if (messages) console.log(`${nowIso()} INFO pruned messages past what a chat shows {"gone":${messages}}`);
    return gone;
  }

  /** The machine just woke. A run whose claude has said nothing since, and waits on no tool and no person, lost its
   * stream with the network: after WAKE_GRACE_MS it is interrupted and retried like a network failure. */
  woke(graceMs = WAKE_GRACE_MS): void {
    const since = Date.now();
    setTimeout(() => this.#recoverAfterSleep(since), graceMs);
  }

  #recoverAfterSleep(since: number): void {
    for (const [id, live] of this.#live) {
      if (live.closing || live.lastActive >= since) continue;
      const row = this.store.session(id);
      const run = row?.summary.activeRunId;
      if (!run || row.summary.pendingPermission) continue;
      if (this.store.newestItems(id, 20)[0].some((i) => i.status === "running")) continue;
      console.log(`${nowIso()} INFO claude said nothing since the machine woke; interrupting it to resume the run {"sessionId":"${id}"}`);
      live.slept = run;
      this.#stopTurn(id, live);
      setTimeout(() => {
        if (this.#live.get(id) !== live || live.slept === undefined) return;
        live.closing = true;
        live.link.send(shutdown(0));
      }, INTERRUPT_GRACE_MS);
    }
  }

  /** Holds every agent's tool call that hasn't started yet (node/hold.rs); how many sessions are mid-step. */
  /**
   * How many sessions that aren't hosted are mid-step, holding none: the node's restart cuts their step off, while hosted
   * ones carry on through it (`hold` with `unhosted`). Every session here runs under a host (none starts without one),
   * so none.
   */
  unhostedMidStep(): number {
    return 0;
  }

  hold(): number {
    const path = join(this.home, "update", "hold");
    mkdirSync(join(this.home, "update", "held"), { recursive: true });
    writeAtomic(path, String(Date.now() + 60_000));
    return this.midStep();
  }

  async #rememberPush(id: string, root: string, cwd: string, branch: string): Promise<void> {
    const pushed = await worktree.pushedHead(root, cwd, branch);
    if (!pushed || this.#stopping) return;
    const row = this.store.session(id);
    if (!row || row.local.cwd !== cwd || row.local.superseded) return;
    if (row.local.pushedHead === pushed.head && row.local.pushedBranch === pushed.branch) return;
    this.update(id, (change) => {
      change.row.local.pushedHead = pushed.head;
      change.row.local.pushedBranch = pushed.branch;
    });
  }

  /**
   * Serializes checkpoint + push per session so a hosted box's checkpoint never races with an in-flight push, and never
   * pushes a mid-rebase or wrong-branch commit.
   * - For periodic `#autoPush` ticks (`fromTurnEnd: false`), skips the tick if already pushing or if the box is not
   *   cleanly on the task branch.
   * - For turn end (`fromTurnEnd: true`), still checkpoints the box's work back even when not ready to push.
   */
  #pushSession(id: string, opts?: { fromTurnEnd?: boolean }): void {
    if (this.#bench?.offlineSocket) return;
    const row = this.store.session(id);
    const canPush = !this.#stopping && this.#subscribed && !!row?.local.branch && !row.local.superseded;
    if (!canPush) {
      if (opts?.fromTurnEnd && hasBox(id)) void checkpoint(id);
      return;
    }
    if (this.#pushing.has(id)) {
      if (opts?.fromTurnEnd && hasBox(id)) void checkpoint(id);
      return;
    }
    const { cwd, branch } = row.local;
    if (!branch) return;
    const pushing = (async () => {
      const box = hostedBox(id);
      if (hasBox(id)) {
        const readyBefore = await boxReadyToPush(id, branch);
        if (!readyBefore) {
          if (opts?.fromTurnEnd) await checkpoint(id);
          return;
        }
        await checkpoint(id);
        if (!box || box !== hostedBox(id) || !(await boxReadyToPush(id, branch))) return;
      }
      const token = row.local.orderId ? orderGithubToken(this.home, row.summary.projectId, row.local.orderId, readsOnly(row)) : undefined;
      const stopAutoPush = this.store.session(id)?.local.stopAutoPush;
      const outcome = await pushTaskBranch(cwd, branch, token, row.local.gitTools, { stopAutoPush, box });
      if (opts?.fromTurnEnd || outcome === "pushed") await this.#rememberPush(id, row.local.workspaceRoot, cwd, branch);
      if (outcome === "pushed") {
        console.log(`${nowIso()} INFO auto-pushed task branch {"sessionId":"${id}","branch":"${branch}"}`);
      }
    })()
      .catch(() => {})
      .finally(() => {
        this.#pushing.delete(id);
      });
    this.#pushing.set(id, pushing);
  }

  /** Back up each live writer's commits until its branch has a PR. */
  async #autoPush(): Promise<void> {
    if (this.#stopping || !this.#subscribed) return;
    for (const id of this.#live.keys()) {
      this.#pushSession(id);
    }
  }

  /** The node stops: every host is let go of (its session runs on, and the next node re-adopts it). */
  async shutdown(): Promise<void> {
    this.#stopping = true;
    for (const turn of this.#verifying.values()) turn.abort.abort();
    clearTimeout(this.#heldTimer);
    clearInterval(this.#reaper);
    clearInterval(this.#warmPruner);
    clearInterval(this.#autoPusher);
    clearTimeout(this.#itemsPruner);
    clearTimeout(this.#prober);
    clearTimeout(this.#loginCheck);
    for (const wait of this.#retryWaits.values()) clearTimeout(wait.timer);
    await Promise.all([...this.#live.values()].map((live) => live.link.detach(() => this.store.disk.settle())));
    this.#live.clear();
    for (const turn of this.#offlinePending.values()) await this.#teardown(turn);
    clearInterval(this.#storageTimer);
    await this.#storageScan;
    // Not for long: the next node links once this one is gone. What isn't masked by then stays as it is until the session
    // next runs and exits.
    await Promise.race([Promise.all(this.#scrubs.values()), Bun.sleep(SCRUB_STOP_MS)]);
    await this.#close();
  }

  /** Where each live session runs now (its id → "local" or a hosted provider), for the hub's slot board: a claude
   * on this machine while it lives, a hosted box from its making until it is destroyed. */
  places(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const id of this.#live.keys()) out[id] = "local";
    for (const [id, provider] of boxPlaces()) out[id] = provider;
    return out;
  }

  /** The workspace removed this machine: every session ends for good, with whatever its turns left running, the dev
   * servers its share links kept too: the links ended with the machine. Their folders stay as they are, unpushed work
   * included. How many agents were stopped. */
  async leave(): Promise<number> {
    const stopped = this.#live.size;
    await this.#endAll();
    await new Keeper(join(this.home, "hosts"), { now: Date.now, boxed: () => false }).sync([]);
    await killOrphans(this.config.home, { hosts: [], sessions: new Set(), known: (ids) => this.store.known(ids) });
    await this.#close();
    return stopped;
  }

  /** Ends every session for good (tests, `machine remove`): each host is stopped with its claude. */
  async stopAll(): Promise<void> {
    await this.#endAll();
    await this.#close();
  }

  async #close(): Promise<void> {
    this.#masking.stop();
    await changesMade();
    await this.storage.close();
    await this.store.close();
  }

  async #endAll(): Promise<void> {
    for (const turn of this.#verifying.values()) turn.abort.abort();
    clearInterval(this.#storageTimer);
    this.#stopping = true;
    await this.#storageScan;
    clearTimeout(this.#heldTimer);
    clearInterval(this.#reaper);
    clearInterval(this.#warmPruner);
    clearInterval(this.#autoPusher);
    clearTimeout(this.#itemsPruner);
    clearTimeout(this.#prober);
    clearTimeout(this.#loginCheck);
    for (const wait of this.#retryWaits.values()) clearTimeout(wait.timer);
    for (const id of [...this.#live.keys()]) {
      const dir = hostDir(this.home, id);
      await placeAt(dir).stop(dir);
    }
    await Promise.all(this.#scrubs.values());
  }
}
