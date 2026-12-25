// Android sessions: an agent opens one with `session_start` kind
// android. The node lends it a booted `-read-only` copy of its Android emulator from a warm pool (emulator.ts), points
// the agent's agent-device at the copy's serial (agent_device.ts) and records the screen through scrcpy's stream
// (scrcpy.ts) as a browser session's video; `session_end` throws the copy away. The session shares the browser
// sessions' action log, recording format, upload and hub storage (node/browser/record.ts); the kind router
// (router.ts) sends each call of an android session here.
//
// Live view and takeover: the hub's `browser_watch`, `browser_input` and `browser_control` for an android session come
// here (live.ts); the browser's own go on to the broker.
//
// A screen hosted here for another machine takes `device` steps (work.ts): the hub's install of a PR's build into a
// person's screen, each step opened by session routing from what the hub sealed with the screen's relay key.
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AndroidHealth, BrowserControl, BrowserControlTo, BrowserInput, BrowserSessionState } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import {
  type BrowserCallFrame,
  type BrowserControlFrame,
  type BrowserInputFrame,
  type BrowserWatchFrame,
  CAP_SCREEN_CONTROL,
  type ScreenControlFrame,
  type ScreenControlResult,
} from "../../shared/screens_wire.ts";
import { AndroidDevice, type Adb } from "./controls.ts";
import { CAP_SESSION_ANDROID } from "../../shared/node_link.ts";
import type { ThreadItem } from "../../shared/sessions.ts";
import { GIVE_UP_MS, giveUp, readMeta, report, Steps, upload, waitingIn } from "../browser/record.ts";
import { hubCall, type Node, toHub } from "../browser/node.ts";
import { router as sessionRoute } from "../session_route/index.ts";
import { writeAtomic } from "../secrets/files.ts";
import { agentEnv, binDir, clearLocalAssignments, findAgentDevice, install as installAgentDevice, pluginDir, release, writeConfig, VERSION as AGENT_DEVICE_VERSION } from "./agent_device.ts";
import { removeForwarder } from "../mac_tool/shim.ts";
import { killLeftovers, type Lent, Pool } from "./emulator.ts";
import { sweepRuns } from "./runs.ts";
import { deviceInput, Pump } from "./live.ts";
import { type Answer, router, type Screens } from "./router.ts";
import { Stream } from "./scrcpy.ts";
import { adb, deviceDir, findSdk, install as installSdk, installClient, kvm, type KvmCheck, PINS, type Sdk, sdkAt, sdkEnv, supported } from "./sdk.ts";
import { type AndroidBox, type BoxedEmulator, startInBox } from "../place/box_android.ts";
import { hasBox, hostedBox } from "../place/hosted.ts";
import { boxes } from "../sandbox/remote/boxes.ts";
import { recordingsDir, Session, type StreamStarter } from "./session.ts";
import { commandLine, type DeviceCall, type DeviceDone, isHostKey, ranDone, ranOutput, RUN_WAIT, Work } from "./work.ts";
import * as perf from "../screen/perf.ts";
import { toBrowserFrame } from "../screen/live.ts";

/** A session no tool call touched this long is ended (node.json `screenIdleMinutes`, else 30). */
const IDLE_MINUTES = 30;

// No switch turns them on or off (an older node.json's `device.enabled` is ignored): a Linux x86_64 machine runs
// them, and the first android start installs the emulator wherever KVM opens.

/** What the install left for the doctor between heartbeats: `<device dir>/state.json`. */
type InstallState = { installing: boolean; failed?: string };
const statePath = (home: string) => join(deviceDir(home), "state.json");

function readState(home: string): InstallState {
  try {
    const state = JSON.parse(readFileSync(statePath(home), "utf8")) as Partial<InstallState>;
    return { installing: state.installing === true, ...(typeof state.failed === "string" ? { failed: state.failed } : {}) };
  } catch {
    return { installing: false };
  }
}

function writeState(home: string, state: InstallState): void {
  try {
    mkdirSync(dirname(statePath(home)), { recursive: true });
    writeAtomic(statePath(home), JSON.stringify({ installing: state.installing, failed: state.failed ?? null }));
  } catch {
    // The doctor reads the next one.
  }
}

const newId = () => `B${[...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("")}`;

/** Whether a command the agent ran drove its device. */
export const drivesDevice = (command: string) => command.includes("agent-device");

const cut = (text: string) => [...text].slice(0, 500).join("");

/** Whether android sessions can run here, for the doctor (each heartbeat): undefined where they can't (not Linux x86_64). */
export function health(home: string, kvmCheck: KvmCheck = kvm): AndroidHealth | undefined {
  if (!supported()) return undefined;
  const installed = findSdk(home) !== undefined && findAgentDevice(home) !== undefined;
  const of = (state: AndroidHealth["state"], message: string, fix?: string): AndroidHealth => ({
    state,
    message: cut(message),
    ...(fix ? { fix: cut(fix) } : {}),
  });
  const k = kvmCheck();
  // Optional: a machine runs agents without them, and the doctor's line says so before why.
  if ("err" in k) return of("unavailable", `Android screens are optional, and can't run here yet: ${k.err.why}`, k.err.fix);
  if (installed) return of("ready", `Android screens are ready: ${PINS}, agent-device ${AGENT_DEVICE_VERSION}.`);
  const state = readState(home);
  if (state.installing) {
    return of("installing", "Installing the Android emulator for screens (about 2 GB), then booting it once to save its snapshot.");
  }
  if (state.failed) {
    return of("unavailable", `Installing the Android emulator failed: ${state.failed}. The next android session_start tries again.`);
  }
  return of("wanted", "KVM works; the Android emulator installs when an agent first asks for an Android screen.");
}

/** What the node lists at its link's hello for android sessions. */
export function capabilities(home: string, kvmCheck: KvmCheck = kvm): string[] {
  return health(home, kvmCheck)?.state === "ready" ? [CAP_SESSION_ANDROID] : [];
}

type Install = { at: "ready"; pool: Pool } | { at: "wanted" } | { at: "installing" } | { at: "missing"; why: string };

export type DevicesOptions = {
  kvm?: KvmCheck;
  /** How a session's stream starts: scrcpy's, or a test's. */
  stream?: StreamStarter;
  /** How the install runs: the pinned downloads, or a test's. */
  install?: (home: string) => Promise<Sdk>;
  /** The warm pool's size. */
  warm?: number;
  /** How long a hosted agent's start waits for its box's emulator before it says to come back. */
  boxWaitMs?: number;
};

/** How long a hosted agent's `session_start` waits for its box's emulator, within the call's own wait. */
const BOX_WAIT_MS = 50_000;

/** The node's android sessions. */
export class Devices implements Screens {
  private install: Install = { at: "wanted" };
  /** Live sessions by the agent session they belong to: one each. */
  private readonly sessions = new Map<string, Session>();
  /** Each session's device controls (controls.ts), on emulators this node runs; none for one in a hosted box. */
  private readonly devs = new Map<string, AndroidDevice>();
  /** Agent sessions whose `session_start` is under way: a second one is refused until it answers. */
  private readonly starting = new Set<string>();
  private readonly uploading = new Set<string>();
  readonly steps = new Steps();
  private readonly pumps = new Map<string, { pump: Pump; stop: () => void }>();
  /** The sessions with a finger down: a move counts as a drag only then. */
  private readonly pressed = new Set<string>();
  private readonly housekeeping: Timer;
  private readonly kvm: KvmCheck;
  /** Once no session is pointed at an emulator of the node before this one: none boots until then. */
  readonly cleared: Promise<void>;

  constructor(
    private readonly node: Node,
    private readonly options: DevicesOptions = {},
  ) {
    this.kvm = options.kvm ?? kvm;
    this.cleared = clearLocalAssignments(node.home);
    this.cleared.catch((e) => console.warn(`android sessions don't start: the ones before this start weren't cleared: ${(e as Error).message}`));
    const killed = existsSync(deviceDir(node.home)) ? killLeftovers(sdkAt(node.home)) : 0;
    if (killed > 0) console.info(`${killed} emulators a stopped node left running were killed`);
    void sweepRuns(sdkAt(node.home)).then((swept) => swept > 0 && console.info(`${swept} temporary folders of emulators that ended were removed`));
    // The node stopped during an install; the next session that asks starts it again.
    if (readState(node.home).installing) writeState(node.home, { installing: false });
    this.readyIfInstalled();
    this.housekeeping = setInterval(() => void this.housekeep(), 60_000);
  }

  private get home(): string {
    return this.node.home;
  }

  /** Makes the pool when the install is there and KVM opens, unless it is made. */
  private readyIfInstalled(): void {
    if (this.install.at === "ready" || "err" in this.kvm()) return;
    const sdk = findSdk(this.home);
    if (sdk && findAgentDevice(this.home)) this.ready(sdk);
  }

  /** Makes the pool and starts filling it. */
  ready(sdk: Sdk): void {
    const pool = new Pool(sdk, this.options.warm ?? 1, this.kvm);
    void this.cleared.then(() => pool.refill(), () => {});
    this.install = { at: "ready", pool };
    this.onReady?.();
  }

  /** Told when sessions start answering here (the node core's hello lists them from then on). */
  onReady: (() => void) | undefined;

  /** Whether sessions start here now: installed, with KVM opening. Only then do agents get agent-device. */
  usable(): boolean {
    return this.install.at === "ready" && "ok" in this.kvm();
  }

  /** Whether agents get agent-device: wherever KVM opens, so a session starts or the install finishes meanwhile. */
  offered(): boolean {
    return "ok" in this.kvm();
  }

  /** Starts installing what is missing, once. */
  private beginInstall(): void {
    if (this.install.at !== "wanted" && this.install.at !== "missing") return;
    this.install = { at: "installing" };
    writeState(this.home, { installing: true });
    void (async () => {
      try {
        if (!findAgentDevice(this.home)) await installAgentDevice(this.home);
        const sdk = await (this.options.install ?? ((home: string) => installSdk(home, this.kvm)))(this.home);
        writeState(this.home, { installing: false });
        this.ready(sdk);
      } catch (e) {
        const why = (e as Error).message;
        console.warn(`android emulator not installed: ${why}`);
        writeState(this.home, { installing: false, failed: why });
        this.install = { at: "missing", why };
      }
    })();
  }

  private pool(): Pool {
    const k = this.kvm();
    if ("err" in k) {
      throw new ToolError(
        "failed",
        `This machine can't run the Android emulator: ${k.err.why}`,
        k.err.fix ? `say so in your result: a person must run \`${k.err.fix}\` on this machine` : "say so in your result: a person must fix this machine",
      );
    }
    this.readyIfInstalled();
    // A failed install is tried again by the next session that asks.
    if (this.install.at === "missing") this.install = { at: "wanted" };
    this.beginInstall();
    const install = this.install as Install;
    switch (install.at) {
      case "ready":
        return install.pool;
      case "missing":
        throw new ToolError(
          "failed",
          `This machine has no Android emulator for sessions: ${install.why}.`,
          "say so in your result: a person must look at this machine's node log",
        );
      default:
        throw new ToolError(
          "failed",
          "This machine is still installing its Android emulator (about 2 GB, then one cold boot).",
          "try session_start again in a few minutes, or carry on without it",
        );
    }
  }

  /** Emulators booted for the next sessions. */
  warm(): number {
    return this.install.at === "ready" ? this.install.pool.warm() : 0;
  }

  count(): number {
    return this.sessions.size;
  }

  session(thread: string): Session | undefined {
    return this.sessions.get(thread);
  }

  live(thread: string): { id: string; kind: "android" } | undefined {
    const s = this.sessions.get(thread);
    return s ? { id: s.id, kind: "android" } : undefined;
  }

  byId(id: string): Session | undefined {
    for (const s of this.sessions.values()) if (s.id === id) return s;
    return undefined;
  }

  async handle(thread: string, frame: BrowserCallFrame): Promise<Answer> {
    switch (frame.call.op) {
      case "session_start":
        return { op: "session_start", ...(await this.sessionStart(thread, frame.cwd, String(frame.call.purpose ?? "an Android session"))) };
      case "session_end":
        return { op: "session_end", ...(await this.sessionEnd(thread)) };
      case "device":
        return { op: "device", ...(await this.device(thread, frame.call as unknown as DeviceCall)) };
      default:
        throw new ToolError("invalid", `${frame.call.op} is not available in Android sessions yet.`, "do without it and say so in your result");
    }
  }

  /**
   * An agent-device command, or a file it reads, for a screen this machine hosts for another (work.ts): the hub's
   * install of a PR's build into a person's screen. Run by the node's own wrapper on that screen's emulator alone, in
   * the screen's folder, and logged as an agent's command is; a person's control holds it back as the wrapper holds a
   * local one.
   */
  async device(thread: string, call: DeviceCall): Promise<DeviceDone> {
    if (!isHostKey(thread)) {
      throw new ToolError("invalid", "device steps are for an Android screen hosted for another machine", "run agent-device yourself");
    }
    const session = this.sessions.get(thread);
    if (!session) throw new ToolError("not_found", "No Android session is open.", "start one with session_start kind android");
    const work = new Work(this.home, thread);
    if (call.step !== "run") {
      session.touch();
      return work.step(call);
    }
    const args = Array.isArray(call.args) ? call.args.map(String) : [];
    work.check(args);
    const started = performance.now();
    const ran = await work.run(join(binDir(this.home), "agent-device"), agentEnv(this.home, thread, process.env.PATH), args, RUN_WAIT);
    session.step("agent-device", { command: commandLine(args) }, ran.exitCode === 0, ranOutput(ran), Math.round(performance.now() - started));
    return ranDone(ran);
  }

  private async sessionStart(thread: string, cwd: string, purpose: string): Promise<Record<string, unknown>> {
    // A hosted agent's emulator runs in its own box, whatever this machine runs (../place/box_android.ts).
    const own = this.inBox(thread);
    if (own) return this.boxStart(thread, cwd, purpose, own);
    const started = performance.now();
    if (this.starting.has(thread)) {
      throw new ToolError("invalid", "Another session_start of yours is under way.", "wait for its answer and use that session");
    }
    const open = this.sessions.get(thread);
    if (open) throw new ToolError("invalid", `Android session ${open.id} is open.`, "use it, or end it with session_end before starting another");
    // Held until the session is in the map (or the start fails): the only way in.
    this.starting.add(thread);
    try {
      const pool = this.pool();
      let lent;
      try {
        await this.cleared;
        lent = await pool.take();
      } catch (e) {
        throw new ToolError("failed", `The Android emulator did not start: ${(e as Error).message}.`, "try session_start again");
      }
      return await this.openOn(thread, cwd, purpose, lent, pool.sdk, started);
    } finally {
      this.starting.delete(thread);
    }
  }

  /** A session on an emulator lent to it, recorded and streamed from here. */
  private async openOn(thread: string, cwd: string, purpose: string, lent: Lent, sdk: Sdk, started: number): Promise<Record<string, unknown>> {
    const serial = lent.emulator.serial;
    try {
      writeConfig(this.home, thread, serial);
      // Take agent-device over from any held Mac simulator/iPhone forwarder on PATH.
      removeForwarder(this.home, thread);
    } catch (e) {
      lent.release();
      release(this.home, thread);
      throw new ToolError("failed", `The node could not point agent-device at the emulator: ${(e as Error).message}.`, "try session_start again");
    }
    const id = newId();
    let session: Session;
    try {
      // A host key's are what its agent's node sealed to this one; this node's own sessions' are its own.
      const secrets = sessionRoute(this.node).secretsOf(thread);
      session = await Session.open(
        lent,
        sdk,
        { id, thread, cwd, purpose, dir: join(recordingsDir(this.home), id), home: this.home, secrets, steps: this.steps },
        this.options.stream ?? Stream.start,
      );
    } catch (e) {
      lent.release();
      release(this.home, thread);
      throw new ToolError("failed", `The Android session did not start: ${(e as Error).message}.`, "try session_start again");
    }
    this.sessions.set(thread, session);
    this.devs.set(id, new AndroidDevice(emulatorAdb(sdk, serial)));
    session.step("session_start", { purpose, kind: "android", serial }, true, undefined, 0);
    void lent.emulator.exited?.then((why) => {
      if (this.sessions.get(thread) !== session) return;
      console.warn(`android session ${session.id} (${serial}) emulator exited unexpectedly: ${why}`);
      this.sessions.delete(thread);
      session.step("device_gone", { serial, why }, false, undefined, 0);
      session.setNote(`the Android emulator exited unexpectedly (${why})`);
      void this.close(session).catch(() => {});
    });
    void this.report(session, "live");
    return { sessionId: session.id, serial, startMs: Math.round(performance.now() - started) };
  }

  /**
   * `session_start` of an agent in a hosted box: its emulator boots in the box, the first time there after fetching
   * the pinned SDK (about two minutes in all). That is longer than a call may wait, so the boot goes on by itself and
   * a start that comes back before it is done says so; the next one, once it booted, opens the session on it.
   */
  private async boxStart(thread: string, cwd: string, purpose: string, own: AndroidBox | "starting"): Promise<Record<string, unknown>> {
    if (own === "starting") throw new ToolError("invalid", "Your sandbox is still starting.", "try session_start again in a moment");
    const started = performance.now();
    if (this.starting.has(thread)) throw new ToolError("invalid", "Another session_start of yours is under way.", "wait for its answer and use that session");
    const open = this.sessions.get(thread);
    if (open) throw new ToolError("invalid", `Android session ${open.id} is open.`, "use it, or end it with session_end before starting another");
    this.starting.add(thread);
    try {
      let pending = this.booting.get(thread);
      if (!pending) {
        pending = (async () => this.boxEmulator(own, { home: this.home, thread, client: await this.boxClient(this.home) }))();
        pending.catch(() => {});
        this.booting.set(thread, pending);
      }
      const done = await Promise.race([
        pending.then(
          (v) => ({ v }),
          (e: unknown) => ({ e: e as Error }),
        ),
        Bun.sleep(this.options.boxWaitMs ?? BOX_WAIT_MS).then(() => undefined),
      ]);
      if (!done) {
        throw new ToolError(
          "failed",
          "The Android emulator is starting in your sandbox: the first time there it fetches the emulator and boots it, about two minutes.",
          "call session_start kind android again in a minute; it carries on meanwhile",
        );
      }
      this.booting.delete(thread);
      if ("e" in done) throw new ToolError("failed", `The Android emulator did not start in your sandbox: ${done.e.message}.`, "do without it and say so in your result");
      return await this.openOn(thread, cwd, purpose, done.v.lent, done.v.sdk, started);
    } finally {
      this.starting.delete(thread);
    }
  }

  /** The hosted box an agent session runs in, where its emulator runs (`starting` while it is made); a test's own. */
  inBox: (thread: string) => AndroidBox | "starting" | undefined = (thread) => hostedBox(thread) ?? (hasBox(thread) ? "starting" : undefined);
  /** What drives an emulator in a box from here: the pinned adb, scrcpy server and ffmpeg, with agent-device for the
   * box (a test's own). */
  boxClient: (home: string) => Promise<Sdk> = async (home) => {
    const client = await installClient(home);
    if (!findAgentDevice(home)) await installAgentDevice(home);
    return client;
  };
  /** How an emulator boots in a box: ../place/box_android.ts, or a test's. */
  boxEmulator: (box: AndroidBox, o: { home: string; thread: string; client: Sdk }) => Promise<BoxedEmulator> = startInBox;
  /** Boots under way in agents' boxes, by agent session. */
  private readonly booting = new Map<string, Promise<BoxedEmulator>>();

  private async sessionEnd(thread: string): Promise<Record<string, unknown>> {
    const session = this.sessions.get(thread);
    if (!session) throw new ToolError("not_found", "No Android session is open.", "nothing to end");
    this.sessions.delete(thread);
    return this.close(session);
  }

  /** Ends a session already out of the map, and starts its upload. */
  private async close(session: Session): Promise<Record<string, unknown>> {
    // Out of the map but not yet ended: housekeeping's sweep leaves its recording alone until its upload has started.
    this.ending.add(session.id);
    this.devs.delete(session.id);
    try {
      this.unwatch(session.id);
      session.step("session_end", {}, true, undefined, 0);
      new Work(this.home, session.thread).remove();
      const files = await session.close();
      const note = session.note();
      // The end reaches the hub now, not only with the upload, which a missing or unreadable recording stops.
      void this.report(session, "uploading");
      void this.send(session.dir);
      return { sessionId: session.id, kind: "android", files: files.map(([file, bytes]) => ({ file, bytes })), ...(note ? { note } : {}) };
    } finally {
      this.ending.delete(session.id);
    }
  }

  /** Sessions out of the map whose end is still under way (their video): not yet a recording to send, nor one a
   * stopped node left. */
  private readonly ending = new Set<string>();

  private readonly hub = (thread: string, cwd: string, op: string, args: Record<string, unknown>) =>
    hubCall(this.node, op, args, { threadId: thread, cwd });

  /** Uploads a recording as the browser broker does (node/browser/record.ts); one that waited GIVE_UP_MS is lost. */
  private async send(dir: string): Promise<void> {
    if (this.uploading.has(dir)) return;
    this.uploading.add(dir);
    try {
      await upload(this.hub, dir);
    } catch (e) {
      const why = (e as Error).message;
      console.warn(`device recording ${dir}: not uploaded yet: ${why}`);
      const ended = (await readMeta(dir))?.endedAt;
      if (ended && Date.now() - Date.parse(ended) >= GIVE_UP_MS) await giveUp(this.hub, dir, `its upload kept failing: ${why}`).catch(() => {});
    } finally {
      this.uploading.delete(dir);
    }
  }

  /** Tells the hub where a session is now, in its agent's name. */
  private async report(session: Session, state: BrowserSessionState): Promise<void> {
    // Past live, it ended now: the hub has its end from this report, whatever becomes of its upload.
    const meta = session.meta(state === "live" ? undefined : new Date().toISOString());
    const device = state === "live" ? this.devs.get(session.id)?.report() : undefined;
    try {
      await this.hub(session.thread, session.cwd, "browser_session", { ...report(meta, state, session.control(), []), ...(device ? { device } : {}) });
    } catch (e) {
      console.warn(`device ${session.id}: not reported to the workspace: ${(e as Error).message}`);
    }
  }

  /**
   * Every minute: ends sessions idle past the limit, sends the recordings still waiting for the hub, and removes the
   * temporary folders of emulators proven gone since (one whose child outlived it, or killed at the node's start).
   */
  async housekeep(now = Date.now()): Promise<void> {
    await sweepRuns(sdkAt(this.home));
    const idle = IDLE_MINUTES * 60_000;
    for (const [thread, session] of [...this.sessions]) {
      if (session.idleFor(now) >= idle && session.control() === "agent") {
        console.info(`android session ${session.id} idle; ending it`);
        this.sessions.delete(thread);
        await this.close(session).catch(() => {});
      }
    }
    // A recording a stopped node left (this one's or a Rust node's) is ended and sent too.
    const live = [...this.sessions.values()].map((s) => s.id).concat([...this.ending]);
    for (const dir of await waitingIn(recordingsDir(this.home), live, now)) await this.send(dir);
  }

  /** Ends the agent session's screen `id` if it is open here; whether it was. */
  endScreen(thread: string, id: string): boolean {
    if (this.sessions.get(thread)?.id !== id) return false;
    this.ended(thread);
    return true;
  }

  /** The agent session ended: its emulator goes now and the recording to the hub, not after the idle timeout. */
  ended(thread: string): void {
    // A boot in its box no start took yet: its emulator and the ports here that reach it go too, so a continued agent
    // in a new box boots one there rather than open on this one.
    const boot = this.booting.get(thread);
    if (boot) {
      this.booting.delete(thread);
      void boot.then(
        (b) => b.lent.release(),
        () => {},
      );
    }
    const session = this.sessions.get(thread);
    if (!session) return;
    this.sessions.delete(thread);
    session.step("agent_session_ended", {}, true, undefined, 0);
    void this.close(session).catch(() => {});
  }

  /**
   * A finished `agent-device` command of a session with a live device: a line in its action log. The first after a
   * person handed the device back gives it to the agent again.
   */
  item(thread: string, item: ThreadItem): void {
    const kind = item.kind;
    if (kind.type !== "command" || (item.status !== "completed" && item.status !== "failed") || !drivesDevice(kind.command)) return;
    const session = this.sessions.get(thread);
    if (!session) return;
    const end = item.completedAt ? Date.parse(item.completedAt) : Number.NaN;
    const durationMs = Number.isNaN(end) ? 0 : Math.max(end - Date.parse(item.startedAt), 0);
    const ok = item.status === "completed" && (kind.exitCode === undefined || kind.exitCode === 0);
    session.step("agent-device", { command: kind.command }, ok, kind.output, durationMs);
    if (session.control() === "handing_back") {
      void session.setControl("agent", "agent").then(() => this.report(session, "live"));
    }
  }

  /** Each live session's latest step, for the heartbeat. */
  stepsNow(): { sessionId: string; step: unknown }[] {
    return this.steps.list();
  }

  // ---- live view ----

  /**
   * Starts or stops sending a session's screen to the hub; a watch already on takes the new budget. H.264 goes while
   * every watcher decodes it (`video`) and the budget carries it: a new watch, a relink or a lost frame (`key`) gets
   * the screen now as a JPEG, then a keyframe.
   */
  watch(frame: BrowserWatchFrame): void {
    const session = this.byId(frame.sessionId);
    if (!session) return;
    const on = this.pumps.get(session.id);
    if (!frame.on) return this.unwatch(session.id);
    const switched = session.want(frame.video === true, frame.kbps);
    if (on) {
      on.pump.kbps = frame.kbps;
      on.pump.relay = frame.relay;
      // A budget told again costs nothing; a switch to JPEG gets the decoder's first frame.
      if (session.wantsVideo() && (frame.key || switched)) session.key();
      return;
    }
    const pump = new Pump(session.id, () => session.control(), (f) => toHub(this.node, toBrowserFrame(f)), frame.kbps, frame.relay);
    // Android's own encoder makes its H.264, in the emulator (../screen/perf.ts).
    if (session.wantsVideo()) perf.note(session.id, { encoder: "emulator" });
    const stop = session.watch((f) => pump.offer(f));
    this.pumps.set(session.id, { pump, stop });
    if (session.wantsVideo()) session.key();
  }

  private unwatch(id: string): void {
    const on = this.pumps.get(id);
    if (!on) return;
    on.stop();
    on.pump.stop();
    this.pumps.delete(id);
  }

  input(frame: BrowserInputFrame): void {
    const session = this.byId(frame.sessionId);
    if (!session) return;
    const pressed = { down: this.pressed.has(session.id) };
    const input = deviceInput(frame.input as BrowserInput, pressed);
    if (input && !session.input(input)) console.debug(`device ${session.id}: input not delivered`);
    if (pressed.down) this.pressed.add(session.id);
    else this.pressed.delete(session.id);
  }

  /** A person's device control (`screen_control`) while they have control: a line in the session's log. */
  async screenControl(frame: ScreenControlFrame): Promise<ScreenControlResult> {
    const session = this.byId(frame.sessionId);
    const dev = session && this.devs.get(session.id);
    if (!session || !dev) return { id: frame.id, error: { code: "invalid", message: `Screen ${frame.sessionId} has no device controls here.` } };
    if (session.control() !== "human") {
      return { id: frame.id, error: { code: "invalid", message: "Take the screen over first: its controls are the person's in control." } };
    }
    const started = performance.now();
    try {
      const shot = await dev.apply(frame.control);
      session.step("control", { control: frame.control, by: frame.by }, true, undefined, Math.round(performance.now() - started));
      await this.report(session, "live");
      return {
        id: frame.id,
        device: dev.report(),
        ...(shot ? { screenshot: { pngB64: Buffer.from(shot.png).toString("base64"), width: shot.width, height: shot.height } } : {}),
      };
    } catch (e) {
      const error = e instanceof ToolError ? e.toJSON() : { code: "failed" as const, message: (e as Error).message };
      session.step("control", { control: frame.control, by: frame.by }, false, error.message, Math.round(performance.now() - started));
      return { id: frame.id, error };
    }
  }

  /** A person takes the device, or hands it back; the hub waits to hear who drives, changed or not. */
  control(frame: BrowserControlFrame): void {
    const session = this.byId(frame.sessionId);
    if (!session) return;
    const to: BrowserControlTo = frame.control;
    const now = session.control();
    const next: BrowserControl = to === "human" ? "human" : now === "human" ? "handing_back" : now;
    this.pressed.delete(session.id);
    void session.setControl(next, frame.by).then(() => this.report(session, "live"));
  }

  /** The agent's environment for agent-device: the wrapper first on PATH, where agents get it. An agent in a hosted
   * box gets it wherever this node makes boxes: its emulator, and the wrapper, are in its box. */
  env(thread: string, path?: string): [string, string][] {
    return this.offered() || boxes() !== undefined ? agentEnv(this.home, thread, path) : [];
  }

  pluginDirs(): string[] {
    const dir = pluginDir(this.home);
    // As `env`: where this node makes boxes, its hosted agents get the skill with the command.
    return (this.offered() || boxes() !== undefined) && existsSync(join(dir, ".claude-plugin")) ? [dir] : [];
  }

  /** Ends every live session (the node stops); their recordings go at the node's next start. */
  async shutdown(): Promise<void> {
    clearInterval(this.housekeeping);
    for (const id of [...this.pumps.keys()]) this.unwatch(id);
    const all = [...this.sessions.values()];
    this.sessions.clear();
    for (const session of all) await session.close().catch(() => {});
    if (this.install.at === "ready") this.install.pool.drain();
  }
}

/** The node's android sessions, where the machine runs them (Linux x86_64); else undefined. */
export function devices(node: Node, options?: DevicesOptions): Devices | undefined {
  if (!supported()) return undefined;
  return node.area("device.android", (n) => new Devices(n, options));
}

/** Chains a hub frame's handler: an android session's frame comes here, any other goes on to the one before. */
function before(node: Node, tag: "browser_watch" | "browser_input" | "browser_control", mine: (f: Record<string, unknown>) => boolean): void {
  const link = node.area("link");
  const earlier = link.handler(tag);
  link.on(tag, (frame, ctx) => {
    if (!mine(frame as Record<string, unknown>)) earlier?.(frame, ctx);
  });
}

/** Wires the android sessions into the node (Rust `Devices::start`): the kind router, the hub's frames, the heartbeat. */
export function start(node: Node, options?: DevicesOptions): Devices | undefined {
  const d = devices(node, options);
  if (!d) return undefined;
  router(node).android = d;
  const ours = (f: Record<string, unknown>) => d.byId(String(f.sessionId)) !== undefined;
  before(node, "browser_watch", (f) => ours(f) && (d.watch(f as unknown as BrowserWatchFrame), true));
  before(node, "browser_input", (f) => ours(f) && (d.input(f as unknown as BrowserInputFrame), true));
  before(node, "browser_control", (f) => ours(f) && (d.control(f as unknown as BrowserControlFrame), true));
  const earlier = node.area("link").handler("screen_control");
  node.area("link").on("screen_control", (frame, ctx) => {
    const f = frame as unknown as ScreenControlFrame;
    if (ours(frame as Record<string, unknown>)) void d.screenControl(f).then((answer) => toHub(node, { t: "screen_control_result", ...answer }));
    else if (earlier) earlier(frame, ctx);
    else toHub(node, { t: "screen_control_result", id: f.id, error: { code: "not_found", message: `Screen ${f.sessionId} isn't live here any more.` } });
  });
  node.area("items").on((thread, item) => d.item(thread, item));
  const kvmCheck = options?.kvm ?? kvm;
  // An agent's claude gets agent-device's wrapper first on its PATH, pointed at its emulator, and its skill.
  node.area("launch").contribute({ env: (thread, path) => d.env(thread, path), pluginDirs: () => d.pluginDirs() });
  // Listed only while a start really answers here: the pool is made and KVM opens. An install that finishes later
  // links again with it.
  const caps = node.area("caps");
  caps.contribute(() => (d.usable() ? [CAP_SESSION_ANDROID, CAP_SCREEN_CONTROL] : []));
  d.onReady = () => caps.changed();
  node.area("hb").contribute((hb) => {
    hb.steps.push(...d.stepsNow());
    hb.busy.screens = (hb.busy.screens ?? 0) + d.count();
    const android = health(node.home, kvmCheck);
    if (hb.load && android) (hb.load as Record<string, unknown>).android = android;
  });
  return d;
}

/** Stops the android sessions as the node stops. */
export async function stop(node: Node): Promise<void> {
  await router(node).android?.shutdown();
}

/** adb on the node's emulator `serial`, with the node's SDK: screencap's PNG read as bytes. */
export function emulatorAdb(sdk: Sdk, serial: string): Adb {
  return {
    run: (args) => adb(sdk, serial, args, 15_000),
    async bytes(args) {
      const child = Bun.spawn([sdk.adb, "-s", serial, ...args], { env: { ...process.env, ...sdkEnv(sdk) }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
      try {
        const [out, err, code] = await Promise.all([new Response(child.stdout).arrayBuffer(), new Response(child.stderr).text(), child.exited]);
        if (code !== 0) throw new ToolError("failed", `The emulator's screenshot didn't go: ${err.trim().slice(0, 300)}`);
        return new Uint8Array(out);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
