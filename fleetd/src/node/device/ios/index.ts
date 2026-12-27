// iOS simulators: the agents' Mac lends agents a clone from its
// warm pool (`mac sim`, node/mac_tool, through `lend`). iOS screens are gone (D298): the kind router refuses an ios
// `session_start`. The Rust node's live view and takeover (screen.rs) are ported as each lent simulator's own screen
// (screen.ts, sim_screen.ts). The pool lends a booted
// clone of the node's settled golden simulator (pool.ts), and the clone is deleted when it is given back. The
// simulators live in a device set of the node's own (simctl.ts), apart from a person's in Xcode.
//
// TODO(bun): health's Xcode facts beyond simctl (agents_mac/xcode.rs: an Xcode in /Applications that isn't selected).
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { IosHealth } from "../../../shared/contracts.ts";
import { NoRoom } from "../../mac_tool/disk.ts";
import { ToolError } from "../../../shared/errors.ts";
import type { MacCheck } from "../../agents_mac/common.ts";
import { writeAtomic } from "../../secrets/files.ts";
import { VERSION } from "../agent_device.ts";
import { Demand, demandPath, kindName } from "./demand.ts";
import { clear, clearHomes, findGolden, type Golden, type Lent, Pool, prepare, type RunnerStarter, startRunner, Templates, templatesPath, WARM_DEFAULT, type Waiting, waitingWords } from "./pool.ts";
import { defaultSet, iosRuntimes, ownClone, pick, Simctl } from "./simctl.ts";
import { iosDir, setDir } from "./wrapper.ts";
import { settingsPath } from "../../../shared/settings_path.ts";

/** node.json's `ios`: `enabled` true opts this Mac in (the node makes its golden), false turns it off; `deviceType`;
 * `warm`, how many simulators the pool keeps booted for agents (WARM_DEFAULT; 0 turns the pool off). */
export type IosConfig = { enabled?: boolean; deviceType?: string; warm?: number };

export const supported = () => process.platform === "darwin";
const optedIn = (c: IosConfig) => c.enabled === true;

/** What making the golden left for the doctor between heartbeats: `<ios dir>/state.json`. */
type PrepState = { preparing: boolean; failed?: string };
const statePath = (home: string) => join(iosDir(home), "state.json");

export function readState(home: string): PrepState {
  try {
    const s = JSON.parse(readFileSync(statePath(home), "utf8")) as Partial<PrepState>;
    return { preparing: s.preparing === true, ...(typeof s.failed === "string" ? { failed: s.failed } : {}) };
  } catch {
    return { preparing: false };
  }
}

function writeState(home: string, state: PrepState): void {
  try {
    mkdirSync(dirname(statePath(home)), { recursive: true });
    writeAtomic(statePath(home), JSON.stringify({ preparing: state.preparing, failed: state.failed ?? null }));
  } catch {
    // The doctor reads the next one.
  }
}

/** Installs the newest Xcode from a terminal on the Mac (xcodes asks for the Apple ID it downloads with). */
export const XCODE_FIX = "brew install xcodesorg/made/xcodes && xcodes install --latest --select";
export const XCODE_PAGE = "https://apps.apple.com/app/xcode/id497799835";
export const noXcode = () =>
  `no Xcode: install it with the command (on this Mac, over SSH too; it asks for your Apple ID), or at the Mac from ${XCODE_PAGE}`;

/** What Xcode offers: the newest iOS runtime's name, or why there is none and what fixes it. */
export type Xcode = { ok: string } | { err: string; fix?: string };

/** `xcode` from simctl's runtimes (undefined: simctl didn't run). */
export function xcodeFrom(runtimes: string | undefined): Xcode {
  if (runtimes === undefined) return { err: noXcode(), fix: XCODE_FIX };
  try {
    return { ok: pick(iosRuntimes(runtimes))[0].name };
  } catch (e) {
    if ((e as Error).message.includes("don't read")) return { err: (e as Error).message };
    return { err: "Xcode has no iOS simulator runtime", fix: "xcodebuild -downloadPlatform iOS" };
  }
}

/** The doctor's facts about Xcode, from `xcrun simctl list runtimes -j`, read at most every five minutes. */
let lastXcode: { at: number; xcode: Xcode } | undefined;
function xcode(): Xcode {
  if (lastXcode && Date.now() - lastXcode.at < 300_000) return lastXcode.xcode;
  let out: string | undefined;
  try {
    const ran = Bun.spawnSync(["xcrun", "simctl", "list", "runtimes", "-j"], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    out = ran.success ? ran.stdout.toString() : undefined;
  } catch {
    out = undefined;
  }
  lastXcode = { at: Date.now(), xcode: xcodeFrom(out) };
  return lastXcode.xcode;
}

const nodeRuns = () => {
  try {
    return Bun.spawnSync(["node", "--version"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).success;
  } catch {
    return false;
  }
};

/**
 * Whether simulators can run here, for the doctor: undefined off macOS, where they are off, and on a Mac without Xcode
 * that didn't opt in. With whether the hub may place on this Mac (`placeable`).
 */
export function healthFrom(
  config: IosConfig,
  golden: Golden | undefined,
  state: PrepState,
  xcodeNow: () => Xcode = xcode,
  node: () => boolean = nodeRuns,
  /** A Mac that runs agents: its golden waits for the first start, which installs Node.js where it lacks it. */
  lazy = false,
): { health: IosHealth; placeable: boolean } | undefined {
  const of = (s: IosHealth["state"], message: string, fix: string | undefined, placeable: boolean) => ({
    health: { state: s, message: [...message].slice(0, 500).join(""), ...(fix ? { fix: [...fix].slice(0, 500).join("") } : {}) },
    placeable,
  });
  if (golden) return of("ready", `iOS simulators are ready: ${golden.runtimeName} on ${golden.deviceTypeName}, agent-device ${VERSION}.`, undefined, true);
  if (state.preparing) {
    return of("preparing", "Making the golden iOS simulator: one boot left to settle, then agent-device's runner built with xcodebuild.", undefined, optedIn(config));
  }
  const x = xcodeNow();
  // A Mac that runs agents without Xcode has no simulators to offer, and nothing wrong: only `mac sim start` says why.
  if ("err" in x) return optedIn(config) && !lazy ? of("unavailable", `No iOS simulators: ${x.err}.`, x.fix, false) : undefined;
  if (!optedIn(config)) {
    return of("wanted", `Xcode with ${x.ok}; iOS simulators are the agents' Mac's: ${settingsPath()} › Machines › Add machine › A Mac for agents joins one.`, undefined, false);
  }
  if (!lazy && !node()) return of("unavailable", "No iOS simulators: agent-device needs Node.js 22.12 or later on the node's PATH.", "brew install node", false);
  if (state.failed) {
    return of("unavailable", `Making the golden iOS simulator failed: ${state.failed}. A mac sim start tries again a few minutes after.`, undefined, true);
  }
  if (lazy) return of("preparing", `Xcode with ${x.ok}; the Mac makes its golden iOS simulator at the first mac sim start.`, undefined, true);
  return of("preparing", `Xcode with ${x.ok}; the node makes its golden iOS simulator next.`, undefined, true);
}

/** A start's error, said for the agents' Mac's `mac sim start`. */
function simWords(e: ToolError): ToolError {
  if (e.message.includes("isn't set up")) {
    return new ToolError(
      "failed",
      "The agents' Mac has iOS simulators turned off (\"ios\": {\"enabled\": false} in its node.json).",
      "do without a simulator and say so in your result; an admin turns them on (fleetd docs: The agents' Mac)",
    );
  }
  return new ToolError(e.code, e.message.replaceAll("iOS sessions", "iOS simulators"), e.fix?.replaceAll("session_start", "mac sim start"));
}

/** `waitingWords` for `mac sim start`, as its refusal. */
export function simWaiting(waiting: Waiting): ToolError {
  const [message, fix] = waitingWords(waiting);
  return simWords(new ToolError("failed", message, fix));
}

type Prep = { at: "ready"; pool: Pool } | { at: "wanted" } | { at: "deferred"; short?: NoRoom } | { at: "preparing" } | { at: "starting" } | { at: "missing"; why: string; atMs: number };

/** How long after making the golden failed a start hears why instead of making it again: a waiting `mac sim start`
 * asks every few seconds, and each try boots a simulator and builds agent-device's runner. */
export const GOLDEN_RETRY_MS = 5 * 60_000;

export type SimulatorsOptions = {
  /** The golden's set's (the node's own). */
  simctl?: Simctl;
  /** The clones' set's: CoreSimulator's default set, or a test's. */
  clones?: Simctl;
  runner?: RunnerStarter;
  /** How the golden is made: pool.ts's prepare, or a test's. */
  prepare?: (home: string, deviceType?: string) => Promise<Golden>;
  /** A Mac that runs agents: its golden is made at the first start that wants one, never just because the node
   * started, so a Mac nobody does iOS work on boots none. */
  lazy?: boolean;
  /** What runs before the golden is made (a Mac that runs agents: Node.js for agent-device). */
  beforePrepare?: () => Promise<void>;
  /** Whether Xcode can run simulators here; absent, as simctl says (none where a test makes its own golden). */
  xcode?: () => Xcode;
  /** How a new template waits to settle before it is shut down: pool.ts's, or a test's. */
  settle?: (udid: string) => Promise<void>;
};

/** The Mac's iOS simulators: its golden, and the warm pool agents' `mac sim start` lends from. */
export class Simulators {
  reserveBoot: Pool["reserveBoot"];
  private prep: Prep = { at: "wanted" };
  blocked: MacCheck | undefined;

  setBlock(reason: MacCheck | undefined): void {
    const previous = this.blocked;
    this.blocked = reason;
    if (reason || (!previous && this.prep.at !== "deferred")) return;
    if (this.prep.at === "wanted" && optedIn(this.config) && !this.options.lazy) this.beginPrepare();
    this.refill();
  }
  readonly simctl: Simctl;
  /** The set the clones agents hold live in: CoreSimulator's default set, where Instruments (xctrace) finds them, beside
   * a person's own simulators, so the node lists and deletes only its own there (`ownClone`). */
  readonly clones: Simctl;
  /** The kinds agents started, which the pool keeps warm (demand.ts). */
  readonly demand: Demand;
  /** Each kind's template but the golden's (pool.ts `Templates`), read again once a golden is made: its set went. */
  private templates: Templates;
  /** Told when simulators start answering here. */
  onReady: (() => void) | undefined;
  /** Whether `pooled` of the pool's simulators fit in the Mac's at once beside the others (MacSims: those held, and
   * those being lent); `ahead`, one booted ahead of any start, in its memory too. */
  room: (pooled: number, ahead: boolean) => boolean = () => true;

  constructor(
    readonly home: string,
    private readonly config: IosConfig,
    private readonly options: SimulatorsOptions = {},
  ) {
    this.simctl = options.simctl ?? new Simctl(setDir(home));
    this.clones = options.clones ?? new Simctl(defaultSet(), this.simctl.xcrun);
    this.demand = new Demand(demandPath(home));
    this.templates = new Templates(templatesPath(home));
  }

  /** The node's own simulators in the clones' set, by name: never a person's, nor another node's. */
  readonly mine = (device: { name: string }) => ownClone(this.home, device.name);

  /**
   * Ready once the golden is made and the clones a stopped node left are deleted, but those of `keep` (the clones
   * agents still hold, which the node before left running); on a Mac opted in without a golden, the node starts making
   * it, and that deletes every clone. Which of `keep` are still there.
   */
  async start(keep: string[] = []): Promise<Set<string>> {
    // The node stopped while making it; it starts again below.
    if (readState(this.home).preparing) writeState(this.home, { preparing: false });
    const golden = findGolden(this.home, this.config.deviceType);
    if (golden) {
      this.prep = { at: "starting" };
      // The node's own set holds only the golden and the templates now: a clone an older node lent there goes too.
      const cleared =
        (await clearHomes(this.home, keep)) +
        (await clear(this.simctl, [golden.udid, ...this.templates.udids(), ...keep])) +
        (await clear(this.clones, keep, this.mine));
      if (cleared > 0) console.info(`${cleared} iOS simulators a stopped node left were deleted`);
      try {
        this.templates.keepOnly(new Set((await this.simctl.devices()).map((d) => d.udid)));
      } catch {
        // Kept as they are: a template that doesn't clone is made again.
      }
      this.ready(golden);
      return new Set(keep);
    }
    if (optedIn(this.config) && this.options.lazy !== true) this.beginPrepare();
    return new Set();
  }

  /** Starts making the golden, once. */
  private beginPrepare(): void {
    if (this.blocked) return;
    if (this.prep.at !== "wanted" && this.prep.at !== "missing" && this.prep.at !== "deferred") return;
    let release: (() => void) | undefined;
    let short: NoRoom | undefined;
    try {
      release = this.reserveBoot?.(false);
    } catch (e) {
      if (!(e instanceof NoRoom)) throw e;
      short = e;
    }
    // Another simulator boots, or the disk is short: made as soon as that is over (`refill`, or the next start).
    if (this.reserveBoot && !release) {
      writeState(this.home, { preparing: false });
      this.prep = { at: "deferred", ...(short ? { short } : {}) };
      return;
    }
    this.prep = { at: "preparing" };
    writeState(this.home, { preparing: true });
    const before = this.options.beforePrepare ?? (async () => {});
    const make =
      this.options.prepare ?? ((home: string, type?: string) => before().then(() => prepare(home, type, this.simctl, this.clones)));
    const prepareGolden = async () => {
      try {
        return await make(this.home, this.config.deviceType);
      } finally {
        release?.();
      }
    };
    void prepareGolden().then(
      (golden) => {
        writeState(this.home, { preparing: false });
        this.templates = new Templates(templatesPath(this.home));
        this.ready(golden);
      },
      (e: Error) => {
        console.warn(`golden iOS simulator not made: ${e.message}`);
        writeState(this.home, { preparing: false, failed: e.message });
        this.prep = { at: "missing", why: e.message, atMs: Date.now() };
      },
    );
  }

  /** Makes the pool and starts filling it. */
  private ready(golden: Golden): void {
    const warm = this.config.warm;
    const slots = typeof warm === "number" && Number.isInteger(warm) && warm >= 0 ? warm : WARM_DEFAULT;
    const pool = new Pool(
      this.simctl,
      this.clones,
      this.home,
      golden,
      slots,
      async (home, lent) => {
        if (this.blocked) throw new Error(this.blocked.message);
        await (this.options.runner ?? startRunner)(home, lent);
      },
      (pooled, ahead) => !this.blocked && this.room(pooled, ahead),
      this.demand,
      this.templates,
      ...(this.options.settle ? [this.options.settle] : []),
    );
    pool.reserveBoot = this.reserveBoot;
    pool.refill();
    this.prep = { at: "ready", pool };
    this.onReady?.();
  }

  /** Whether the Mac is making its golden (a start found none for its agent-device, and makes one again). */
  preparing(): boolean {
    return this.prep.at === "preparing" || this.prep.at === "deferred";
  }

  /** Whether the node is still taking over the simulators a stopped one left. */
  starting(): boolean {
    return this.prep.at === "starting";
  }

  usable(): boolean {
    return this.prep.at === "ready";
  }

  /** Whether the Mac offers simulators at all: all but a Mac that runs agents and has no Xcode to make them with. */
  offered(): boolean {
    if (this.options.lazy !== true || this.prep.at === "ready") return true;
    const x = this.xcodeNow();
    return x === undefined || "ok" in x;
  }

  /** Whether a start may begin here now: its golden made, or (a Mac that runs agents) Xcode there to make it with. */
  startable(): boolean {
    if (this.blocked) return false;
    if (this.prep.at === "ready") return true;
    if (this.options.lazy !== true || this.prep.at === "starting") return false;
    const x = this.xcodeNow();
    return x === undefined || "ok" in x;
  }

  private xcodeNow(): Xcode | undefined {
    return (this.options.xcode ?? (this.options.prepare ? undefined : xcode))?.();
  }

  /** Boots the warm clone again where there is room for it now (a simulator went). */
  refill(): void {
    if (this.prep.at === "deferred") this.beginPrepare();
    if (this.prep.at === "ready") this.prep.pool.refill();
  }

  /** Where this Mac's simulators stand, for the doctor (the heartbeat's `load.ios`). */
  health(): IosHealth | undefined {
    if (this.config.enabled === false) return undefined;
    if (this.blocked) return { state: "unavailable", message: this.blocked.message };
    const lazy = this.options.lazy === true;
    return healthFrom(this.config, findGolden(this.home, this.config.deviceType), readState(this.home), this.options.xcode ?? xcode, nodeRuns, lazy)?.health;
  }

  private pool(): Pool {
    if (this.blocked) throw new ToolError("failed", this.blocked.message, "Check the Mac in Settings › Machines");
    if (this.prep.at === "starting") throw new ToolError("failed", "This Mac's iOS sessions are starting up.", "try session_start again in a moment");
    if (this.prep.at !== "ready" && !optedIn(this.config)) {
      throw new ToolError(
        "failed",
        "This Mac isn't set up for iOS sessions.",
        'say so in your result: a person opts a Mac in with "ios": {"enabled": true} in its node.json (fleetd docs: iOS sessions)',
      );
    }
    // No Xcode, or no iOS runtime in it: said as it is, before any golden is tried.
    const x = this.prep.at === "ready" ? undefined : this.xcodeNow();
    if (x !== undefined && "err" in x) {
      throw new ToolError(
        "failed",
        `This Mac can't run iOS simulators: ${x.err}.`,
        x.fix === undefined ? "do without a simulator and say so in your result" : `do without a simulator and say so in your result; a person runs ${x.fix} on the Mac`,
      );
    }
    // A golden that failed is tried again by the next start that asks, once GOLDEN_RETRY_MS have passed; until then a
    // start hears why it failed, so one that waits doesn't make it again and again.
    if (this.prep.at === "missing" && Date.now() - this.prep.atMs < GOLDEN_RETRY_MS) {
      throw new ToolError(
        "failed",
        `This Mac's golden iOS simulator wasn't made: ${this.prep.why}.`,
        "carry on without a simulator and say so in your result; mac sim start tries making it again in a few minutes",
      );
    }
    if (this.prep.at === "missing") this.prep = { at: "wanted" };
    this.beginPrepare();
    const prep = this.prep as Prep;
    if (prep.at === "ready") return prep.pool;
    if (prep.at === "missing") {
      throw new ToolError("failed", `This Mac has no golden iOS simulator: ${prep.why}.`, "say so in your result: a person must look at this machine's node log");
    }
    if (prep.at === "deferred" && prep.short) throw prep.short;
    throw new ToolError(
      "failed",
      "This Mac is still making its golden iOS simulator (a boot to settle, then agent-device's runner built with xcodebuild).",
      "try session_start again in a few minutes, or carry on without it",
    );
  }

  /** `lend`, or with none warm yet about how long until one is. */
  lendOrWait(): { lent: [Lent, string] } | { waiting: Waiting } {
    const pool = this.readyPool();
    const taken = pool.take()!;
    if ("waiting" in taken) return taken;
    pool.demand.record(pool.goldenKind, Date.now());
    return { lent: [taken.lent, kindName(pool.goldenKind)] };
  }

  /**
   * `lendOrWait` of the device type `wanted` (`mac sim start --device`, a person's model) on `runtime`: a warm clone of
   * it where the pool has one; the golden's kind waits for one; any other is booted for this agent now, a clone of its
   * template where the pool made one (seconds), else made from nothing. Each start lent counts in the pool's demand,
   * so the kinds agents use are the ones it keeps warm.
   */
  async lendType(wanted: string, runtime?: string): Promise<{ lent: [Lent, string] } | { waiting: Waiting }> {
    const pool = this.readyPool();
    const unmade = (e: unknown) =>
      new ToolError(
        "failed",
        `No ${wanted} simulator was made: ${(e as Error).message}.`,
        "check the name against xcrun simctl list devicetypes (mac run), or use mac sim start without --device for the Mac's iPhone",
      );
    let kind;
    try {
      kind = await pool.kindOf(wanted, runtime);
    } catch (e) {
      throw unmade(e);
    }
    const taken = pool.take(kind);
    if (taken && "waiting" in taken) return taken;
    if (taken) {
      pool.demand.record(kind, Date.now());
      return { lent: [taken.lent, kindName(kind)] };
    }
    // One booted for the agent counts in the Mac's simulators at once as a clone does (MacSims counts it as being lent):
    // the warm clone wanted least, or the one still booting, gives way to it.
    if (!this.room(pool.pooled(), false)) await pool.shed();
    let lent;
    const release = this.reserveBoot?.(false);
    if (this.reserveBoot && !release) return { waiting: pool.refills.wait(Date.now()) };
    try {
      lent = await pool.make(kind);
    } catch (e) {
      throw unmade(e);
    } finally {
      release?.();
    }
    pool.demand.record(kind, Date.now());
    // The pool learns the kind: its template, then a warm one, where there is room.
    pool.refill();
    return { lent: [lent, kindName(kind)] };
  }

  /** The pool, or why a start can't have a simulator here, said for `mac sim start`. */
  private readyPool(): Pool {
    try {
      return this.pool();
    } catch (e) {
      throw e instanceof ToolError && !(e instanceof NoRoom) ? simWords(e) : e;
    }
  }

  /** The device type a start that names none gets: the golden's, else the plain iPhone `pick` chooses. */
  async plainType(): Promise<string> {
    if (this.prep.at === "ready") return this.prep.pool.golden.deviceType;
    return pick(await this.simctl.runtimes())[1].identifier;
  }

  /** About how long until the `nth` clone from now is ready (Pool.readyIn); undefined while there is no pool. */
  readyIn(nth: number): number | undefined {
    return this.prep.at === "ready" ? this.prep.pool.readyIn(nth) : undefined;
  }

  warm(): number {
    return this.prep.at === "ready" ? this.prep.pool.warm() : 0;
  }

  clearRequests(): void {
    if (this.prep.at === "ready") this.prep.pool.clearRequests();
  }

  async retireTemplates(shutdown: Set<string>): Promise<string[]> {
    if (this.prep.at !== "ready" || this.prep.pool.booting() || this.templates.retiring.size) return [];
    const saved = this.templates.udids();
    const golden = this.prep.pool.golden.udid;
    const retired = saved.filter((udid) => shutdown.has(udid) && udid !== golden);
    if (!retired.length) return [];
    for (const udid of retired) this.templates.retiring.add(udid);
    const gone: string[] = [];
    for (const udid of retired) {
      try {
        await this.simctl.delete(udid);
        gone.push(udid);
      } catch (error) {
        console.warn(`could not retire iOS simulator template ${udid}: ${String(error)}`);
      }
    }
    if (gone.length) this.templates.keepOnly(new Set(this.templates.udids().filter((udid) => !gone.includes(udid))));
    this.templates.retiring.clear();
    return gone;
  }

  /** The pool's simulators up or on their way (Pool.pooled). */
  pooled(): number {
    return this.prep.at === "ready" ? this.prep.pool.pooled() : 0;
  }

  /** One the pool holds beyond its plan goes (Pool.shedOver): whether one went. */
  async shedOver(): Promise<boolean> {
    return this.prep.at === "ready" ? this.prep.pool.shedOver() : false;
  }

  /** The warm clone wanted least, or a boot under way, goes (Pool.shed). */
  async shed(): Promise<void> {
    if (this.prep.at === "ready") await this.prep.pool.shed();
  }

  /** The simulators in the set the pool knows (Pool.own); undefined until it is ready, when a golden may be booting. */
  own(): Set<string> | undefined {
    return this.prep.at === "ready" ? this.prep.pool.own() : undefined;
  }

  /** Every waiting clone goes (the node stops). */
  async shutdown(): Promise<void> {
    if (this.prep.at === "ready") await this.prep.pool.drain();
  }
}
