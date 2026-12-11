// `fleetd init` on the hub machine (crates/fleetd/src/cli/setup/wizard.rs `steps` past "This machine"): where the hub
// listens, the logins it needs (claude through T2248's describe(), gh, the commit author), the hub itself, the
// machines that run agents, a first project, the app's pairing, then the hub's setup steps and the doctor.
import { mkdirSync, openSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, setupLine } from "../../node/runner/claude/describe.ts";
import { ClaudeAccountStore } from "../../hub/claude_accounts/index.ts";
import type { HubDb } from "../../hub/store/db.ts";
import { HubStore } from "../../hub/store/hub_store.ts";
import { type GitIdentity, homeDir, type MachineRecord, parseGitIdentity, readSetup, type SetupState, writeSetup } from "../common.ts";
import { mint } from "../pair.ts";
import { listKeys, openHub } from "../store.ts";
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
import { ghOldText, ghTooOld, ghVersion } from "../../hub/doctor/checks.ts";
import { addProject, connect, hubHasTool, run as runDoctor, show as showChecks, stillChecking, tally } from "./doctor.ts";
import { type Added, add as addMachine, candidates, Stop } from "./machine.ts";
import { CLAUDE_INSTALL, CLAUDE_TESTED, claudeVerdict, gitIdentityEnv, machineLayout, machineLayoutAt, verdictFix, verdictProblem } from "./machine_plan.ts";
import { keepAnswer, readAnswers } from "./answers.ts";
import { installNode, NODE_FLOOR, nodeMajorOf, ownNode } from "./node_install.ts";
import { relocated } from "../../shared/home.ts";
import { handStartedNodes, installHub, serviceHere } from "./index.ts";
import { capture, localDirs, probeListen, release } from "./shared.ts";
import { runLocal } from "./ssh.ts";
import { isFailure } from "./steps.ts";
import { q } from "./units.ts";
import { claudeLogin, hasDisplay } from "./claude_login.ts";
import { failedWithLog, type InitOptions, joinIdentity, nodeLine, notes, splitFix, type Ui, workerClaude } from "./wizard.ts";
import { settingsPath } from "../../shared/settings_path.ts";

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

type Summary = { hub?: string; workers: string[]; project?: string; pairing?: string; opened?: boolean };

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

/** Whether this machine's claude can run the first bot's lead now (logged in, or the workspace has an account). */
let claudeWorks = false;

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

/** Claude Code's own installer, or `command` (an update), run with its output kept off the screen: its newest line is
 * the checklist row's progress. Its last lines when it failed. */
async function quietly(list: Checklist, command: string): Promise<{ ok: boolean; said: string }> {
  let said = "";
  try {
    const proc = Bun.spawn(["/bin/sh", "-c", command], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const read = async (stream: ReadableStream<Uint8Array>) => {
      const decoder = new TextDecoder();
      for await (const chunk of stream) {
        said += decoder.decode(chunk, { stream: true });
        // eslint-disable-next-line no-control-regex
        const last = said.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").split(/[\r\n]+/).map((l) => l.trim()).filter((l) => l !== "").at(-1);
        if (last !== undefined) list.progress(last.replace(/[^\p{L}\p{N} .,:%()/+-]/gu, "").trim());
      }
    };
    const [, , code] = await Promise.all([read(proc.stdout), read(proc.stderr), proc.exited]);
    return { ok: code === 0, said: lastLines(said) };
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
  for (;;) {
    list.start("Installing Claude Code, which runs your agents", true);
    const tried = await quietly(list, `${CLAUDE_INSTALL} -s ${CLAUDE_TESTED}`);
    const binary = claudeBinary();
    if (binary !== undefined) {
      list.done(title, `${CLAUDE_TESTED} installed`);
      return binary;
    }
    // Its installer runs on curl and bash: one missing says so, not the shell's "not found".
    const missing = /\b(curl|bash): (?:\d+: )?(?:command )?not found/.exec(tried.said)?.[1];
    if (missing !== undefined) list.failed(title, `didn't install: it needs ${missing}, which isn't installed`, `install ${missing}, then run fleetd init again`);
    else list.failed(title, `didn't install${tried.said === "" ? "" : `: ${tried.said}`}`, "check this machine's internet connection, then run fleetd init again");
    if (!ui.interactive || !(await ui.confirm(list, "Try again?", true))) return undefined;
    list.settle((item) => item.title === title);
  }
}

/**
 * The user's own claude, as fleetd's sessions run it: installed first, quietly (the machines that run agents need it),
 * then signed in, or not, when the hub has an account of its own (`account`). Signed out with none, the sign-in is
 * offered once: skipped, it is never asked again (init.json), and the app's Connect a model has the other ways.
 * Whether claude is installed now.
 */
async function hubClaude(opts: InitOptions, ui: Ui, list: Checklist, account: string | undefined): Promise<boolean> {
  let binary = claudeBinary() ?? (await installClaude(ui, list));
  if (binary === undefined) return false;
  let real = binary;
  try {
    real = realpathSync(binary);
  } catch {}
  let [logged, updated] = [false, false];
  for (;;) {
    list.start("Checking Claude Code");
    const setup = await describe(binary);
    const printed = setup.version ?? "";
    const verdict = claudeVerdict(printed);
    // The version first, then always the login: an old claude's login still matters.
    if (setup.version !== undefined && verdict === "older" && !updated && ui.interactive) {
      updated = true;
      list.start("Updating Claude Code to the version fleetd is tested with", true);
      const tried = await quietly(list, updateCommandFor(real));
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
        claudeWorks = true;
        return true;
      }
      const skippedBefore = readAnswers(opts.home).claudeLogin === "skipped";
      if (setup.version !== undefined && !logged && !skippedBefore && ui.interactive) {
        logged = true;
        const signedIn = await claudeLogin(ui, list, [binary, "auth", "login"], true);
        // Skipped on purpose: never asked again; the app's Connect a model is where it's done now.
        if (signedIn === "skipped") keepAnswer(opts.home, { claudeLogin: "skipped" });
        if (signedIn === "in") continue;
      }
      if (setup.version === undefined && setup.problem !== undefined) {
        const [why, fix] = splitFix(setup.problem);
        list.failed("claude", why.replace(/^claude /, ""), fix);
      } else {
        // Not a failure of its own: Get started's Connect a model, in the app, is where a model is required, with every
        // way to connect one.
        list.skipped("Claude", "not signed in: connect a model in the app");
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
    claudeWorks = true;
    // A protocol break the probe found (the version and login are shown above).
    if (setup.problem !== undefined && !setup.problem.includes("not logged in")) {
      const [why, fix] = splitFix(setup.problem);
      list.failed("claude protocol", why.replace(/^claude /, ""), fix);
    }
    return true;
  }
}

/** gh logged in, as the hub service runs it: the first PR goes through it, or through the workspace's GitHub App,
 * which the app connects. Asked nothing here, and no install line: without it GitHub is the app's to connect. */
function ghCheck(list: Checklist): boolean {
  if (which("gh") === undefined) {
    list.skipped("GitHub", "connect it in the app");
    return false;
  }
  const version = ghVersion(hubEnvRun("gh", ["--version"])?.stdout ?? "");
  if (version !== undefined && ghTooOld(version)) {
    list.skipped("GitHub", `connect it in the app (${ghOldText(version)})`);
    return false;
  }
  list.start("Checking gh");
  const out = hubEnvRun("gh", ["auth", "status"]);
  if (out !== undefined && out.code === 0) {
    const account = /account (\S+)/.exec(`${out.stdout}\n${out.stderr}`)?.[1];
    list.done("gh", account === undefined ? "logged in" : `logged in as ${account}`);
    return true;
  }
  list.skipped("GitHub", "connect it in the app");
  return false;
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
    // This machine without claude: its line under Logins says how to install it, and setting it up would only stop.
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
    // This machine's claude was checked under Logins, its login offered there.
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

/** A clone that failed, and what to do: without gh logged in, a private repo needs it first (the gh line said how). */
export function cloneFailed(full: string, path: string, ghOk: boolean, ghThere = which("gh") !== undefined): [string, string] {
  if (ghOk) return [`cloning ${full} failed`, `gh repo clone ${full} ${path}, then run fleetd init again`];
  return [`cloning ${full} failed; a private repo needs GitHub connected`, ghThere ? "gh auth login, then run fleetd init again" : "connect GitHub in the app, then pick the repo there"];
}

async function firstProject(opts: InitOptions, ui: Ui, list: Checklist, local: string | undefined, ghOk: boolean): Promise<string | undefined> {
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
    return what;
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
  const repos = findRepos(REPO_ROOTS.map((r) => join(homeDir(), r)));
  type Pick = number | "clone" | "later";
  const items: [Pick, string, string][] = repos.slice(0, 30).map((r, i): [Pick, string, string] => [i, tildeOf(r.path), r.remote ? shortRemote(r.remote) : ""]);
  const fallback: Pick = items.length === 0 ? "clone" : 0;
  items.push(["clone", "Clone one from GitHub", "paste its URL"], ["later", "Not now", ""]);
  const picked = await ui.select(list, "Which repo should your first bot work on?", items, fallback);
  let path: string;
  if (picked === "later") {
    list.skipped(title, "none yet; the app opens on Get started to pick one");
    return undefined;
  }
  if (picked === "clone") {
    const text = await ui.input(list, "GitHub repo", "", "https://github.com/owner/repo", (s) =>
      parseGithubRepo(s) ? undefined : "a GitHub URL or owner/repo",
    );
    const repo = parseGithubRepo(text);
    if (!repo) return undefined;
    const parent = ["src", "code", "projects"].map((d) => join(homeDir(), d)).find(isDir) ?? join(homeDir(), "src");
    path = join(parent, repo[1]);
    if (!isDir(join(path, ".git"))) {
      mkdirSync(parent, { recursive: true });
      const full = `${repo[0]}/${repo[1]}`;
      // Without gh, git never asks for a GitHub password, which GitHub refuses anyway: a private repo fails plainly.
      // Its output stays hidden: one row with git's progress.
      list.start(`Cloning ${full}`, true);
      const cloned = (
        await quietly(
          list,
          ghOk ? `gh repo clone ${q(full)} ${q(path)} -- --progress` : `GIT_TERMINAL_PROMPT=0 git clone --progress ${q(`https://github.com/${full}`)} ${q(path)}`,
        )
      ).ok;
      if (!cloned) {
        const [why, fix] = cloneFailed(full, tildeOf(path), ghOk);
        list.failed(title, why, fix);
        return undefined;
      }
    }
  } else path = repos[picked]!.path;
  list.start("Adding the bot");
  try {
    await addProject(opts.home, local, path, true);
    const what = `${tildeOf(path)} on ${local}`;
    list.done(title, claudeWorks ? `${what} · its lead is reading the repo now` : `${what} · its lead reads the repo once a model is connected in the app`);
    return what;
  } catch (f) {
    if (!isFailure(f)) throw f;
    list.failed(title, f.message, f.fix);
    return undefined;
  }
}

/** Pairs the desktop app with a one-time code; the app on this machine picks it up by itself. True when a device is
 * or can now be paired. */
async function app(opts: InitOptions, ui: Ui, list: Checklist, summary: Summary): Promise<boolean> {
  let devices: string[] = [];
  try {
    const db = openHub(opts.home);
    try {
      devices = listKeys(db)
        .filter((k) => k.kind === "human" && k.revokedAt === undefined)
        .map((k) => k.name);
    } finally {
      db.conn.close();
    }
  } catch {}
  // Asked nothing: the app on this machine pairs by itself, and opens now; a phone or another computer pairs later from
  // Settings, when the person wants it there.
  if (devices.length > 0) {
    list.done("app", `paired: ${devices.join(", ")}`);
    summary.pairing = `paired: ${devices.join(", ")}`;
    return true;
  }
  try {
    const minted = mint(opts.home, undefined, "admin");
    const installed = appHere();
    summary.pairing = `code ${minted.code}`;
    if (installed && hasDisplay()) {
      const opener = process.platform === "darwin" ? "open" : "xdg-open";
      let opened = false;
      try {
        opened = Bun.spawnSync([opener, minted.deepLink], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
      } catch {}
      if (opened) {
        list.done("app", "opened; it pairs by itself");
        summary.opened = true;
        return true;
      }
    }
    list.done("pairing code", `${minted.code} · one use, 15 min`);
    list.note(`In the fleetd app, enter ${minted.urls[0] ?? ""} and the code, or open:`);
    list.note(minted.deepLink);
    return true;
  } catch (error) {
    list.failed("pairing code", (error as Error).message, "fleetd pair");
    return devices.length > 0;
  }
}

/** The hub's setup steps (setup_list), each a line, then the doctor's checks no step speaks for. A person at the
 * terminal may open the steps left, one by one. */
async function setupSteps(opts: InitOptions, ui: Ui, list: Checklist, idle: string[]) {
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
  // Only what stops the first bot is said here; the rest waits until it's needed, where it's needed (the app asks for
  // GitHub at the first PR, 1Password at the first login), and fleetd doctor lists every check.
  const required = all.filter((s) => s.need?.kind === "required" && s.status !== "done");
  // What the app's setup does (a model, GitHub) is a row pointing there, not a failure with a command.
  const inApp = (s: any) => s.id === "claude" || s.id === "github";
  // Said once: the Logins rows above already point there when they did.
  const said = new Set(list.items.filter((i) => i.state === "skipped").map((i) => i.title));
  for (const s of required.filter((s) => inApp(s) && !said.has(s.title))) {
    list.skipped(s.title, s.id === "claude" ? "connect a model in the app" : "connect it in the app");
  }
  // A machine whose only trouble is claude's login is the model step's, said once above.
  const modelOpen = required.some((s) => s.id === "claude");
  const onlyClaudeLogin = (s: any) => modelOpen && /\bclaude is not logged in\b/i.test(String(s.said ?? ""));
  steps.show(list, required.filter((s) => !inApp(s) && !onlyClaudeLogin(s)));
  const failing = steps.unowned(checks, all).filter((c) => c.status === "fail");
  if (failing.length > 0) tally(list, showChecks(list, failing, idle), "other checks");
  const later = all.filter((s) => s.status !== "done" && s.need?.kind !== "required").map((s) => s.title);
  if (later.length > 0) list.skipped("later", `${later.join(", ")}: when you need them, ${settingsPath("Setup guide")}`);
}

/** The line that makes `fleetd` work in this shell, while the installer's ~/.local/bin isn't on its PATH: every fix
 * below it starts with `fleetd`. */
const PATH_LINE = 'export PATH="$HOME/.local/bin:$PATH"';

function finish(list: Checklist, summary: Summary, paired: boolean) {
  const needs = list.needsYou();
  if (needs.length > 0 && which("fleetd") === undefined) needs.unshift(`fleetd isn't on this shell's PATH yet: ${PATH_LINE}`);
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
  if (summary.project) lines.push(`bot       ${summary.project}`);
  if (summary.pairing) lines.push(`app       ${summary.pairing}`);
  if (which("fleetd") === undefined) lines.push(`PATH      add: ${PATH_LINE}`);
  if (list.rich) list.boxed("fleetd is ready", lines.join("\n"));
  else {
    process.stderr.write("\nfleetd is ready\n");
    for (const l of lines) process.stderr.write(`  ${l}\n`);
  }
  const installed = appHere();
  const chat = summary.project !== undefined ? "its chat, where the lead writes first" : "Get started, to pick a repo";
  const next = summary.opened
    ? `The fleetd app opened on ${chat}.`
    : installed
      ? paired
        ? `Next: open the fleetd app; it connects by itself and opens on ${chat}.`
        : "Next: run fleetd pair, then open the fleetd app."
      : "Next: in the fleetd app (fleetd.sh has it), enter the code.";
  list.outro([], next);
}

/** The workspace's GitHub in one browser trip, where this fleetd has it ("Connect GitHub in one trip",
 * cli/github_app.ts githubOneTrip): the App made, installed on the repos picked, the owner linked. On ok, the author is
 * that account's. Undefined where this fleetd has no such trip: the gh row above stands. */
async function githubTrip(opts: InitOptions, ui: Ui, list: Checklist): Promise<GitIdentity | undefined> {
  type Trip = { ok: true; login: string; identity: GitIdentity } | { ok: false; line: string; skipped?: true };
  const mod = (await import("../github_app.ts")) as Record<string, unknown>;
  const trip = mod.githubOneTrip as ((home: string, o: { interactive: boolean; say: (line: string) => void }) => Promise<Trip>) | undefined;
  if (typeof trip !== "function") return undefined;
  list.stopSpinner();
  const got = await trip(opts.home, { interactive: ui.interactive, say: (line) => list.note(line) });
  if (!got.ok) {
    if (got.skipped) list.skipped("GitHub", got.line);
    else list.warn("GitHub", got.line, "run fleetd init again");
    return undefined;
  }
  list.done("GitHub", `connected as ${got.login}`);
  return got.identity;
}

/** The hub machine's setup, from where it listens to the summary. */
export async function hubSteps(opts: InitOptions, ui: Ui, list: Checklist): Promise<number> {
  const net = await tailnet();
  const [listen, url] = await reachability(opts, ui, list, net, await lanIpv4());
  const summary: Summary = { hub: url, workers: [] };
  // No systemd or launchd here (a container, WSL without systemd): fleetd runs the workspace and this machine's node
  // itself, in the background, rather than leaving them to the person. --no-service still leaves them to the person.
  const background = opts.withService && !serviceHere();
  list.sectionHeader("Logins");
  // A hub set up before may hold a Claude account of its own: then no machine needs claude logged in.
  const account = opts.previous === undefined ? undefined : hubClaudeAccount(opts.home);
  const claudeHere = await hubClaude(opts, ui, list, account);
  const ghOk = ghCheck(list);
  await toolsCheck(list);
  let [identity, derived] = await commitIdentity(opts, list, ghOk);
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
  let added: string[] = [];
  let idle: string[] = [];
  if (hubUp) {
    // GitHub's one trip needs the workspace running, and its account is the author the nodes below start with.
    if (derived && (await linkedIdentity(opts.home).catch(() => undefined)) === undefined) {
      const fromGithub = await githubTrip(opts, ui, list);
      if (fromGithub !== undefined) {
        identity = fromGithub;
        rewriteIdentity(opts.home, identity);
      }
    }
    const [local, ids, byHand] = await workers(opts, ui, list, net, claudeHere, account, background);
    summary.workers = [...ids, ...byHand];
    [added, idle] = [ids, byHand];
    list.sectionHeader("Your first bot");
    const project = await firstProject(opts, ui, list, local, ghOk);
    if (project !== undefined) summary.project = project;
  } else {
    list.skipped("workers", "need the workspace running");
    list.sectionHeader("Your first bot");
    list.skipped("bot", "needs the workspace running");
  }
  list.sectionHeader("App");
  // A pairing code only for a workspace that runs: one minted for a workspace that failed named an address (the
  // default 127.0.0.1) where nothing answers.
  let paired = false;
  if (hubUp) paired = await app(opts, ui, list, summary);
  else list.skipped("app", "pairs once the workspace runs");
  if (hubUp) {
    await awaitRunnerChecks(opts, list, added);
    await setupSteps(opts, ui, list, idle);
  }
  finish(list, summary, paired);
  return list.failures().length > 0 ? 1 : 0;
}

/** setup.json's author replaced by GitHub's, still derived. */
function rewriteIdentity(home: string, identity: GitIdentity) {
  try {
    const setup = readSetup(home);
    if (setup === undefined) return;
    writeSetup(home, { ...setup, gitIdentity: identity, gitIdentityDerived: true } as SetupState);
  } catch {}
}
