// The simulators agents get. The node makes one golden simulator in its set
// (the newest iOS runtime, a plain iPhone), boots it once and lets it settle, has agent-device build its XCTest runner
// against it, and shuts it down: `simctl clone` copies only a simulator that is shut down. Each agent gets a clone of
// it in CoreSimulator's default set (simctl.ts `defaultSet`, where Instruments finds it), booted ahead of time in a
// warm pool with agent-device's runner already started in it (from an agent-device home
// made for that clone alone), and the clone is deleted with everything done in it, its home too, when it is given
// back; the pool clones, boots and starts the next behind it. No clone is lent twice.
// The pool keeps up to `slots` warm, of the kinds (device type and runtime) agents start most (demand.ts). A kind
// other than the golden's gets a template in the node's set, made from nothing once (booted, settled, shut down), so
// its clones boot in seconds like the golden's rather than through a first boot.
import { readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { mkdirPrivate } from "../../config.ts";
import { writeAtomic } from "../../secrets/files.ts";
import { daemonPid, findAgentDevice, install as installAgentDevice, VERSION } from "../agent_device.ts";
import { Demand, gaps, type Kind, kindKey, kindName, plan } from "./demand.ts";
import { cloneName, defaultSet, isPlainIphone, ownClone, pick, scale, Simctl, type Device } from "./simctl.ts";
import { binDir, builtXctestrun, cachedXctestrun, findWrapper, installWrapper, iosDir, runnerSdk, SET_ENV, setDir, writeDevice } from "./wrapper.ts";

/** How long an agent's own agent-device gives its XCTest runner to start (session.rs `RUNNER_START`). */
export const RUNNER_START = 300_000;
/** A clone of a settled simulator boots in seconds on a Mac; this allows a loaded one. */
export const BOOT_TIMEOUT = 300_000;
/** How long startRunner gives a clone's runner: agent-device's whole start, and a minute for it to exit. */
const RUNNER_START_MAX = RUNNER_START + 60_000;
/** How long a start that found none warm keeps one booted for it: `mac sim start` asks again within 2 minutes to keep
 * its place in line. */
const ASKED_FOR = 300_000;
/** A simulator of a type the agent named boots from nothing (a first boot), within the agent's wait for `mac`'s answer. */
export const OWN_BOOT = 150_000;
/** The golden's first boot: it migrates data and builds caches. */
const FIRST_BOOT = 600_000;
/** agent-device's runner builds with xcodebuild: minutes on a laptop. */
const RUNNER_BUILD = 1_500_000;
/** How long one of TOOLCHAIN's reads may take, cold, before the golden is made. */
const TOOLCHAIN_READ = 300_000;
/** What agent-device reads of Xcode before it builds or starts its runner: read first, while the Mac is quiet. */
const TOOLCHAIN = [
  ["xcodebuild", "-version"],
  ["xcrun", "--sdk", "iphonesimulator", "--show-sdk-version"],
  ["xcrun", "--sdk", "iphonesimulator", "--show-sdk-build-version"],
];
/** How long agent-device's daemon may take to stop its runner and exit. */
const DAEMON_EXIT = 60_000;
/** How long the golden may take to settle before it is shut down anyway. */
const SETTLE_MAX = 600_000;
/** A simulator is settled once its processes together use less than this share of one core, SETTLED_SAMPLES running. */
const SETTLED_CPU = 25;
const SETTLED_SAMPLES = 3;
const SAMPLE_EVERY = 5_000;
/** After a boot fails the pool waits this long before the next, doubling with each failure in a row up to BACKOFF_MAX. */
const BACKOFF_FIRST = 60_000;
export const BACKOFF_MAX = 30 * 60_000;
/**
 * How many boots the pool runs at once: one. A booting simulator isn't idle: its hundreds of iOS daemons start together,
 * and on the agents' Mac (12 cores) one took about 28 s alone, about 45 s with two at once and about 70 s with three, so
 * the start waiting for the first of them waited longest (5 starts back to back: worst 33 s one at a time, 48 s two at
 * once, 70 s up to four). A burst is met by the warm ones (WARM_DEFAULT) instead, and a boot a start waits for goes
 * first: one ahead of any start gives way to it.
 */
export const BOOTS_AT_ONCE = 1;
/** What a boot is guessed to take before one has been timed. */
const BOOT_GUESS = 30_000;
/** The shortest wait a start is told. */
const WAIT_MIN = 5_000;

export const GOLDEN_NAME = "fleetd-golden";

export const shortId = () => [...crypto.getRandomValues(new Uint8Array(4))].map((b) => b.toString(16).padStart(2, "0")).join("");

/** The golden simulator, as `<node home>/device/ios/golden.json` keeps it once made. */
export type Golden = {
  udid: string;
  runtime: string;
  /** "iOS 27.0". */
  runtimeName: string;
  deviceType: string;
  /** "iPhone 17". */
  deviceTypeName: string;
  /** The screen's pixels per point. */
  scale: number;
  /** The agent-device release whose runner was built for it. */
  agentDevice: string;
  /** That runner's `.xctestrun`, which every agent's agent-device starts as it is. */
  xctestrun: string;
};

export const goldenPath = (home: string) => join(iosDir(home), "golden.json");

const isFile = (path: string) => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

/**
 * The golden, when it was made for the pinned agent-device, its runner is there, and it is of node.json's
 * `ios.deviceType` (`wanted`), or with none set a plain iPhone. A wrapper an older node wrote is written again.
 */
export function findGolden(home: string, wanted?: string): Golden | undefined {
  let golden: Golden;
  try {
    golden = JSON.parse(readFileSync(goldenPath(home), "utf8")) as Golden;
  } catch {
    return undefined;
  }
  const itsType = wanted !== undefined ? golden.deviceTypeName === wanted || golden.deviceType === wanted : isPlainIphone(golden.deviceTypeName ?? "");
  if (golden.agentDevice !== VERSION || !findAgentDevice(home) || !itsType || typeof golden.xctestrun !== "string") return undefined;
  try {
    const cached = cachedXctestrun(home);
    if (cached && cached !== golden.xctestrun) {
      golden.xctestrun = cached;
      writeAtomic(goldenPath(home), JSON.stringify(golden, null, 2));
    }
    if (!isFile(golden.xctestrun) && !runnerSdk(home, golden.xctestrun)) return undefined;
    if (!findWrapper(home, golden.xctestrun)) installWrapper(home, golden.xctestrun);
  } catch {
    return undefined;
  }
  return golden;
}

/** Runs `argv` to its end within `ms`: its exit code (null when it was killed), stdout and stderr. */
async function run(argv: string[], ms: number, env?: Record<string, string | undefined>): Promise<{ code: number | null; out: string; err: string }> {
  const child = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe", ...(env ? { env } : {}) });
  const timer = setTimeout(() => child.kill("SIGKILL"), ms);
  try {
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { code: child.signalCode ? null : code, out, err };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Makes the golden simulator, from nothing: whatever the node's set held goes first, and the node's own clones in the
 * default set (`clones`). `deviceType` names the device type to use (node.json's `ios.deviceType`); absent, a plain
 * iPhone.
 */
export async function prepare(
  home: string,
  deviceType?: string,
  simctl = new Simctl(setDir(home)),
  clones = new Simctl(defaultSet(), simctl.xcrun),
): Promise<Golden> {
  if (!findAgentDevice(home)) await installAgentDevice(home);
  const wrapper = installWrapper(home);
  const [runtime, type] = pick(await simctl.runtimes(), deviceType);
  await toolchain();
  rmSync(goldenPath(home), { force: true });
  // Every template goes with the set: each is made again from the new golden's Xcode when its kind is wanted.
  rmSync(templatesPath(home), { force: true });
  await clear(simctl);
  await clear(clones, [], (d) => ownClone(home, d.name));
  await clearHomes(home);
  const udid = await simctl.create(GOLDEN_NAME, type.identifier, runtime.identifier);
  let xctestrun: string;
  try {
    await simctl.boot(udid, FIRST_BOOT);
    await settle(udid);
    await buildRunner(home, wrapper, udid);
    await simctl.shutdown(udid);
    xctestrun = builtXctestrun(home);
    installWrapper(home, xctestrun);
  } catch (e) {
    await simctl.shutdown(udid).catch(() => {});
    await simctl.delete(udid).catch(() => {});
    throw e;
  }
  const golden: Golden = {
    udid,
    runtime: runtime.identifier,
    runtimeName: runtime.name,
    deviceType: type.identifier,
    deviceTypeName: type.name,
    scale: await scale(type),
    agentDevice: VERSION,
    xctestrun,
  };
  writeAtomic(goldenPath(home), JSON.stringify(golden, null, 2));
  return golden;
}

/** Reads TOOLCHAIN once, each to its end: what they say, and whether they fail, is agent-device's to report. */
async function toolchain(): Promise<void> {
  for (const argv of TOOLCHAIN) await run(argv, TOOLCHAIN_READ).catch(() => undefined);
}

/** Waits until the booted golden's processes go quiet, or SETTLE_MAX passes. */
async function settle(udid: string): Promise<void> {
  const started = Date.now();
  let quiet = 0;
  while (quiet < SETTLED_SAMPLES && Date.now() - started < SETTLE_MAX) {
    await Bun.sleep(SAMPLE_EVERY);
    const ps = await run(["ps", "-A", "-o", "pid=,ppid=,%cpu=,command="], 30_000).catch(() => undefined);
    const cpu = ps ? deviceCpu(ps.out, udid) : undefined;
    quiet = cpu !== undefined && cpu < SETTLED_CPU ? quiet + 1 : 0;
  }
}

/**
 * The CPU a simulator's processes use together, as `ps -A -o pid=,ppid=,%cpu=,command=` lists them: its `launchd_sim`
 * (whose arguments hold the simulator's data path, and so its udid) and everything under it.
 */
export function deviceCpu(ps: string, udid: string): number {
  const procs = ps.split("\n").flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(.*)$/.exec(line);
    return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), cpu: Number(m[3]), command: m[4]!.trim() }] : [];
  });
  const ours = procs.filter((p) => p.command.includes("launchd_sim") && p.command.includes(udid)).map((p) => p.pid);
  for (let i = 0; i < ours.length; i++) {
    for (const p of procs) if (p.ppid === ours[i] && !ours.includes(p.pid)) ours.push(p.pid);
  }
  return procs.filter((p) => ours.includes(p.pid)).reduce((sum, p) => sum + p.cpu, 0);
}

/** Has agent-device build its XCTest runner for the golden and start it once, then stops the daemon that did. */
async function buildRunner(home: string, wrapper: string, udid: string): Promise<void> {
  const dir = join(iosDir(home), "prepare");
  const state = join(dir, "state");
  mkdirPrivate(dir);
  // The golden is in the node's own set; the wrapper's own is the clones'.
  const env = { ...process.env, AGENT_DEVICE_HOME: dir, AGENT_DEVICE_STATE_DIR: state, AGENT_DEVICE_NO_UPDATE_NOTIFIER: "1", [SET_ENV]: setDir(home) };
  delete (env as Record<string, unknown>).FLEETD_DEVICE_CONTROL;
  const out = await run([wrapper, "prepare", "ios-runner", "--platform", "ios", "--udid", udid, "--timeout", String(RUNNER_BUILD)], RUNNER_BUILD + 60_000, env);
  await stopDaemon(state);
  if (out.code === null) throw new Error("agent-device's runner did not build in 25 minutes");
  if (out.code !== 0) throw new Error(`agent-device's runner did not build: ${[...`${out.out}${out.err}`.trim()].slice(0, 300).join("")}`);
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * Ends the agent-device daemon whose state directory is `state`, if one runs, and waits for it to exit: on its way out
 * it stops the XCTest runner it started, whose xcodebuild would otherwise boot the simulator again.
 */
export async function stopDaemon(state: string, within = DAEMON_EXIT): Promise<void> {
  const pid = daemonPid(state);
  if (pid === undefined) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  const started = Date.now();
  while (alive(pid) && Date.now() - started < within) await Bun.sleep(100);
}

/**
 * A clone's own agent-device home, made for it alone and deleted with it. Its daemon's registration holds the token
 * that drives the clone, so it is outside `device` (which every project reads), in the node's home that projects never see.
 */
export const cloneHome = (home: string, udid: string) => join(home, "ios-clones", udid);

/** Stops the daemons of the clone homes a stopped node left, and deletes them, but those of `keep` (clones agents
 * still hold, sims.ts `adopt`). Returns how many. */
export async function clearHomes(home: string, keep: string[] = []): Promise<number> {
  const dir = join(home, "ios-clones");
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  let cleared = 0;
  for (const name of names.filter((n) => !keep.includes(n))) {
    await stopDaemon(join(dir, name, "state"));
    try {
      rmSync(join(dir, name), { recursive: true });
      cleared++;
    } catch {
      // Left for the next start.
    }
  }
  return cleared;
}

/** Deletes every simulator in `simctl`'s set but those of `keep`; in a set others share (the default set), only those
 * `mine` says are the node's own. Returns how many. */
export async function clear(simctl: Simctl, keep: string[] = [], mine: (device: Device) => boolean = () => true): Promise<number> {
  let devices;
  try {
    devices = await simctl.devices();
  } catch {
    return 0;
  }
  let cleared = 0;
  for (const device of devices.filter((d) => mine(d) && !keep.includes(d.udid))) {
    if (device.state !== "Shutdown") await simctl.shutdown(device.udid).catch(() => {});
    try {
      await simctl.delete(device.udid);
      cleared++;
    } catch {
      // Left for the next start.
    }
  }
  return cleared;
}

/** The wait after `failures` boots in a row failed. */
export const backoff = (failures: number) => Math.min(BACKOFF_FIRST * 2 ** Math.min(Math.max(failures - 1, 0), 16), BACKOFF_MAX);

/** Why a start has no clone now, and about how long until it has one (in seconds). */
export type Waiting = { secs: number; failing?: string; retryIn?: number };

/** A boot of the pool's under way, from when it started. */
export type Boot = { readonly since: number };

/**
 * How the pool's boots have gone: those under way (up to BOOTS_AT_ONCE, each a simulator of the Mac's), how long the last
 * good one took, failures in a row and their backoff.
 */
export class Refill {
  readonly under = new Set<Boot>();
  lastBoot = BOOT_GUESS;
  failures = 0;
  retryAt: number | undefined;
  lastError: string | undefined;

  /** How many boots are under way. */
  get booting(): number {
    return this.under.size;
  }

  /** Whether another boot may start now: no backoff running, and while boots keep failing none other under way (one
   * tries at a time until one works). */
  mayBoot(now: number): boolean {
    if (this.retryAt !== undefined && now < this.retryAt) return false;
    return this.failures === 0 || this.under.size === 0;
  }
  started(now: number): Boot {
    const boot = { since: now };
    this.under.add(boot);
    return boot;
  }
  succeeded(boot: Boot, now: number): void {
    if (this.under.delete(boot)) this.lastBoot = now - boot.since;
    this.failures = 0;
    this.retryAt = undefined;
    this.lastError = undefined;
  }
  /** Records a failure; returns the backoff it set. */
  failed(boot: Boot, now: number, why: string): number {
    this.under.delete(boot);
    this.failures += 1;
    this.retryAt = now + backoff(this.failures);
    this.lastError = why;
    return backoff(this.failures);
  }
  /** A boot that ended without an outcome: its place is free again, and nothing counts as a failure. */
  released(boot: Boot): void {
    this.under.delete(boot);
  }
  /** What each boot under way has left, about, soonest first (ms). */
  left(now: number): number[] {
    return [...this.under].map((b) => Math.max(this.lastBoot - (now - b.since), 0)).sort((a, b) => a - b);
  }
  /** About how long until a clone is ready, with none warm: the boot under way that ends first, else one from now. */
  wait(now: number): Waiting {
    const retryIn = this.under.size === 0 && this.retryAt !== undefined && this.retryAt > now ? this.retryAt - now : undefined;
    const left = this.under.size > 0 ? this.left(now)[0]! : (retryIn ?? 0) + this.lastBoot;
    return {
      secs: Math.floor(Math.max(left, WAIT_MIN) / 1000),
      ...(this.failures > 0 ? { failing: this.lastError ?? "" } : {}),
      ...(retryIn !== undefined ? { retryIn: Math.floor(Math.max(retryIn, WAIT_MIN) / 1000) } : {}),
    };
  }
}

/** What a start says with no warm clone, and what the agent does next. */
export function waitingWords(w: Waiting): [string, string] {
  if (w.failing === undefined) {
    return [`Starting a simulator for you; it is ready in about ${w.secs} s.`, `try session_start again in about ${w.secs} s`];
  }
  if (w.retryIn === undefined) {
    return [
      `This Mac's last iOS simulator boot failed (${w.failing}); another is booting now, ready in about ${w.secs} s if it works.`,
      `try session_start again in about ${w.secs} s, or carry on without it`,
    ];
  }
  return [
    `This Mac's iOS simulators keep failing to boot (${w.failing}); it tries again in about ${w.retryIn} s.`,
    "carry on without it and say so in your result, or try session_start again later",
  ];
}

/** A clone from the moment simctl made it: `discard` stops its daemon, shuts it down and deletes it with its home. */
export class Lent {
  /** The pool started the clone's runner in its home. */
  runner = false;
  /** The screen's pixels per point (its device type's): a person's taps on its screen go in points. */
  scale = 3;
  private gone = false;

  /** Its kind's key (demand.ts `kindKey`); empty for one the pool didn't make (a stray, one taken over). */
  kind = "";

  constructor(
    readonly udid: string,
    /** The clone's own agent-device home (cloneHome). */
    readonly home: string,
    /** Its set's: the default set's, or the node's own for a stray found there. */
    readonly simctl: Simctl,
  ) {}

  /** Whether the runner the pool started is still up: its daemon runs. */
  runnerUp(): boolean {
    const pid = this.runner ? daemonPid(join(this.home, "state")) : undefined;
    return pid !== undefined && alive(pid);
  }

  /** Whether it was thrown away (`discard`). */
  get discarded(): boolean {
    return this.gone;
  }

  /** Throws the clone away, in the background; once. */
  discard(): Promise<void> {
    if (this.gone) return Promise.resolve();
    this.gone = true;
    return (async () => {
      await stopDaemon(join(this.home, "state"));
      await this.simctl.shutdown(this.udid).catch(() => {});
      await this.simctl.delete(this.udid).catch(() => {});
      rmSync(this.home, { recursive: true, force: true });
    })();
  }
}

/** How a clone's runner starts: agent-device's wrapper, as its agent's first command would; or a test's. */
export type RunnerStarter = (home: string, lent: Lent) => Promise<void>;

/**
 * Starts the clone's XCTest runner in its own agent-device home, from the golden's build, with the whole RUNNER_START
 * for it. Its daemon keeps it up while the clone waits (`AGENT_DEVICE_IOS_RUNNER_IDLE_STOP_MS=0`) and until it goes.
 */
export const startRunner: RunnerStarter = async (home, lent) => {
  writeDevice(lent.home, lent.udid);
  const env: Record<string, string | undefined> = {
    ...process.env,
    AGENT_DEVICE_HOME: lent.home,
    AGENT_DEVICE_STATE_DIR: join(lent.home, "state"),
    AGENT_DEVICE_IOS_RUNNER_IDLE_STOP_MS: "0",
    AGENT_DEVICE_NO_UPDATE_NOTIFIER: "1",
  };
  delete env.FLEETD_DEVICE_CONTROL;
  delete env.FLEETD_RUNNER_STARTING;
  const out = await run(
    [join(binDir(home), "agent-device"), "prepare", "ios-runner", "--platform", "ios", "--udid", lent.udid, "--timeout", String(RUNNER_START)],
    RUNNER_START_MAX,
    env,
  );
  if (out.code === null) throw new Error(`it did not start in ${RUNNER_START / 1000} s`);
  if (out.code !== 0) throw new Error([...out.err.trim()].slice(0, 300).join(""));
};


/** How many simulators the pool keeps booted for agents unless node.json's `ios.warm` says otherwise: always within the
 * Mac's simulators at once (warm ones count in them, and give way to a start that finds none of its kind warm), and none
 * while the Mac is short of memory. Three meet a burst of three starts with no boot, one boot at a time
 * (BOOTS_AT_ONCE); an idle one costs about 3.1 GB of memory and under 0.5% of a core on the agents' Mac. */
export const WARM_DEFAULT = 3;

export const templatesPath = (home: string) => join(iosDir(home), "templates.json");

type Template = { udid: string; kind: Kind };

/**
 * A simulator of each kind agents start but the golden's, booted once until it settled and shut down, in the node's own
 * set: a clone of one boots in seconds (2.4 s for an iPhone 17 on the agents' Mac, Dec 2026), where one made from
 * nothing boots for 18 to 21 s, its first boot building its data. Kept in `<ios dir>/templates.json`.
 */
export class Templates {
  private readonly byKey = new Map<string, Template>();
  readonly retiring = new Set<string>();

  constructor(private readonly path: string | undefined) {
    if (!path) return;
    try {
      for (const t of JSON.parse(readFileSync(path, "utf8")) as Template[]) {
        if (typeof t?.udid === "string" && typeof t.kind?.deviceType === "string" && typeof t.kind.runtime === "string") this.byKey.set(kindKey(t.kind), t);
      }
    } catch {
      // None yet.
    }
  }

  get(key: string): Template | undefined {
    const template = this.byKey.get(key);
    return template && !this.retiring.has(template.udid) ? template : undefined;
  }

  udids(): string[] {
    return [...this.byKey.values()].map((t) => t.udid);
  }

  set(t: Template): void {
    this.byKey.set(kindKey(t.kind), t);
    this.save();
  }

  delete(key: string): void {
    if (this.byKey.delete(key)) this.save();
  }

  /** Keeps only the templates simctl still lists in the node's set (`present`). */
  keepOnly(present: Set<string>): void {
    for (const [key, t] of this.byKey) if (!present.has(t.udid)) this.byKey.delete(key);
    this.save();
  }

  private save(): void {
    if (!this.path) return;
    try {
      mkdirPrivate(dirname(this.path));
      writeAtomic(this.path, JSON.stringify([...this.byKey.values()], null, 2));
    } catch (e) {
      console.warn(`${new Date().toISOString()} WARN the iOS simulator templates were not written {"error":${JSON.stringify(String(e))}}`);
    }
  }
}

/**
 * A boot of the pool's under way: a clone of its kind's source cloned, booted and its runner started, or for a kind
 * without a template that template made first. `shed` and `shedOver` cancel it; a drain throws it away.
 */
class Job {
  /** Shed: its clone goes instead of waiting warm, a template it makes is deleted. */
  cancelled = false;
  /** Shed, and its simulator is down: it no longer counts in the Mac's simulators at once. */
  down = false;
  /** Its `simctl clone`, to its end: a clone made once it was cancelled, or the pool drained, is deleted there. */
  cloning: Promise<void> | undefined;
  /** Its clone, from the moment simctl made it. */
  lent: Lent | undefined;
  /** The template it makes, booted in the node's set until it settles. */
  template: string | undefined;

  constructor(
    readonly kind: Kind,
    readonly key: string,
    readonly boot: Boot,
    /** It makes its kind's template first: one at a time, those boot from nothing for minutes. */
    readonly templating: boolean,
  ) {}
}

/**
 * The simulators booted ahead for agents: `slots` of them at most, of the kinds agents start most (demand.ts `plan`),
 * each a clone of its kind's source (the golden, or its template) with its XCTest runner started. Taking one costs no
 * boot, and the pool clones and boots the next behind it: one at a time (BOOTS_AT_ONCE), as the Mac's simulators at once
 * and its memory allow (`room`). A start that finds none of its kind warm comes first: a clone kept warm or a clone's boot
 * under way that no start waits for gives way to the boot for it, which runs beside a template being made. A simulator
 * an agent gave back
 * is never lent again: it is deleted with its data and its agent-device home (Lent `discard`), and the next one is a
 * fresh clone, so nothing of one agent's (its apps, data, keychain, sign-ins) reaches another's.
 */
export class Pool {
  reserveBoot?: (ahead: boolean) => (() => void) | undefined;
  private readonly warmClones: Lent[] = [];
  /** The boots under way, BOOTS_AT_ONCE at most (and those shed until their simulators are down), beside a template a
   * start's boot: a drain throws them away too, daemon and all. */
  private readonly jobs = new Set<Job>();
  private filling = false;
  /** A refill was asked for while one ran: that one looks again before it ends. */
  private again = false;
  /** Drained (the node stops): a boot still under way deletes its clone instead of keeping it. */
  private closed = false;
  /** Simulators `make` is making for an agent, from simctl's create until the agent has it. */
  private readonly making = new Set<string>();
  /** Kinds a start found none of and waits for, since its last ask: booted first, beyond the slots and through memory
   * pressure, and kept warm for it until it takes one or stops asking (ASKED_FOR). */
  private readonly asked: { kind: Kind; at: number }[] = [];
  /** Kinds whose template wasn't made, until when: the pool warms the others meanwhile. */
  private readonly broken = new Map<string, { until: number; failures: number }>();
  readonly refills = new Refill();
  /** The golden's kind: its clones need no template. */
  readonly goldenKind: Kind;

  constructor(
    /** The golden's set's: the templates' too. */
    readonly simctl: Simctl,
    /** The set the clones go in, and are lent from: CoreSimulator's default set (simctl.ts `defaultSet`). */
    readonly clones: Simctl,
    /** The node's home: the wrapper, and the clones' agent-device homes. */
    private readonly home: string,
    readonly golden: Golden,
    /** How many the pool keeps warm at most. */
    private readonly slots: number,
    private readonly runner: RunnerStarter = startRunner,
    /** Whether `pooled` of the pool's simulators fit beside the Mac's others (those held, and those being lent): a warm
     * one counts in the Mac's simulators at once, and so does each one booting. `ahead`: one booted ahead of any start,
     * which the Mac's memory must allow too; one a start waits for needs only the room. */
    private readonly room: (pooled: number, ahead: boolean) => boolean = () => true,
    readonly demand: Demand = new Demand(undefined),
    readonly templates: Templates = new Templates(undefined),
    /** Waits for a new template to settle before it is shut down (`settle`), or a test's. */
    private readonly settleTemplate: (udid: string) => Promise<void> = settle,
  ) {
    this.goldenKind = {
      deviceType: golden.deviceType,
      runtime: golden.runtime,
      deviceTypeName: golden.deviceTypeName,
      runtimeName: golden.runtimeName,
      scale: golden.scale,
    };
  }

  /** The simulator a kind's clones are cloned from: the golden, or its template once made. */
  private source(key: string): string | undefined {
    return key === kindKey(this.goldenKind) ? this.golden.udid : this.templates.get(key)?.udid;
  }

  /**
   * The kinds the pool keeps warm now, in the order it boots them: those a start waits for first, then while the Mac
   * has room for any ahead (its memory isn't under pressure) the slots' (demand.ts `plan`). One a start waits for comes
   * beyond the slots: the slots' boots replace the clones agents took, and its own boots beside them.
   */
  plan(now = Date.now()): Kind[] {
    const asked = this.waitedFor(now);
    let slots = 0;
    while (slots < this.slots && this.room(asked.length + slots + 1, true)) slots++;
    if (!slots) return asked;
    const weights = this.demand.weights(now).filter((w) => (this.broken.get(kindKey(w.kind))?.until ?? 0) <= now);
    return [...asked, ...plan(weights, slots, this.goldenKind)];
  }

  /** The kinds starts wait for now: those that asked within ASKED_FOR. */
  private waitedFor(now: number): Kind[] {
    for (let i = this.asked.length - 1; i >= 0; i--) if (now - this.asked[i]!.at >= ASKED_FOR) this.asked.splice(i, 1);
    return this.asked.map((a) => a.kind);
  }

  clearRequests(): void {
    this.asked.length = 0;
  }

  /**
   * The kind a start names (`mac sim start --device`, a person's model and runtime): the golden's, or the device type
   * `wanted` on the newest runtime that has it (`on`: that runtime). Undefined `wanted`: the golden's.
   */
  async kindOf(wanted?: string, on?: string): Promise<Kind> {
    const g = this.golden;
    if ((wanted === undefined || wanted === g.deviceTypeName || wanted === g.deviceType) && (on === undefined || on === g.runtime)) return this.goldenKind;
    const runtimes = await this.simctl.runtimes();
    const [runtime, type] = pick(on === undefined ? runtimes : runtimes.filter((r) => r.identifier === on || r.name === on), wanted ?? g.deviceType);
    if (type.identifier === g.deviceType && runtime.identifier === g.runtime) return this.goldenKind;
    return { deviceType: type.identifier, runtime: runtime.identifier, deviceTypeName: type.name, runtimeName: runtime.name, scale: await scale(type) };
  }

  /**
   * A clone of `source` for `job`, or none when the pool was drained or the job shed while simctl cloned: that clone is
   * deleted unbooted. A drain or a shed waits for it, since until simctl answers nothing names the clone to delete.
   */
  private async clone(job: Job, source: string): Promise<Lent | undefined> {
    const udid = await this.simctl.cloneDevice(source, cloneName(this.home, shortId()), this.clones.set);
    const lent = new Lent(udid, cloneHome(this.home, udid), this.clones);
    lent.scale = job.kind.scale;
    lent.kind = job.key;
    job.lent = lent;
    if (this.closed || job.cancelled) {
      await lent.discard();
      return undefined;
    }
    return lent;
  }

  /** Clones `source`, boots the clone and starts its runner. A runner that doesn't start leaves it to its agent. */
  private async boot(job: Job, source: string): Promise<Lent | undefined> {
    const cloning = this.clone(job, source);
    job.cloning = cloning.then(
      () => {},
      () => {},
    );
    const lent = await cloning;
    if (!lent || this.closed || lent.discarded) return undefined;
    try {
      await this.clones.boot(lent.udid, BOOT_TIMEOUT);
    } catch (e) {
      // Shed while it booted: no failure of the Mac's.
      const shed = lent.discarded;
      void lent.discard();
      if (shed) return undefined;
      throw e;
    }
    try {
      await this.runner(this.home, lent);
      lent.runner = true;
    } catch (e) {
      console.warn(`iOS clone ${lent.udid}: runner did not start ahead; its agent's first command starts it: ${(e as Error).message}`);
    }
    // Drained or shed while its runner started: the daemon that came up after the clone was thrown away goes too.
    if (this.closed || lent.discarded) await stopDaemon(join(lent.home, "state"));
    return lent.discarded ? undefined : lent;
  }

  /** Makes `job`'s kind's template: created in the node's set, booted until it settles, shut down. Whether it was kept
   * (a shed or a drain meanwhile deletes it). */
  private async makeTemplate(job: Job): Promise<boolean> {
    const { kind } = job;
    const udid = await this.simctl.create(`fleetd-template-${shortId()}`, kind.deviceType, kind.runtime);
    job.template = udid;
    try {
      if (!this.closed && !job.cancelled) {
        await this.simctl.boot(udid, FIRST_BOOT);
        if (!this.closed && !job.cancelled) await this.settleTemplate(udid);
      }
      await this.simctl.shutdown(udid);
      if (this.closed || job.cancelled) {
        await this.simctl.delete(udid).catch(() => {});
        return false;
      }
      this.templates.set({ udid, kind });
      return true;
    } catch (e) {
      await this.simctl.shutdown(udid).catch(() => {});
      await this.simctl.delete(udid).catch(() => {});
      if (this.closed || job.cancelled) return false;
      throw e;
    } finally {
      job.template = undefined;
    }
  }

  /**
   * A simulator of `kind` for one agent, booted for it now: a clone of its source where it has one (seconds), else one
   * made from nothing (`mac sim start --device` of a kind the pool never made a template of: a minute or two).
   */
  async make(kind: Kind): Promise<Lent> {
    const source = this.source(kindKey(kind));
    const name = cloneName(this.home, shortId());
    let udid: string | undefined;
    if (source !== undefined) udid = await this.simctl.cloneDevice(source, name, this.clones.set).catch(() => undefined);
    const cloned = udid !== undefined;
    udid ??= await this.clones.create(name, kind.deviceType, kind.runtime);
    this.making.add(udid);
    try {
      const lent = new Lent(udid, cloneHome(this.home, udid), this.clones);
      lent.scale = kind.scale;
      lent.kind = kindKey(kind);
      try {
        await this.clones.boot(udid, cloned ? BOOT_TIMEOUT : OWN_BOOT);
      } catch (e) {
        void lent.discard();
        throw e;
      }
      return lent;
    } finally {
      this.making.delete(udid);
    }
  }

  /**
   * A booted clone of `kind` (absent: the golden's); the pool refills behind it. With none warm of the golden's kind,
   * the start is asked for, and the answer says about how long until one is ready: a boot can outlast the agent's wait
   * for its call. Its boot goes first once its caller `refill`s, when the start no longer counts as one being lent (MacSims
   * `starting`; its boot counts in its place): unless one of its kind boots already, a clone kept warm or a boot no start
   * waits for gives way to it (unless the pool is backing off). With none warm of another kind, undefined: `make` it.
   */
  take(kind: Kind = this.goldenKind): { lent: Lent } | { waiting: Waiting } | undefined {
    const key = kindKey(kind);
    const at = this.warmClones.findIndex((l) => l.kind === key);
    const warm = at >= 0 ? this.warmClones.splice(at, 1)[0] : undefined;
    if (warm) {
      this.dropAsked(key);
      // The refill asks for room at once: the clone lent counts as its agent's from here (MacSims `starting`).
      this.refill();
      return { lent: warm };
    }
    if (key !== kindKey(this.goldenKind)) return undefined;
    if (![...this.jobs].some((job) => job.key === key && !job.cancelled)) this.reserveBoot?.(false)?.();
    const asked = this.asked.find((a) => kindKey(a.kind) === key);
    if (asked) asked.at = Date.now();
    else this.asked.push({ kind, at: Date.now() });
    return { waiting: this.refills.wait(Date.now()) };
  }

  /**
   * Clones and boots in the background until the pool holds what `plan` asks: one boot at a time (BOOTS_AT_ONCE), while
   * the Mac has room for one more (its simulators at once, those agents hold counted, and for one booted ahead its
   * memory). A kind without a template has it made first, one template at a time. With the pool's plan or the Mac's
   * budget full, a warm clone of a kind wanted less gives way to one wanted more. One a start waits for goes first: a
   * warm clone or a boot under way that no start waits for gives way to it, for the Mac's room and for the boot's place.
   */
  refill(): void {
    if (this.filling) {
      this.again = true;
      return;
    }
    this.filling = true;
    void (async () => {
      try {
        do {
          this.again = false;
          await this.fill();
        } while (this.again && !this.closed);
      } catch (e) {
        console.warn(`iOS simulator pool not refilled: ${(e as Error).message}`);
      } finally {
        this.filling = false;
      }
    })();
  }

  /** Starts the boots `plan` misses that the Mac has room for; sheds a warm clone wanted less for one wanted more. */
  private async fill(): Promise<void> {
    for (;;) {
      if (this.closed || this.templates.retiring.size) return;
      const now = Date.now();
      const planned = this.plan(now);
      const have = this.have();
      const { missing, surplus } = gaps(planned, have);
      const templating = [...this.jobs].some((j) => j.templating && !j.cancelled);
      const next = missing.find((k) => !templating || this.source(kindKey(k)) !== undefined);
      if (!next) return;
      // One a start waits for (asked first, so `next` when any is missing) boots beyond the slots, whatever the
      // memory: the start would boot one of its own otherwise.
      const ahead = gaps(this.waitedFor(now), have).missing.length === 0;
      if (!ahead && !this.room(this.pooled() + 1, false)) {
        // The Mac is full: what is kept only to be warm gives way to the start's boot.
        if (!(await this.giveWay(now, true))) return;
        continue;
      }
      if (ahead && (this.pooled() >= planned.length || !this.room(this.pooled() + 1, true))) {
        const spare = this.room(this.pooled(), true) ? this.surplusWarm(surplus) : undefined;
        if (!spare) return;
        this.warmClones.splice(this.warmClones.indexOf(spare), 1);
        await spare.discard();
        continue;
      }
      if (!this.refills.mayBoot(now)) return;
      // The next boot starts when the one under way ends (run's refill), unless a start waits for it: then a clone's boot
      // ahead of any start gives way, and a template being made (its first boot, minutes) goes on beside the start's.
      if ((ahead ? this.booting() : this.cloning()) >= BOOTS_AT_ONCE) {
        if (ahead || !(await this.giveWay(now, false))) return;
        continue;
      }
      const key = kindKey(next);
      const source = this.source(key);
      const release = this.reserveBoot?.(ahead);
      if (this.reserveBoot && !release) return;
      const job = new Job(next, key, this.refills.started(now), source === undefined);
      this.jobs.add(job);
      void this.run(job, source, release);
    }
  }

  /** One boot, to its end: its clone waits warm, or its kind's template is made for the next. */
  private async run(job: Job, source: string | undefined, release?: () => void): Promise<void> {
    try {
      if (source === undefined) {
        try {
          await this.makeTemplate(job);
          this.refills.released(job.boot);
          this.broken.delete(job.key);
        } catch (e) {
          this.refills.released(job.boot);
          const failures = (this.broken.get(job.key)?.failures ?? 0) + 1;
          this.broken.set(job.key, { until: Date.now() + backoff(failures), failures });
          this.dropAsked(job.key);
          console.warn(`iOS simulator template for ${kindName(job.kind)} not made (again in ${Math.round(backoff(failures) / 1000)} s): ${(e as Error).message}`);
        }
        return;
      }
      let lent: Lent | undefined;
      try {
        lent = await this.boot(job, source);
      } catch (e) {
        // A template that doesn't clone or boot any more (its runtime went with an Xcode update) is made again.
        if (job.key !== kindKey(this.goldenKind)) this.forgetTemplate(job.key);
        const wait = this.refills.failed(job.boot, Date.now(), (e as Error).message);
        console.warn(`iOS simulator pool not refilled (again in ${Math.round(wait / 1000)} s): ${(e as Error).message}`);
        return;
      }
      // Drained while simctl cloned (that clone went unbooted), or shed while it booted.
      if (!lent) {
        this.refills.released(job.boot);
        return;
      }
      this.refills.succeeded(job.boot, Date.now());
      if (this.closed) {
        void lent.discard();
        return;
      }
      // An asked one stays asked until its start takes it: `plan` keeps it, and `shedOver` leaves it.
      this.warmClones.push(lent);
    } catch {
      this.refills.released(job.boot);
    } finally {
      // Its place is free: the next boot may take it (a template made, a failure's backoff, a kind still missing).
      this.jobs.delete(job);
      release?.();
      this.refill();
    }
  }

  /** How many clones boot now: the boots under way but templates being made (`booting`). */
  private cloning(): number {
    return [...this.jobs].filter((j) => !j.down && !j.templating).length;
  }

  /**
   * Makes way for the boot a start waits for: the warm clone (`warm`), else the clone's boot under way, that no start
   * waits for and the pool wants least goes. With `warm`, for the Mac's room, and only when that is enough; else for the
   * boot's place. A template being made never goes: each start would throw its first boot away again, and its kind's
   * starts would boot from nothing for good. Whether one went.
   */
  private async giveWay(now: number, warm: boolean): Promise<boolean> {
    const need = this.waitedFor(now).map(kindKey);
    const unasked = (key: string) => {
      const i = need.indexOf(key);
      if (i >= 0) need.splice(i, 1);
      return i < 0;
    };
    // Warm ones first, as `have` counts them: one boot under way of a kind a start waits for is its.
    const clones = this.warmClones.filter((l) => unasked(l.kind));
    const jobs = [...this.jobs].filter((j) => !j.cancelled && !j.templating && unasked(j.key));
    if (warm && !this.room(this.pooled() - clones.length - jobs.length + 1, false)) return false;
    const order = this.plan(now).map(kindKey);
    // Wanted least: over the plan, else planned last; of those alike, the one booted last.
    const least = <T>(of: T[], key: (t: T) => string) => {
      const rank = (t: T) => (order.includes(key(t)) ? order.lastIndexOf(key(t)) : order.length);
      return of.reduce<T | undefined>((a, t) => (a === undefined || rank(t) >= rank(a) ? t : a), undefined);
    };
    const clone = warm ? least(clones, (l) => l.kind) : undefined;
    if (clone) {
      this.warmClones.splice(this.warmClones.indexOf(clone), 1);
      await clone.discard();
      return true;
    }
    const job = least(jobs, (j) => j.key);
    if (!job) return false;
    await this.cancel(job);
    return true;
  }

  /** The kinds the pool holds or boots now: warm, then under way (those shed not). */
  private have(): string[] {
    return [...this.warmClones.map((l) => l.kind), ...[...this.jobs].filter((j) => !j.cancelled).map((j) => j.key)];
  }

  /** A warm clone of a kind over the plan (`surplus`), the one planned last first. */
  private surplusWarm(surplus: string[]): Lent | undefined {
    for (const kind of [...surplus].reverse()) {
      const found = this.warmClones.findLast((l) => l.kind === kind);
      if (found) return found;
    }
    return undefined;
  }

  private dropAsked(key: string): void {
    const i = this.asked.findIndex((a) => kindKey(a.kind) === key);
    if (i >= 0) this.asked.splice(i, 1);
  }

  /** A template that failed: deleted, and made again when its kind is wanted next. */
  private forgetTemplate(key: string): void {
    const t = this.templates.get(key);
    this.templates.delete(key);
    if (t) void this.simctl.delete(t.udid).catch(() => {});
  }

  warm(): number {
    return this.warmClones.length;
  }

  /** The warm clones' kind keys, in the order they were booted. */
  warmKinds(): string[] {
    return this.warmClones.map((l) => l.kind);
  }

  /** How many boots are under way now, those being shed counted until their simulators are down. */
  booting(): number {
    return [...this.jobs].filter((j) => !j.down).length;
  }

  /** The pool's simulators up now, or on their way: warm, and each a boot clones, boots, starts the runner of, or makes a
   * template of (one shed counts until it is down). */
  pooled(): number {
    return this.warmClones.length + this.booting();
  }

  /** The warm clone wanted least: one over the plan, else one of the kind planned last. */
  private spare(): Lent | undefined {
    if (this.warmClones.length === 0) return undefined;
    const planned = this.plan();
    const { surplus } = gaps(planned, this.warmClones.map((l) => l.kind));
    if (surplus.length > 0) return this.warmClones.findLast((l) => l.kind === surplus.at(-1));
    for (const k of [...planned].reverse()) {
      const found = this.warmClones.findLast((l) => l.kind === kindKey(k));
      if (found) return found;
    }
    return this.warmClones.at(-1);
  }

  /** The boot under way wanted least: one of a kind over the plan, else the one started last. */
  private spareJob(): Job | undefined {
    const live = [...this.jobs].filter((j) => !j.cancelled);
    const { surplus } = gaps(this.plan(), this.have());
    for (const kind of [...surplus].reverse()) {
      const found = live.findLast((j) => j.key === kind);
      if (found) return found;
    }
    return live.at(-1);
  }

  /**
   * Deletes a simulator the pool holds beyond its plan now: a warm clone of a kind over the plan, else a boot under way
   * when the warm ones and the other boots fill the plan already. So under memory pressure all go but those starts wait
   * for, and with no slots (`ios.warm` 0) one booted for a start that stopped asking. Whether one went.
   */
  async shedOver(): Promise<boolean> {
    const planned = this.plan();
    if (this.pooled() <= planned.length) return false;
    const spare = this.surplusWarm(gaps(planned, this.have()).surplus);
    if (spare) {
      this.warmClones.splice(this.warmClones.indexOf(spare), 1);
      await spare.discard();
      return true;
    }
    const job = this.spareJob();
    if (!job) return false;
    await this.cancel(job);
    return true;
  }

  /** A boot under way goes: its clone made unbooted when simctl still clones it, a template being made shut down. */
  private async cancel(job: Job): Promise<void> {
    job.cancelled = true;
    const template = job.template;
    await Promise.all([job.cloning, job.lent?.discard(), ...(template ? [this.simctl.shutdown(template).catch(() => {})] : [])]);
    job.down = true;
  }

  /**
   * Deletes the warm clone wanted least, or with none a boot under way (made unbooted when simctl still clones it, a
   * template being made shut down and deleted), to make room for a simulator the pool doesn't make (one for an agent
   * alone), for the Mac's budget, or for its memory.
   */
  async shed(): Promise<void> {
    const spare = this.spare();
    if (spare) {
      this.warmClones.splice(this.warmClones.indexOf(spare), 1);
      return spare.discard();
    }
    const job = this.spareJob();
    if (job) await this.cancel(job);
  }

  /** The simulators in the sets that are the pool's: the golden and the templates, warm and booting clones, templates
   * being made, and those `make` is making. */
  own(): Set<string> {
    return new Set([
      this.golden.udid,
      ...this.templates.udids(),
      ...this.warmClones.map((l) => l.udid),
      ...[...this.jobs].flatMap((j) => [j.lent?.udid, j.template].filter((u): u is string => u !== undefined)),
      ...this.making,
    ]);
  }

  /** About how long until the `nth` clone from now (1 is the next) is ready, in seconds: a warm one at once, then the
   * boots under way as each ends, the rest a boot each after those, as many at once as are under way. */
  readyIn(nth: number): number {
    const warm = this.warm();
    if (nth <= warm) return 0;
    const now = Date.now();
    const left = this.refills.left(now);
    const each = Math.max(Math.floor(this.refills.lastBoot / 1000), 1);
    if (left.length === 0) return this.refills.wait(now).secs + (nth - warm - 1) * each;
    const k = nth - warm - 1;
    return Math.floor(Math.max(left[k % left.length]!, WAIT_MIN) / 1000) + Math.floor(k / left.length) * each;
  }

  /** The last boot's error, while the pool's boots keep failing. */
  failing(): string | undefined {
    return this.refills.lastError;
  }

  /** Deletes every waiting clone, those still booting and those simctl is still making: each one's agent-device daemon
   * (with the XCTest runner it starts) is stopped first, so none outlives the node, and none boots after it. A template
   * being made is shut down and deleted. */
  drain(): Promise<void> {
    this.closed = true;
    const warm = this.warmClones.splice(0);
    const jobs = [...this.jobs];
    return Promise.all([
      ...warm.map((l) => l.discard()),
      ...jobs.flatMap((j) => [j.cloning, j.lent?.discard(), ...(j.template ? [this.simctl.shutdown(j.template).catch(() => {})] : [])]),
    ]).then(() => {});
  }
}
