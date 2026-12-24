// `fleetd init` and `fleetd uninstall`. `init` without a terminal and without
// --yes (or --join) only sets up the hub, as scripts expect: setup.json, and unless --no-service the user service
// that runs it. The wizard (a terminal, --yes, --join, --step) is listed as not ported in PORT_MAP.md.
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { NotImplemented } from "../../shared/errors.ts";
import { fleetdDir, relocated } from "../../shared/home.ts";
import { settingsPath } from "../../shared/settings_path.ts";
import { ArgError, parse } from "../args.ts";
import { type Failure, type GitIdentity, ioMessage, isLiveHubHome, isNoreply, liveHubRefusal, mkdirPrivate, parseGitIdentity, readSetup, resolveHome, type SetupState, writeSetup } from "../common.ts";
import { leave } from "./leave.ts";
import { keyDir, VaultKeys } from "../../hub/vault/keys.ts";
import { machineLayout, machineLayoutAt, planMachineRemove } from "./machine_plan.ts";
import { damagedDatabase, logEnd, refusal } from "./why_down.ts";
import { currentExe, DEFAULT_LISTEN, listeners, localDirs, localPlatform, localUid, parseListen, type Platform, type Probe, probeListen, processesHolding, say, SETUP_USAGE } from "./shared.ts";
import { type InitOptions, joinedHere, openStep, run } from "./wizard.ts";
import { foreignUnit, managerDropIn, renderUnit, ServiceManager, type ServiceSpec, systemdName, undoManagerScript, unitPath } from "./units.ts";

const STEPS = ["address", "machines", "claude", "github", "onepassword", "people", "mac"];

function fail(message: string): number {
  say(`fleetd: ${message}`);
  return 1;
}
function usage(message: string): number {
  say(`fleetd: ${message}\n\nusage:\n${SETUP_USAGE}`);
  return 2;
}

/** Runs `command` with /bin/sh, `log` hearing it first. Throws the failure's words. */
async function sh(command: string, log: (line: string) => void) {
  log(`  $ ${command}`);
  const proc = Bun.spawn(["/bin/sh", "-c", command], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`${command} failed (exit ${code}): ${stderr.trim()}`);
}

function serviceFailure(said: string): string {
  const at = said.indexOf("): ");
  const why = at < 0 ? "" : said.slice(at + 3).trim();
  return why === "" ? "service didn't start" : `service didn't start: ${why}`;
}

/** This machine was booted with systemd and has systemctl, as the user services need (sd_booted's own test). */
export const systemdHere = () => existsSync("/run/systemd/system") && Bun.which("systemctl") !== null;

/** A service manager fleetd's services run under here: launchd on macOS, systemd on Linux. Without one (a container,
 * WSL without systemd), `fleetd init` starts the workspace and node itself, in the background. */
export const serviceHere = () => process.platform === "darwin" || (process.platform === "linux" && systemdHere());

/** The hub service runs this very binary. */
export function hubServiceSpec(home: string, listen: string, exe: string, path: string, userHome: string): ServiceSpec {
  return {
    role: "hub",
    description: "fleetd workspace",
    program: [exe, "hub", "start", "--home", home, "--listen", listen],
    env: [
      ["HOME", userHome],
      ["PATH", path],
      ["LANG", "C.UTF-8"],
    ],
    workingDirectory: home,
    logPath: `${home}/hub.log`,
  };
}

type Unit = "missing" | "same" | "changed";
type HubAction = "install" | "keep" | "by_hand" | "not_running" | Failure;

/** What holds the hub's address when something else does: the program seen listening there (`by`, "nginx (pid
 * 812)"), and the command that moves the hub to a free port on the same address (`move`). */
export type Busy = { by?: string; move?: string };

/** What `fleetd init` does about the hub, from what it found. */
export function hubAction(
  withService: boolean,
  unit: Unit,
  holders: number[],
  probe: Probe,
  listen: string,
  home: string,
  taken: Busy = {},
): HubAction {
  const pids = holders.join(", ");
  // Never onto another address: a hub on the LAN or the tailnet moved to 127.0.0.1 is out of its devices' reach.
  // --no-service has no service to start again by itself, and the move keeps --no-service.
  const move = `${taken.move ?? `fleetd init --listen ${listen.slice(0, listen.lastIndexOf(":") + 1)}<free port>`}${withService ? "" : " --no-service"}`;
  const busy = (what: string): Failure => ({
    message: `${listen} is in use by ${what}${taken.by === undefined ? "" : `: ${taken.by}`}`,
    fix: `${withService ? "stop it, and the workspace's service starts again by itself within seconds" : "stop it, then run fleetd init --no-service again"}; or move the workspace to another port on the same address: ${move} (paired devices then reach it there)`,
  });
  const held = holders.length > 0;
  // A program seen on the port that isn't this home's hub: so whatever this hub's service does (it starts again every
  // 5 s, and may hold its database just then), it can't listen there.
  if (probe === "other" && taken.by !== undefined) return busy("something else");
  if (withService && held && unit === "missing") {
    return {
      message: `a workspace started by hand runs on ${home} (pid ${pids})`,
      fix: `stop it (kill ${pids}), then run fleetd init again; or keep running it yourself: fleetd init --no-service`,
    };
  }
  if (withService && held && probe === "hub" && unit === "same") return "keep";
  if (withService && held) return "install";
  if (!withService && held && probe === "hub") return "by_hand";
  if (!withService && held) {
    return {
      message: `a workspace runs on ${home} (pid ${pids}) but does not answer at ${listen}`,
      fix: `run fleetd init --no-service --listen <the address it listens on>, or stop it (kill ${pids})`,
    };
  }
  if (probe === "free") return withService ? "install" : "not_running";
  return busy(probe === "hub" ? "another fleetd workspace" : "something else");
}

/** Who holds `listen` besides this fleet's hub (`hubs`, the processes with its database open), and the first free port after it on the same host, as `fleetd init`
 * would be told to move there (with `url`'s port moved along when it was the same). */
async function taken([host, port]: [string, number], url: string, hubs: number[]): Promise<Busy> {
  const held = listeners(port).filter((l) => l.pid !== process.pid && !hubs.includes(l.pid));
  const by = held.length === 0 ? undefined : held.map((l) => `${l.name || "a program"} (pid ${l.pid})`).join(", ");
  let free = port + 1;
  while (free < port + 20 && (await probeListen([host, free])) !== "free") free++;
  if (free >= port + 20) return by === undefined ? {} : { by };
  const h = host.includes(":") ? `[${host}]` : host;
  let move = `fleetd init --listen ${h}:${free}`;
  try {
    const u = new URL(url);
    if (u.port === String(port)) {
      u.port = String(free);
      move += ` --url ${u.toString().replace(/\/$/, "")}`;
    }
  } catch {}
  return { ...(by === undefined ? {} : { by }), move };
}

export type HubPlan = {
  home: string;
  listen: string;
  url: string;
  identity?: GitIdentity;
  /** The author was derived, not given with --git-identity (setup.json's gitIdentityDerived). */
  derived?: boolean;
  withService: boolean;
  /** No service manager here: started in the background, its pid in hub.pid, when it isn't running yet. */
  background?: boolean;
  restart: boolean;
};

/** The workspace started in the background, as its service would run it; resolves once it answers. Throws a Failure. */
async function startHubInBackground(plan: HubPlan, listen: [string, number]): Promise<void> {
  let exe: string;
  try {
    exe = currentExe();
  } catch (error) {
    throw { message: (error as Error).message, fix: "run fleetd init again" } satisfies Failure;
  }
  const spec = hubServiceSpec(plan.home, plan.listen, exe, `${dirname(exe)}:${process.env.PATH ?? ""}`, localDirs().home);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("FLEETD_JOIN")) env[k] = v;
  for (const [k, v] of spec.env) env[k] = v;
  let proc: ReturnType<typeof Bun.spawn>;
  const before = logEnd(spec.logPath);
  try {
    const fd = openSync(spec.logPath, "a");
    proc = Bun.spawn(spec.program, { cwd: plan.home, env, stdin: "ignore", stdout: fd, stderr: fd, detached: true });
    proc.unref();
    writeFileSync(join(plan.home, "hub.pid"), `${proc.pid}\n`);
  } catch (error) {
    throw { message: `the workspace didn't start: ${ioMessage(error)}`, fix: "run fleetd init again" } satisfies Failure;
  }
  const deadline = Date.now() + 30_000;
  while ((await probeListen(listen)) !== "hub") {
    if (proc.exitCode !== null || Date.now() > deadline) {
      const why = refusal(spec.logPath, before);
      if (why !== undefined) throw { message: `the workspace didn't start: ${why.message}`, fix: why.fix } satisfies Failure;
      throw { message: `the workspace didn't start; its log is ${spec.logPath}`, fix: "run fleetd init again" } satisfies Failure;
    }
    await Bun.sleep(250);
  }
}

/** The hub home, setup.json and, unless --no-service, the user service that runs the hub; how the hub runs now. */
export async function installHub(plan: HubPlan, log: (line: string) => void): Promise<string> {
  const failure = (message: string): Failure => ({ message, fix: "fix the cause above, then run fleetd init again" });
  const listen = parseListen(plan.listen);
  if (!listen) throw { message: `--listen must be host:port, got '${plan.listen}'`, fix: "fleetd init --listen 127.0.0.1:4790" } satisfies Failure;
  const platform = localPlatform();
  if (plan.withService && platform === undefined) {
    throw {
      message: `fleetd runs the workspace as a systemd or launchd service, not on ${process.platform}`,
      fix: "fleetd init --no-service, then run fleetd workspace start yourself",
    } satisfies Failure;
  }
  // Said before a unit is written: systemctl's own "not found" pointed at systemctl again. (`fleetd init` in a terminal
  // starts it in the background instead: plan.background.)
  if (plan.withService && platform === "linux" && !systemdHere()) {
    throw {
      message: "this machine has no systemd to run the workspace as a service (a container, or WSL without systemd)",
      fix: "run fleetd init --no-service, then start the workspace and fleetd's agent service with the commands it prints",
    } satisfies Failure;
  }
  const dirs = localDirs();
  const unitFile = platform === undefined ? undefined : unitPath(platform, dirs, "hub");
  let exe: string;
  try {
    exe = currentExe();
  } catch (error) {
    throw failure((error as Error).message);
  }
  const path = `${dirname(exe)}:${process.env.PATH ?? ""}`;
  const spec = hubServiceSpec(plan.home, plan.listen, exe, path, dirs.home);
  const text = platform === undefined ? undefined : renderUnit(platform, spec);
  let existing: string | undefined;
  try {
    existing = unitFile === undefined ? undefined : readFileSync(unitFile, "utf8");
  } catch {}
  const unit: Unit = existing === undefined ? "missing" : existing === text ? "same" : "changed";
  if (plan.withService && foreignUnit(existing, plan.home) && unitFile !== undefined) {
    throw { message: `${unitFile} runs another fleet's workspace`, fix: "pass --no-service to run the workspace yourself" } satisfies Failure;
  }
  const holders = processesHolding(join(plan.home, "hub.sqlite"));
  const probe = await probeListen(listen);
  let action = hubAction(plan.withService, unit, holders, probe, plan.listen, plan.home, probe === "free" ? {} : await taken(listen, plan.url, holders));
  if (typeof action === "object") throw action;
  if (action === "keep" && plan.restart) action = "install";
  // Nothing starts it on a damaged database, and nothing here repairs one: said before anything is written.
  const damaged = holders.length === 0 ? damagedDatabase(plan.home) : undefined;
  if (damaged !== undefined) throw damaged;
  try {
    mkdirPrivate(plan.home);
    let machines: SetupState["machines"] = {};
    try {
      machines = readSetup(plan.home)?.machines ?? {};
    } catch {}
    writeSetup(plan.home, {
      listen: plan.listen,
      url: plan.url,
      ...(plan.identity === undefined ? {} : { gitIdentity: plan.identity }),
      // Kept by writeSetup once cli/common.ts knows the field.
      ...(plan.identity !== undefined && plan.derived === true ? { gitIdentityDerived: true } : {}),
      machines,
    } as SetupState);
  } catch (error) {
    throw failure((error as Error).message);
  }
  if (action === "keep") return `runs as a service and answers at ${plan.listen}`;
  if (plan.background && action === "by_hand") return `runs in the background and answers at ${plan.listen}`;
  if (action === "by_hand") return `answers at ${plan.listen}; you run it yourself`;
  if (plan.background && action === "not_running") {
    await startHubInBackground(plan, listen);
    return `runs in the background and answers at ${plan.listen}`;
  }
  if (action === "not_running") {
    return `not started; run it yourself with: fleetd workspace start --home ${plan.home} --listen ${plan.listen}`;
  }
  try {
    mkdirSync(dirname(unitFile!), { recursive: true });
    writeFileSync(unitFile!, text!);
  } catch (error) {
    throw failure(`cannot write ${unitFile}: ${ioMessage(error)}`);
  }
  log(`${unit === "same" ? "kept" : "wrote"} ${unitFile}`);
  const before = logEnd(spec.logPath);
  try {
    await sh(new ServiceManager(platform!, localUid(), () => unitFile!).restart("hub", unit === "changed"), log);
  } catch (error) {
    throw {
      message: serviceFailure((error as Error).message),
      fix:
        platform === "linux"
          ? `systemctl --user status ${systemdName("hub")} shows why. Without a user systemd (a container, WSL), fleetd init --no-service prints how to run the workspace yourself`
          : `see ${spec.logPath}`,
    } satisfies Failure;
  }
  const deadline = Date.now() + 30_000;
  while ((await probeListen(listen)) !== "hub") {
    // Its service starts it again and again: a port still held gets the whole wait, its data won't mend itself.
    const why = refusal(spec.logPath, before);
    if (why !== undefined && (why.message.includes("database") || Date.now() > deadline)) {
      throw { message: `the workspace doesn't start: ${why.message}`, fix: why.fix } satisfies Failure;
    }
    if (Date.now() > deadline) {
      throw {
        message: `the workspace service did not answer at ${plan.listen} within 30 s`,
        fix: `read ${spec.logPath} for why, then run fleetd init again`,
      } satisfies Failure;
    }
    await Bun.sleep(500);
  }
  return `runs as a service and answers at ${plan.listen}`;
}


/** Where a join's one-time code may come instead of --code: a process's environment is its own user's to read, while
 * its arguments are any user's on the machine (ps). The join lines put it there. */
export const JOIN_CODE_ENV = "FLEETD_JOIN_CODE";

/** `fleetd init`'s options; a join's code from --code, else from FLEETD_JOIN_CODE, which is then taken out of `env` so
 * nothing this starts inherits it. */
export function initOptions(argv: string[], env: Record<string, string | undefined> = process.env): InitOptions | number {
  const v = parse(argv, {
    options: {
      listen: "str",
      url: "str",
      "git-identity": "str",
      "no-service": "bool",
      yes: "bool",
      join: "str",
      code: "str",
      "machine-id": "str",
      rejoin: "bool",
      mac: "bool",
      "claude-config-dir": "str",
      step: "str",
    },
    positionals: false,
  });
  if (v instanceof ArgError) return usage(v.message);
  const home = resolveHome();
  let previous: SetupState | undefined;
  try {
    previous = readSetup(home);
  } catch (error) {
    return fail((error as Error).message);
  }
  const listen = v.str("listen");
  if (listen !== undefined && !parseListen(listen)) return usage(`--listen must be host:port, got '${listen}'`);
  const url = v.str("url");
  if (url !== undefined && !URL.canParse(url)) {
    return usage(`--url must be the workspace's address, e.g. https://devbox.tailnet.ts.net, got '${url}'`);
  }
  const idText = v.str("git-identity");
  const identity = idText === undefined ? undefined : parseGitIdentity(idText);
  if (idText !== undefined && identity === undefined) {
    return usage(`--git-identity must look like "Name <email>", got '${idText}'`);
  }
  const fromEnv = env[JOIN_CODE_ENV]?.trim() || undefined;
  delete env[JOIN_CODE_ENV];
  const [joinHub, code] = [v.str("join"), v.str("code") ?? (v.str("join") === undefined ? undefined : fromEnv)];
  if ((joinHub === undefined) !== (code === undefined)) {
    return usage(`--join and its code go together: both are in what fleetd pair --worker prints (the code in ${JOIN_CODE_ENV} or --code)`);
  }
  if (v.flag("mac") && joinHub === undefined) {
    return usage("--mac goes with --join and --code: the line Add machine › A Mac for agents shows");
  }
  const step = v.str("step");
  if (step !== undefined && !STEPS.includes(step)) return usage(`--step takes one of ${STEPS.join(", ")}, got '${step}'`);
  return {
    home,
    ...(previous ? { previous } : {}),
    ...(listen !== undefined ? { listen } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(identity ? { identity } : {}),
    withService: !v.flag("no-service"),
    yes: v.flag("yes"),
    ...(joinHub !== undefined ? { join: [joinHub, code!] as [string, string] } : {}),
    ...(step !== undefined ? { step } : {}),
    ...(v.str("machine-id") === undefined ? {} : { machineId: v.str("machine-id")! }),
    rejoin: v.flag("rejoin"),
    mac: v.flag("mac"),
    ...(v.str("claude-config-dir") === undefined ? {} : { claudeConfigDir: v.str("claude-config-dir")! }),
  };
}

/** Without a terminal and without --yes: only the hub, so scripts see no prompt. */
async function initPlain(opts: InitOptions): Promise<number> {
  const listen = opts.listen ?? opts.previous?.listen ?? DEFAULT_LISTEN;
  const url = opts.url ?? opts.previous?.url ?? `http://${listen}`;
  const { deriveIdentity, derivedIn } = await import("./hub_wizard.ts");
  // A person's own author stays; one fleetd derived is derived again, as the GitHub account may be connected since.
  const kept = opts.identity ?? (derivedIn(opts.previous) ? undefined : opts.previous?.gitIdentity);
  const identity = kept ?? (await deriveIdentity(opts.home, Bun.which("gh") !== null));
  const derived = kept === undefined;
  const background = opts.withService && !serviceHere();
  say(`workspace home ${opts.home}`);
  say(`commit author ${identity.name} <${identity.email}>${isNoreply(identity) || derived ? "" : " (not a GitHub noreply address: commits in public repos will show it)"}`);
  try {
    const how = await installHub(
      { home: opts.home, listen, url, identity, derived, withService: opts.withService && !background, background, restart: false },
      say,
    );
    say(`the workspace ${how}`);
  } catch (f) {
    const failure = f as Failure;
    if (typeof failure?.message !== "string" || f instanceof Error) throw f;
    return fail(`${failure.message}. Fix: ${failure.fix}`);
  }
  say("next: run fleetd init in a terminal to add workers, a first bot and the desktop app (fleetd init --yes takes every default)");
  return 0;
}


export async function initCommand(argv: string[]): Promise<number> {
  const opts = initOptions(argv);
  if (typeof opts === "number") return opts;
  if (isLiveHubHome(opts.home)) return fail(liveHubRefusal("fleetd init"));
  const terminal = process.stdin.isTTY === true && process.stderr.isTTY === true;
  if (opts.step !== undefined) return openStep(opts, opts.step, terminal && !opts.yes);
  // A worker that joined by itself is repaired, even from a script; only a fresh machine gets the plain hub setup.
  const joinedWorker = opts.previous === undefined && joinedHere() !== undefined;
  if (opts.yes || terminal || opts.join !== undefined || joinedWorker) return run(opts, terminal && !opts.yes);
  return initPlain(opts);
}

/** `fleetd uninstall`: everything fleetd runs on this machine stops and goes, its data stays (`--purge` deletes it).
 * What fleetd downloaded and installed goes too, and the settings it changed are put back (leave.ts).
 * The node first, with the agents it left running, then the hub. A machine still running this hub's node elsewhere is
 * named, with the line that removes fleetd there. Last, once no fleetd service is left, the root drop-in setup wrote for
 * the user's service manager, with linger when fleetd turned that on: where nobody is logged in (a container's shell),
 * that ends the user's service manager and, with it, the terminal this runs in. */
export async function uninstallCommand(argv: string[]): Promise<number> {
  const services = { removed: false };
  const code = await takeAway(argv, services);
  if (services.removed) await removeManagerDropIn();
  return code;
}

/** All of `fleetd uninstall` but its last step; `services` says whether one of this home's was removed. */
async function takeAway(argv: string[], services: { removed: boolean }): Promise<number> {
  const v = parse(argv, { options: { purge: "bool" }, positionals: false });
  if (v instanceof ArgError) return usage(v.message);
  const purge = v.flag("purge");
  const home = resolveHome();
  if (isLiveHubHome(home)) return fail(liveHubRefusal("fleetd uninstall"));
  let state: SetupState | undefined;
  try {
    state = readSetup(home);
  } catch (error) {
    return fail((error as Error).message);
  }
  const platform = localPlatform();
  if (platform !== undefined) {
    const node = await removeNode(platform, purge, state === undefined);
    if (typeof node === "number") return node;
    services.removed = node.removed;
    const file = unitPath(platform, localDirs(), "hub");
    let existing: string | undefined;
    try {
      existing = readFileSync(file, "utf8");
    } catch {}
    if (foreignUnit(existing, home)) {
      say(`left ${file} alone: it runs another fleet's workspace, not the one in ${home}`);
    } else if (existing !== undefined) {
      const uid = localUid();
      try {
        await sh(new ServiceManager(platform, uid, () => file).remove("hub"), () => {});
      } catch (error) {
        return fail((error as Error).message);
      }
      try {
        rmSync(file);
      } catch (error) {
        return fail(`cannot remove ${file}: ${ioMessage(error)}`);
      }
      say(`stop and remove the workspace service (${file})`);
      services.removed = true;
      if (platform === "linux") await sh(`XDG_RUNTIME_DIR=/run/user/${uid} systemctl --user daemon-reload`, () => {}).catch(() => {});
    } else if (state !== undefined || existsSync(home)) {
      say(`no workspace service at ${file}`);
    }
  }
  const byHand = await stopByHand(home);
  if (byHand !== undefined) return fail(byHand);
  leaveMachine();
  const elsewhere = Object.entries(state?.machines ?? {})
    .filter(([, r]) => r.local !== true)
    .map(([id]) => id);
  if (elsewhere.length > 0) {
    say(
      `${elsewhere.join(", ")} still ${elsewhere.length === 1 ? "runs" : "run"} agents for this workspace: on each, run ${UNINSTALL_LINE} (or remove it from here first: fleetd machine remove <id>)`,
    );
  }
  if (!purge) {
    if (state !== undefined || existsSync(join(home, "hub.sqlite"))) say(`kept the workspace's data in ${home}; fleetd init starts it again, --purge deletes it`);
    return 0;
  }
  // A worker or a laptop has no hub to delete.
  if (!existsSync(home)) return 0;
  if (!existsSync(join(home, "hub.sqlite")) && state === undefined) {
    return fail(`${home} does not look like a workspace home (no hub.sqlite or setup.json); not deleting it`);
  }
  const holders = processesHolding(join(home, "hub.sqlite"));
  if (holders.length > 0) return fail(`a workspace still runs on ${home} (pid ${holders.join(", ")}); stop it before --purge`);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch (error) {
    return fail(`cannot delete ${home}: ${ioMessage(error)}`);
  }
  say(`deleted ${home}`);
  // The vault's key sits beside the home, not in it: with an old copy of the database it would open every item.
  const keys = new VaultKeys(keyDir(home));
  try {
    if (await keys.destroy()) say(`deleted the vault's key in ${keys.dir}`);
  } catch (error) {
    return fail(`cannot delete the vault's key in ${keys.dir}: ${ioMessage(error)}`);
  }
  return 0;
}

/** What fleetd downloaded and changed on this machine, taken back (leave.ts). Another workspace's fleetd here, in its own
 * dir, shares the person's Claude Code and its settings: those stay while it is there. */
function leaveMachine() {
  const { home, configHome } = localDirs();
  const fleetd = relocated();
  const layout = fleetd === undefined ? machineLayout(home) : machineLayoutAt(home, fleetd);
  const platform = localPlatform();
  const units = platform === undefined ? [] : (["hub", "node"] as const).map((role) => unitPath(platform, { home, configHome }, role));
  const other = fleetd === undefined ? [] : ["hub", "node"].map((d) => join(home, ".fleetd", d));
  leave(fleetdDir(), layout.nodeHome, home, [...units, ...other].some((p) => existsSync(p)), say);
}

/** What fleetd started by hand on this machine (no systemd: fleetd workspace start and fleetd node run, as init
 * prints), which no service stops: the workspace on `home`, and this machine's node with the agents it left running,
 * stopped as their services would be, and said. Only fleetd's own processes, never another program that has the
 * workspace's database open. Why it couldn't, or undefined. */
async function stopByHand(home: string): Promise<string | undefined> {
  const ours = (pid: number) => {
    try {
      return readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, "") === process.execPath;
    } catch {
      return false;
    }
  };
  const fleetd = relocated();
  const layout = fleetd === undefined ? machineLayout(localDirs().home) : machineLayoutAt(localDirs().home, fleetd);
  const nodes = () => handStartedNodes(layout.nodeHome, fleetd === undefined).filter(ours);
  const held = () => processesHolding(join(home, "hub.sqlite")).filter(ours);
  for (const [what, find] of [
    ["the fleetd agent service you started yourself", nodes],
    ["the workspace you started yourself", held],
  ] as const) {
    const pids = find();
    if (pids.length === 0) continue;
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {}
    }
    for (let i = 0; i < 20 && find().length > 0; i++) await Bun.sleep(500);
    const left = find();
    if (left.length > 0) return `${what} still runs (pid ${left.join(", ")}). Fix: kill -9 ${left.join(" ")}, then run fleetd uninstall again`;
    say(`stopped ${what} (pid ${pids.join(", ")})`);
    // Its agents' session hosts outlive the node on purpose, as with its service (machine_plan.ts planMachineRemove).
    const hosts = join(layout.nodeHome, "hosts");
    if (find === nodes && existsSync(hosts)) {
      Bun.spawnSync([process.execPath, "session-host", "stop-all", hosts], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    }
  }
  return undefined;
}

/** The pids of `fleetd node run` processes on `nodeHome`, by their command lines: its --home, or none when `nodeHome` is
 * the default one. */
export function handStartedNodes(nodeHome: string, isDefault: boolean, proc = "/proc"): number[] {
  let names: string[];
  try {
    names = readdirSync(proc);
  } catch {
    return [];
  }
  const out: number[] = [];
  for (const name of names) {
    if (!/^[0-9]+$/.test(name) || Number(name) === process.pid) continue;
    let args: string[];
    try {
      args = readFileSync(`${proc}/${name}/cmdline`, "utf8").split("\0").filter((a) => a !== "");
    } catch {
      continue;
    }
    if (args[1] !== "node" || args[2] !== "run") continue;
    const at = args.indexOf("--home");
    const given = at >= 0 ? args[at + 1] : args.find((a) => a.startsWith("--home="))?.slice(7);
    if (given === undefined ? isDefault : given === nodeHome) out.push(Number(name));
  }
  return out;
}

/** What removes fleetd from a machine, as a person pastes it there. */
export const UNINSTALL_LINE = "curl -fsSL https://fleetd.sh | sh -s -- --uninstall";

/** This machine's node, as `machine remove` undoes it (machine_plan.ts planMachineRemove): its service stopped and
 * removed, the agents it left running stopped, and with `purge` its files deleted. A worker that joined by itself
 * (`worker`, no hub here) says where the hub still lists it. Whether a service was removed, or the exit code of a step
 * that failed. */
async function removeNode(platform: Platform, purge: boolean, worker: boolean): Promise<{ removed: boolean } | number> {
  const dirs = localDirs();
  const fleetd = relocated();
  const layout = fleetd === undefined ? machineLayout(dirs.home) : machineLayoutAt(dirs.home, fleetd);
  const file = unitPath(platform, dirs, "node");
  let text: string | undefined;
  try {
    text = readFileSync(file, "utf8");
  } catch {}
  if (text !== undefined && foreignUnit(text, layout.nodeHome)) {
    say(`left ${file} alone: it runs fleetd for another workspace`);
    return { removed: false };
  }
  if (text === undefined && !(purge && existsSync(layout.nodeHome))) return { removed: false };
  let joined: { hub?: unknown; machineId?: unknown } | undefined;
  try {
    joined = JSON.parse(readFileSync(layout.nodeConfig, "utf8"));
  } catch {}
  const steps = planMachineRemove(platform, dirs.home, fleetd, dirs.configHome, localUid(), text !== undefined, purge);
  for (const [i, step] of steps.entries()) {
    const proc = Bun.spawn(["/bin/sh", "-c", step.command], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    if (code !== 0) {
      const rest = steps.slice(i).map((s) => `    ${s.command}`);
      return fail(`couldn't ${step.title} (exit ${code}): ${stderr.trim()}. Fix: run the remaining steps yourself:\n${rest.join("\n")}`);
    }
    if (step.title.startsWith("forget")) continue;
    say(`${step.title}${i === 0 ? ` (${file})` : ""}${stdout.trim() === "" ? "" : `: ${stdout.trim()}`}`);
  }
  if (!purge && existsSync(layout.nodeHome)) say(`kept the agents' folders and logs in ${layout.nodeHome}; --purge deletes them`);
  if (worker && typeof joined?.hub === "string" && typeof joined.machineId === "string") {
    say(`the workspace at ${joined.hub} still lists ${joined.machineId}: an admin removes it there, in ${settingsPath("Machines")}`);
  }
  return { removed: text !== undefined };
}

/** The drop-in setup writes as root so systemd starts the user's service manager again (units.ts keepManagerScript),
 * and linger when fleetd turned that on: undone once no fleetd service is left, as root where that needs no password,
 * else said with the one command. Only by an uninstall that removed one of this home's services: another fleet on this
 * machine (its own fleetd dir), or a throwaway HOME (tests, the docs' captures), shares the user and leaves them. */
async function removeManagerDropIn(): Promise<void> {
  if (localPlatform() !== "linux" || relocated() !== undefined) return;
  const dirs = localDirs();
  if ((["hub", "node"] as const).some((role) => existsSync(unitPath("linux", dirs, role)))) return;
  const uid = localUid();
  const file = managerDropIn(uid);
  let dropIn: string;
  try {
    dropIn = readFileSync(file, "utf8");
  } catch {
    return;
  }
  // As the probe names the user (machine_plan.ts): userInfo() can't always.
  const user = Bun.spawnSync(["id", "-un"], { stdin: "ignore", stderr: "ignore" }).stdout.toString().trim() || userInfo().username;
  const script = undoManagerScript(user, uid, dropIn);
  const linger = script.includes("disable-linger");
  const what = `${file}${linger ? ` and linger for ${user}` : ""}`;
  // A machine without sudo (a container, a user root made) has none to ask.
  const sudo = Bun.which("sudo") !== null && Bun.spawnSync(["sudo", "-n", "true"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exitCode === 0;
  const asRoot = uid === 0 ? "" : sudo ? "sudo -n " : undefined;
  if (asRoot !== undefined) await sh(`${asRoot}sh -c "${script}"`, () => {}).catch(() => {});
  // logind keeps linger as a file per user.
  const undone = !existsSync(file) && !(linger && existsSync(`/var/lib/systemd/linger/${user}`));
  say(undone ? `removed ${what}` : `left ${what}, which only root can remove: sudo sh -c "${script}"`);
  if (!linger) say(`linger stays on for ${user}, as fleetd didn't turn it on; sudo loginctl disable-linger ${user} turns it off`);
}
