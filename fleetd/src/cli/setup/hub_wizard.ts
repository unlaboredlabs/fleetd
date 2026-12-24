// `fleetd init` on the hub machine (crates/fleetd/src/cli/setup/wizard.rs `steps` past "This machine"): where the hub
// listens, the logins it needs (claude through T2248's describe(), gh, the commit author), the hub itself, the
// machines that run agents, a first project, the app's pairing, then the hub's setup steps and the doctor.
import { cloneUrl } from "../../shared/git_host.ts";
import { mkdirSync, openSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { describe, setupLine } from "../../node/runner/claude/describe.ts";
import { ClaudeAccountStore } from "../../hub/claude_accounts/index.ts";
import type { HubDb } from "../../hub/store/db.ts";
import { HubStore } from "../../hub/store/hub_store.ts";
import { type GitIdentity, homeDir, type MachineRecord, parseGitIdentity, readSetup } from "../common.ts";
import { mint } from "../pair.ts";
import { resolveUserPath } from "../project.ts";
import { keyWorks, listKeys, openHub } from "../store.ts";
import { hubKey } from "../hub_key.ts";
import { runChat } from "../chat.ts";
import type { Checklist } from "./checklist.ts";
import {
  findRepos,
  installCommand,
  lanIpv4,
  noreplyIdentity,
  parseGithubRepo,
  parseSshHosts,
  parseTailscaleStatus,
  REPO_ROOTS,
  shortRemote,
  type Tailnet,
} from "./detect.ts";
import { realGh } from "./gh_join.ts";
import { addProject, connect, hubHasTool, run as runDoctor, show as showChecks, stillChecking, tally } from "./doctor.ts";
import { type Added, add as addMachine, candidates, Stop } from "./machine.ts";
import { CLAUDE_INSTALL, CLAUDE_TESTED, claudeVerdict, gitIdentityEnv, machineLayout, machineLayoutAt, verdictFix, verdictProblem } from "./machine_plan.ts";
import { readAnswers } from "./answers.ts";
import { installNode, NODE_FLOOR, nodeMajorOf, ownNode } from "./node_install.ts";
import { relocated } from "../../shared/home.ts";
import { notingClaude } from "../../shared/installed.ts";
import { handStartedNodes, installHub, serviceHere } from "./index.ts";
import { capture, localDirs, probeListen, release } from "./shared.ts";
import { runLocal } from "./ssh.ts";
import { isFailure } from "./steps.ts";
import { q } from "./units.ts";
import { hasDisplay } from "./claude_login.ts";
import { failedWithLog, type InitOptions, joinIdentity, nodeLine, notes, splitFix, type Ui, walk, workerClaude } from "./wizard.ts";

const PORT = 4790;

/** `bin` on PATH, without running anything. */
function which(bin: string): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(":")) {
    if (!dir) continue;
    const file = join(dir, bin);
    try {
      const st = statSync(file);
      if (st.isFile() && (st.mode & 0o111) !== 0) return file;
    } catch {}
  }
  return undefined;
}

const isDir = (p: string) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** Runs a command with only the environment the hub service has. */
function hubEnvRun(program: string, args: string[]): { code: number; stdout: string; stderr: string } | undefined {
  const env: Record<string, string> = {};
  for (const k of ["HOME", "PATH", "USER", "LANG"]) if (process.env[k]) env[k] = process.env[k]!;
  try {
    const out = Bun.spawnSync([program, ...args], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    return { code: out.exitCode ?? 1, stdout: out.stdout.toString(), stderr: out.stderr.toString() };
  } catch {
    return undefined;
  }
}

function install(tool: string): string {
  let osRelease: string | undefined;
  try {
    osRelease = readFileSync("/etc/os-release", "utf8");
  } catch {}
  return installCommand(tool, process.platform === "darwin" ? "macos" : process.platform, osRelease);
}

async function tailnet(): Promise<Tailnet | undefined> {
  if (which("tailscale") === undefined) return undefined;
  const out = await runLocal("tailscale", ["status", "--json"]);
  return out.code === 0 ? parseTailscaleStatus(out.stdout) : undefined;
}

const tildeOf = (path: string) => {
  const home = homeDir();
  return path.startsWith(`${home}/`) ? `~/${path.slice(home.length + 1)}` : path === home ? "~/" : path;
};

/** Whether the desktop app is installed here, and how to open (or install) it. */
/** The fleetd app is installed on this machine. */
function appHere(): boolean {
  const home = homeDir();
  if (process.platform === "darwin") return ["/Applications/fleetd.app", join(home, "Applications/fleetd.app")].some(isDir);
  const data = process.env.XDG_DATA_HOME || join(home, ".local/share");
  try {
    return statSync(join(data, "fleetd/app/fleetd-desktop.AppImage")).isFile();
  } catch {
    return false;
  }
}

type Bot = { title: string; machineId: string; question?: string };
type Summary = { hub: string; workers: string[]; project?: Bot; connected: boolean; chat?: string };

async function reachability(
  opts: InitOptions,
  ui: Ui,
  list: Checklist,
  net: Tailnet | undefined,
  lan: string | undefined,
): Promise<[string, string]> {
  if (opts.listen !== undefined) {
    const url = opts.url ?? `http://${opts.listen}`;
    list.done("reachable at", url);
    return [opts.listen, url];
  }
  if (opts.previous) {
    const url = opts.url ?? opts.previous.url;
    list.done("reachable at", url);
    return [opts.previous.listen, url];
  }
  const hosts: [string, string, string, string][] = [];
  if (net?.ipv4) hosts.push([net.ipv4, net.dnsName ?? net.ipv4, "Your Tailscale network", "your devices reach it, nothing public"]);
  hosts.push(["127.0.0.1", "127.0.0.1", "This machine only", "other machines can't reach it"]);
  if (lan) hosts.push([lan, lan, "Your LAN", "anyone on this network, plain HTTP"]);
  list.start("Looking for a free port");
  const choices: [number, string, string][] = [];
  const addrs: [string, string][] = [];
  for (const [i, [ip, name, label, why]] of hosts.entries()) {
    let port = PORT;
    while (port < PORT + 10 && (await probeListen([ip, port])) !== "free") port++;
    const url = `http://${name}:${port}`;
    choices.push([i, label, `${url} · ${why}${port === PORT ? "" : ` · ${PORT} is taken`}`]);
    addrs.push([`${ip}:${port}`, url]);
  }
  list.stopSpinner();
  // Asked nothing (onboarding asks only what the first bot needs): a tailnet when this machine is on one, so phones
  // and machines can join later, else this machine only. fleetd init --listen moves it.
  const [listen, found] = addrs[0]!;
  const url = opts.url ?? found;
  list.done("reachable at", `${url} · ${choices[0]![1].toLowerCase()}`);
  return [listen, url];
}

/** How this claude updates itself: Homebrew and npm through their package manager, the native installer again,
 * anything else with `claude update`. */
export function updateCommandFor(path: string): string {
  if (path.includes("/Caskroom/") || path.includes("/Cellar/") || path.startsWith("/opt/homebrew/")) return "brew upgrade claude-code";
  if (path.includes("/node_modules/")) return "npm install -g @anthropic-ai/claude-code@latest";
  if (path.includes("/.local/share/claude/") || path.includes("/.claude/local/")) return CLAUDE_INSTALL;
  return "claude update";
}

/** claude on PATH, else where its installers put it (machine_plan's lookup): one just installed isn't on PATH yet. */
function claudeBinary(): string | undefined {
  const home = homeDir();
  const known = [join(home, ".local/bin/claude"), join(home, ".claude/local/claude"), "/opt/homebrew/bin/claude", "/usr/local/bin/claude"];
  return which("claude") ?? known.find((f) => {
    try {
      return statSync(f).isFile();
    } catch {
      return false;
    }
  });
}

/** What the hub's leads sign in to Claude with when it isn't each machine's own login (claude_accounts `runsOn`: the
 * hub's key, else the owner's subscription): then a machine's claude needs no login. Undefined on a hub not set up
 * yet, or with no account of its own. */
export function hubClaudeAccount(home: string): string | undefined {
  let db: HubDb;
  try {
    db = openHub(home);
  } catch {
    return undefined;
  }
  try {
    const setup = new ClaudeAccountStore(db).setup();
    if (setup.hubApi !== undefined) return "the workspace's API key";
    return setup.owner !== undefined && setup.subscriptions.has(setup.owner) ? "the owner's subscription" : undefined;
  } catch {
    return undefined;
  } finally {
    db.conn.close();
  }
}

async function quietly(command: string): Promise<{ ok: boolean; said: string }> {
  try {
    const proc = Bun.spawn(["/bin/sh", "-c", command], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { ok: code === 0, said: lastLines(`${stdout}\n${stderr}`) };
  } catch (error) {
    return { ok: false, said: (error as Error).message };
  }
}

const lastLines = (text: string) =>
  text
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    .split(/[\r\n]+/)
    .map((l) => l.trim())
    .filter((l) => l !== "")
    .slice(-2)
    .join(" ");

/** Claude Code, installed as one row with its progress, its installer's own output hidden. A failure offers Try again
 * to a person at the terminal. The claude installed, or undefined. */
async function installClaude(ui: Ui, list: Checklist): Promise<string | undefined> {
  const title = "Claude Code";
  const installed = notingClaude();
  for (;;) {
    list.start("Installing Claude Code, which runs your agents", true);
    const tried = await quietly(`${CLAUDE_INSTALL} -s ${CLAUDE_TESTED}`);
    const binary = claudeBinary();
    if (binary !== undefined) {
      installed();
      list.done(title, `${CLAUDE_TESTED} installed`);
      return binary;
    }
    // Its installer runs on curl and bash: those missing are named, curl first, not the shell's "not found" (whose
    // order between the two ends of the pipe is a race).
    const missing = ["curl", "bash"].filter((tool) => Bun.which(tool) === null).join(" and ");
    if (missing !== "") {
      const are = missing.includes(" and ") ? "aren't" : "isn't";
      list.failed(title, `didn't install: it needs ${missing}, which ${are} installed`, `install ${missing}, then run fleetd init again`);
    }
    else list.failed(title, `didn't install${tried.said === "" ? "" : `: ${tried.said}`}`, "check this machine's internet connection, then run fleetd init again");
    if (!ui.interactive || !(await ui.confirm(list, "Try again?", true))) return undefined;
    list.settle((item) => item.title === title);
  }
}

async function hubClaude(ui: Ui, list: Checklist, account: string | undefined): Promise<boolean> {
  let binary = claudeBinary() ?? (await installClaude(ui, list));
  if (binary === undefined) return false;
  let real = binary;
  try {
    real = realpathSync(binary);
  } catch {}
  let updated = false;
  for (;;) {
    list.start("Checking Claude Code");
    const setup = await describe(binary);
    const printed = setup.version ?? "";
    const verdict = claudeVerdict(printed);
    // The version first, then always the login: an old claude's login still matters.
    if (setup.version !== undefined && verdict === "older" && !updated && ui.interactive) {
      updated = true;
      list.start("Updating Claude Code to the version fleetd is tested with", true);
      const tried = await quietly(updateCommandFor(real));
      if (!tried.ok) list.warn("Claude Code update", `didn't finish${tried.said === "" ? "" : `: ${tried.said}`}; agents still run on ${printed.split(/\s+/)[0]}`);
      binary = claudeBinary() ?? binary;
      continue;
    }
    if (setup.version !== undefined && verdict !== "ok") {
      const fix = verdict === "older" ? updateCommandFor(real) : verdictFix(verdict) || updateCommandFor(real);
      const why = verdictProblem(verdict, printed).replace(/\.+$/, "").replace(/^claude /, "");
      list.warn("claude version", why, fix);
    }
    const detail = setupLine(setup).replace(/^claude /, "");
    if (setup.loginKind === undefined) {
      if (setup.version !== undefined && account !== undefined) {
        list.done("claude", `${detail.split(",")[0]}; agents sign in with ${account}, so it needs no login here`);
      } else if (setup.version === undefined && setup.problem !== undefined) {
        const [why, fix] = splitFix(setup.problem);
        list.failed("claude", why.replace(/^claude /, ""), fix);
      } else {
        list.done("Claude Code", setup.version ?? "installed");
      }
      return true;
    }
    if (setup.proxySource === "environment") {
      list.warn(
        "claude",
        `${detail}; that proxy is only in this shell, so fleetd's services won't use it`,
        "put ANTHROPIC_BASE_URL in the env block of ~/.claude/settings.json",
      );
    } else list.done("claude", detail);
    // A protocol break the probe found (the version and login are shown above).
    if (setup.problem !== undefined && !setup.problem.includes("not logged in")) {
      const [why, fix] = splitFix(setup.problem);
      list.failed("claude protocol", why.replace(/^claude /, ""), fix);
    }
    return true;
  }
}

export { NODE_FLOOR };

/** The programs fleetd runs besides claude and gh: git for every agent, and on Linux xz (the node unpacks its tools
 * with it) and ip (pairing reads the LAN address with it). A minimal server image has none of them. Node.js for agents'
 * browsers is installed into fleetd's own dir when it's missing or too old (no root, no package manager). */
export async function toolsCheck(
  list: Checklist,
  has = (bin: string) => which(bin) !== undefined,
  nodeVersion = nodeMajor,
  install_ = (progress: (text: string) => void) => installNode(undefined, undefined, undefined, undefined, progress),
): Promise<void> {
  const missing = ["git", ...(process.platform === "linux" ? ["xz", "ip"] : [])].filter((t) => !has(t));
  if (missing.includes("git")) list.failed("git", "is not installed; every agent works in a git checkout", install("git"));
  const rest = missing.filter((t) => t !== "git");
  if (rest.length > 0) {
    const why = rest.map((t) => (t === "xz" ? "xz (fleetd unpacks agents' tools with it)" : "ip (pairing reads this machine's address with it)"));
    list.warn("tools", `${why.join(" and ")} ${rest.length === 1 ? "isn't" : "aren't"} installed`, rest.map(install).join(" && "));
  }
  const node = nodeVersion();
  if (node !== undefined && node >= NODE_FLOOR) return;
  // tar unpacks it; without tar there is nothing fleetd can do quietly, and the browser waits until an agent needs it.
  if (!has("tar")) {
    list.skipped("Node.js", "agents' browsers install it when they first need it");
    return;
  }
  list.start("Installing Node.js for agents' browsers", true);
  try {
    await install_((text) => list.progress(text));
    list.done("Node.js", "installed for agents' browsers");
  } catch (error) {
    list.warn("Node.js", `didn't install: ${(error as Error).message}; agents' browsers try again when they need it`);
  }
}

/** The major version of the Node.js agents run: fleetd's own when it installed one, else the `node` on PATH. */
function nodeMajor(): number | undefined {
  const node = ownNode() ?? which("node");
  if (node === undefined) return undefined;
  return nodeMajorOf(hubEnvRun(node, ["--version"])?.stdout ?? "");
}

/** The neutral author until GitHub is connected: never the person's guess at their GitHub id. */
export const NEUTRAL_IDENTITY: GitIdentity = joinIdentity(undefined, undefined, "http://127.0.0.1");

/**
 * The author agents commit as, asked nothing: the one passed with --git-identity (the person's, kept), else derived:
 * the workspace's linked GitHub account, gh's account (GitHub's noreply address), git's own user, else a neutral one.
 * A derived author is derived again each run, so connecting GitHub later improves it.
 */
export async function deriveIdentity(
  home: string,
  ghOk: boolean,
  deps: {
    linked?: (home: string) => Promise<GitIdentity | undefined>;
    ghUser?: () => Promise<string>;
    gitConfig?: (key: string) => Promise<string>;
  } = {},
): Promise<GitIdentity> {
  const linked = await (deps.linked ?? linkedIdentity)(home).catch(() => undefined);
  if (linked !== undefined) return linked;
  if (ghOk) {
    const fromGh = noreplyIdentity(await (deps.ghUser ?? (async () => (await runLocal("gh", ["api", "user"])).stdout))().catch(() => ""));
    const id = fromGh === undefined ? undefined : parseGitIdentity(fromGh);
    if (id !== undefined) return id;
  }
  // No git on this machine yet is no identity from it.
  const git = deps.gitConfig ?? (async (key: string) => (await runLocal("git", ["config", "--global", key])).stdout.trim());
  const [name, email] = [await git("user.name").catch(() => ""), await git("user.email").catch(() => "")];
  const fromGit = name && email ? parseGitIdentity(`${name} <${email}>`) : undefined;
  return fromGit ?? NEUTRAL_IDENTITY;
}

/** The workspace's own linked GitHub account's author, where this fleetd has that ("Connect GitHub in one trip"). */
async function linkedIdentity(home: string): Promise<GitIdentity | undefined> {
  const mod = (await import("../github_app.ts")) as Record<string, unknown>;
  const fn = mod.linkedIdentity as ((home: string) => GitIdentity | undefined | Promise<GitIdentity | undefined>) | undefined;
  return typeof fn === "function" ? await fn(home) : undefined;
}

/** setup.json's mark that its author was derived, not given (cli/common.ts keeps it once it knows the field). */
export const derivedIn = (setup: unknown) => (setup as { gitIdentityDerived?: unknown } | undefined)?.gitIdentityDerived === true;

async function commitIdentity(opts: InitOptions, list: Checklist, ghOk: boolean): Promise<[GitIdentity, boolean]> {
  const kept = opts.identity ?? (derivedIn(opts.previous) ? undefined : opts.previous?.gitIdentity);
  const identity = kept ?? (await deriveIdentity(opts.home, ghOk));
  const neutral = identity.email === NEUTRAL_IDENTITY.email;
  list.finish("commit author", neutral ? "skipped" : "done", neutral ? `${identity.name} until GitHub is connected` : `${identity.name} <${identity.email}>`);
  return [identity, kept === undefined];
}

/** The machines that run agents, each set up with `machine add`: this machine's id when it is one, those whose node
 * runs, and those whose node is left to the user (--no-service). */
async function workers(
  opts: InitOptions,
  ui: Ui,
  list: Checklist,
  net: Tailnet | undefined,
  claudeHere: boolean,
  account: string | undefined,
  background: boolean,
): Promise<[string | undefined, string[], string[]]> {
  let recorded: Record<string, MachineRecord> = {};
  try {
    recorded = readSetup(opts.home)?.machines ?? {};
  } catch {}
  let hosts: string[] = [];
  try {
    hosts = parseSshHosts(readFileSync(join(homeDir(), ".ssh/config"), "utf8"));
  } catch {}
  const found = candidates(recorded, hosts, net?.peers ?? []);
  const localId = found[0]!.machineId;
  const defaults: string[] = [];
  if (Object.keys(recorded).length === 0 || recorded[localId] !== undefined) defaults.push(localId);
  const items: [string, string, string][] = [];
  for (const c of found) {
    const hint =
      c.found === "here"
        ? "this machine"
        : c.found === "set_up"
          ? `set up · ${c.host}`
          : c.found === "ssh_config"
            ? `~/.ssh/config · ${c.host}`
            : "tailnet";
    if (c.found === "set_up") defaults.push(c.machineId);
    items.push([c.machineId, c.machineId, hint]);
  }
  // This machine runs agents, asked nothing (D558: nothing needs another): more join later from Add machine.
  void items;
  const chosen = recorded[localId] !== undefined || Object.keys(recorded).length === 0 ? [localId, ...defaults.filter((d) => d !== localId)] : defaults;
  if (chosen.length === 0) {
    list.skipped("workers", "none yet");
    list.note("Add one later: fleetd machine add <ssh-host>, or fleetd pair --worker <name>");
    return [undefined, [], []];
  }
  let local: string | undefined;
  const [ids, byHand]: [string[], string[]] = [[], []];
  for (const c of found.filter((x) => chosen.includes(x.machineId))) {
    const again = c.host === undefined ? "fleetd machine add --local" : `fleetd machine add ${c.host}`;
    // This machine without claude: its line under Tools says how to install it, and setting it up would only stop.
    if (c.host === undefined && !claudeHere) {
      list.skipped(c.machineId, "runs agents once claude is installed here (see claude above); then run fleetd init again");
      continue;
    }
    list.start(`Setting up ${c.machineId}`);
    capture();
    let added: Added | undefined;
    try {
      added = await addMachine({
        ...(c.host === undefined ? {} : { host: c.host }),
        machineId: c.machineId,
        dryRun: false,
        ...(c.sshConfig === undefined ? {} : { sshConfig: c.sshConfig }),
        home: opts.home,
        enroll: { kind: "hub" },
        noService: !opts.withService || background,
        ...(opts.claudeConfigDir === undefined ? {} : { claudeConfigDir: opts.claudeConfigDir }),
        mac: false,
      });
    } catch (error) {
      if (!(error instanceof Stop)) {
        release();
        throw error;
      }
      error.print();
    }
    const said = release();
    if (added === undefined) {
      failedWithLog(list, c.machineId, "setup stopped", said, `fix the cause, then run ${again}`);
      continue;
    }
    // No service manager here: fleetd starts this machine's node itself, in the background, and waits until it's online.
    if (background && c.host === undefined && added.runByHand !== undefined) {
      const setup = readSetup(opts.home);
      const started = await startNodeInBackground(opts.home, list, added, setup?.gitIdentity, derivedIn(setup));
      if (started) {
        list.done(c.machineId, "online · runs in the background");
        notes(list, said);
        ids.push(added.machineId);
        local = added.machineId;
        continue;
      }
    }
    nodeLine(list, c.machineId, added, "online");
    notes(list, said);
    if (c.host !== undefined) await workerClaude(ui, list, added, account);
    (added.runByHand === undefined ? ids : byHand).push(added.machineId);
    if (c.host === undefined) local = added.machineId;
  }
  return [local, ids, byHand];
}

/** `argv` started in a session of its own, in the background, its output appended to `log` and its pid in `pidFile`:
 * what a service would run, on a machine with no service manager (a container, WSL without systemd). */
export function startInBackground(argv: string[], env: Record<string, string>, log: string, pidFile: string, cwd: string): number {
  mkdirSync(join(log, ".."), { recursive: true });
  const fd = openSync(log, "a");
  const proc = Bun.spawn(argv, { cwd, env, stdin: "ignore", stdout: fd, stderr: fd, detached: true });
  proc.unref();
  writeFileSync(pidFile, `${proc.pid}\n`);
  return proc.pid;
}

/** The PATH fleetd's own processes run with: its bin (fleetd, and the Node.js it installed) and claude's dir first. */
const servicePath = (bin: string, claude: string | undefined) =>
  [...new Set([bin, ...(claude === undefined ? [] : [join(claude, "..")]), join(homeDir(), ".local/bin"), ...(process.env.PATH ?? "").split(":")])].filter((d) => d !== "").join(":");

/** This machine's node, set up without a service, started in the background (a node of this home already running is
 * stopped first, as a service restart would, so it reads what setup just changed), then waited for until it's online.
 * Whether it came online; else its row says why. */
async function startNodeInBackground(home: string, list: Checklist, added: Added, author: GitIdentity | undefined, derived: boolean): Promise<boolean> {
  const fleetd = relocated();
  const layout = fleetd === undefined ? machineLayout(localDirs().home) : machineLayoutAt(localDirs().home, fleetd);
  list.start(`Starting ${added.machineId}`);
  const running = () => handStartedNodes(layout.nodeHome, fleetd === undefined);
  for (const pid of running()) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
  }
  for (let i = 0; i < 20 && running().length > 0; i++) await Bun.sleep(250);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("FLEETD_JOIN")) env[k] = v;
  // The author the node commits as, as its service would have it (machine_plan.ts gitIdentityEnv).
  for (const [k, v] of gitIdentityEnv(author, derived)) env[k] = v;
  env.PATH = servicePath(layout.binDir, added.claude === "" ? undefined : added.claude);
  env.LANG = env.LANG ?? "C.UTF-8";
  const since = Date.now();
  try {
    startInBackground([layout.bin, "node", "run", "--home", layout.nodeHome], env, join(layout.logs, "node.log"), join(layout.nodeHome, "node.pid"), homeDir());
  } catch (error) {
    list.failed(added.machineId, `didn't start: ${(error as Error).message}`, "run fleetd init again");
    return false;
  }
  let db: HubDb;
  try {
    db = openHub(home);
  } catch (error) {
    list.failed(added.machineId, `started, but the workspace can't be read: ${(error as Error).message}`, "run fleetd init again");
    return false;
  }
  try {
    const store = new HubStore(db);
    while (Date.now() < since + 60_000) {
      const m = store.machineGet(added.machineId) as { status?: string; lastSeenAt?: string } | undefined;
      const seen = m?.lastSeenAt === undefined ? Number.NaN : Date.parse(m.lastSeenAt);
      if (m !== undefined && m.status !== "offline" && seen >= since) return true;
      if (running().length === 0 && Date.now() > since + 3000) break;
      await Bun.sleep(500);
    }
  } finally {
    db.conn.close();
  }
  list.failed(added.machineId, `didn't come online; its log is ${tildeOf(join(layout.logs, "node.log"))}`, "run fleetd init again");
  return false;
}

/** A node that just linked is "degraded: checking …" until its first claude check answers, about a second later. */
async function awaitRunnerChecks(opts: InitOptions, list: Checklist, ids: string[]) {
  let db: HubDb;
  try {
    db = openHub(opts.home);
  } catch {
    return;
  }
  try {
    const store = new HubStore(db);
    for (const id of ids) {
      list.start(`Waiting for ${id}'s claude check`);
      const deadline = Date.now() + 30_000;
      let answered = false;
      for (;;) {
        const m = store.machineGet(id) as { degradedReason?: string } | undefined;
        if (!(m?.degradedReason !== undefined && stillChecking(m.degradedReason))) {
          answered = true;
          break;
        }
        if (Date.now() > deadline) break;
        await Bun.sleep(500);
      }
      list.stopSpinner();
      if (!answered) list.skipped(id, "still checking its claude; run fleetd doctor in a minute");
    }
  } finally {
    db.conn.close();
  }
}

export async function cloneRepo(ui: Ui, list: Checklist, full: string, path: string, gh = realGh(), run = quietly): Promise<boolean> {
  for (;;) {
    const bin = gh.find()?.bin;
    const signedIn = bin !== undefined && gh.status(bin).ok;
    list.start(`Cloning ${full}`, true);
    const command = signedIn ? `${q(bin)} repo clone ${q(full)} ${q(path)}` : `GIT_TERMINAL_PROMPT=0 git clone ${q(cloneUrl(full))} ${q(path)}`;
    if ((await run(command)).ok) return true;
    const missingGit = which("git") === undefined;
    const login = !missingGit && !signedIn && bin !== undefined;
    const hint = missingGit ? `Git isn't installed. Before retrying: ${install("git")}`
      : signedIn ? "Check the URL and your repository access."
      : login ? "A private repo needs access on this machine. Retry opens GitHub sign-in with gh."
      : "For a private repo, install gh and run gh auth login in another terminal first.";
    list.warn("clone", `Couldn't clone ${full}. ${hint}`);
    const picked = await ui.select(list, "What next?", [["retry", "Retry", ""], ["change", "Choose another repo", ""]], "change");
    if (picked !== "retry") return false;
    if (login) gh.login(bin);
  }
}

async function firstProject(opts: InitOptions, ui: Ui, list: Checklist, local: string | undefined, connected: boolean): Promise<Bot | undefined> {
  const title = "bot";
  let existing: { title: string; machineId: string }[] = [];
  try {
    const db = openHub(opts.home);
    try {
      existing = new HubStore(db).projectsList() as never;
    } finally {
      db.conn.close();
    }
  } catch {}
  if (existing.length > 0) {
    const what = `${existing[0]!.title} on ${existing[0]!.machineId}`;
    list.done("projects", existing.length > 1 ? `${what} and ${existing.length - 1} more` : what);
    return existing[0]!;
  }
  if (local === undefined) {
    list.skipped(title, "none here: this machine runs no agents");
    return undefined;
  }
  if (!(await hubHasTool(opts.home, "project_add"))) {
    list.skipped(title, "this workspace can't add bots yet; after fleetd update, run fleetd init again");
    return undefined;
  }
  if (!ui.interactive) {
    list.skipped(title, "none picked (--yes); run fleetd init in a terminal to pick one");
    return undefined;
  }
  const path = await pickFirstRepo(ui, list);
  if (!path) {
    list.skipped(title, "none yet");
    return undefined;
  }
  const question = await ui.line(list, "What would you like to do?", connected ? "Enter to skip" : "sends when you connect a model · Enter to skip");
  list.start("Adding the bot");
  try {
    await addProject(opts.home, local, path, !question);
    list.done(title, `${tildeOf(path)} on ${local}`);
    return { title: basename(path), machineId: local, ...(question ? { question } : {}) };
  } catch (f) {
    if (!isFailure(f)) throw f;
    list.failed(title, f.message, f.fix);
    return undefined;
  }
}

export async function pickFirstRepo(ui: Ui, list: Checklist): Promise<string | undefined> {
  const repos = findRepos(REPO_ROOTS.map((r) => join(homeDir(), r)));
  type Pick = number | "clone" | "path" | "later";
  const items: [Pick, string, string][] = repos.slice(0, 30).map((r, i): [Pick, string, string] => [i, tildeOf(r.path), r.remote ? shortRemote(r.remote) : ""]);
  const fallback: Pick = items.length === 0 ? "clone" : 0;
  items.push(["clone", "Clone one from GitHub", "paste its URL"], ["path", "Enter a local path", ""], ["later", "Not now", ""]);
  for (;;) {
    const picked = await ui.select(list, "Which repo should your first bot work on?", items, fallback);
    if (picked === "later" || !ui.interactive) return undefined;
    if (picked === "path") {
      const text = await ui.line(list, "Repo folder", ". for this folder · Enter to go back");
      if (text === undefined) return undefined;
      if (!text) continue;
      const path = resolveUserPath(text, process.cwd(), homeDir());
      const repo = hubEnvRun("git", ["-C", path, "rev-parse", "--is-inside-work-tree", "--show-prefix"]);
      if (repo?.code === 0 && repo.stdout === "true\n\n") return path;
      list.warn("repo", repo ? `${text} is not a Git checkout. Choose the repo's top-level folder.` : `Install git first: ${install("git")}`);
      continue;
    }
    if (picked !== "clone") return repos[picked]!.path;
    const text = await ui.input(list, "GitHub repo", "", cloneUrl("owner/repo"), (s) =>
      parseGithubRepo(s) ? undefined : "a GitHub URL or owner/repo",
    );
    const repo = parseGithubRepo(text);
    if (!repo) return undefined;
    const parent = ["src", "code", "projects"].map((d) => join(homeDir(), d)).find(isDir) ?? join(homeDir(), "src");
    const path = join(parent, repo[1]);
    mkdirSync(parent, { recursive: true });
    if (isDir(join(path, ".git")) || (await cloneRepo(ui, list, repo.join("/"), path))) return path;
  }
}

async function terminalChat(home: string, list: Checklist, summary: Summary, bot: Bot) {
  const keyFile = join(home, "terminal.key");
  const project = `${bot.machineId}/${bot.title}`;
  const db = openHub(home);
  let valid = false;
  try {
    valid = keyWorks(db, readFileSync(keyFile, "utf8").trim());
  } catch {
  } finally {
    db.conn.close();
  }
  if (!valid) {
    const made = hubKey(["create", "--human", "--name", "terminal", "--out", keyFile], home);
    if (made.code !== 0) {
      list.failed("terminal key", made.stderr.trim(), `fleetd workspace key create --human --name terminal --out <new file>`);
      return;
    }
    list.done("terminal key", `saved privately in ${tildeOf(keyFile)}`);
  }
  summary.chat = `fleetd chat ${q(project)} "What should I look at first?" --wait --key-file ${q(keyFile)}`;
  if (!bot.question) return;
  const result = await runChat({ home, keyFile, command: { kind: "send", project, text: bot.question, wait: summary.connected, follow: false, now: false } });
  if (result !== 0) list.warn("chat", "Couldn't confirm a reply. Check the conversation before sending again.");
  if (result !== 0 || !summary.connected) summary.chat = `fleetd chat history ${q(project)} --key-file ${q(keyFile)}`;
}

function pairDesktop(home: string, list: Checklist) {
  if (!appHere() || !hasDisplay()) return;
  try {
    const db = openHub(home);
    try {
      if (listKeys(db).some((key) => key.kind === "human" && key.revokedAt === undefined && key.name !== "terminal")) return;
    } finally {
      db.conn.close();
    }
    mint(home, undefined, "admin");
    list.note("The desktop app on this machine pairs automatically when you open it.");
  } catch (error) {
    list.warn("pairing code", (error as Error).message, "fleetd pair");
  }
}

async function setupSteps(opts: InitOptions, ui: Ui, list: Checklist, idle: string[], summary: Summary) {
  const steps = await import("./steps.ts");
  list.start("Running the doctor");
  let checks: any[];
  try {
    checks = await runDoctor(opts.home);
  } catch (f) {
    if (!isFailure(f)) throw f;
    list.failed("doctor", f.message, f.fix);
    return;
  }
  let client;
  try {
    client = await connect(opts.home);
  } catch (f) {
    if (!isFailure(f)) throw f;
    list.failed("setup", f.message, f.fix);
    return;
  }
  let all: any[] | undefined;
  try {
    all = await steps.list(client);
  } catch (f) {
    if (!isFailure(f)) throw f;
    list.failed("setup", f.message, f.fix);
    return;
  }
  if (all === undefined) {
    tally(list, showChecks(list, checks, idle), "checks");
    return;
  }
  const model = all.find((step) => step.id === "claude");
  summary.connected = model?.status === "done";
  if (model && !summary.connected && ui.interactive && summary.workers.length > 0 && readAnswers(opts.home).claudeLogin !== "skipped") {
    summary.connected = (await walk(opts, ui, list, client, model)) === "done";
  }
  const required = all.filter((step) => step.need?.kind === "required" && step.status !== "done" && step.id !== "claude");
  steps.show(list, required.filter((step) => !/\bclaude is not logged in\b/i.test(String(step.said ?? ""))));
  const failing = steps.unowned(checks, all).filter((check) => check.status === "fail");
  if (failing.length > 0) tally(list, showChecks(list, failing, idle), "other checks");
}

/** The line that makes `fleetd` work in this shell, while the installer's ~/.local/bin isn't on its PATH: every fix
 * below it starts with `fleetd`. */
const PATH_LINE = 'export PATH="$HOME/.local/bin:$PATH"';

export function finish(list: Checklist, summary: Summary) {
  const needs = list.needsYou();
  const finishModel = `Connect a model${summary.project ? ` to start ${summary.project.title}` : ""}: fleetd init --step claude`;
  const next = summary.chat ?? (summary.project ? "fleetd project list" : "Pick a repo later: fleetd init");
  const action = summary.connected ? next : `${finishModel}\n   Then: ${next}`;
  if (needs.length > 0 && which("fleetd") === undefined) needs.unshift(`fleetd isn't on this shell's PATH yet: ${PATH_LINE}`);
  if (summary.chat && !summary.connected && needs.length > 0) {
    list.outro(needs, action);
    return;
  }
  if (!summary.connected && summary.workers.length && needs.length) needs.push(finishModel);
  if (list.failures().length > 0) {
    list.outro(needs, "Fix those, then run fleetd init again; it keeps what's done.");
    return;
  }
  if (list.todos.length > 0) {
    list.outro(needs, "Then run fleetd init again; it keeps what's done.");
    return;
  }
  const lines: string[] = [];
  if (summary.hub) lines.push(`workspace ${summary.hub}`);
  if (summary.workers.length > 0) lines.push(`workers   ${summary.workers.join(", ")}`);
  if (summary.project) lines.push(`bot       ${summary.project.title} on ${summary.project.machineId}`);
  const loopback = /^https?:\/\/(127\.|localhost|\[::1\])/.test(summary.hub);
  lines.push(`Use another device: ${loopback ? "forward this local address over SSH first, then run " : ""}fleetd pair`);
  if (which("fleetd") === undefined) lines.push(`PATH      add: ${PATH_LINE}`);
  const title = summary.connected ? "fleetd is ready" : "Workspace running";
  if (list.rich) list.boxed(title, lines.join("\n"));
  else {
    process.stderr.write(`\n${title}\n`);
    for (const l of lines) process.stderr.write(`  ${l}\n`);
  }
  list.outro([], action);
}

/** The hub machine's setup, from where it listens to the summary. */
export async function hubSteps(opts: InitOptions, ui: Ui, list: Checklist): Promise<number> {
  const net = await tailnet();
  const [listen, url] = await reachability(opts, ui, list, net, await lanIpv4());
  const summary: Summary = { hub: url, workers: [], connected: false };
  // No systemd or launchd here (a container, WSL without systemd): fleetd runs the workspace and this machine's node
  // itself, in the background, rather than leaving them to the person. --no-service still leaves them to the person.
  const background = opts.withService && !serviceHere();
  list.sectionHeader("Tools");
  // A hub set up before may hold a Claude account of its own: then no machine needs claude logged in.
  const account = opts.previous === undefined ? undefined : hubClaudeAccount(opts.home);
  const claudeHere = await hubClaude(ui, list, account);
  const ghOk = hubEnvRun("gh", ["auth", "status"])?.code === 0;
  await toolsCheck(list);
  const [identity, derived] = await commitIdentity(opts, list, ghOk);
  list.sectionHeader("Workspace");
  list.start("Starting the workspace");
  let hubUp = false;
  try {
    const how = await installHub(
      { home: opts.home, listen, url, identity, derived, withService: opts.withService && !background, background, restart: false },
      () => {},
    );
    if (how.startsWith("not started")) {
      list.todo(
        "workspace",
        "not started (--no-service)",
        "start the workspace, then run fleetd init again",
        `fleetd workspace start --home ${q(opts.home)} --listen ${listen}`,
      );
    } else {
      list.done("workspace", how.replace(" and answers at ", " · "));
      hubUp = true;
    }
  } catch (f) {
    if (!isFailure(f)) throw f;
    list.failed("workspace", f.message, f.fix);
  }
  if (hubUp) {
    const [local, ids, byHand] = await workers(opts, ui, list, net, claudeHere, account, background);
    summary.workers = [...ids, ...byHand];
    await awaitRunnerChecks(opts, list, ids);
    await setupSteps(opts, ui, list, byHand, summary);
    list.sectionHeader("Your first bot");
    const project = await firstProject(opts, ui, list, local, summary.connected);
    pairDesktop(opts.home, list);
    if (project !== undefined) {
      summary.project = project;
      if (ui.interactive) await terminalChat(opts.home, list, summary, project);
    }
  } else {
    list.skipped("workers", "need the workspace running");
    list.sectionHeader("Your first bot");
    list.skipped("bot", "needs the workspace running");
  }
  finish(list, summary);
  return list.failures().length > 0 ? 1 : 0;
}

