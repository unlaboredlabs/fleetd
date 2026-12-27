// The simulators agents hold on the agents' Mac (`sim_end`,
// `end_idle_sims`, `sim_env`): `mac sim start` lends an agent a clone from the warm pool (or one of the device type it
// named), within the Mac's budget of simulators at once and in the order agents asked (node/mac_tool/queue.ts); `mac
// sim end`, or 30 minutes without a step, gives it back and deletes it. While an agent holds one, its jobs' agent-device and plain simctl are pointed at it.
//
// Each simulator lent is a screen of the agent's too (sim_screen.ts), when the hub made one for the step that lent it:
// a person watches and takes it over in Screens, and it ends with the simulator.
//
// A node restart (an update installs as soon as it is ready) ends none of them: the clones run on in CoreSimulator,
// their agent-device daemons and runners in process groups of their own, and who holds which is kept in
// `<ios dir>/held.json`. The next node takes each one over (`adopt`), its screen under the same ids and its video
// going on in the same file;
// one it can't take over goes, and its agent's next agent-device says why (`env`).
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { ToolError } from "../../../shared/errors.ts";
import { BOOT_ROOM, FLOOR, NoRoom } from "../../mac_tool/disk.ts";
import { SIMS_DEFAULT, SIMS_MAX, simBudget, type SimWait } from "../../mac_tool/protocol.ts";
import { Queue, type Waiter } from "../../mac_tool/queue.ts";
import type { SimScreen as SimScreenKey } from "../../../shared/screens_wire.ts";
import { controlPath, release, sessionDir } from "../agent_device.ts";
import { writeAtomic } from "../../secrets/files.ts";
import { simWaiting, type Simulators } from "./index.ts";
import { cloneHome, Lent } from "./pool.ts";
import { type Runner, runCommand } from "./screen.ts";
import type { KeptScreen, SimScreens } from "./sim_screen.ts";
import { binDir, iosDir, iosEnv, writeConfig } from "./wrapper.ts";
import { foldable, Helpers, SimDevice, simctlControls, type DeviceState, type Shot } from "./controls.ts";
import { isPlainIphone, type Runtime, type Simctl } from "./simctl.ts";
import type { ScreenControl, SimModel, SimModels } from "../../../shared/contracts.ts";

/** A simulator nobody sent a step for this long goes. */
export const SIM_IDLE = 30 * 60_000;

/** What an agent's simulator goes by in agent-device's wrapper (its config, under the node's `sessions/`). */
export const simKey = (agent: string) => `mac-${agent}`;

/** `label`: the person a person's own simulator is for, its screen named for them. */
type Held = { lent: Lent; device: string; project: string; sinceMs: number; used: number; dev: SimDevice; label?: string };

/** A held simulator as `<ios dir>/held.json` keeps it for the next node: its clone, holder and screen. */
type Kept = {
  agent: string;
  udid: string;
  /** The clone's own agent-device home, and whether the pool started its runner there. */
  home: string;
  runner: boolean;
  scale: number;
  device: string;
  project: string;
  sinceMs: number;
  used: number;
  screen?: KeptScreen;
  /** Its device as fleetd last set it (controls.ts): a Duo's fold, the turn, light or dark. */
  state?: DeviceState;
  label?: string;
  /** The agent's `mac sim start` commands (`MacSims.starts`). */
  starts?: string[];
  /** "default": the clone is in the default set. A node before kept its clones in its own set, which it can't take over. */
  set?: "default";
};

/** The line of who waits for a simulator, each with its `starts` and when each last asked, kept through a node's restart. */
export const linePath = (home: string) => join(iosDir(home), "line.json");

type KeptWaiter = Waiter & { starts?: [string, number][] };

function keptLine(home: string): KeptWaiter[] {
  try {
    return JSON.parse(readFileSync(linePath(home), "utf8")) as KeptWaiter[];
  } catch {
    // Nobody waited.
    return [];
  }
}

export const heldPath = (home: string) => join(iosDir(home), "held.json");

/** Where an agent's simulator that went with a node restart says why, until its next `mac sim start` or `end`. */
export const endedPath = (home: string, agent: string) => join(sessionDir(home, simKey(agent)), "sim-ended");
/** The directory whose `agent-device` says so, first on the agent's PATH meanwhile. */
const endedBin = (home: string) => join(iosDir(home), "ended-bin");
/** The stand-in agent-device: it prints why the agent's simulator ended, and fails as agent-device unavailable. */
const ENDED_SCRIPT = '#!/bin/sh\ncat "$FLEETD_MAC_SIM_ENDED" >&2 2>/dev/null || echo "Your iOS simulator on the agents\' Mac ended: run mac sim start again." >&2\nexit 69\n';
type Started = { step: "sim_start"; udid: string; device: string };
type Queued = { step: "sim_queued"; place: number; secs: number | null; why: string; reason: SimWait };
/** The Mac's disk, as a start short of room sees it. */
export type Space = {
  free: () => number;
  /** Frees what fleetd safely can until `needed` is free. */
  make: (needed: number) => Promise<void>;
  /** What holds the disk, as the last sweep noted it. */
  holders: () => string | undefined;
};
/** How long the first in line waits for a sweep to make it room before it hears that it waits; the sweep goes on. */
const ROOM_WAIT = 60_000;
/** The first in line has the Mac free some room again this often while it is short. */
export const ROOM_AGAIN = 60_000;
/** After its start the node may still be checking the Mac's Xcode: who was in line before keeps waiting this long. */
const STARTUP = 5 * 60_000;
const WAIT_FIX = "mac sim start without --no-wait waits its turn, or carry on without one";

/** The Mac's memory (`sysctl -n hw.memsize`); 16 GB when it can't be read. */
export function memBytes(): number {
  try {
    const out = Bun.spawnSync(["sysctl", "-n", "hw.memsize"], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const n = Number(out.stdout.toString().trim());
    if (out.success && Number.isFinite(n) && n > 0) return n;
  } catch {
    // Not a Mac.
  }
  return 16 * 2 ** 30;
}

/** macOS's memory pressure (`sysctl kern.memorystatus_vm_pressure_level`): 1 normal, 2 warning, 4 critical; 1 when
 * it can't be read (not a Mac). Read again at most every few seconds. */
let lastPressure = { at: -Infinity, level: 1 };
export function memPressure(now = Date.now()): number {
  if (now - lastPressure.at < 5_000) return lastPressure.level;
  let level = 1;
  try {
    const out = Bun.spawnSync(["sysctl", "-n", "kern.memorystatus_vm_pressure_level"], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const n = Number(out.stdout.toString().trim());
    if (out.success && Number.isInteger(n) && n > 0) level = n;
  } catch {
    // Not a Mac.
  }
  lastPressure = { at: now, level };
  return level;
}

/** At this pressure level and above the pool keeps no simulator booted ahead: only those agents hold stay. */
export const PRESSURE_SHED = 2;

/** What a start is for beyond an agent's own: a person's simulator (`label`, "Ada"), ahead of agents in line, and the
 * runtime picked for it. `id`: the command's own, noted as it came in (`begin`); `again`: it asks once more. */
export type StartFor = { person?: string; runtime?: string; id?: string; again?: boolean };

export class MacSims {
  readonly held = new Map<string, Held>();
  /** The device controls' helpers (controls.ts), built at their first use. */
  private readonly helpers: Helpers;
  /** The agents waiting for one, in the order they asked. */
  readonly queue: Queue;
  /** The simulators' screens, where the Mac shows them (its link to the hub). */
  screens: SimScreens | undefined;
  /** How many at once the machine's screens settings say, as the hub's last `mac_call` carried it. */
  cap: number | undefined;
  /** Whether the agents' Mac has disk space for speculative boots. An admitted start still gets its clone. */
  diskRoom: () => boolean = () => true;
  diskFull: () => boolean = () => false;
  /** The Mac's disk, where the host watches it (mac_tool/index.ts). */
  space: Space | undefined;
  /** What the first in line lacks room for, until there is some: those behind it hear it too. */
  private short: NoRoom | undefined;
  /** The sweep making the first in line room, and when the last one ended. */
  private making: Promise<void> | undefined;
  private madeAt = -Infinity;
  private readonly startedAt = Date.now();
  /** Since when who waits, for the node's log. */
  private readonly waitingSince = new Map<string, number>();
  /** Each agent's `mac sim start` commands, by the id each has of its own, with when one that waits last asked (else 0):
   * only one in here takes or keeps a simulator, and `end` cancels all there are. */
  private readonly starts = new Map<string, Map<string, number>>();
  /** The starts, each with its agent, that took their turn and are getting a simulator, not yet held: each counts in the
   * Mac's at once, since one made from nothing (`--device`) boots for a minute or two before it is held. */
  private readonly starting = new Map<string, string>();
  /** Whether the line on disk is older than this one, after a write that failed. */
  private unkept = false;
  /** The simulators `end` gave back, until they are deleted. */
  private readonly ending = new Set<string>();
  /** Booted simulators in the node's set that are none of fleetd's, as the last `enforce` found them. */
  private strays = new Set<string>();

  constructor(
    /** The node's home: the wrapper's config for each agent, the golden's set. */
    readonly home: string,
    readonly simulators: Simulators,
    /** node.json's `mac.simulators`: how many agents may hold one at once; absent, from the Mac's memory. */
    private readonly setting: number | undefined,
    private readonly mem: () => number = memBytes,
    /** macOS's memory pressure level (`memPressure`), or a test's. */
    private readonly pressure: () => number = memPressure,
  ) {
    this.helpers = new Helpers(home);
    const line = keptLine(home);
    for (const { name, starts } of line) this.starts.set(name, new Map(starts));
    this.queue = new Queue(line, (now) => this.keepLine(now));
    // The warm clones are of the Mac's simulators at once: they boot only while there is room for them beside those
    // held and those being lent, and none boots ahead of a start while the Mac is short of memory or disk.
    const warmBudget = simBudget(this.mem());
    simulators.room = (pooled, ahead) => {
      const used = this.inUse();
      if (used + pooled > this.budget()) return false;
      if (!ahead) return true;
      return used + pooled <= warmBudget && this.diskRoom() && this.pressure() < PRESSURE_SHED;
    };
  }

  /** Writes the line down. One that can't be written (a full disk) stays as it last was, and is written at the next ask,
   * change or sweep, or as the node stops. */
  private keepLine(line: Waiter[]): void {
    const said = this.unkept;
    this.unkept = true;
    try {
      // A full disk still lets a file go.
      if (!line.length) rmSync(linePath(this.home), { force: true });
      else {
        mkdirSync(iosDir(this.home), { recursive: true });
        writeAtomic(linePath(this.home), JSON.stringify(line.map((waiter) => ({ ...waiter, starts: [...(this.starts.get(waiter.name) ?? [])] }) satisfies KeptWaiter)));
      }
      this.unkept = false;
    } catch (e) {
      if (!said) console.warn(`${new Date().toISOString()} WARN the line for the Mac's simulators was not written {"error":${JSON.stringify(String(e))}}`);
    }
  }

  /** Notes `mac sim start` command `id` of the agent, before anything is awaited for it: an `end` from now on cancels it. */
  begin(agent: string, id: string): void {
    this.starts.set(agent, (this.starts.get(agent) ?? new Map<string, number>()).set(id, 0));
  }

  /** The Mac's simulators agents have: held, or being lent now. */
  inUse(): number {
    return this.held.size + this.starting.size;
  }

  /** How many simulators agents may hold at once: the machine's screens settings, else node.json's, else SIMS_DEFAULT
   * or fewer on a small Mac; 1 to SIMS_MAX. */
  budget(): number {
    return Math.min(Math.max(this.cap ?? this.setting ?? Math.min(SIMS_DEFAULT, simBudget(this.mem())), 1), SIMS_MAX);
  }

  /**
   * The agent's simulator: its own again while it holds one, else within the budget a clone from the warm pool, or with
   * `device` a simulator of that device type (`mac sim start --device`). Simulators go to agents in the order they
   * asked (queue.ts): one that `wait`s and isn't first, or finds none free, hears its place in line; one that doesn't
   * wait is told why there is none, as before the line. With too little room on the disk the first in line has the Mac
   * free what it can, then waits like the rest until there is enough. A simulator lent now is the `screen` the hub made
   * for this step, when it made one.
   */
  async start(agent: { name: string; project: string }, device?: string, wait = false, screen?: SimScreenKey, as: StartFor = {}): Promise<Started | Queued> {
    // One without an id (a person's) is new each time it asks.
    const id = as.id ?? crypto.randomUUID();
    if (as.id === undefined) this.begin(agent.name, id);
    if (this.unkept) this.queue.changed();
    let got: Started | Queued;
    try {
      this.stands(agent.name, id);
      if (wait) {
        const now = Date.now();
        const starts = this.starts.get(agent.name)!;
        const first = !starts.get(id);
        starts.set(id, now);
        // Run again after a cut-off, it is in line already: the next node knows it too.
        if (first) this.queue.heard(agent.name, now, now);
      }
      if (as.again && !this.held.has(agent.name)) this.stillInLine(agent.name);
      got = await this.startOrWait(agent, id, device, wait, screen, as);
    } catch (e) {
      this.over(agent.name, id, wait);
      throw e;
    } finally {
      if (as.id === undefined) this.starts.get(agent.name)?.delete(id);
    }
    const since = this.waitingSince.get(agent.name);
    const log = (what: string) => console.info(`${new Date().toISOString()} INFO ${agent.name} ${what}`);
    if (got.step === "sim_start") {
      this.waitingSince.delete(agent.name);
      if (since !== undefined) log(`got its iOS simulator after ${Math.round((Date.now() - since) / 1000)} s in line`);
    } else if (since === undefined && got.reason !== "boot") {
      const waiting = new Set(this.queue.names(Date.now()));
      for (const name of this.waitingSince.keys()) if (!waiting.has(name)) this.waitingSince.delete(name);
      this.waitingSince.set(agent.name, Date.now());
      log(`waits in line for an iOS simulator, place ${got.place}: ${got.why}`);
    }
    return got;
  }

  private async startOrWait(agent: { name: string; project: string }, id: string, device: string | undefined, wait: boolean, screen: SimScreenKey | undefined, as: StartFor): Promise<Started | Queued> {
    for (let freed = false; ; freed = true) {
      try {
        return await this.attempt(agent, id, device, wait, screen, as);
      } catch (e) {
        if (!wait || !(e instanceof NoRoom)) throw e;
        this.short = e;
        const made = !freed && (await this.makeRoom(e.needed));
        this.stands(agent.name, id);
        this.stillInLine(agent.name);
        if (made) continue;
        return { step: "sim_queued", place: 1, secs: null, ...this.shortOf(e) };
      }
    }
  }

  /** Whether start `id` may still take or keep a simulator: refused once `end` cancelled it, whatever the agent started since. */
  private stands(name: string, id: string): void {
    if (!this.starts.get(name)?.has(id)) {
      throw new ToolError("failed", "This mac sim start is over: mac sim end cancelled it, or fleetd on the Mac restarted without it.", "mac sim start starts a new one");
    }
  }

  /** Start `id` failed. The agent's place in line is now that of its other starts waiting there, from when they last
   * asked, and gone without any. A cancelled one had none any more, nor had one with --no-wait. */
  private over(name: string, id: string, wait: boolean): void {
    const starts = this.starts.get(name);
    if (starts?.delete(id) && wait) this.queue.heard(name, Math.max(0, ...starts.values()), Date.now());
  }

  /** A waiting start is over once its agent is out of the line: it never gets in again by itself. */
  private stillInLine(name: string): void {
    if (!this.queue.names(Date.now()).includes(name)) {
      throw new ToolError("failed", "You are no longer in line for a simulator: the Mac heard nothing from your mac sim start for 7 minutes.", "mac sim start joins it again");
    }
  }

  /** Has the Mac free `needed` bytes, waiting ROOM_WAIT at most; false when it did so within ROOM_AGAIN. */
  private async makeRoom(needed: number): Promise<boolean> {
    const space = this.space;
    if (!space || (!this.making && Date.now() - this.madeAt < ROOM_AGAIN)) return false;
    this.making ??= (async () => {
      await this.shedSpare();
      await space.make(needed);
    })()
      .catch((e: unknown) => console.warn(`${new Date().toISOString()} WARN the Mac made no room for a simulator {"error":${JSON.stringify(String(e))}}`))
      .finally(() => {
        this.making = undefined;
        this.madeAt = Date.now();
      });
    await Promise.race([this.making, Bun.sleep(ROOM_WAIT)]);
    return true;
  }

  /** The wait for room in plain words: what is free, what it takes and who holds the disk. */
  private shortOf({ free, needed }: NoRoom): { why: string; reason: SimWait } {
    const holders = this.space?.holders();
    const short = `the Mac is short of disk space, ${Math.floor(free / 1e9)} GB free and ${Math.ceil(needed / 1e9)} GB needed, and fleetd`;
    if (this.making && !holders) return { why: `${short} is freeing what it can`, reason: "freeing" };
    return { why: `${short} freed what it could.${holders ? ` ${holders}` : ""} There is room once other agents' builds, simulators or tasks end`, reason: "room" };
  }

  /** Who has the Mac's simulators, for those who wait for one. */
  private users(): string {
    const names = [...new Set([...this.held.keys(), ...this.starting.values()])].map((name) =>
      this.held.get(name)?.label !== undefined ? "a person" : /^T\d+$/.test(name) ? name : "a lead",
    );
    return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : (names[0] ?? "others");
  }

  /** One try of `start`. Short of room it throws NoRoom, a waiting one keeping its place. */
  private async attempt(agent: { name: string; project: string }, id: string, device: string | undefined, wait: boolean, screen: SimScreenKey | undefined, as: StartFor): Promise<Started | Queued> {
    const mine = this.held.get(agent.name);
    if (mine) {
      this.queue.leave(agent.name);
      return heldAgain(mine, device);
    }
    const blocked = this.simulators.blocked;
    const startingUp = Date.now() - this.startedAt < STARTUP && (blocked ? blocked.state === "unknown" : this.simulators.starting());
    if (wait && startingUp && this.queue.names(Date.now()).includes(agent.name)) {
      return { step: "sim_queued", place: this.queue.ask(agent.name, Date.now()), secs: null, why: "fleetd on the Mac just restarted and is getting its simulators ready; you kept your place", reason: "setup" };
    }
    if (blocked) {
      const step = blocked.fix && blocked.command ? `${blocked.fix}: ${blocked.command}\n` : "Check the Mac in Settings › Machines. ";
      throw new ToolError(
        "failed",
        `The agents' Mac can't run iOS simulators yet: ${blocked.message}`,
        `${step}Simulator warmup resumes automatically when the checks pass.`,
      );
    }
    // Its start before is still booting its simulator (its `mac` gave up waiting for the answer): no second one. One
    // that was cancelled meanwhile gives its back.
    if ([...this.starting].some(([other, name]) => name === agent.name && this.starts.get(name)?.has(other))) {
      if (wait) {
        this.queue.ask(agent.name, Date.now());
        return { step: "sim_queued", place: 1, secs: null, why: "yours is booting", reason: "boot" };
      }
      throw new ToolError("failed", "Your simulator is still booting from your mac sim start before.", "run mac sim start again in a minute");
    }
    const budget = this.budget();
    const inUse = this.inUse();
    const turn = this.queue.turn(agent.name, wait, inUse, budget, Date.now(), as.person !== undefined);
    if (!turn.now) {
      const { place, full } = turn;
      if (!wait && full) throw new ToolError("failed", `All ${budget} of the Mac's iOS simulators are in use by other agents.`, WAIT_FIX);
      if (!wait) throw new ToolError("failed", `${place - 1} agents are waiting for the Mac's iOS simulators, and get theirs first.`, WAIT_FIX);
      const free = Math.max(budget - inUse, 0);
      const short = full || !this.short ? undefined : this.shortOf(this.short);
      return {
        step: "sim_queued",
        place,
        secs: !full && place <= free ? (this.simulators.readyIn(place) ?? null) : null,
        why: full
          ? `all ${budget} of the Mac's iOS simulators are in use, by ${this.users()}. One frees up when its agent ends it, or after 30 minutes without use`
          : short
            ? `the agents ahead of you get theirs first, and ${short.why}`
            : "the agents ahead of you get theirs first",
        reason: full ? "full" : (short?.reason ?? "turn"),
      };
    }
    let taken: Awaited<ReturnType<Simulators["lendType"]>>;
    // It counts from its turn: another start meanwhile finds the budget with this one in it.
    this.starting.set(id, agent.name);
    try {
      // The host refuses a start that doesn't wait (Host.room); one that waits is held back here.
      const free = this.space?.free() ?? Infinity;
      if (wait && free < FLOOR) throw new NoRoom("The Mac's disk is under its floor.", free, BOOT_ROOM);
      taken =
        device !== undefined || as.runtime !== undefined
          ? await this.simulators.lendType(device ?? (await this.simulators.plainType()), as.runtime)
          : this.simulators.lendOrWait();
    } catch (e) {
      this.stands(agent.name, id);
      if (wait && e instanceof NoRoom) throw e;
      // The Mac makes its golden first (a Mac that runs agents, at its first start): one that waits keeps its place.
      if (wait && this.simulators.preparing()) {
        return { step: "sim_queued", place: 1, secs: null, why: "this Mac is making its golden simulator, once: a few minutes", reason: "setup" };
      }
      throw e;
    } finally {
      // Nothing awaits between here and `held` below: it counts as held from then.
      this.starting.delete(id);
    }
    try {
      this.stands(agent.name, id);
    } catch (e) {
      if ("lent" in taken) void taken.lent[0].discard();
      throw e;
    }
    this.short = undefined;
    if ("waiting" in taken) {
      const { waiting } = taken;
      // The pool boots the start's simulator now that the start no longer counts as one being lent: its boot counts in
      // its place, and goes ahead of keeping others warm (Pool.take).
      this.simulators.refill();
      // First in line, and the pool is booting the clone that is the agent's.
      if (wait && waiting.retryIn === undefined) {
        return {
          step: "sim_queued",
          place: 1,
          secs: waiting.secs,
          why: waiting.failing === undefined ? "yours is booting" : `the last boot failed (${waiting.failing}); yours is booting again`,
          reason: waiting.failing === undefined ? "boot" : "failed",
        };
      }
      throw simWaiting(waiting);
    }
    const [lent, named] = taken.lent;
    // Another `mac sim start` of the agent's got one meanwhile: that one stays, this goes.
    const meanwhile = this.held.get(agent.name);
    if (meanwhile) {
      this.queue.leave(agent.name);
      void lent.discard();
      return heldAgain(meanwhile);
    }
    const key = simKey(agent.name);
    try {
      writeConfig(this.home, key, lent.udid, lent.runner ? lent.home : undefined);
    } catch (e) {
      void lent.discard();
      throw new ToolError("failed", `agent-device wasn't pointed at the simulator: ${(e as Error).message}`);
    }
    this.queue.leave(agent.name);
    rmSync(endedPath(this.home, agent.name), { force: true });
    const runner = this.runner(agent.name, lent.udid);
    const dev = this.device(lent.udid, named, runner);
    this.held.set(agent.name, {
      lent,
      device: named,
      project: agent.project,
      sinceMs: Date.now(),
      used: Date.now(),
      dev,
      ...(as.person !== undefined ? { label: as.person } : {}),
    });
    if (wait) this.simulators.refill();
    // A foldable must be put in its pose before anyone sees it; a standard device's appearance/text size are read
    // off the critical path so `mac sim start` returns immediately once the clone is ready.
    const openScreen = () => {
      if (screen && this.held.get(agent.name)?.dev === dev) {
        this.screens?.open({
          screen,
          agent: agent.name,
          udid: lent.udid,
          device: named,
          scale: lent.scale,
          runner,
          controlFile: controlPath(this.home, key),
          dev,
          ...(as.person !== undefined ? { label: as.person } : {}),
        });
      }
    };
    if (foldable(named)) {
      await dev.settle();
      this.stands(agent.name, id);
      openScreen();
    } else {
      openScreen();
      void dev.settle().then(() => {
        if (this.held.get(agent.name)?.dev !== dev) return;
        this.save();
        const s = this.screens?.of(agent.name);
        if (s) void this.screens?.report(s, "live");
      });
    }
    this.save();
    return { step: "sim_start", udid: lent.udid, device: named };
  }

  /**
   * The agent's simulator goes: deleted with its clone. Waiting for one, it leaves the line, and every start of its so
   * far is cancelled. Whether it held one.
   * `note`: why it went, on its screen's recording.
   */
  end(agent: string, note?: string): boolean {
    this.starts.delete(agent);
    this.queue.leave(agent);
    if (note === undefined) rmSync(endedPath(this.home, agent), { force: true });
    const held = this.held.get(agent);
    if (!held) return false;
    this.held.delete(agent);
    this.save();
    release(this.home, simKey(agent));
    const udid = held.lent.udid;
    this.ending.add(udid);
    // Its screen's video is finished before the simulator goes.
    void (this.screens?.close(agent, note) ?? Promise.resolve())
      .finally(() => held.lent.discard())
      .finally(() => {
        this.ending.delete(udid);
        this.simulators.refill();
      });
    return true;
  }

  /**
   * Holds the Mac to its budget, at every sweep: warm clones (or boots under way) go, the one wanted least first, while
   * those held and being lent fill the budget (the cap lowered, a person's simulator ahead of agents). Under memory
   * or disk pressure only clones a start waits for stay in the pool. A simulator booted in the node's set, or one of
   * the node's clones in the default set, booted or shut down, that is none of fleetd's now (a clone whose delete
   * failed, one an ended task's node left, one another process booted in the node's set) is shut down and deleted
   * once two sweeps in a row found it: a shut-down one used to keep its disk until the node restarted. A simulator an
   * agent holds is never touched, nor one in the default set that isn't the node's by name (a person's own, another
   * node's). What went, by udid.
   */
  async enforce(): Promise<string[]> {
    if (this.unkept) this.queue.changed();
    if (!this.diskRoom() && !this.starting.size && !this.queue.names(Date.now()).length) this.simulators.clearRequests();
    // One at a time, each the one wanted least, until the rest fit.
    for (let n = this.simulators.pooled(); n > 0 && !this.simulators.room(n, false); n--) {
      await this.simulators.shed();
      if (this.simulators.pooled() >= n) break;
    }
    await this.shedSpare();
    const sets = new Map<string, Simctl>();
    const shutdown = new Set<string>();
    const present = new Set<string>();
    try {
      for (const device of await this.simulators.simctl.devices()) {
        present.add(device.udid);
        if (device.state === "Shutdown") shutdown.add(device.udid);
        else sets.set(device.udid, this.simulators.simctl);
      }
      for (const device of await this.simulators.clones.devices()) {
        present.add(device.udid);
        // A clone of the node's is a stray shut down too: one whose delete failed keeps its disk until it goes.
        if (this.simulators.mine(device)) sets.set(device.udid, this.simulators.clones);
      }
    } catch {
      return [];
    }
    const candidates = [...sets.keys()];
    // Read after simctl answered, so a simulator lent meanwhile is known.
    const own = this.simulators.own();
    if (!own) {
      this.strays.clear();
      return [];
    }
    const known = new Set([...own, ...this.ending, ...[...this.held.values()].map((h) => h.lent.udid)]);
    const strays = new Set(candidates.filter((u) => !known.has(u)));
    const gone = [...strays].filter((u) => this.strays.has(u));
    this.strays = new Set([...strays].filter((u) => !gone.includes(u)));
    for (const udid of gone) {
      console.warn(`${new Date().toISOString()} WARN an iOS simulator of the node's that is none of fleetd's now was deleted {"udid":${JSON.stringify(udid)}}`);
      await new Lent(udid, cloneHome(this.home, udid), sets.get(udid)!).discard();
    }
    if (this.diskFull() && !this.starting.size) {
      for (const hold of this.held.values()) shutdown.delete(hold.lent.udid);
      const retired = await this.simulators.retireTemplates(shutdown);
      if (retired.length) console.info(`the Mac retired idle simulator templates: ${retired.join(", ")}`);
      gone.push(...retired);
    }
    if (!this.diskRoom() && !this.starting.size) {
      await this.simulators.simctl.temps?.prune(new Set([...present, ...known]));
    }
    this.simulators.refill();
    return gone;
  }

  /** Warm clones beyond the pool's plan go: under memory or disk pressure every one no start waits for. */
  private async shedSpare(): Promise<void> {
    for (let n = this.simulators.pooled(); n > 0 && (await this.simulators.shedOver()); n--);
  }

  /** A simulator's device controls, as fleetd last set them (`state`) when the node before held it. */
  private device(udid: string, device: string, runner: Runner, state?: DeviceState): SimDevice {
    const dev = new SimDevice(udid, device, simctlControls(this.simulators.clones, this.helpers, (args) => runCommand(runner, args), join(iosDir(this.home), "shots")));
    if (state) dev.state = state;
    return dev;
  }

  /** Writes who holds which simulator, and their screens, for the next node (`adopt`). */
  save(): void {
    const screens = this.screens?.kept() ?? new Map<string, KeptScreen>();
    const kept: Kept[] = [...this.held].map(([agent, h]) => ({
      agent,
      udid: h.lent.udid,
      home: h.lent.home,
      runner: h.lent.runner,
      scale: h.lent.scale,
      device: h.device,
      project: h.project,
      sinceMs: h.sinceMs,
      used: h.used,
      ...(screens.has(agent) ? { screen: screens.get(agent)! } : {}),
      state: h.dev.state,
      ...(h.label !== undefined ? { label: h.label } : {}),
      starts: [...(this.starts.get(agent)?.keys() ?? [])],
      ...(h.lent.simctl === this.simulators.clones ? { set: "default" as const } : {}),
    }));
    try {
      mkdirSync(iosDir(this.home), { recursive: true });
      writeAtomic(heldPath(this.home), `${JSON.stringify(kept, null, 2)}\n`);
    } catch (e) {
      console.warn(`${new Date().toISOString()} WARN the held iOS simulators were not written {"error":${JSON.stringify(String(e))}}`);
    }
  }

  /**
   * Takes over the simulators a stopped node left held (held.json), then starts the pool, which deletes every other
   * clone. Each is its agent's again at once, its screen too, so a step or a sweep meanwhile finds it; one whose clone
   * isn't booted any more, or that the pool's start deleted, then goes, and its agent is told why.
   */
  async adopt(): Promise<void> {
    let kept: Kept[] = [];
    try {
      kept = JSON.parse(readFileSync(heldPath(this.home), "utf8")) as Kept[];
    } catch {
      // None held, or a node before this file.
    }
    for (const k of kept) {
      if (this.held.has(k.agent)) continue;
      for (const id of k.starts ?? []) this.begin(k.agent, id);
      const lent = new Lent(k.udid, k.home, k.set === "default" ? this.simulators.clones : this.simulators.simctl);
      lent.runner = k.runner;
      lent.scale = k.scale;
      const runner = this.runner(k.agent, k.udid);
      const dev = this.device(k.udid, k.device, runner, k.state);
      // Its idle time starts again: a step's touch isn't kept on disk, so a node that died without its stop left `used`
      // as old as the last lend, and the first sweep would end a simulator its agent is busy with.
      this.held.set(k.agent, { lent, device: k.device, project: k.project, sinceMs: k.sinceMs, used: Math.max(k.used, Date.now()), dev, ...(k.label !== undefined ? { label: k.label } : {}) });
      if (k.screen) {
        this.screens?.resume(
          {
            screen: { sessionId: k.screen.sessionId, hostKey: k.screen.hostKey },
            agent: k.agent,
            udid: k.udid,
            device: k.device,
            scale: k.scale,
            runner,
            controlFile: controlPath(this.home, simKey(k.agent)),
            dev,
            ...(k.label !== undefined ? { label: k.label } : {}),
          },
          k.screen,
        );
      }
    }
    const adopted = kept.filter((k) => this.held.get(k.agent)?.lent.udid === k.udid);
    // One in the node's own set (a node before this one lent it there) goes with the pool's start.
    const left = await this.simulators.start(adopted.filter((k) => k.set === "default").map((k) => k.udid));
    let booted: Set<string> | string;
    try {
      booted = new Set((await this.simulators.clones.devices()).filter((d) => d.state === "Booted").map((d) => d.udid));
    } catch (e) {
      booted = `simctl didn't list it: ${(e as Error).message}`;
    }
    let taken = 0;
    for (const k of adopted) {
      if (this.held.get(k.agent)?.lent.udid !== k.udid) continue;
      const why = k.set !== "default"
        ? "fleetd moved agents' simulators into Xcode's default set, where Instruments finds them"
        : !left.has(k.udid)
        ? this.simulators.preparing()
          ? "the Mac is making its golden simulator again"
          : "this Mac isn't set up for iOS simulators any more"
        : typeof booted === "string"
          ? booted
          : !booted.has(k.udid)
            ? "it wasn't running any more"
            : undefined;
      if (why === undefined) {
        taken++;
        continue;
      }
      this.lose(k.agent, why);
    }
    this.save();
    if (taken > 0) console.info(`${new Date().toISOString()} INFO took over ${taken} iOS simulators agents held through the node's restart`);
  }

  /** The agent's simulator went with the node's restart: it ends, and the agent's next agent-device says why. */
  private lose(agent: string, why: string): void {
    const at = new Date().toISOString().slice(11, 19);
    const message = `Your iOS simulator ended when the agents' Mac's fleetd node restarted (${at} UTC): ${why}. Run \`mac sim start\` again, then retry.`;
    console.warn(`${new Date().toISOString()} WARN an iOS simulator held through the node's restart went {"agent":${JSON.stringify(agent)},"why":${JSON.stringify(why)}}`);
    try {
      mkdirSync(endedBin(this.home), { recursive: true });
      writeAtomic(join(endedBin(this.home), "agent-device"), ENDED_SCRIPT);
      chmodSync(join(endedBin(this.home), "agent-device"), 0o755);
      mkdirSync(sessionDir(this.home, simKey(agent)), { recursive: true });
      writeAtomic(endedPath(this.home, agent), `${message}\n`);
    } catch (e) {
      console.warn(`${new Date().toISOString()} WARN why an iOS simulator went was not written {"error":${JSON.stringify(String(e))}}`);
    }
    this.end(agent, `the simulator ended with the node's restart: ${why}`);
  }

  /** How a person's commands on the agent's simulator run: its wrapper, in the agent's own agent-device home (its
   * daemon and runner), past the control file that holds the agent's back. */
  private runner(agent: string, udid: string): Runner {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
    for (const [k, v] of this.env(agent, process.env.PATH) ?? []) env[k] = v;
    delete env.FLEETD_DEVICE_CONTROL;
    return { wrapper: join(binDir(this.home), "agent-device"), env, udid };
  }

  /**
   * A device control on the agent's simulator (`mac sim <control>`): refused while a person has control of its screen;
   * a screenshot comes back as its PNG.
   */
  async control(agent: string, control: ScreenControl, value?: string): Promise<{ shot?: Shot; device: string }> {
    const held = this.held.get(agent);
    if (!held) throw new ToolError("invalid", "You hold no simulator on the Mac.", "mac sim start first");
    held.used = Date.now();
    if (this.screens?.of(agent)?.control() === "human") {
      throw new ToolError(
        "invalid",
        "A person has control of your simulator now.",
        "carry on with other work, or end your turn: you are told the moment they hand it back",
      );
    }
    const started = performance.now();
    try {
      const shot = await held.dev.apply(control, value);
      this.save();
      this.screens?.controlled(agent, control, true, undefined, Math.round(performance.now() - started));
      return { ...(shot ? { shot } : {}), device: held.device };
    } catch (e) {
      this.screens?.controlled(agent, control, false, (e as Error).message, Math.round(performance.now() - started));
      throw e;
    }
  }

  /** The models a person may start here, and how many of the budget are booted (the Mac's `ios` host check). */
  async models(): Promise<SimModels> {
    return { models: modelsOf(await this.simulators.simctl.runtimes()), live: this.inUse(), max: this.budget() };
  }

  /** An agent's job on the Mac ended (its screen's log). */
  ran(agent: string, command: string, ok: boolean, durationMs: number): void {
    this.screens?.ran(agent, command, ok, durationMs);
  }

  /** A step of the agent's: its simulator isn't idle. */
  touch(agent: string): void {
    const held = this.held.get(agent);
    if (held) held.used = Date.now();
  }

  /** Ends the simulators of agents that sent no step for `idle`. */
  endIdle(idle = SIM_IDLE, now = Date.now()): string[] {
    const idleOnes = [...this.held].filter(([, h]) => now - h.used >= idle).map(([name]) => name);
    for (const name of idleOnes) this.end(name);
    return idleOnes;
  }

  /**
   * What points a job's agent-device (and plain simctl) at the agent's simulator, while it holds one: the wrapper
   * first on PATH, and for simctl and xctrace its udid and its device set, the default set (`xcrun simctl --set
   * "$FLEETD_MAC_SIM_SET" …`, `xcrun xctrace record --device "$FLEETD_MAC_SIM" …`).
   */
  env(agent: string, path?: string): [string, string][] | undefined {
    const held = this.held.get(agent);
    if (!held) {
      // Its simulator went with a node restart: its agent-device says so, rather than that there is none.
      const ended = endedPath(this.home, agent);
      if (!existsSync(ended)) return undefined;
      return [["PATH", path ? `${endedBin(this.home)}:${path}` : endedBin(this.home)], ["FLEETD_MAC_SIM_ENDED", ended]];
    }
    return [...iosEnv(this.home, simKey(agent), path), ["FLEETD_MAC_SIM", held.lent.udid], ["FLEETD_MAC_SIM_SET", held.lent.simctl.set]];
  }

  /** The simulators agents hold now, oldest first (the menu bar's activity). */
  activity(): { agent: string; projectId: string; device: string; sinceMs: number }[] {
    return [...this.held]
      .map(([agent, h]) => ({ agent, projectId: h.project, device: h.device, sinceMs: h.sinceMs }))
      .sort((a, b) => a.sinceMs - b.sinceMs || a.agent.localeCompare(b.agent));
  }

  /**
   * The node stops: the pool's waiting clones go, and every held simulator runs on, its screen's live view stopped, for
   * the next node to take over (`adopt`).
   */
  async stop(): Promise<void> {
    this.save();
    if (this.unkept) this.queue.changed();
    this.screens?.letGo();
    await this.simulators.shutdown();
  }

  /** Every held simulator goes, and the pool's. */
  async shutdown(): Promise<void> {
    await this.screens?.shutdown();
    for (const agent of [...this.held.keys()]) this.end(agent);
    await this.simulators.shutdown();
  }
}

/**
 * The iPhones and iPads Xcode's runtimes run, each with its runtimes newest first: plain iPhones first (the newest
 * number first), then the rest of the iPhones, the foldables and the iPads, as simctl lists them.
 */
export function modelsOf(runtimes: Runtime[]): SimModel[] {
  const byId = new Map<string, SimModel>();
  for (const r of [...runtimes].reverse()) {
    for (const t of r.supportedDeviceTypes) {
      const family = t.productFamily === "iPad" ? "ipad" : t.productFamily === "iPhone" ? (foldable(t.name) ? "foldable" : "iphone") : undefined;
      if (!family) continue;
      const m = byId.get(t.identifier) ?? { id: t.identifier, name: t.name, family, runtimes: [] };
      m.runtimes.push({ id: r.identifier, name: r.name });
      byId.set(t.identifier, m);
    }
  }
  const order = (m: SimModel) => (m.family === "iphone" ? (isPlainIphone(m.name) ? 0 : 1) : m.family === "foldable" ? 2 : 3);
  const number = (m: SimModel) => Number(/\d+/.exec(m.name)?.[0] ?? 0);
  return [...byId.values()]
    .map((m, i) => [m, i] as const)
    .sort(([a, i], [b, j]) => order(a) - order(b) || (order(a) === 0 ? number(b) - number(a) : 0) || i - j)
    .map(([m]) => m);
}

/** The simulator the agent holds, asked for again: the same one, unless it named another device type. */
function heldAgain(h: Held, device?: string): Started {
  if (device !== undefined && !h.device.startsWith(`${device} on `)) {
    throw new ToolError("invalid", `You hold a ${h.device} simulator already.`, `mac sim end, then mac sim start --device "${device}"`);
  }
  h.used = Date.now();
  return { step: "sim_start", udid: h.lent.udid, device: h.device };
}

/** The agent-device config the agent's simulator is named in (for tests and the doctor). */
export const simConfig = (home: string, agent: string) => join(sessionDir(home, simKey(agent)), "config.json");
