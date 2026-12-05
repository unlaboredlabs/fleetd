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
import { binDir, builtXctestrun, findWrapper, installWrapper, iosDir, SET_ENV, setDir, writeDevice } from "./wrapper.ts";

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
  if (golden.agentDevice !== VERSION || !findAgentDevice(home) || !isFile(golden.xctestrun) || !itsType) return undefined;
  if (!findWrapper(home, golden.xctestrun)) {
    try {
      installWrapper(home, golden.xctestrun);
    } catch {
      return undefined;
    }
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

/** How the pool's boots have gone: one under way, how long the last good one took, failures in a row and their backoff. */
export class Refill {
  bootingSince: number | undefined;
  lastBoot = BOOT_GUESS;
  failures = 0;
  retryAt: number | undefined;
  lastError: string | undefined;

  /** Whether a boot may start now: none under way, and no backoff running. */
  mayBoot(now: number): boolean {
    return this.bootingSince === undefined && (this.retryAt === undefined || now >= this.retryAt);
  }
  started(now: number): void {
    this.bootingSince = now;
  }
  succeeded(now: number): void {
    if (this.bootingSince !== undefined) this.lastBoot = now - this.bootingSince;
    this.bootingSince = undefined;
    this.failures = 0;
    this.retryAt = undefined;
    this.lastError = undefined;
  }
  /** Records a failure; returns the backoff it set. */
  failed(now: number, why: string): number {
    this.bootingSince = undefined;
    this.failures += 1;
    this.retryAt = now + backoff(this.failures);
    this.lastError = why;
    return backoff(this.failures);
  }
  /** A boot that ended without an outcome: the slot is free again, and nothing counts as a failure. */
  released(): void {
    this.bootingSince = undefined;
  }
  /** About how long until a clone is ready, with none warm. */
  wait(now: number): Waiting {
    const retryIn = this.bootingSince === undefined && this.retryAt !== undefined && this.retryAt > now ? this.retryAt - now : undefined;
    const left = this.bootingSince !== undefined ? Math.max(this.lastBoot - (now - this.bootingSince), 0) : (retryIn ?? 0) + this.lastBoot;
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
 * Mac's simulators at once (warm ones count in them), and none while the Mac is short of memory. */
export const WARM_DEFAULT = 2;

export const templatesPath = (home: string) => join(iosDir(home), "templates.json");

type Template = { udid: string; kind: Kind };

/**
 * A simulator of each kind agents start but the golden's, booted once until it settled and shut down, in the node's own
 * set: a clone of one boots in seconds (2.4 s for an iPhone 17 on the agents' Mac, Dec 2026), where one made from
 * nothing boots for 18 to 21 s, its first boot building its data. Kept in `<ios dir>/templates.json`.
 */
export class Templates {
  private readonly byKey = new Map<string, Template>();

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
    return this.byKey.get(key);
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
 * The simulators booted ahead for agents: `slots` of them at most, of the kinds agents start most (demand.ts `plan`),
 * each a clone of its kind's source (the golden, or its template) with its XCTest runner started. Taking one costs no
 * boot, and the pool clones and boots the next behind it. A simulator an agent gave back is never lent again: it is
 * deleted with its data and its agent-device home (Lent `discard`), and the next one is a fresh clone, so nothing of
 * one agent's (its apps, data, keychain, sign-ins) reaches another's.
 */
export class Pool {
  private readonly warmClones: Lent[] = [];
  /** Clones still booting or starting their runner: a drain throws them away too, daemon and all. */
  private readonly booting = new Set<Lent>();
  /** A refill's `simctl clone` under way, to its end: a clone made after a drain is deleted there. */
  private cloning: Promise<void> | undefined;
  private filling = false;
  /** Drained (the node stops): a boot still under way deletes its clone instead of keeping it. */
  private closed = false;
  /** The boot under way was shed (`shed`): its clone goes instead of waiting warm. */
  private cancelled = false;
  /** Simulators `make` is making for an agent, from simctl's create until the agent has it. */
  private readonly making = new Set<string>();
  /** A kind's template being made: booted in the node's set until it settles. */
  private templating: string | undefined;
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
     * one counts in the Mac's simulators at once. `ahead`: one booted ahead of any start, which the Mac's memory must
     * allow too; one a start waits for needs only the room. */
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
   * has room for any ahead (its memory isn't under pressure) the slots' (demand.ts `plan`).
   */
  plan(now = Date.now()): Kind[] {
    const asked = this.waitedFor(now);
    if (!this.room(0, true)) return asked;
    const weights = this.demand.weights(now).filter((w) => (this.broken.get(kindKey(w.kind))?.until ?? 0) <= now);
    const planned = plan(weights, this.slots, this.goldenKind);
    return [...asked, ...planned].slice(0, Math.max(this.slots, asked.length));
  }

  /** The kinds starts wait for now: those that asked within ASKED_FOR. */
  private waitedFor(now: number): Kind[] {
    for (let i = this.asked.length - 1; i >= 0; i--) if (now - this.asked[i]!.at >= ASKED_FOR) this.asked.splice(i, 1);
    return this.asked.map((a) => a.kind);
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
   * A clone of `source`, or none when the pool was drained while simctl cloned: that clone is deleted unbooted. A drain
   * waits for it, since until simctl answers nothing names the clone to delete.
   */
  private async clone(kind: Kind, source: string): Promise<Lent | undefined> {
    const udid = await this.simctl.cloneDevice(source, cloneName(this.home, shortId()), this.clones.set);
    const lent = new Lent(udid, cloneHome(this.home, udid), this.clones);
    lent.scale = kind.scale;
    lent.kind = kindKey(kind);
    if (this.closed || this.cancelled) {
      await lent.discard();
      return undefined;
    }
    this.booting.add(lent);
    return lent;
  }

  /** Clones `source`, boots the clone and starts its runner. A runner that doesn't start leaves it to its agent. */
  private async boot(kind: Kind, source: string): Promise<Lent | undefined> {
    const cloning = this.clone(kind, source);
    this.cloning = cloning.then(
      () => {},
      () => {},
    );
    const lent = await cloning;
    if (!lent || this.closed) return undefined;
    try {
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
    } finally {
      this.booting.delete(lent);
    }
  }

  /** Makes `kind`'s template: created in the node's set, booted until it settles, shut down. Whether it was kept (a
   * shed or a drain meanwhile deletes it). */
  private async makeTemplate(kind: Kind): Promise<boolean> {
    const udid = await this.simctl.create(`fleetd-template-${shortId()}`, kind.deviceType, kind.runtime);
    this.templating = udid;
    try {
      if (!this.closed && !this.cancelled) {
        await this.simctl.boot(udid, FIRST_BOOT);
        if (!this.closed && !this.cancelled) await this.settleTemplate(udid);
      }
      await this.simctl.shutdown(udid);
      if (this.closed || this.cancelled) {
        await this.simctl.delete(udid).catch(() => {});
        return false;
      }
      this.templates.set({ udid, kind });
      return true;
    } catch (e) {
      await this.simctl.shutdown(udid).catch(() => {});
      await this.simctl.delete(udid).catch(() => {});
      if (this.closed || this.cancelled) return false;
      throw e;
    } finally {
      this.templating = undefined;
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
   * A booted clone of `kind` (absent: the golden's); the pool refills behind it. With none warm of the golden's kind, a
   * boot of it starts first (unless one is under way or the pool is backing off), and the answer says about how long it
   * takes: a boot can outlast the agent's wait for its call. With none warm of another kind, undefined: `make` it.
   */
  take(kind: Kind = this.goldenKind): { lent: Lent } | { waiting: Waiting } | undefined {
    const key = kindKey(kind);
    const at = this.warmClones.findIndex((l) => l.kind === key);
    const warm = at >= 0 ? this.warmClones.splice(at, 1)[0] : undefined;
    if (warm) this.dropAsked(key);
    else if (key === kindKey(this.goldenKind)) {
      const asked = this.asked.find((a) => kindKey(a.kind) === key);
      if (asked) asked.at = Date.now();
      else this.asked.push({ kind, at: Date.now() });
    }
    // The refill asks for room at once: the clone lent counts as its agent's from here (MacSims `starting`).
    this.refill();
    if (warm) return { lent: warm };
    return key === kindKey(this.goldenKind) ? { waiting: this.refills.wait(Date.now()) } : undefined;
  }

  /**
   * Clones and boots in the background until the pool holds what `plan` asks, one boot at a time: a kind without a
   * template has it made first. With the pool's slots or the Mac's budget full, a warm clone of a kind wanted less gives
   * way to one wanted more.
   */
  refill(): void {
    if (this.filling) return;
    this.filling = true;
    void (async () => {
      try {
        for (;;) {
          if (this.closed) return;
          const now = Date.now();
          const warmKinds = this.warmClones.map((l) => l.kind);
          const { missing, surplus } = gaps(this.plan(now), warmKinds);
          const next = missing[0];
          if (!next) return;
          // One a start waits for (asked first, so `next` when any is missing) boots beyond the slots, whatever the
          // memory: the start would boot one of its own otherwise.
          const ahead = gaps(this.waitedFor(now), warmKinds).missing.length === 0;
          if ((ahead && this.warmClones.length >= this.slots) || !this.room(this.pooled() + 1, ahead)) {
            const spare = surplus.length > 0 && this.room(this.pooled(), ahead) ? this.warmClones.findLast((l) => l.kind === surplus.at(-1)) : undefined;
            if (!spare) return;
            this.warmClones.splice(this.warmClones.indexOf(spare), 1);
            await spare.discard();
            continue;
          }
          if (!this.refills.mayBoot(now)) return;
          this.refills.started(now);
          this.cancelled = false;
          const key = kindKey(next);
          const source = this.source(key);
          if (source === undefined) {
            try {
              const kept = await this.makeTemplate(next);
              this.refills.released();
              this.broken.delete(key);
              if (!kept) return;
            } catch (e) {
              this.refills.released();
              const failures = (this.broken.get(key)?.failures ?? 0) + 1;
              this.broken.set(key, { until: Date.now() + backoff(failures), failures });
              this.dropAsked(key);
              console.warn(`iOS simulator template for ${kindName(next)} not made (again in ${Math.round(backoff(failures) / 1000)} s): ${(e as Error).message}`);
            }
            continue;
          }
          let lent: Lent | undefined;
          try {
            lent = await this.boot(next, source);
          } catch (e) {
            // A template that doesn't clone or boot any more (its runtime went with an Xcode update) is made again.
            if (key !== kindKey(this.goldenKind)) this.forgetTemplate(key);
            const wait = this.refills.failed(Date.now(), (e as Error).message);
            console.warn(`iOS simulator pool not refilled (again in ${Math.round(wait / 1000)} s): ${(e as Error).message}`);
            return;
          }
          // Drained while simctl cloned (that clone went unbooted), or shed while it booted.
          if (!lent) {
            this.refills.released();
            return;
          }
          this.refills.succeeded(Date.now());
          if (this.closed) {
            void lent.discard();
            return;
          }
          // An asked one stays asked until its start takes it: `plan` keeps it, and `shedOver` leaves it.
          this.warmClones.push(lent);
        }
      } catch {
        this.refills.released();
      } finally {
        this.filling = false;
      }
    })();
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

  /** The pool's simulators up now, or on their way: warm, and the one a refill clones, boots, starts the runner of, or
   * makes a template of. */
  pooled(): number {
    return this.warmClones.length + (this.refills.bootingSince !== undefined ? 1 : 0);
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

  /**
   * Deletes a simulator the pool holds beyond its plan now: a warm clone of a kind over the plan, else the boot under
   * way when the warm ones fill the plan already. So under memory pressure all go but those starts wait for, and with
   * no slots (`ios.warm` 0) one booted for a start that stopped asking. Whether one went.
   */
  async shedOver(): Promise<boolean> {
    const planned = this.plan();
    if (this.pooled() <= planned.length) return false;
    const { surplus } = gaps(planned, this.warmClones.map((l) => l.kind));
    const spare = surplus.length > 0 ? this.warmClones.findLast((l) => l.kind === surplus.at(-1)) : undefined;
    if (spare) {
      this.warmClones.splice(this.warmClones.indexOf(spare), 1);
      await spare.discard();
      return true;
    }
    if (this.refills.bootingSince === undefined) return false;
    await this.cancelBoot();
    return true;
  }

  /** The boot under way goes: made unbooted when simctl still clones it, a template being made shut down. */
  private async cancelBoot(): Promise<void> {
    this.cancelled = true;
    const template = this.templating;
    await Promise.all([this.cloning, ...[...this.booting].map((l) => l.discard()), ...(template ? [this.simctl.shutdown(template).catch(() => {})] : [])]);
  }

  /**
   * Deletes the warm clone wanted least, or with none the one still booting (made unbooted when simctl still clones it,
   * a template being made shut down and deleted), to make room for a simulator the pool doesn't make (one for an agent
   * alone), for the Mac's budget, or for its memory.
   */
  async shed(): Promise<void> {
    const spare = this.spare();
    if (spare) {
      this.warmClones.splice(this.warmClones.indexOf(spare), 1);
      return spare.discard();
    }
    if (this.refills.bootingSince === undefined) return;
    await this.cancelBoot();
  }

  /** The simulators in the sets that are the pool's: the golden and the templates, warm and booting clones, a template
   * being made, and those `make` is making. */
  own(): Set<string> {
    return new Set([
      this.golden.udid,
      ...this.templates.udids(),
      ...(this.templating ? [this.templating] : []),
      ...this.warmClones.map((l) => l.udid),
      ...[...this.booting].map((l) => l.udid),
      ...this.making,
    ]);
  }

  /** About how long until the `nth` clone from now (1 is the next) is ready, in seconds: a warm one at once, the rest
   * one boot after another behind the one under way. */
  readyIn(nth: number): number {
    const warm = this.warm();
    if (nth <= warm) return 0;
    const behind = nth - warm - 1;
    return this.refills.wait(Date.now()).secs + behind * Math.max(Math.floor(this.refills.lastBoot / 1000), 1);
  }

  /** The last boot's error, while the pool's boots keep failing. */
  failing(): string | undefined {
    return this.refills.lastError;
  }

  /** Deletes every waiting clone, those still booting and one simctl is still making: each one's agent-device daemon
   * (with the XCTest runner it starts) is stopped first, so none outlives the node, and none boots after it. A template
   * being made is shut down and deleted. */
  drain(): Promise<void> {
    this.closed = true;
    const all = [...this.warmClones.splice(0), ...this.booting];
    this.booting.clear();
    const template = this.templating;
    return Promise.all([this.cloning, ...all.map((l) => l.discard()), ...(template ? [this.simctl.shutdown(template).catch(() => {})] : [])]).then(() => {});
  }
}
