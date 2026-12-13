// What a person watching an agent's iOS simulator sees, and what they do to
// it (the Rust node's ios/screen.rs, ported). The live view is fleetd-frames' stream of the simulator's framebuffer
// (../../screen/mac_frames.ts: a frame as soon as the screen changes, upright as its UI is), which runs from the
// screen's start while it has a video (its H.264 is the video too: sim_screen.ts), else only while someone watches;
// where that can't run, a loop of `simctl io screenshot` JPEGs while someone watches, at most one every MIN_GAP (each
// takes ~0.5 s). They are the same Frames an Android screen gives, sized in the screen's pixels.
//
// A person's input goes straight into the simulator's HID service while the stream runs and its helper says it can
// (./hid.ts: a finger, keys, the home button, as Simulator.app's own input, landing within a frame or two). Otherwise,
// and for what that can't carry (Back, text with no key on a US keyboard), it goes through agent-device on the agent's
// own home, so through its daemon and the XCTest runner it already started (0.4-0.9 s a gesture): a tap is `press`, a
// drag `swipe`, a held tap `longpress`, the wheel a `swipe`, typing `type`, and Enter, Home and Back their own
// commands. Inputs queue and run one at a time; scrolls and typing that pile up behind a slow command go as one. agent-device runs them only in a session, and keeps its sessions per working folder: the
// agent's is its job folder's, never the node's. So the first input it refuses opens one named for the simulator
// (`open --session`, no app; a folder's own may still be bound to a person's earlier iPhone): refused as
// the agent's session holds the simulator, the inputs go to that session by name (`--session`); opened, the inputs
// go to that new one, which is closed at hand-back so the agent's own `open` isn't refused.
import type { Frame, Input } from "../scrcpy.ts";
import { jpegSize } from "../../browser/fit.ts";
import { fpsFor, HARDWARE_FPS, kbpsFor, MAX_KBPS, type StreamFrame, type StreamRun } from "../../screen/live.ts";
import type { Display } from "../../screen/mac_frames.ts";
import { type Direct, Touches } from "./hid.ts";

/** The live view's frames come no closer together than this. */
export const MIN_GAP = 100;
/** Frames a second of a video nobody watches: the stream's H.264 alone. */
export const RECORD_FPS = 30;
/** A simulator's picture's longer side at most, in pixels: a phone's whole screen, sharp at a desktop window's size. */
export const SIM_SIDE = 1600;
/** A stream started again (`again`) that fails again isn't started again for this long, doubling with each failure up
 * to AGAIN_MAX, and back to none once it sends a frame: a phone on its cable whose capture keeps failing (macOS's
 * Camera prompt unanswered) isn't restarted, and its Camera asked for again, at every look at the phone. */
export const AGAIN_FIRST = 30_000;
export const AGAIN_MAX = 10 * 60_000;
/** How often a stream looks whether someone still watches: it stops this long after the last one left. */
const WATCHED_EVERY = 250;
/** After a failed screenshot, the next comes this much later. */
const FAILED_GAP = 1_000;
/** A touch held this long without moving is a long press. */
export const LONG_PRESS = 500;
/** A touch that moved less than this many points is a tap. */
const TAP_SLOP = 8;
/** One input command may take this long (the runner may be starting). */
export const COMMAND = 30_000;
/** What agent-device says when no session of its own is open on the simulator. */
export const NO_SESSION = "SESSION_NOT_FOUND";
/** agent-device's refusal of a session it holds on another simulator: the person's last iPhone, on the same home. */
export const BOUND_ELSEWHERE = "is already bound to";
/** How long an input waits for the helper's word on straight input (its first try answers within ~4 s), rather than
 * queueing behind agent-device, which in a fresh session takes seconds and holds up every input after it. */
export const DIRECT_WAIT = 5_000;

/** The session holding the simulator, as agent-device names it when it refuses an `open` (`DEVICE_IN_USE`). */
export function heldBy(said: string): string | undefined {
  return /in use by workspace session "([^"]+)"/.exec(said)?.[1];
}

/** A command run in a session by name: the flag right after the verb, before any `--`. */
export const inSession = (args: string[], session: string | undefined) => (session ? [args[0]!, "--session", session, ...args.slice(1)] : args);

/** Takes one screenshot of the simulator as JPEG. */
export type Shoot = () => Promise<Uint8Array>;

/** A running stream of the simulator's screen (../../screen/mac_frames.ts). */
export type LiveRun = StreamRun;
/** Starts a stream of the simulator's screen (../../screen/mac_frames.ts): each change a JPEG or H.264, sized in the
 * screen's own pixels (the picture may be smaller); `onDisplay` hears which display it shows, as that changes. */
export type Live = (onFrame: (frame: StreamFrame) => void, onDisplay?: (display: Display) => void) => Promise<LiveRun>;

/** What a stream does beyond the live view: `keep` it running for the video though nobody watches, the display it
 * shows (`panel`: a foldable's lit panel; undefined, the one that changed last), and `onDisplay` hears it. */
export type Keep = { keep: () => boolean; panel?: () => string | undefined; onDisplay?: (display: Display) => void };

const NO_KEEP: Keep = { keep: () => false };

/**
 * The stream (or the screenshot loop) of one simulator: it runs while `wanted` says someone watches, or while `keep`
 * keeps it for the video, a new frame to `onFrame` only when the screen changed. `run` starts it, once; it stops by
 * itself when nobody watches and nothing keeps it, or for good on `stop`. A video kept with nobody watching is H.264
 * alone at RECORD_FPS; JPEG watchers get JPEG beside it (`both`); H.264 watchers set its rate and frame rate.
 */
export class Shooter {
  private looping = false;
  private stopped = false;
  private seq = 0;
  private last: bigint | number | undefined;
  /** The stream while it runs. */
  private streaming: LiveRun | undefined;
  /** Why the stream failed, once it has: screenshots from then on. */
  private liveFailed: string | undefined;
  /** When `again` may start the failed stream again (performance.now() ms), and the wait after its next failure. */
  private againAt = 0;
  private againGap = 0;
  /** What the watchers take: H.264 (every one decodes it), their links' budget, and the frame rate they asked for. */
  private wants: { video: boolean; kbps: number | undefined; fps?: number } = { video: false, kbps: undefined };
  /** The screen's size in pixels, as the stream's last frame said. */
  private screen: [number, number] | undefined;

  constructor(
    private readonly shoot: Shoot,
    /** The screen's start, in performance.now() ms: a frame's `atMs` counts from it. */
    private readonly start: number,
    private readonly wanted: () => boolean,
    private readonly onFrame: (frame: Frame) => void,
    private readonly sleep: (ms: number) => Promise<unknown> = Bun.sleep,
    /** The screen as a stream, where the Mac can: a frame as it changes, not a screenshot each MIN_GAP at most. */
    private readonly live?: Live,
    private readonly kept: Keep = NO_KEEP,
  ) {
    // Kept for the video: it runs from the start.
    if (live && kept.keep()) this.run();
  }

  /** Whether the stream runs: someone watches, or the video keeps it. */
  private running(): boolean {
    return this.wanted() || (this.streams() && this.kept.keep());
  }

  /** Watchers came or went, or the device's pose changed: the stream hears what it now makes. */
  refresh(): void {
    this.tellWants();
  }

  /** Runs while someone watches (or the video keeps it); a new watcher meanwhile gets the screen at once. */
  run(): void {
    if (this.stopped) return;
    if (this.looping) {
      // The screen now, even unchanged: a new watcher hasn't seen it.
      this.last = undefined;
      this.tellWants();
      return this.streaming?.still();
    }
    this.looping = true;
    void (this.streams() ? this.stream(this.live!) : this.loop()).finally(() => (this.looping = false));
  }

  stop(): void {
    this.stopped = true;
    this.streaming?.stop();
  }

  /** Whether the stream is to run rather than screenshots: there is one, and it hasn't failed (or may start again). */
  private streams(): boolean {
    return this.live !== undefined && this.liveFailed === undefined;
  }

  /** The stream, failed and screenshots since, may start again (a real iPhone back on its cable): it runs from now, as
   * someone watches or the video keeps it, and the screenshots stop. Nothing while it runs, or within its wait after a
   * failure (AGAIN_FIRST), unless `fresh`: what made it fail is gone (macOS's Camera permission just allowed). */
  again(fresh = false): void {
    if (fresh) {
      this.againAt = 0;
      this.againGap = 0;
    }
    if (this.stopped || this.liveFailed === undefined || performance.now() < this.againAt) return;
    this.liveFailed = undefined;
    // A screenshot loop running sees it and hands over.
    if (!this.looping && this.running()) this.run();
  }

  /** H.264 from now on (every watcher decodes it), or JPEG; with H.264, `kbps` (undefined: the links keep up) is its
   * bit rate's bound, and `fps` the rate they asked for at most. Only a stream sends H.264: screenshots stay JPEG. */
  want(video: boolean, kbps: number | undefined, fps?: number): boolean {
    const switched = this.wants.video !== video;
    this.wants = { video, kbps, ...(fps === undefined ? {} : { fps }) };
    this.tellWants();
    return switched;
  }

  /** Whether straight input may still come: the stream runs, or starts, and its helper hasn't said either way. */
  directPending(): boolean {
    if (this.stopped || !this.looping || !this.streams()) return false;
    return this.streaming === undefined || this.streaming.inputPending?.() === true;
  }

  /** Where a person's input goes straight into the simulator, while the stream takes it. */
  direct(): Direct | undefined {
    const run = this.streaming;
    if (!run?.input?.() || !this.screen) return undefined;
    return { tell: (command) => run.tell(command), screen: this.screen };
  }

  /** A watcher lost an H.264 frame: the screen now as a JPEG (even unchanged), and the next H.264 frame a keyframe. */
  key(): void {
    this.last = undefined;
    this.streaming?.still();
  }

  private tellWants(): void {
    const run = this.streaming;
    if (!run) return;
    const { video, kbps, fps } = this.wants;
    const keep = this.kept.keep();
    run.tell(`side ${SIM_SIDE}`);
    run.tell(`panel ${this.kept.panel?.() ?? "-"}`);
    if (!this.wanted() && keep) {
      run.tell("h264");
      run.tell(`kbps ${MAX_KBPS}`);
      run.tell(`fps ${RECORD_FPS}`);
      return;
    }
    run.tell(video ? "h264" : keep ? "both" : "jpeg");
    run.tell(`kbps ${kbpsFor(video ? kbps : undefined)}`);
    // VideoToolbox's 60 a second, fewer for a slow link (live.ts fpsFor): the Mac's load is its own, not counted.
    if (video) run.tell(`fps ${fpsFor(HARDWARE_FPS, kbpsFor(kbps), 0, fps)}`);
    else if (keep) run.tell(`fps ${RECORD_FPS}`);
  }

  /** The stream, until nobody watches; screenshots instead if it can't start or stops by itself. */
  private async stream(live: Live): Promise<void> {
    let run: LiveRun;
    // A watcher that comes back gets the screen at once, changed or not.
    this.last = undefined;
    try {
      const onDisplay = (d: Display) => this.kept.onDisplay?.(d);
      run = await live((f) => {
        if (this.stopped) return;
        // It works: a failure from here on may start again at once.
        this.againGap = 0;
        const [width, height] = f.screen;
        this.screen = f.screen;
        const atMs = Math.round(performance.now() - this.start);
        if (f.kind === "h264") {
          const video = { data: f.data, key: f.key, ...(f.picture ? { size: f.picture } : {}) };
          return this.onFrame({ seq: ++this.seq, jpeg: new Uint8Array(0), width, height, atMs, video });
        }
        // A still asked for on an unchanged screen is the same picture: the watchers have it.
        const hash = Bun.hash(f.data);
        if (hash === this.last) return;
        this.last = hash;
        this.onFrame({ seq: ++this.seq, jpeg: f.data, width, height, atMs });
      }, onDisplay);
    } catch (e) {
      return this.failed((e as Error).message);
    }
    this.streaming = run;
    this.tellWants();
    let ended: string | undefined;
    void run.ended.then((why) => (ended = why ?? "it stopped"));
    while (this.running() && !this.stopped && ended === undefined) await this.sleep(WATCHED_EVERY);
    this.streaming = undefined;
    run.stop();
    if (ended !== undefined && !this.stopped) return this.failed(ended);
  }

  /** The stream failed: screenshots from now, until `again` starts it, no sooner than its wait. */
  private failed(why: string): Promise<void> {
    this.liveFailed = why;
    this.againAt = performance.now() + this.againGap;
    this.againGap = Math.min(Math.max(this.againGap * 2, AGAIN_FIRST), AGAIN_MAX);
    console.warn(`iOS live view: screenshots instead of a stream: ${why}`);
    return this.loop();
  }

  private async loop(): Promise<void> {
    let failing = false;
    // A watcher that comes back gets the screen at once, changed or not.
    this.last = undefined;
    while (this.wanted() && !this.stopped && !this.streams()) {
      const began = performance.now();
      let gap = MIN_GAP;
      try {
        const jpeg = await this.shoot();
        const size = jpegSize(jpeg);
        if (!size) throw new Error("the screenshot is not a JPEG");
        failing = false;
        // A still screen shoots the same bytes: the watcher has them already.
        const hash = Bun.hash(jpeg);
        if (hash !== this.last && !this.stopped) {
          this.last = hash;
          this.onFrame({ seq: ++this.seq, jpeg, width: size[0], height: size[1], atMs: Math.round(performance.now() - this.start) });
        }
      } catch (e) {
        if (!failing) console.warn(`iOS live view: a screenshot failed: ${(e as Error).message}`);
        failing = true;
        gap = FAILED_GAP;
      }
      await this.sleep(Math.max(gap - (performance.now() - began), 0));
    }
    // The stream may start again (`again`): it takes over.
    if (this.streams() && !this.stopped) return this.stream(this.live!);
  }
}

/** Turns a person's inputs, in the screen's pixels, into agent-device commands, in points. */
export class Gestures {
  private readonly scale: number;
  private down: { x: number; y: number; at: number } | undefined;

  /** `scale`: the screen's pixels per point. */
  constructor(scale: number) {
    this.scale = scale >= 1 ? scale : 1;
  }

  private point(x: number, y: number): [string, string] {
    const p = (v: number) => String(Math.round(Math.max(v, 0) / this.scale));
    return [p(x), p(y)];
  }

  /** The command for one input, if it ends a gesture; `now` in ms. */
  feed(input: Input, now: number): string[] | undefined {
    switch (input.kind) {
      case "touch": {
        if (input.action === "down") {
          this.down = { x: input.x, y: input.y, at: now };
          return undefined;
        }
        if (input.action === "move") return undefined;
        const down = this.down;
        this.down = undefined;
        if (!down) return undefined;
        const moved = Math.hypot(input.x - down.x, input.y - down.y) / this.scale;
        const [px, py] = this.point(down.x, down.y);
        if (moved < TAP_SLOP) return [now - down.at >= LONG_PRESS ? "longpress" : "press", px, py];
        return ["swipe", px, py, ...this.point(input.x, input.y)];
      }
      case "scroll": {
        // Scrolling down drags the content up.
        return ["swipe", ...this.point(input.x, input.y), ...this.point(input.x - input.dx, input.y - input.dy)];
      }
      case "key": {
        if (!input.down) return undefined;
        switch (input.key) {
          case "Enter":
            return ["keyboard", "return"];
          case "BrowserHome":
            return ["home"];
          case "BrowserBack":
            return ["back"];
          default:
            return undefined;
        }
      }
      case "text":
        // After `--`, so text that starts with `-` is typed, not read as a flag.
        return ["type", "--", input.text];
    }
  }
}

/** A command's arguments with the simulator named: its flags right after the verb, so they come before any `--`. */
export function commandArgs(args: string[], udid: string): string[] {
  return [...args.slice(0, 1), "--platform", "ios", "--udid", udid, ...args.slice(1)];
}

/** Folds inputs that piled up into fewer: scrolls one after another into one, text into one. */
export function coalesce(inputs: Input[]): Input[] {
  return coalesceTimed(inputs.map((input) => ({ input, at: 0 }))).map((t) => t.input);
}

/** An input and when it came (performance.now() ms): a gesture is timed by when the person made it, not when it ran. */
type Timed = { input: Input; at: number; queued?: boolean };

/** coalesce, each folded input at the time of the last it took in. */
function coalesceTimed(inputs: Timed[]): Timed[] {
  const out: Timed[] = [];
  for (const t of inputs) {
    const last = out.at(-1)?.input;
    const input = t.input;
    if (last?.kind === "scroll" && input.kind === "scroll") out[out.length - 1] = { input: { ...last, dx: last.dx + input.dx, dy: last.dy + input.dy }, at: t.at };
    else if (last?.kind === "text" && input.kind === "text") out[out.length - 1] = { input: { kind: "text", text: last.text + input.text }, at: t.at };
    else out.push(t);
  }
  return out;
}

/** How the person's commands run: the iOS wrapper, with the agent's environment (its daemon's home), on its udid. */
export type Runner = { wrapper: string; env: Record<string, string>; udid: string };

/** One command's end: whether it went, what it said (its errors, and its output: agent-device prints some there). */
export type Ran = { ok: boolean; said: string; ms: number };

/** One agent-device command on the simulator, given COMMAND to run. */
export async function runCommand(runner: Runner, args: string[], within = COMMAND): Promise<Ran> {
  const started = performance.now();
  let child;
  try {
    child = Bun.spawn([runner.wrapper, ...commandArgs(args, runner.udid)], { env: runner.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  } catch (e) {
    return { ok: false, said: `cannot run agent-device: ${(e as Error).message}`, ms: 0 };
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, within);
  try {
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    const ms = Math.round(performance.now() - started);
    if (timedOut) return { ok: false, said: `it did not finish in ${Math.round(within / 1000)} s`, ms };
    return { ok: code === 0, said: `${stderr}${stdout}`, ms };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A screen's queue of a person's inputs, run in order: straight into the simulator while `direct` says where, else
 * through agent-device. `onRan` hears each gesture (the screen's action log: agent-device's commands, and the same
 * words for one that went straight, `direct`); `stop` drops what is still queued.
 */
export class Hands {
  private readonly queue: Timed[] = [];
  /** Until when inputs wait for the helper's word on straight input: set by the first that waits, so a gesture's
   * inputs share one wait (DIRECT_WAIT), and past it they go through agent-device until the helper says. */
  private directBy: number | undefined;
  private readonly gestures: Gestures;
  private readonly touches = new Touches();
  /** The gestures that went straight, as agent-device would have run them: the action log's words. */
  private readonly logged: Gestures;
  /** Which way the finger down now went: its moves and lift go the same way. */
  private finger: { to: Direct; x: number; y: number } | "agent-device" | undefined;
  private touchLag = 0;
  private generation = 0;
  private wake: (() => void) | undefined;
  private drained: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  private working = false;
  private stopped = false;
  /** The agent's session the inputs go to, by name, once an `open` was refused for it. */
  private session: string | undefined;
  /** Whether the inputs opened a session of their own, which hand-back closes. */
  private opened = false;
  private releasing = false;

  constructor(
    private readonly runner: Runner,
    scale: number,
    private readonly onRan: (args: string[], ran: Ran, direct?: boolean) => void = () => {},
    private readonly run: (runner: Runner, args: string[]) => Promise<Ran> = runCommand,
    private readonly direct: () => Direct | undefined = () => undefined,
    /** Whether straight input may still come (Shooter `directPending`): an input waits DIRECT_WAIT for it at most. */
    private readonly pending: () => boolean = () => false,
    private readonly clock = { now: () => performance.now(), sleep: (ms: number) => Bun.sleep(ms) },
  ) {
    this.gestures = new Gestures(scale);
    this.logged = new Gestures(scale);
  }

  send(input: Input): boolean {
    if (this.stopped) return false;
    this.queue.push({ input, at: this.clock.now(), queued: this.working });
    if (!this.working) void this.work();
    return true;
  }

  stop(): void {
    this.stopped = true;
    this.cancel();
  }

  cancel(): void {
    this.generation++;
    this.wake?.();
    this.queue.length = 0;
    this.directBy = undefined;
    this.touchLag = 0;
    this.touches.cancel();
    const finger = this.finger;
    this.finger = undefined;
    if (finger && finger !== "agent-device") finger.to.tell(`touch cancel ${Math.round(finger.x)} ${Math.round(finger.y)} 0`);
  }

  release(cancel = true): void {
    if (this.stopped) return;
    if (cancel) this.cancel();
    else this.touches.liftWheel();
    this.releasing = true;
    if (!this.working) void this.work();
  }

  /** Resolves once everything queued has run (tests). */
  idle(): Promise<void> {
    if (!this.working) return Promise.resolve();
    this.drained ??= Promise.withResolvers<void>();
    return this.drained.promise;
  }

  private async pause(ms: number): Promise<void> {
    const wake = Promise.withResolvers<void>();
    this.wake = wake.resolve;
    await Promise.race([this.clock.sleep(ms), wake.promise]);
    this.wake = undefined;
  }

  private async work(): Promise<void> {
    this.working = true;
    try {
      while (this.queue.length > 0 && !this.stopped) {
        const generation = this.generation;
        for (const { input, at, queued } of coalesceTimed(this.queue.splice(0))) {
          if (generation !== this.generation) break;
          // Straight ones go as they come, with no turn of the event loop.
          const continuing = input.kind === "touch" && input.action !== "down";
          const waited = !continuing && this.waiting();
          if (waited) await this.awaitDirect(generation);
          if (generation !== this.generation) break;
          if (continuing && !this.finger) continue;
          if ((input.kind === "touch" || input.kind === "key") && this.touchLag > 0) {
            const remaining = at + this.touchLag - this.clock.now();
            if (remaining > 0) await this.pause(remaining);
            if (generation !== this.generation) break;
          }
          if (this.straight(input, at, waited || !!queued)) continue;
          const args = this.gestures.feed(input, at);
          if (!args) continue;
          let ran = await this.run(this.runner, inSession(args, this.session));
          if (generation === this.generation && !ran.ok && (ran.said.includes(NO_SESSION) || ran.said.includes(BOUND_ELSEWHERE))) {
            const retry = await this.reopen(args, generation);
            if (!retry) break;
            ran = retry;
          }
          if (this.stopped) return;
          if (!ran.ok) console.warn(`a person's input did not reach the iOS simulator (${args.join(" ")}): ${[...ran.said.trim()].slice(0, 300).join("")}`);
          this.onRan(args, ran);
        }
        if (generation !== this.generation && this.releasing) break;
      }
      if (this.releasing && !this.stopped) {
        this.releasing = false;
        const session = this.session;
        this.session = undefined;
        if (this.opened) {
          this.opened = false;
          const ran = await this.run(this.runner, inSession(["close"], session));
          if (!ran.ok) console.warn(`the person's agent-device session on the iOS simulator did not close: ${[...ran.said.trim()].slice(0, 300).join("")}`);
        }
      }
    } finally {
      this.working = false;
      if (this.queue.length && !this.stopped) void this.work();
      else {
        if (!this.finger) this.touchLag = 0;
        this.drained?.resolve();
        this.drained = undefined;
      }
    }
  }

  /** Sends `input` straight into the simulator if it can go that way now: whether it went. */
  private straight(input: Input, at: number, delayed: boolean): boolean {
    let to = this.direct();
    if (input.kind === "touch") {
      if (input.action === "down") {
        this.finger = to ? { to, x: input.x, y: input.y } : "agent-device";
        this.touchLag = to && delayed ? this.clock.now() - at : 0;
      } else {
        const finger = this.finger;
        if (input.action === "up") this.finger = undefined;
        if (!finger || finger === "agent-device") return false;
        to = finger.to;
        finger.x = input.x;
        finger.y = input.y;
      }
    }
    if (!to || !this.touches.feed(input, to)) return false;
    // The action log's line: what agent-device would have run (no line for each turn of the wheel).
    const words = input.kind === "scroll" ? undefined : this.logged.feed(input, at);
    if (words) this.onRan(words, { ok: true, said: "", ms: 0 }, true);
    return true;
  }

  /** Until the helper says whether it takes input: DIRECT_WAIT from the first input that waited, once. */
  private async awaitDirect(generation: number): Promise<void> {
    while (generation === this.generation && this.waiting()) await this.pause(20);
  }

  /** Whether an input should still wait for the helper's word. Once it has said, a later stream (a new watcher's) gets
   * a wait of its own. */
  private waiting(): boolean {
    if (this.direct() || !this.pending()) {
      this.directBy = undefined;
      return false;
    }
    this.directBy ??= this.clock.now() + DIRECT_WAIT;
    return this.clock.now() < this.directBy;
  }

  /**
   * press, swipe and type each need a session, and agent-device refuses them all without one: the input's own folder
   * has none, or has one bound to another simulator (a person's earlier iPhone, on the same agent-device home). Open
   * one named for this simulator, with no app: refused for the agent's session, go to that one by name.
   */
  private async reopen(args: string[], generation: number): Promise<Ran | undefined> {
    const own = `fleetd-${this.runner.udid}`;
    this.session = undefined;
    const open = await this.run(this.runner, inSession(["open"], own));
    if (open.ok) {
      this.opened = true;
      this.session = own;
      if (generation !== this.generation) return;
      return this.run(this.runner, inSession(args, own));
    }
    if (generation !== this.generation) return;
    this.session = heldBy(open.said);
    return this.session ? this.run(this.runner, inSession(args, this.session)) : open;
  }
}
