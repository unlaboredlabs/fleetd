// `fleetd node …`: the node's link to its hub, its sessions, the lead socket, cmd
// checks, sealed secrets, approved commands and node actions. A session's claude runs under a host of its own, this
// binary's `fleetd session-host` (./runner/host.ts), which outlives the node.
import { ioMessage } from "../cli/common.ts";
import { refreshOwnUnit } from "../cli/setup/units.ts";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CAP } from "./wire.ts";
import { hostToken } from "./actions/calls.ts";
import { runNodeAction } from "./actions/index.ts";
import { ended as macEnded, host as macHost, isOwnMac, phoneAct } from "./mac_tool/index.ts";
import { Node } from "./api.ts";
import { registerAreas, stopAreas } from "./areas.ts";
import { agentsMac, isAgentsMac, mayJoin } from "./agents_mac/index.ts";
import { restoreIdleSaver, syncIdleSaver } from "./agents_mac/screen_saver.ts";
import { helloCapabilities, refusedOnMac } from "./link/tool_only.ts";
import { current as currentScope } from "./runner/scope.ts";
import { REFUSED, runCmdCheck } from "./cmd/index.ts";
import { notRunResult } from "./cmd/refusal.ts";
import { defaultNodeHome, isMachineId, readConfig, writeConfig, type NodeConfig } from "./config.ts";
import { enrolAt, movedConfig, readRejoin } from "./rejoin.ts";
import { taskCommand, type TaskFrame } from "./gated/target.ts";
import { GatedRuns } from "./gated/index.ts";
import { loadOrCreateBoxKey, loadOrCreateIdentity, type NodeBoxKey } from "./identity.ts";
import { LeadRelay, leadSocketPath, serveLeadSocket, type LeadResultFrame, type LeadSocketHooks } from "./lead/index.ts";
import { boxOf, inBox, runnerProvider, useRunner } from "./place/index.ts";
import { Images, useImages } from "./place/image.ts";
import { Boxes, boxes, setBoxes } from "./sandbox/remote/boxes.ts";
import { NodeTailnet, nodeTailnet, setNodeTailnet } from "./sandbox/tailnet.ts";
import { setLocalTailscale, start as startMcpTailnet } from "./actions/mcp_tailnet.ts";
import { macTailscale } from "./agents_mac/tailscale.ts";
import { TAILSCALE_APP } from "./mac_tool/host.ts";
import { BOX_CLAUDE, boxWork, hasBox, HOSTED_NO_MAC, hostedBackend } from "./place/hosted.ts";
import { runNode, type LinkContext } from "./link/index.ts";
import { diskLow, noRoom, read as readLoad } from "./load/index.ts";
import { runPower, Wakes } from "./power/index.ts";
import { keepIn } from "./runner/kept.ts";
import { pinSelf } from "./self_exe.ts";
import { checkSecretSink, deliverSecret, type SecretsContext } from "./secrets/index.ts";
import { configFor, runnerEnv, SessionService } from "./sessions/index.ts";
import { benchConfig } from "./sessions/bench.ts";
import { RealClaude, turnAutoupdaterOff } from "./runner/install.ts";
import { AGY_LOGINS, LOGINS } from "./runner/login.ts";
import * as antigravity from "./runner/antigravity.ts";
import { notRestarted, run as runUpdate, runFetch } from "./update/index.ts";
import { emptyHeld } from "./hold.ts";
import { broker, screenHooks } from "./browser/index.ts";
import { router as screens } from "./device/router.ts";
import { findAgentDevice, writeWrapper } from "./device/agent_device.ts";
import { sandboxesOf } from "./sandbox/hosted.ts";
import { keepTokens, useGithubTokens } from "./repos/github.ts";
import { CAP_AGENTS_MAC, JOIN_USES_FILE } from "../shared/node_link.ts";
import { CAP_RUNNER, RUNNER_NAME } from "../shared/sandbox.ts";
import { router as sessionRoute } from "./session_route/index.ts";
import { ANSWER_WAIT_MS, HEALTH_WAIT_SECS, markAnswered, markUp } from "../update/finish.ts";
import { rmSync } from "node:fs";
import { configDir } from "./runner/claude.ts";
import { homeDir, selfArgv } from "./util.ts";
import type { CmdCheck, GatedResume, GatedRun, HubFrame, NodeAction, SecretDeliver } from "./wire.ts";
import { fleetdDir } from "../shared/home.ts";
import { noteUpdatesOff } from "../shared/installed.ts";
import { VERSION } from "../shared/version.ts";
import { protect } from "./oom.ts";
import { moveKeptProfiles } from "./own_homes.ts";
import { unmarkedReads } from "./unmarked_reads.ts";
import { uploads } from "./uploads.ts";
import { settingsPath } from "../shared/settings_path.ts";
import { machineCommand, machineFailure } from "./cmd/machine.ts";
import type { MachineRun } from "../shared/node_link.ts";

export const NODE_USAGE = `  node join --workspace <url> (--token <token> | --token-file <file|->) --machine <id>
            [--home <dir>] [--enroll-only] [--claude-config-dir <dir>]
             enroll this machine with the workspace, then keep its link up (node home default ~/.fleetd/node);
             --token-file - reads the token from stdin; --enroll-only exits once the workspace has accepted this
             node; sessions use your own claude setup (~/.claude) unless --claude-config-dir names a
             dedicated one
  node run [--home <dir>]
             keep the link up for a machine that has joined
`;

/** What the hub's runner answers a command the hub asks it to run on its machine. */
const runnerNoCommands = (): string =>
  `approved commands and checks run on a computer of the team's, and none runs this bot: its agents run in hosted sandboxes. Connect a computer (${settingsPath()} › Machines) to run them`;

/** What the hub's runner leaves out of the core's capabilities: installing, signing in to or updating a Claude Code or
 * fleetd of its machine's (its boxes have their own, and it updates with the hub that starts it). */
const NOT_ON_RUNNER: readonly string[] = [CAP.CLAUDE_INSTALL, CAP.CLAUDE_LOGIN, CAP.ANTIGRAVITY_LOGIN, CAP.SELF_UPDATE, CAP.UPDATE_FETCH, CAP.REJOIN, CAP.GIT_IDENTITY, CAP.GATED_TASK_RUN, CAP.MACHINE_RUN];

/** Every capability the Bun node lists in its hello: what its modules take. */
export const CAPABILITIES = [
  CAP.SECRET_SINK_CHECK, CAP.MACHINE_RUN,
  CAP.REPOS, CAP.DETACHED, CAP.PROJECT_SETTINGS, CAP.WORKTREE_SETUP, CAP.COMPUTER_IMAGE, CAP.CLAUDE_INSTALL, CAP.CLAUDE_LOGIN, CAP.ANTIGRAVITY_LOGIN, CAP.SELF_UPDATE, CAP.UPDATE_FETCH, CAP.PROJECT_ENV_COPY, CAP.ORDER_ENV, CAP.ALLOWED_ONLY, CAP.UPDATE_HOLD, CAP.UPDATE_BUILD,
  CAP.SESSION_SEAL, CAP.EXACT_REVIEW, CAP.EXACT_MODEL, CAP.PROFILE_NAMES, CAP.SYSTEM_PROMPT, CAP.ASSISTANT, CAP.FOLDER_MAKE, CAP.ISOLATED,
  CAP.PROJECT_ERASE, CAP.ONE_LEAD_MODE, CAP.LINK_DEFLATE, CAP.GATED_RESUME, CAP.GATED_SEALED, CAP.GATED_TASK_RUN, CAP.HAS_FILE,
  CAP.LANDED_LOG, CAP.COMMIT_DIFF, CAP.MCP_SERVERS, CAP.SKILLS, CAP.CLAUDE_ACCOUNTS, CAP.CLAUDE_RESEAL, CAP.CLAUDE_KEY_TRIAL, CAP.CLAUDE_TOKEN_TRIAL, CAP.SECRET_RESEAL, CAP.BOT_SECRETS_RESEAL, CAP.GEMINI_KEY, CAP.GEMINI_KEY_TEST, CAP.MODEL_ACCOUNTS, CAP.MODEL_SIGNIN_RENEW, CAP.OPENAI_KEY, CAP.OPENAI_KEY_TEST, CAP.XAI_KEY, CAP.XAI_KEY_TEST, CAP.CONNECTIONS, CAP.TOOL_OPTIONS, CAP.OPENCODE, CAP.GROK_SIGNIN, CAP.CODEX, CAP.ONEPASSWORD,
  CAP.ONEPASSWORD_CARDS, CAP.CLAUDE_MODELS, CAP.PROVIDER_MODELS, CAP.MODEL_TEST, CAP.MODEL_TEST_SIGNIN, CAP.BUILD_BUN, CAP.VAULT, CAP.LAUNCH_AHEAD, CAP.CONFIRM_START, CAP.REJOIN, CAP.MCP_TAILNET,
  CAP.SESSION_COPY, CAP.SESSION_RESTORE, CAP.FOLDER_COPY, CAP.FOLDER_RESTORE, CAP.KEY_FALLBACK, CAP.CLAUDE_SIGNIN, CAP.TURN_ACCOUNT, CAP.MODEL_TURN_ACCOUNT, CAP.ACCOUNT_SLOTS,
  CAP.BACKGROUND_UNTIL, CAP.GIT_IDENTITY, CAP.EXACT_LEAD, CAP.LEAD_GROUP, CAP.ROUTINE_JOINS, CAP.USAGE_TAGS, CAP.GIT_HOSTS, CAP.REPO_ACCESS,
];

/** A hash of the OS's id for this computer (fingerprint.rs): the hub never enrolls a second computer under one id. */
/** Ends the hold (node/hold.rs `clear`): every tool call waiting on it starts. */
export function clearHold(home: string): void {
  for (const f of ["hold", "hold.screens", "hold.update"]) rmSync(join(home, "update", f), { force: true });
  emptyHeld(home);
}

/** What a stopped node left that nothing uses now, as far as it is quick: the Telegram state of an older node (D339).
 * The rest goes behind the link (sessions' `housekeep`). Mac forwarders belong to the surviving sessions. Kept browser profiles still where they
 * were before D310 move to where every project's are (own_homes.ts). Stale pins are self_exe.ts's. */
export function startupCleanups(home: string): void {
  if (findAgentDevice(home)) writeWrapper(home);
  rmSync(join(home, "telegram"), { recursive: true, force: true });
  moveKeptProfiles(home);
}

/** The node's own temp dir, for it and everything it starts, when its environment names none. Not under `tmp/`: that
 * is the sessions' scratch dirs, which the node prunes and whose processes it stops as a dead node's leftovers. */
export const ownTmp = (home: string) => join(home, "own-tmp");

type Exec = (file: string, args: string[], env: Record<string, string>) => void;
// Bun has Node's process.execve; its types don't yet.
const execve: Exec = (file, args, env) => (process as unknown as { execve: Exec }).execve(file, args, env);

/**
 * A node started without TMPDIR (a systemd unit, a lab's scrubbed environment) would leave its temp files and those
 * of everything it starts in /tmp, which may be held in memory: on Nov 8 throwaway lab nodes, each killed while it
 * downloaded Chrome, left 107 zips (4.2 GB) there. Such a node runs itself again at once (execve: the same pid, its
 * stdin unread) with its own TMPDIR on disk under its home. Setting
 * process.env would not do: Bun's spawns without an `env` take the environment the process started with. Returns when
 * TMPDIR is set, or when the exec failed (the node then runs on as it is).
 */
export function ownTmpOrExec(home: string = defaultNodeHome(), env: NodeJS.ProcessEnv = process.env, exec: Exec = execve): void {
  if (env.TMPDIR) return;
  const dir = join(ownTmp(home), crypto.randomUUID());
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const self = selfArgv();
    const vars = Object.fromEntries(Object.entries(env).flatMap(([k, v]) => (v === undefined ? [] : [[k, v]])));
    exec(self[0]!, [...self, ...process.argv.slice(2)], { ...vars, TMPDIR: dir, TMP: dir, TEMP: dir });
  } catch (error) {
    console.warn(`${new Date().toISOString()} WARN no temp dir of the node's own, so /tmp: ${(error as Error).message}`);
  }
}

export function machineFingerprint(): string | undefined {
  for (const file of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
    try {
      const id = readFileSync(file, "utf8").trim();
      if (id) return createHash("sha256").update(`fleetd machine ${id}`).digest("hex");
    } catch {}
  }
  return undefined;
}

type Flags = Record<string, string | true>;
function parseFlags(argv: string[], known: Set<string>): Flags | string {
  const flags: Flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) return `unexpected argument '${arg}'`;
    const name = arg.slice(2);
    if (!known.has(name)) return `unknown option '${arg}'`;
    if (["enroll-only", "mac"].includes(name)) flags[name] = true;
    else {
      const value = argv[++i];
      if (value === undefined) return `option '${arg} <value>' argument missing`;
      flags[name] = value;
    }
  }
  return flags;
}

export async function nodeCommand(argv: string[]): Promise<number> {
  const [sub, ...rest] = argv;
  const fail = (message: string) => (process.stderr.write(`fleetd: ${message}\n`), 1);
  if (sub === "join") {
    const flags = parseFlags(rest, new Set(["hub", "token", "token-file", "machine", "home", "enroll-only", "claude-config-dir", "mac"]));
    if (typeof flags === "string") return fail(flags);
    let token = typeof flags.token === "string" ? flags.token : undefined;
    if (typeof flags["token-file"] === "string")
      token = (flags["token-file"] === "-" ? await new Response(Bun.stdin.stream()).text() : readFileSync(flags["token-file"], "utf8")).trim();
    if (typeof flags.hub !== "string" || !token || typeof flags.machine !== "string")
      return fail("node join needs --workspace, --token (or --token-file) and --machine");
    return join_({
      hub: flags.hub,
      token,
      machine: flags.machine,
      home: typeof flags.home === "string" ? flags.home : undefined,
      enrollOnly: flags["enroll-only"] === true,
      claudeConfigDir: typeof flags["claude-config-dir"] === "string" ? flags["claude-config-dir"] : undefined,
      mac: flags.mac === true,
    });
  }
  if (sub === "run") {
    const flags = parseFlags(rest, new Set(["home"]));
    if (typeof flags === "string") return fail(flags);
    return run({ home: typeof flags.home === "string" ? flags.home : undefined });
  }
  return fail(`unknown command 'node ${sub ?? ""}'.\nusage:\n${NODE_USAGE}`);
}

/** `mac`: `--mac`, the agents' Mac (agents_mac), its own screen on. */
export type JoinArgs = { hub: string; token: string; machine: string; home?: string; enrollOnly?: boolean; claudeConfigDir?: string; mac?: boolean; runner?: boolean };

/** The config a node joins with, in `home`. The hub's runner keeps a Claude config dir of its own: no machine's
 * `~/.claude` is any of its sessions'. */
export function joinConfig(home: string, args: JoinArgs): NodeConfig {
  return {
    hub: args.hub,
    machineId: args.machine,
    name: args.machine,
    ...(args.claudeConfigDir ? { claudeConfigDir: args.claudeConfigDir } : {}),
    ...(args.mac ? { agentsMac: true } : {}),
    ...(args.runner ? { name: RUNNER_NAME, runner: true, claudeConfigDir: join(home, "claude") } : {}),
    enrolled: false,
  };
}

function stillEnrolled(home: string): boolean {
  try {
    return readConfig(home)?.enrolled === true;
  } catch {
    return false;
  }
}

/** How long a join keeps trying a workspace that never answers: past a restart's few seconds, short of a person giving up. */
export const JOIN_WAIT_MS = 60_000;

/** Creates the node key and config, enrolls with the one-time token, then keeps the link up. */
export async function join_(args: JoinArgs): Promise<number> {
  if (!isMachineId(args.machine)) {
    process.stderr.write(`fleetd: machine id '${args.machine}' must match [a-z0-9-]{1,32}\n`);
    return 1;
  }
  const refused = args.mac ? mayJoin() : undefined;
  if (refused) {
    process.stderr.write(`fleetd: ${refused}\n`);
    return 1;
  }
  const home = args.home ?? defaultNodeHome();
  const config = joinConfig(home, args);
  // A node that joined already keeps its config until the workspace takes the new code: a join run again with a spent
  // code (from the shell's history, say) wrote enrolled: false first, and left a working machine un-enrolled.
  let before: NodeConfig | undefined;
  try {
    before = readConfig(home);
  } catch {}
  const joined = before?.enrolled === true ? before : undefined;
  if (joined === undefined) {
    try {
      writeConfig(home, config);
    } catch (error) {
      process.stderr.write(`fleetd: cannot write the node config in ${home}: ${ioMessage(error)}\n`);
      return 1;
    }
  }
  const code = args.enrollOnly ? await enrollNode(home, config, args.token) : await runNodeProcess(home, config, args.token, false);
  if (code !== 0 && joined !== undefined && stillEnrolled(home)) {
    process.stderr.write(`fleetd: nothing changed here: ${joined.machineId} is still joined to ${joined.hub}, and fleetd node run (or its service) keeps it linked\n`);
  }
  return code;
}

/** Only a successful join may change the Mac's timer. A spent code leaves the old role intact. */
function saveEnrollment(home: string, config: NodeConfig, machineId: string): void {
  const name = config.name === config.machineId ? machineId : config.name;
  const joined = { ...config, machineId, name, enrolled: true };
  writeConfig(home, joined);
  if (process.platform === "darwin") syncIdleSaver(home, joined);
}

/** Enrolls `home` with `enrollToken` and exits once accepted, without starting sessions, browser setup, systemd scope
 * probes, power watchers, or the lead socket that `node run` owns. */
async function enrollNode(home: string, config: NodeConfig, enrollToken: string): Promise<number> {
  const identity = loadOrCreateIdentity(home);
  const boxKey = loadOrCreateBoxKey(home);
  const shutdown = new AbortController();
  let onSignalled: () => void = () => {};
  const signalled = new Promise<"signalled">((resolve) => {
    onSignalled = () => resolve("signalled");
  });
  const stop = () => {
    shutdown.abort();
    onSignalled();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  let accepted = false;
  let onAccepted: () => void = () => {};
  const acceptedP = new Promise<"accepted">((resolve) => {
    onAccepted = () => resolve("accepted");
  });
  const caps = isAgentsMac(config) ? [CAP_AGENTS_MAC] : [];
  try {
    const linked = runNode({
      settings: { hub: config.hub, machineId: config.machineId, name: config.name, nodeVersion: VERSION },
      identity,
      boxPubKey: boxKey.publicKey(),
      machineFingerprint: machineFingerprint(),
      enrollToken,
      joinWithinMs: JOIN_WAIT_MS,
      onEnrolled: (machineId, uses) => {
        // What the workspace said this machine sets up, for the fleetd init --join that ran this (cli/setup/wizard.ts).
        // A hub too old to say leaves none, so an earlier join's answer isn't read as this one's.
        try {
          if (uses !== undefined) writeFileSync(join(home, JOIN_USES_FILE), `${JSON.stringify(uses)}\n`);
          else rmSync(join(home, JOIN_USES_FILE), { force: true });
        } catch (error) {
          console.warn(`cannot keep what the workspace uses: ${String(error)}`);
        }
        const renamed = machineId !== config.machineId && isMachineId(machineId);
        try {
          saveEnrollment(home, config, renamed ? machineId : config.machineId);
        } catch (error) {
          console.warn(`cannot mark the node enrolled in its config: ${String(error)}`);
        }
        const as = renamed ? ` as ${machineId}` : "";
        console.log(`${new Date().toISOString()} INFO enrolled with the workspace${as}; later starts use \`fleetd node run\``);
        accepted = true;
        shutdown.abort();
        onAccepted();
      },
      capabilities: () => caps,
      heartbeat: async () => ({}),
      attach: () => () => {},
      handle: () => {},
      signal: shutdown.signal,
    });
    // Welcomed is enrolled: return at once instead of waiting on the link's close handshake (rejoin.ts).
    // On SIGINT/SIGTERM before enrollment, exit promptly with non-zero so callers never treat it as enrolled.
    const outcome = await Promise.race([linked, acceptedP, signalled]);
    if (accepted || outcome === "accepted") {
      void linked.catch(() => {});
      return 0;
    }
    if (outcome === "signalled") {
      void linked.catch(() => {});
      return 1;
    }
    const refused = outcome;
    if (refused) {
      process.stderr.write(`fleetd: ${refused.removed ? removedLine(config) : refused.message}\n`);
      if ((refused.removed || (isAgentsMac(config) && refused.unknown)) && markRemoved(home)) return 0;
      if (refused.deleted && markRemoved(home, true)) {
        process.stderr.write(`fleetd: ${deletedLine(config.hub)}\n`);
        return 0;
      }
      return 1;
    }
    return 1;
  } catch (error) {
    process.stderr.write(`fleetd: the link to the workspace failed: ${String((error as Error)?.message ?? error)}\n`);
    return 1;
  } finally {
    shutdown.abort();
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

/** The hub removed this machine: node.json says so and isn't enrolled any more, so nothing dials the hub as that
 * machine again until it joins with a new code. False when it can't be written (the node exits as refused). */
export function markRemoved(home: string, deleted = false): boolean {
  try {
    const config = readConfig(home);
    if (config === undefined) return false;
    writeConfig(home, { ...config, enrolled: false, removed: true, ...(deleted ? { deleted: true } : {}) });
    if (process.platform === "darwin" && isAgentsMac(config)) {
      try {
        restoreIdleSaver(home);
      } catch {
        console.warn("fleetd couldn’t restore the screen saver timer. Run fleetd node leave to retry.");
      }
    }
    return true;
  } catch (error) {
    console.warn(`cannot mark the node removed in its config: ${String(error)}`);
    return false;
  }
}

/** What a node whose workspace was deleted says, at the refusal and at each start after it. */
export const deletedLine = (hub: string) =>
  `${hub} was deleted, so fleetd stopped on this machine. Remove fleetd here with fleetd uninstall, or join another workspace with a new code (fleetd init --join).`;

/** How long after its workspace first says it removed this machine the node asks again, before it stops its agents: one
 * wrong answer never does. */
export const REMOVED_AGAIN_MS = 60_000;

/** The workspace removed this machine for sure: its agents, which carry on elsewhere, stop here. */
async function stopAgents(home: string, sessions: SessionService): Promise<void> {
  try {
    const stopped = await sessions.leave();
    process.stderr.write(`fleetd: stopped ${stopped} agent${stopped === 1 ? "" : "s"} here. Nothing was deleted: their folders, with any unpushed work, are in ${join(home, "worktrees")}\n`);
  } catch (error) {
    console.warn(`cannot stop this machine's agents: ${String(error)}`);
  }
}

/** What a node its workspace removed says, at the refusal and at each start after it. */
export const removedLine = (config: { machineId: string; hub: string }) =>
  `${config.machineId} was removed from ${config.hub}, so this node stays stopped. To work for it again, join with a new code (fleetd init --join, or Set up this Mac in the app); to take fleetd off this machine, run fleetd uninstall`;

/** Keeps the link up for a node that has joined. */
export async function run(args: { home?: string }): Promise<number> {
  const home = args.home ?? defaultNodeHome();
  // Run by hand, it says what's wrong at once; as a service it waits.
  const config = await enrolled(home, !process.stderr.isTTY);
  if (typeof config === "number") return config;
  // The hub's runner runs under the hub's unit, which is the hub's to keep.
  if (!config.runner) refreshOwnUnit();
  return runNodeProcess(home, config, undefined, false);
}

/** The node's enrolled config, or the exit code without one. A service that finds none (a boot that reads the home
 * before it is all there, a join still writing it) tries again after enrolledRetry's wait rather than exiting: systemd
 * gives up on a unit that exits five times in five minutes, and the node then stayed down until someone started it.
 * SIGINT or SIGTERM ends the wait. */
export async function enrolled(home: string, retry: boolean, signal?: AbortSignal): Promise<NodeConfig | number> {
  const stop = new AbortController();
  const end = () => stop.abort();
  signal?.addEventListener("abort", end);
  process.once("SIGINT", end);
  process.once("SIGTERM", end);
  try {
    let said = false;
    for (let attempt = 0; ; attempt++) {
      let error: string;
      let removed = false;
      try {
        const config = readConfig(home);
        if (config?.enrolled) return config;
        // Removed, or its workspace deleted: said once, never tried again (a new join brings it back).
        removed = config?.removed === true || config?.deleted === true;
        error = config?.deleted
          ? deletedLine(config.hub)
          : config?.removed
            ? removedLine(config)
          : `this node has not joined a workspace (no enrolled config in ${home}): run fleetd node join first`;
      } catch {
        error = `node config in ${home} is unreadable`;
      }
      if (!retry) {
        process.stderr.write(`fleetd: ${error}\n`);
        return 1;
      }
      const wait = enrolledRetry(attempt);
      // Removed, it waits for a new join without trying the workspace again: said once, not every few minutes.
      if (removed && !said) process.stderr.write(`fleetd: ${error}.\n`);
      else if (!removed) process.stderr.write(`fleetd: ${error}; trying again in ${wait / 1000} s\n`);
      said = removed;
      const slept = await new Promise<boolean>((resolve) => {
        if (stop.signal.aborted) return resolve(false);
        const t = setTimeout(() => resolve(true), wait);
        stop.signal.addEventListener("abort", () => (clearTimeout(t), resolve(false)), { once: true });
      });
      if (!slept) return 0;
    }
  } finally {
    signal?.removeEventListener("abort", end);
    process.off("SIGINT", end);
    process.off("SIGTERM", end);
  }
}

/** The wait in ms before attempt `attempt + 1` of reading the config: 5 s, doubling up to 5 minutes. */
export const enrolledRetry = (attempt: number) => Math.min(5_000 * 2 ** Math.min(attempt, 6), 300_000);

/** A running node, for tests and the CLI: its parts, and `stop()`, which lets go of its sessions' hosts. */
export type RunningNode = { node: Node; sessions: SessionService; stop: () => Promise<void>; done: Promise<number> };

/** Starts the node: its sessions, its lead socket and its link. */
export async function startNode(
  home: string,
  config: NodeConfig,
  enrollToken?: string,
  exitWhenEnrolled = false,
  /** Tests: the hosted boxes' maker, with stand-in providers. */
  o: { boxes?: (home: string, machineId: string, key: NodeBoxKey) => Boxes; removedAgainMs?: number } = {},
): Promise<RunningNode> {
  // The hold the node before this one kept for its update ends with it: what it held goes on now.
  clearHold(home);
  startupCleanups(home);
  const identity = loadOrCreateIdentity(home);
  const boxKey = loadOrCreateBoxKey(home);
  console.log(`${new Date().toISOString()} INFO fleetd node starting {"machineId":"${config.machineId}","hub":"${config.hub}"}`);
  // Probed now rather than by the first spawn.
  void currentScope();
  // Before any session starts: they're hosted by, and start their fleetd tools from, the node's pinned copy.
  const fleetd = pinSelf(home);
  // The hub's runner reads no claude.env of the machine it runs on: its agents run on the team's Claude account.
  const sessionConfig = configFor(home, config.runner ? home : fleetdDir(), fleetd, boxKey);
  const bench = benchConfig();
  if (bench) sessionConfig.bench = bench;
  if (bench?.offlineSocket && (config.runner || process.platform !== "linux" || enrollToken)) {
    throw new Error("Offline Bench needs a fresh, pre-enrolled Linux node");
  }
  // Its sessions' claude is the one their boxes' template installs.
  if (config.runner) sessionConfig.claudeBin = BOX_CLAUDE.path;
  // Hosted boxes too: the sessions re-adopt theirs as they start (node/place/hosted.ts).
  if (!bench?.offlineSocket && process.platform === "linux" && !isAgentsMac(config)) {
    setBoxes(o.boxes?.(home, config.machineId, boxKey) ?? new Boxes(home, config.machineId, boxKey));
  }
  // The team's tailnet, through the hub's Tailscale route, for those boxes and for a tailnet MCP server when this
  // machine isn't on the tailnet itself (actions/mcp_tailnet.ts): off until the hub says it is on.
  if (!bench?.offlineSocket) {
    setNodeTailnet(new NodeTailnet(config.hub, config.machineId, identity));
    if (process.platform === "darwin" && isAgentsMac(config) && existsSync(TAILSCALE_APP)) setLocalTailscale(macTailscale(config.hub));
    await startMcpTailnet();
  }
  // Before the sessions' sweeps of what a node before this one left: a dev server a share link keeps stays (share/keep.ts).
  keepIn(join(home, "hosts"));
  const sessions = await SessionService.start(sessionConfig);
  // A hosted box whose work didn't come back: the server it links to (fleetd's cloud) tells the task's lead.
  boxWork.said = (e) => sessions.boxWork(e);
  // Its bots' computer images (place/image.ts): on the hub's runner, in the hosted provider's snapshots.
  useImages(
    new Images({
      home,
      backend: () => (config.runner ? hostedBackend(home, runnerProvider()) : undefined),
      root: (project) => sessions.projectRootOf(project),
      vars: (project) => sessions.imageVars(project),
      changed: (project, image) => sessions.imageChanged(project, image),
    }),
  );
  // Claude Code changes only when fleetd brings it to a version: its own background update goes off, for a person's
  // claude on this machine too.
  const settings = join(configDir(runnerEnv(sessions.config)), "settings.json");
  try {
    if (turnAutoupdaterOff(settings)) {
      noteUpdatesOff(settings);
      console.log(`${new Date().toISOString()} INFO turned Claude Code's own update off {"settings":"${settings}"}`);
    }
  } catch (error) {
    console.warn(`${new Date().toISOString()} WARN couldn't turn Claude Code's own update off: ${(error as Error).message}`);
  }
  const relay = new LeadRelay();
  sessions.monitorRelay = relay;
  relay.hold = () => sessions.hold();
  const node = new Node(home, config, relay);
  sessions.onItemEnded = (session, item) => node.area("items").ended(session, item);
  sessions.launch = node.area("launch");
  node.area("sessions", () => ({
    maskFor: (thread: string) => sessions.maskFor(thread),
    sessionCwd: (thread: string) => sessions.sessionCwd(thread),
    desktopStart: (thread: string) => sessions.desktopStart(thread),
    secretsFor: (thread: string) => sessions.secretsFor(thread),
    hasProject: (projectId: string) => sessions.store.project(projectId) !== undefined,
    offlineBench: sessions.offlineBench,
  }));
  if (process.platform === "darwin" && isAgentsMac(config)) syncIdleSaver(home, config);
  registerAreas(node);
  // The hub's own runner: every session in a box of the first connected provider the hub didn't place it elsewhere in.
  if (config.runner) {
    useRunner(() => sandboxesOf(node)?.forRunner());
    useGithubTokens(home);
  }
  // What the sessions tell the screens and ask of them (Rust's browser SessionHooks).
  sessions.screens = screenHooks(node, (thread) => screens(node).live(thread) || sessionRoute(node).remotes.has(thread));
  // Playwright's Chrome and agent-browser, installed in the background where they are missing (Rust Broker::start).
  // The hub's runner wants agent-browser for its agents and ffmpeg for their recordings too; it launches no Chrome.
  // No switch turns browsers off (an older node.json's `browser.enabled` is ignored).
  if (!sessions.offlineBench && !isAgentsMac(config)) broker(node).prepare();
  // A hosted agent's browser runs in its box (place/box_screens.ts), on the box's network and files.
  broker(node).boxed = (thread) => {
    const b = boxOf(thread);
    if (b) return { box: b.box };
    return inBox(thread) ? "starting" : undefined;
  };
  // The agents' Mac is a tool, never a runner: no lead call leaves it, and its hello lists only a tool's calls.
  const mac = isAgentsMac(config) ? agentsMac(node) : undefined;
  relay.toolOnly = isAgentsMac(config);
  const link = node.area("link");
  const local = node.area("local");
  let hasPersonalComputers = false;
  const leadHooks: LeadSocketHooks = {
    relay,
    identify: (pid: number) => sessions.peerSession(pid),
    maskFor: (session: string) => sessions.maskFor(session),
    only: (session: string) => sessions.only(session),
    gitTools: (session: string) => sessions.gitTools(session),
    personalComputer: () => hasPersonalComputers,
    ...(local.any ? { browser: (session: string, frame: Record<string, unknown>) => local.answer(session, frame) } : {}),
    ...(local.has("mac")
      ? {
          // The agents' Mac builds from the agent's files on this machine: a hosted agent's are in its box.
          mac: async (session: string, frame: Record<string, unknown>): Promise<Record<string, unknown>> =>
            hasBox(session)
              ? { error: { code: "invalid", message: HOSTED_NO_MAC, fix: "do without the agents' Mac and say so in your result" } }
              : local.answer(session, frame),
        }
      : {}),
  };
  const stopSocket = sessions.offlineBench ? () => {} : await serveLeadSocket(leadSocketPath(home), leadHooks);
  if (sessions.offlineBench) sessions.config.benchHooks = leadHooks;
  // A hosted box's node.sock calls are answered as this machine's own are, as the box's session.
  boxes()?.wire({ lead: leadHooks });
  // Where each live session runs: the hub's slot board counts hosted boxes, held or idle, by it.
  node.area("hb").contribute((hb) => {
    const places = sessions.places();
    if (hb.load && Object.keys(places).length > 0) hb.load.places = places;
  });
  const shutdown = new AbortController();
  const wakes = new Wakes();
  runPower({ running: () => sessions.running(), wakes, onWake: () => sessions.woke(), signal: shutdown.signal });
  const roots = config.cmdRoots ?? [homeDir()];
  const secretsCtx: SecretsContext = { machineId: config.machineId, roots, home, boxKey, orderDelivered: sessions.orderDelivered.bind(sessions) };
  const gated = new GatedRuns(home, config.machineId, fleetd);
  const pruneGated = setInterval(() => gated.prune(), 3600_000);
  shutdown.signal.addEventListener("abort", () => clearInterval(pruneGated), { once: true });
  let resolveDone!: (code: number) => void;
  const done = new Promise<number>((r) => (resolveDone = r));
  let enrolled: ((machineId: string) => void) | undefined;
  if (enrollToken)
    enrolled = (machineId) => {
      // A code minted for no machine enrolls the node under the id the hub settled on: its config takes it, and the
      // node ends so that it starts again as that machine (its service does that by itself).
      const renamed = machineId !== config.machineId && isMachineId(machineId);
      try {
        saveEnrollment(home, config, renamed ? machineId : config.machineId);
      } catch (error) {
        console.warn(`cannot mark the node enrolled in its config: ${String(error)}`);
      }
      const as = renamed ? ` as ${machineId}` : "";
      console.log(`${new Date().toISOString()} INFO enrolled with the workspace${as}; later starts use \`fleetd node run\``);
      if (exitWhenEnrolled || renamed) resolveDone(0);
    };

  /** A frame's work that failed past its own handling: logged, and the node carries on. */
  const logFailed = (what: string) => (error: unknown) => console.warn(`${new Date().toISOString()} WARN ${what} failed: ${String((error as Error)?.message ?? error)}`);

  const handle = (frame: HubFrame, ctx: LinkContext): void => {
    if (sessions.offlineBench && !["session_call", "lead_result", "spans_ack"].includes(frame.t)) return;
    const refused = relay.toolOnly ? refusedOnMac(frame) : undefined;
    if (refused) return ctx.send(refused);
    // An idle session's row is in the file only: brought in before what asks for it, in the order asked.
    const about = (frame as { threadId?: unknown }).threadId;
    if (sessions.store.away(about)) return void sessions.store.load(about).then(() => handle(frame, ctx)).catch(logFailed(frame.t));
    const own = link.handler(frame.t);
    if (own) return own(frame, ctx);
    switch (frame.t) {
      case "lead_result":
        return relay.resolve(frame as unknown as LeadResultFrame);
      case "machine_run":
        if (config.runner) return ctx.send({ t: "machine_result", ...machineFailure(String(frame.id), runnerNoCommands()) });
        void machineCommand(frame as unknown as MachineRun, fleetd, ctx.signal).then((result) => ctx.send({ t: "machine_result", ...result }), logFailed("machine_run"));
        return;
      case "cmd_check":
        // The hub's runner runs nothing on the machine it is on: commands go to a computer of the team's.
        if (config.runner) return ctx.send({ t: "cmd_result", ...notRunResult(String(frame.id ?? ""), `${REFUSED}${runnerNoCommands()}`) });
        try {
          const check = frame as unknown as CmdCheck;
          void runCmdCheck(check, roots, home, ctx.signal, hostToken(check.token, boxKey)).then((r) => ctx.send({ t: "cmd_result", ...r }), logFailed("cmd_check"));
        } catch (error) {
          ctx.send({ t: "cmd_result", ...notRunResult(String(frame.id ?? ""), `${REFUSED}${(error as Error).message}`) });
        }
        return;
      case "secret_deliver": {
        const deliver = frame as unknown as SecretDeliver;
        // A lead's secure input: opened here and typed into its browser session's field by the broker.
        if (deliver.sink.startsWith("fill:")) {
          // A delivery that fails is answered as one, never left as an unhandled rejection.
          void broker(node)
            .deliver(deliver, boxKey, config.machineId)
            .catch((error: unknown) => ({ id: deliver.id, error: [...`not filled: ${(error as Error).message}`].slice(0, 500).join("") }))
            .then((r) => link.send({ t: "secret_result", ...r }));
          return;
        }
        void deliverSecret(deliver, secretsCtx).then((r) => ctx.send({ t: "secret_result", ...r }), logFailed(frame.t));
        return;
      }
      case "gated_task_target":
      case "gated_task_run": {
        const task = frame as TaskFrame;
        const node = { machineId: config.machineId, roots, hubId: ctx.hubId, fingerprint: machineFingerprint() };
        const result = taskCommand(task, node, config.runner || hasBox(task.threadId) ? undefined : {
          session: (id) => sessions.gatedSession(id), project: (id) => sessions.store.project(id),
        },
          (command) => gated.run(command, ctx.hubId, secretsCtx));
        void result.then((r) => ctx.send({ t: "gated_result", ...r }), logFailed(frame.t));
        return;
      }
      case "gated_run":
        if (config.runner) return ctx.send({ t: "gated_result", id: String(frame.id ?? ""), exitCode: null, outputTail: "", timedOut: false, error: runnerNoCommands() });
        // Not the link's: an approved command runs to its end when the link drops, and the hub asks for its result.
        void gated.run(frame as unknown as GatedRun, ctx.hubId, secretsCtx).then((r) => ctx.send({ t: "gated_result", ...r }), logFailed("gated_run"));
        return;
      case "gated_resume":
        void gated.resume(frame as unknown as GatedResume, ctx.hubId).then((r) => ctx.send({ t: "gated_result", ...r }), logFailed("gated_resume"));
        return;
      case "node_action":
        if (frame.action === "secret_sink_check") {
          const why = config.runner || mac ? "Use an order sink for this machine." : checkSecretSink(String(frame.sink ?? ""), secretsCtx);
          return ctx.send({ t: "node_action_result", id: String(frame.id ?? ""), ok: why === undefined, message: why ?? "" });
        }
        if (frame.action === "personal_computers") {
          hasPersonalComputers = frame.enabled === true;
          return ctx.send({
            t: "node_action_result",
            id: String(frame.id ?? ""),
            ok: true,
            message: hasPersonalComputers ? "personal computer tool enabled" : "personal computer tool disabled",
          });
        }
        if (frame.action === "update" || frame.action === "fetch") return void nodeUpdate(frame as unknown as NodeAction, ctx).catch(logFailed("node_action"));
        if (frame.action === "rejoin" && !config.runner) return void nodeRejoin(frame as unknown as NodeAction, ctx).catch(logFailed("node_action"));
        // The hub's runner: the hub's GitHub tokens for its own clones and fetches.
        if (frame.action === "github_tokens" && config.runner) {
          const kept = keepTokens(home, (frame as unknown as NodeAction).tokens ?? {}, boxKey);
          return void ctx.send({ t: "node_action_result", id: String(frame.id ?? ""), ok: true, message: `${kept} GitHub tokens kept` });
        }
        // The team's Tailscale gateway, on or off, for this node's hosted boxes.
        if (frame.action === "tailnet" && nodeTailnet()) {
          nodeTailnet()!.set((frame as unknown as NodeAction).tailnet);
          // The hub's runner says again whether its Claude endpoint is reached.
          if (config.runner) void sessions.reprobe().catch(() => {});
          return void ctx.send({ t: "node_action_result", id: String(frame.id ?? ""), ok: true, message: `the tailnet is ${nodeTailnet()!.on ? "on" : "off"} here` });
        }
        // The agents' Mac, or a Mac that runs agents: the folders of tasks that ended go.
        if (frame.action === "mac_ended" && (isAgentsMac(config) || isOwnMac(node))) {
          return void macEnded(node, frame as unknown as NodeAction).then((r) => ctx.send({ t: "node_action_result", ...r }), logFailed("node_action"));
        }
        // A Mac that lends iOS simulators: how many it runs at once, at once.
        if (frame.action === "mac_sims" && (isAgentsMac(config) || isOwnMac(node))) {
          const sims = (frame as unknown as NodeAction).sims;
          macHost(node).setSims(typeof sims === "number" && Number.isInteger(sims) && sims > 0 ? sims : null);
          // And whether agents may borrow its iPhone (an older hub says nothing: off).
          macHost(node).phone?.setOn((frame as unknown as NodeAction).phone === true);
          return void ctx.send({ t: "node_action_result", id: String(frame.id ?? ""), ok: true, message: `${sims ?? "the default number of"} simulators at once` });
        }
        // A Mac's real iPhone: a person's act from the Phone tab.
        if (frame.action === "mac_phone" && (isAgentsMac(config) || isOwnMac(node))) {
          return void ctx.send({ t: "node_action_result", ...phoneAct(node, frame as unknown as NodeAction) });
        }
        // A node where agents never run in sandboxes (macOS, the agents' Mac) answers below that it doesn't know them.
        if (frame.action === "sandbox_check" || frame.action === "sandbox_limits") {
          const sandboxes = sandboxesOf(node);
          if (sandboxes && frame.action === "sandbox_limits") return void ctx.send({ t: "node_action_result", ...sandboxes.setLimits(frame as unknown as NodeAction) });
          if (sandboxes) return void sandboxes.check(frame as unknown as NodeAction).then((r) => ctx.send({ t: "node_action_result", ...r }), logFailed("node_action"));
        }
        void runNodeAction(frame as unknown as NodeAction, {
          sessionEnv: sessions.config.baseEnv,
          hold: () => sessions.hold(),
          unhostedMidStep: () => sessions.unhostedMidStep(),
          scoped: async () => (await currentScope()) !== undefined,
          claude: {
            installer: new RealClaude(sessions.config.claudeBin, runnerEnv(sessions.config)),
            binary: sessions.config.claudeBin,
            env: () => runnerEnv(sessions.config),
            logins: LOGINS,
            reprobe: () => sessions.reprobe(),
          },
          antigravity: { binary: () => antigravity.ensure(), found: () => antigravity.found(), env: () => runnerEnv(sessions.config), logins: AGY_LOGINS },
        }).then((r) => ctx.send({ t: "node_action_result", ...r }), logFailed("node_action"));
        return;
      case "session_call":
        // Not the link's: a call that started finishes even if the link drops, and only its reply is lost.
        void sessions.handle(frame as never).then((reply) => link.send({ t: "session_reply", ...reply }), logFailed("session_call"));
        return;
      case "spans_ack":
        return sessions.spansAcked(Number(frame.upto), frame.rewind === true);
      default:
        // Screens' frames (browser_*, session_host, relay_dial, session_step, session_end, mac_call) go to the areas
        // that take them; without one they are dropped, as a node without the capability never gets them.
        return;
    }
  };

  /** `rejoin` (rejoin.ts): enrolled at the new hub, node.json names it and the node ends, its service starting it there. */
  const nodeRejoin = async (frame: NodeAction, ctx: LinkContext) => {
    const answer = (ok: boolean, message: string) => ctx.send({ t: "node_action_result", id: frame.id, ok, message: message.slice(0, 500) });
    const ask = readRejoin(frame.rejoin, config.hub);
    if (typeof ask === "string") return answer(false, ask);
    const enrolled = await enrolAt(ask, { config, identity, boxPubKey: boxKey.publicKey(), machineFingerprint: machineFingerprint(), nodeVersion: VERSION });
    if (!enrolled.ok) return answer(false, enrolled.message);
    try {
      writeConfig(home, movedConfig(config, ask.hub));
    } catch (error) {
      return answer(false, `enrolled at the new workspace, but node.json couldn't be written: ${String((error as Error).message)}`);
    }
    console.log(`${new Date().toISOString()} INFO enrolled with ${ask.hub}; starting again there`);
    answer(true, `enrolled with ${ask.hub}`);
    await Promise.race([ctx.flush(), Bun.sleep(ANSWER_WAIT_MS)]);
    resolveDone(0);
  };

  /** `update` and `fetch`: answered before the restart, which waits for the answer to be on the link. */
  const nodeUpdate = async (frame: NodeAction, ctx: LinkContext) => {
    const failed = (f: Error & { stage?: string }) =>
      ({ t: "node_action_result", id: frame.id, ok: false, message: f.message.slice(0, 500), stage: f.stage ?? "install" }) as const;
    if (!frame.update) return ctx.send(failed(Object.assign(new Error(`the workspace named no build to ${frame.action === "fetch" ? "fetch" : "update to"}`), { stage: "download" })));
    if (frame.action === "fetch") {
      ctx.send({ t: "node_action_result", id: frame.id, ok: true, message: "fetching" });
      return void runFetch(frame.update, home).catch(logFailed("fetch"));
    }
    let answer: Awaited<ReturnType<typeof runUpdate>>;
    try {
      answer = await runUpdate(frame.update, home);
    } catch (error) {
      // No restart follows: what the hold stopped goes on now.
      clearHold(home);
      return ctx.send(failed(error as Error));
    }
    ctx.send({ t: "node_action_result", id: frame.id, ok: true, message: answer.message });
    if (!answer.watch) return;
    // The answer is on the link: the watcher restarts this node now.
    await Promise.race([ctx.flush(), Bun.sleep(ANSWER_WAIT_MS)]);
    markAnswered(answer.watch.answered);
    // Still running once the watcher decided: the restart was refused, and the hub hears so now.
    const refused = await notRestarted(answer.watch.verdict, (HEALTH_WAIT_SECS + 10) * 1000);
    if (refused) ctx.send(failed(refused));
  };

  const hb = node.area("hb");
  const own = config.runner ? [...CAPABILITIES.filter((c) => !NOT_ON_RUNNER.includes(c)), CAP_RUNNER] : CAPABILITIES;
  // What the last hello listed: an area's capabilities that changed since go to the hub in a new hello.
  let hello: string[] = [];
  node.area("caps").onChanged(() => {
    const now = helloCapabilities(own, node.area("caps").list(), mac);
    const current = link.current;
    if (current && JSON.stringify(now) !== JSON.stringify(hello)) current.relink("this machine's capabilities changed");
  });
  const fatal = runNode({
    settings: { hub: config.hub, machineId: config.machineId, name: config.name, nodeVersion: VERSION },
    identity,
    boxPubKey: boxKey.publicKey(),
    machineFingerprint: machineFingerprint(),
    ...(enrollToken ? { enrollToken, joinWithinMs: JOIN_WAIT_MS } : {}),
    ...(enrolled ? { onEnrolled: enrolled } : {}),
    removedAgainMs: o.removedAgainMs ?? REMOVED_AGAIN_MS,
    onPersonalComputers: (enabled) => {
      hasPersonalComputers = enabled;
    },
    capabilities: () => (hello = helloCapabilities(own, node.area("caps").list(), mac)),
    heartbeat: async () => {
      const parts = { load: readLoad(sessions.loginLimits() as never, home), steps: [] as unknown[], busy: { threads: sessions.running(), screens: 0, uploads: await uploads(home), hosted: 0 } };
      await hb.fill(parts);
      const storage = sessions.storageOwners();
      if (noRoom(parts.load?.disk)) void sessions.freeWaiting((cwd) => diskLow(cwd, home)).catch(console.warn);
      return { ...(storage.length ? { storage } : {}), ...(parts.load ? { load: parts.load } : {}), ...(parts.steps.length ? { steps: parts.steps } : {}), busy: parts.busy };
    },
    attach: (ctx) => {
      link.linked(ctx);
      mac?.link("linked");
      // For the watcher of an update's restart: this build came up and its hub took it.
      void markUp(home, VERSION);
      for (const slept of wakes.take()) ctx.send({ t: "slept", ...slept });
      const detachLead = relay.attach(ctx.send, ctx.hubCaps);
      const detachSessions = sessions.attach(ctx.send);
      return () => {
        link.linked(undefined);
        mac?.link("down");
        detachLead();
        detachSessions();
      };
    },
    handle,
    woke: (signal) => wakes.next(signal),
    signal: shutdown.signal,
  });
  void fatal.then(
    async (refused) => {
      if (refused) {
        if (refused.removed) await stopAgents(home, sessions);
        // The wire's reason for a removal says "hub" for older nodes' sake (shared/node_link.ts): people read this one.
        process.stderr.write(`fleetd: ${refused.removed ? removedLine(config) : refused.message}\n`);
        // Setup on the Mac shows the hub's words, not a wait for checks that never come.
        mac?.link("refused", refused.reason);
        // Removed: the node stops as that machine. Its service starts it again, to wait for a new join (`enrolled`).
        // The agents' Mac its hub holds no key for is the same: only a new code joins it again, and until then it
        // waits rather than dial and be refused every few seconds.
        if ((refused.removed || (mac !== undefined && refused.unknown)) && markRemoved(home)) return resolveDone(0);
        // Its workspace was deleted: nothing is there to dial again, so the node stops for good, and says what to do.
        if (refused.deleted && markRemoved(home, true)) {
          process.stderr.write(`fleetd: ${deletedLine(config.hub)}\n`);
          return resolveDone(0);
        }
        resolveDone(1);
      } else resolveDone(0);
    },
    (error) => {
      process.stderr.write(`fleetd: the link to the workspace failed: ${String((error as Error)?.message ?? error)}\n`);
      resolveDone(1);
    },
  );
  const stop = async () => {
    shutdown.abort();
    stopSocket();
    await stopAreas(node);
    await sessions.shutdown();
  };
  return { node, sessions, stop, done };
}

/** From here on one task's failure never takes the node down, as a tokio task's panic doesn't end the Rust node: it is
 * logged and the node carries on. With every session's host under the node's unit, a node that exited would take each
 * agent on the machine with it. */
export function guard(): void {
  process.on("unhandledRejection", (reason) => console.error("fleetd node: a task failed:", reason));
  process.on("uncaughtException", (error) => console.error("fleetd node: a task failed:", error));
}

async function runNodeProcess(home: string, config: NodeConfig, enrollToken: string | undefined, exitWhenEnrolled: boolean): Promise<number> {
  // The last process the kernel kills when memory runs out.
  protect("node");
  guard();
  // Listening before the node starts anything: a SIGTERM while it starts up stops it once it is up, rather than
  // killing it outright.
  const signalled = new Promise<number>((resolve) => {
    for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => resolve(0));
  });
  void unmarkedReads(home);
  let running: RunningNode;
  try {
    running = await startNode(home, config, enrollToken, exitWhenEnrolled);
  } catch (error) {
    process.stderr.write(`fleetd: ${(error as Error).message}\n`);
    return 1;
  }
  const code = await Promise.race([running.done, signalled]);
  await running.stop();
  return code;
}
