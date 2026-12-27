// The node's browser sessions (the broker, ./broker.ts, with the node's own parts): one per agent session at most, on a
// warm Chrome from the pool (a fresh process with an empty profile, thrown away at the end), reached by the agent only
// through the CDP proxy (proxy.ts). It answers agent-mcp's browser calls (through node/device's router), takes the
// hub's `browser_watch`, `browser_input`, `browser_control` and `session_end` frames, reports each session to the hub
// as a `browser_session` lead call in its agent's name, and gives the heartbeat each live session's latest step. Each
// session is recorded (record.ts): its action log from the agent's `agent-browser` commands (node.area("items")) and
// fleetd's own steps, its video where Playwright's ffmpeg is installed, and its DOM trace (the page after each of the
// agent's commands and each fill, session.ts); once it ends the recording goes to the hub, tried again each minute
// until it does.
//
// What a session may do beyond driving: fill a login from the vault or 1Password (credentials.ts, vault.ts), an address
// from the vault (address.ts), pay at a checkout with its card (cards.ts), and take a value only the person may type
// (secure_input.ts). From the first fill on, the
// session is sealed: every answer to the agent is scrubbed of the values, and the proxy lets through a narrower list.
//
// Every session starts with its bot's sign-ins, kept in the workspace (./signins.ts), and saves them back as it goes
// and as it ends. A bot's profile kept on this machine's disk from before (D221, D310: a lead's with no repo; chrome.ts
// `Kept`) is imported once: the next session of its lead or a person's screen of it runs on it, and it goes once that
// session's save landed (or at once, when the bot's sign-ins were forgotten since).
//
// Where Playwright's Chrome or agent-browser is missing, the node installs the pinned builds in the background as it
// starts, and Node.js first where the machine has none to install them with; a session's start waits for that install
// up to INSTALL_WAIT_MS. What it saw of both, the install and Chrome's start, is this machine's `health` (health.ts).
//
// A session on a fresh profile outlives the node where the machine can hold its Chrome (held.ts): as the node stops
// (an update, a restart) it lets go of it, and the next node takes it over from its snapshot, the agent's browser as
// it was. One importing a profile from before runs on the node's own pipe and ends with the node, as one that can't be
// held does; the agent is told why at its next command, by the next node too (`browser/ended.json`).
import { join } from "node:path";
import { ToolError } from "../../shared/errors.ts";
import { signinsKept } from "../actions/signins.ts";
import { findChrome, install as installChrome, installDir, Kept, keptDir, type Launched, launch, Pool, wipeDir } from "./chrome.ts";
import type { BrowserControlFrame, BrowserInputFrame, BrowserRtcFrame, BrowserWatchFrame } from "../../shared/screens_wire.ts";
import { CAP_BROWSER, CAP_SESSION_END, CAP_SESSION_HOST, CAP_SESSION_SEAL } from "../../shared/screens_wire.ts";
import { HUB_CAP } from "../wire.ts";
import {
  env as agentBrowserEnv,
  find as findAgentBrowser,
  install as installAgentBrowser,
  pluginDirs as agentBrowserPlugins,
  policyPath,
  VERSION as AGENT_BROWSER_VERSION,
  writeLauncher,
  writePolicyText,
} from "./agent_browser.ts";
import { type BrokerHost, BrowserBroker, type BrowserSnapshot, type LegacyProfile } from "./broker.ts";
import { type BrowserHealth, missingLibrary, retryMs, startTrouble, writeHealth } from "./health.ts";
import { ensureNode } from "./nodejs.ts";
import { canHold, dropHeld, heldRoot, keepSnapshot, launchHeld, leftHeld, localBox, proven, readEnded, writeEnded } from "./held.ts";
import type { ScreenBox } from "../place/box_chrome.ts";
import { vaultFor } from "./onepassword.ts";
import { loadOrCreateBoxKey, type NodeBoxKey } from "../identity.ts";
import { Proxy } from "./proxy.ts";
import { DiskRecordings, findFfmpeg, recordingsDir, Steps } from "./record.ts";
import { HEIGHT, WIDTH } from "./session.ts";
import { hubCall, type Node, onHub, onLocal, toHub } from "./node.ts";
import type { ScreenHooks, SessionsArea } from "../api.ts";
import { CAP_VAULT_FILL } from "../../shared/node_link.ts";
import { ensureFfmpeg } from "../device/sdk.ts";
import { liveEncoder } from "../screen/x264.ts";
import { Downloads, downloadsDir, sweepDownloads } from "./downloads.ts";

export { type BoxedFor, drivesBrowser, type LegacyProfile } from "./broker.ts";
export { NO_VIDEO } from "./record.ts";

/** How a session's browser starts: the node's Chrome through its pool, or a test's, on a fresh profile or `kept`, with
 * `extra` flags. */
export type Launcher = (kept?: string, extra?: string[]) => Promise<Launched>;

/** How long a session's start waits for the browser's install in progress: with the browser's launch after it,
 * inside the agent's wait for the node's answer (60 s). */
export const INSTALL_WAIT_MS = 30_000;

/** What installs the browser's parts: the pinned installs, or a test's stand-ins. */
export type Installer = { nodejs?: () => Promise<unknown>; agentBrowser: (home: string) => Promise<unknown>; chrome: (home: string) => Promise<unknown> };
const PINNED: Installer = { nodejs: ensureNode, agentBrowser: installAgentBrowser, chrome: installChrome };

/** Where the broker's browser comes from. */
type Install =
  | { kind: "ready"; pool: Pool }
  /** Not installed, and the install not started yet. */
  | { kind: "wanted" }
  | { kind: "installing"; step: string; since: number }
  /** The install failed, for this reason. `owed`: a session's start began it, and no start has answered with this
   * error yet (it failed after the start stopped waiting), so the next one does; otherwise the next start installs
   * again. */
  | { kind: "missing"; why: string; owed: boolean };

const noBrowser = (why: string) =>
  new ToolError(
    "failed",
    `This machine has no browser for sessions: ${why}.`,
    "session_start again tries the install again; if that fails too, say so in your result: a person must set up the browser on this machine (fleetd docs: Browser sessions)",
  );

/** Chrome didn't start: why, and what the person can run, for the agent to pass on. */
const notStarted = (why: string) => {
  const { detail, fix } = startTrouble(why);
  return new ToolError(
    "failed",
    `The browser didn't start. ${detail}.`,
    fix ? `do without it and say so in your result: a person can mend it by running on this machine: ${fix}` : "try session_start again in a minute; if it fails again, say so in your result",
  );
};

/** `ms` in words, to the second. */
const durationWords = (ms: number) => {
  const s = Math.floor(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
};

export type BrokerOptions = {
  /** Browsers kept launched for the next sessions: 1 for the node's Chrome, none for a test's launcher. */
  warm?: number;
  installer?: Installer;
};

export class Broker extends BrowserBroker {
  readonly kept: Kept;
  readonly home: string;
  private readonly node: Node;
  private install: Install;
  private readonly installer: Installer;
  /** Told when the install is done, ready or failed: the starts waiting on it. */
  private installDone: (() => void)[] = [];
  private readonly warmSize: number;
  /** Installs that failed in a row, and the next try. */
  private installsFailed = 0;
  private again: ReturnType<typeof setTimeout> | undefined;
  private written = "";

  constructor(node: Node, launcher?: Launcher, options: BrokerOptions = {}) {
    const self: { broker?: Broker } = {};
    // A session's latest step goes from the heartbeat once its recording reached the hub and its folder went.
    super(nodeHost(node, () => self.broker!), new Steps());
    self.broker = this;
    this.node = node;
    this.home = node.home;
    this.kept = new Kept(node.home);
    this.installer = options.installer ?? PINNED;
    this.install = { kind: "wanted" };
    if (launcher) this.install = { kind: "ready", pool: new Pool((_sandboxed, kept, extra) => launcher(kept, extra), options.warm ?? 0) };
    // The hub's runner launches no Chrome of its own: its agents' browsers run in their boxes.
    this.warmSize = options.warm ?? (node.config.runner === true ? 0 : 1);
    // A held Chrome dialled again counts only once it proves it is its folder's own (held.ts `proven`).
    const reattach = this.reattach;
    this.reattach = async (box, handle, firstId, ms) => {
      const again = await reattach(box, handle, firstId, ms);
      return this.isHeld(handle.dir) ? proven(again, handle.dir) : again;
    };
    for (const [thread, e] of readEnded(this.home)) this.endedFor.set(thread, e);
  }

  private isHeld(dir: string): boolean {
    return dir.startsWith(`${heldRoot(this.home)}/`);
  }

  /** Why each agent session's last browser session ended under it, kept on disk: the next node tells the agent too. */
  protected override endedChanged(): void {
    writeEnded(this.home, this.endedFor);
  }

  /** The Chrome node.json names (`browser.chrome`, `FLEETD_CHROME`), else the node's pinned install's. */
  private chrome(): string | undefined {
    const configured = this.node.config.browser?.chrome;
    return typeof configured === "string" ? configured : findChrome(installDir(this.node.home));
  }

  /**
   * As the node starts (Rust `Broker::start`): the pool, where the browser is installed, else its install from now in
   * the background, so the first session finds it done, or nearly.
   */
  prepare(): void {
    if (this.install.kind !== "wanted") return;
    const chrome = this.chrome();
    if (chrome && findAgentBrowser(this.home)) this.ready(chrome);
    else this.beginInstall(false);
  }

  /** Makes the pool of `chrome` and starts filling it. */
  ready(chrome: string): void {
    const profiles = join(this.home, "browser", "profiles");
    const sandbox = this.node.config.browser?.sandbox;
    const hold = canHold();
    const pool = new Pool<Launched>(
      (sandboxed, kept, extra) => {
        const sandboxOn = sandboxed && process.getuid?.() !== 0;
        return kept || !hold ? launch(chrome, profiles, sandboxOn, kept, extra) : launchHeld(this.home, chrome, sandboxOn, extra);
      },
      this.warmSize,
      typeof sandbox === "boolean" ? sandbox : undefined,
    );
    pool.onChange = () => this.keepHealth();
    pool.refill();
    this.setInstall({ kind: "ready", pool });
  }

  /** Whether agents can use a browser here, as far as the node has seen. A launch that failed once may have been
   * unlucky; a missing library never is. */
  health(): BrowserHealth {
    const install = this.install;
    if (install.kind === "wanted") return { state: "starting", detail: "Chrome hasn't started yet" };
    if (install.kind === "installing") return { state: "installing", detail: `Installing Chrome (${install.step})` };
    if (install.kind === "missing") return { state: "failed", detail: `Chrome isn't installed: ${install.why.slice(0, 180)}. fleetd tries again every few minutes` };
    const { failing, started } = install.pool;
    if (failing && (failing.times > 1 || missingLibrary(failing.why))) return startTrouble(failing.why);
    return started ? { state: "ready", detail: "Chrome starts here" } : { state: "starting", detail: "Chrome is installed and hasn't started yet" };
  }

  /** Keeps the health on disk as it changes, for `fleetd init`. */
  private keepHealth(): void {
    const health = this.health();
    const now = JSON.stringify(health);
    if (now === this.written) return;
    this.written = now;
    void writeHealth(this.home, health);
  }

  private setInstall(install: Install): void {
    this.install = install;
    this.keepHealth();
    for (const fn of this.installDone.splice(0)) fn();
  }

  /** Starts installing what is missing, unless an install runs or is done. One that failed (at boot, before the network
   * is up) is tried again. */
  private beginInstall(forSession: boolean): void {
    if (this.install.kind !== "wanted" && this.install.kind !== "missing") return;
    this.setInstall({ kind: "installing", step: "starting", since: Date.now() });
    void this.installNow(forSession);
  }

  /** Installs what is missing, step by step, then makes the pool. */
  private async installNow(forSession: boolean): Promise<void> {
    const steps: [string, () => Promise<unknown>][] = [];
    const { nodejs } = this.installer;
    if (nodejs) steps.push(["Node.js", nodejs]);
    if (!findAgentBrowser(this.home)) steps.push([`agent-browser ${AGENT_BROWSER_VERSION}`, () => this.installer.agentBrowser(this.home)]);
    if (!this.chrome()) steps.push(["Chrome's headless shell and ffmpeg", () => this.installer.chrome(this.home)]);
    let failed: string | undefined;
    for (const [n, [what, step]] of steps.entries()) {
      if (this.install.kind === "installing") this.install.step = `step ${n + 1} of ${steps.length}, ${what}`;
      try {
        await step();
      } catch (e) {
        failed = (e as Error).message;
        break;
      }
    }
    const chrome = failed ? undefined : this.chrome();
    if (chrome) {
      this.installsFailed = 0;
      return this.ready(chrome);
    }
    const why = failed ?? "the install left no browser";
    console.warn(`${new Date().toISOString()} WARN browser not installed {"error":${JSON.stringify(why)}}`);
    this.setInstall({ kind: "missing", why, owed: forSession });
    // Tried again by itself: the network may have been away, and no session is sent here while there is no browser.
    this.installsFailed++;
    clearTimeout(this.again);
    if (this.stopped) return;
    this.again = setTimeout(() => this.beginInstall(false), Math.max(30_000, retryMs(why, this.installsFailed)));
    this.again.unref?.();
  }
  private stopped = false;

  /** The pool, once the browser is installed: a start during the install waits for it, up to INSTALL_WAIT_MS. A failed
   * install's error goes to one start, the next after it failed, and the start after that installs again. */
  private async pool(): Promise<Pool> {
    if (this.install.kind === "missing" && this.install.owed) {
      this.install.owed = false;
      throw noBrowser(this.install.why);
    }
    this.beginInstall(true);
    const deadline = Date.now() + INSTALL_WAIT_MS;
    for (;;) {
      const install: Install = this.install;
      if (install.kind === "ready") return install.pool;
      if (install.kind === "missing") {
        install.owed = false;
        throw noBrowser(install.why);
      }
      const left = deadline - Date.now();
      const done = left > 0 && (await Promise.race([new Promise<boolean>((r) => this.installDone.push(() => r(true))), Bun.sleep(left).then(() => false)]));
      if (!done) {
        const now: Install = this.install;
        const doing = now.kind === "installing" ? ` (${now.step}, ${durationWords(Date.now() - now.since)} so far)` : "";
        throw new ToolError(
          "failed",
          `This machine is still installing its browser${doing}.`,
          "try session_start again in a minute: the install carries on meanwhile, and a start after it opens the session",
        );
      }
    }
  }

  /** Browsers ready for the next sessions. */
  warm(): number {
    return this.install.kind === "ready" ? this.install.pool.warm() : 0;
  }

  /** A browser on this machine from the pool, on a fresh profile, or on `profile`, a bot's from before (`legacy`),
   * launched now. */
  protected override async launchHere(_thread: string, profile?: string): Promise<Launched> {
    const pool = await this.pool();
    try {
      return await (profile ? pool.takeKept({ dir: profile, release: () => {} }) : pool.take());
    } catch (e) {
      throw notStarted((e as Error).message);
    }
  }

  /** Bot `project`'s profile from before on this machine's disk, for a session to run on and import, unless one runs
   * on it now; one whose sign-ins were forgotten since only goes. Deleted once the session's save landed. */
  async legacy(project: string, forgotten: boolean): Promise<LegacyProfile | undefined> {
    const dir = keptDir(this.home, project);
    if (!dir || !signinsKept(this.home, project)) return undefined;
    let lease: ReturnType<Kept["take"]>;
    try {
      lease = this.kept.take(project);
    } catch {
      // Another session imports it now.
      return undefined;
    }
    if (forgotten) {
      try {
        wipeDir(dir);
      } finally {
        lease.release();
      }
      return undefined;
    }
    let held = true;
    const release = () => {
      if (!held) return;
      held = false;
      lease.release();
    };
    return {
      dir,
      release,
      // Its browser closed (the profile written out), still held: no other starts on it before it goes.
      done: async () => wipeDir(dir),
    };
  }

  /** The node's sessions, where the node core set them up (a test's node may have none). */
  sessionsArea(): SessionsArea | undefined {
    try {
      return this.node.area("sessions");
    } catch {
      return undefined;
    }
  }

  /** This node's box key, which the hub seals vault values to (loaded at its first use). */
  override boxKey(): NodeBoxKey {
    return (this.#boxKey ??= loadOrCreateBoxKey(this.home));
  }
  #boxKey: NodeBoxKey | undefined;

  /** A browser held past the node is reached on this machine's loopback, as a box's is in its box. */
  protected override boxOf(browser: Launched): ScreenBox | undefined {
    return browser.handle && this.isHeld(browser.handle.dir) ? localBox : undefined;
  }

  /** Keeps the snapshot of the agent session's held browser session beside its Chrome, sealed to this node's box key,
   * for the next node. */
  async keepHeld(thread: string): Promise<void> {
    const snapshot = this.held(thread);
    if (!snapshot) return;
    try {
      await keepSnapshot(snapshot.handle.dir, this.boxKey().seal(new TextEncoder().encode(JSON.stringify(snapshot))));
    } catch (e) {
      console.warn(`${new Date().toISOString()} WARN a browser session wasn't kept for the next node {"error":${JSON.stringify((e as Error).message)}}`);
    }
  }

  /** The snapshot of the agent session's browser session, if its Chrome is held past the node. */
  private held(thread: string): BrowserSnapshot | undefined {
    const snapshot = this.sessions.get(thread) && this.snapshot(thread);
    return snapshot && this.boxOf({ cdp: undefined as never, handle: snapshot.handle }) ? snapshot : undefined;
  }

  /**
   * Takes over the browser sessions the node before left held (as it starts): each goes on as it was, or, its Chrome
   * gone meanwhile, ends with a plain note the agent is told. What no session holds goes.
   */
  async resumeHeld(): Promise<void> {
    // Listed now, before the pool's first launch (prepare) puts a Chrome of this node's there; and each agent whose
    // session is to be taken over is told so meanwhile, rather than to start a new one.
    const left: { dir: string; thread: string; snapshot: BrowserSnapshot }[] = [];
    for (const { dir, sealed } of leftHeld(this.home)) {
      const opened = sealed && this.boxKey().open(sealed);
      let snapshot: BrowserSnapshot | undefined;
      try {
        snapshot = opened ? (JSON.parse(new TextDecoder().decode(opened)) as BrowserSnapshot) : undefined;
      } catch {}
      const thread = snapshot?.session?.threadId;
      if (!snapshot || !thread || snapshot.handle?.dir !== dir) dropHeld(dir);
      else {
        left.push({ dir, thread, snapshot });
        this.takingOver.add(thread);
      }
    }
    for (const { dir, thread, snapshot } of left) {
      let why: string;
      try {
        const taken = await this.adopt(thread, snapshot, localBox);
        if (taken.adopted) continue;
        why = taken.note;
      } catch (e) {
        why = `it wasn't taken over after the node restarted: ${(e as Error).message}`;
        this.setEnded(thread, { sessionId: snapshot.session.id, at: new Date().toISOString(), why });
      } finally {
        this.takingOver.delete(thread);
      }
      console.warn(`${new Date().toISOString()} WARN a browser session didn't outlive the node's restart {"sessionId":${JSON.stringify(snapshot.session.id)},"why":${JSON.stringify(why)}}`);
      dropHeld(dir);
    }
  }

  /** As the node stops: each held session is let go of, its snapshot kept, for the next node; the rest end. */
  override async shutdown(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.again);
    for (const thread of [...this.sessions.keys()]) {
      if (!this.held(thread)) continue;
      await this.keepHeld(thread);
      this.keep(thread);
    }
    await super.shutdown();
    if (this.install.kind === "ready") await this.install.pool.drain();
  }
}

/** What the node's broker has of the node: its link to the hub, its sessions' secrets, its box key, its recordings in
 * a folder under its home sent to the hub, agent-browser's policy file there (and in a hosted box, where its
 * agent-browser reads it), the proxy's port and key kept there, and 1Password through the SDK helper. */
function nodeHost(node: Node, broker: () => Broker): BrokerHost {
  const home = node.home;
  return {
    call: (op, args, opts) => hubCall(node, op, args, opts),
    send: (frame) => toHub(node, frame),
    encoder: liveEncoder(() => ensureFfmpeg(home)),
    secrets: (thread) => broker().sessionsArea()?.secretsFor?.(thread) ?? [],
    boxKey: () => broker().boxKey(),
    recordings: new DiskRecordings(
      recordingsDir(home),
      (thread, cwd, op, args) => hubCall(node, op, args, { threadId: thread, cwd }),
      () => findFfmpeg(installDir(home)),
      [WIDTH, HEIGHT],
    ),
    // The box got the node's files as they were at its launch, before this.
    policy: async (thread, text) => {
      await writePolicyText(home, thread, text);
      const boxed = broker().boxed?.(thread);
      if (boxed && boxed !== "starting") await boxed.box.write(policyPath(home, thread), new TextEncoder().encode(text), 0o600);
    },
    proxy: (sessions) => Proxy.start(home, sessions),
    vaultFor: vaultFor(home),
    // What a held session's snapshot holds changed: kept again, so even a node that dies takes it over at its start.
    changed: (thread) => void broker().keepHeld(thread),
    // The recording is in this machine's folder, whatever comes of the session's box; one a stop cuts short is ended and
    // sent by the next node's sweep.
    answersEarly: true,
    // A hub that doesn't take the word drops the link on a frame it doesn't know: it gets none.
    gone: (sessionId) => {
      const link = node.area("link").current;
      if (link?.hubCaps.includes(HUB_CAP.BROWSER_GONE)) link.send({ t: "browser_gone", sessionId });
    },
    // A hosted box's browser keeps its downloads in the box: the node has no list of them.
    downloads: (sessionId, box) => (box === undefined ? new Downloads(downloadsDir(home, sessionId)) : undefined),
    sweepDownloads: (live, now) => sweepDownloads(home, live, now),
    // A bot's profile from before lives on this machine's disk, for a session whose browser runs here: one in a box
    // starts fresh, and the profile waits for one here.
    legacyProfile: async (thread, project, o) => (broker().boxed?.(thread) ? undefined : broker().legacy(project, o.forgotten)),
  };
}

/** The node's broker: `given` (a test's) when it is the first to ask, else the node's own. */
export const broker = (node: Node, given?: Broker) => node.area("browser.broker", (n) => given ?? new Broker(n));

/** What the node's sessions ask of the screens (ScreenHooks), from this node's broker and router. */
export function screenHooks(node: Node, holdsScreen: (thread: string) => boolean): ScreenHooks {
  const b = broker(node);
  return {
    launched: (thread, role, projectId) => b.lead(thread, role, projectId),
    filledSince: (thread, known) => b.credentials.filledSince(thread, known),
    holdsScreen,
  };
}

/** Wires the broker into the node (Rust `Broker::start`): its local calls, the hub's frames and the heartbeat. */
export function start(node: Node, given?: Broker): Broker {
  const b = broker(node, given);
  const agentOnly = () => new ToolError("forbidden", "A browser session belongs to an agent's session, and this call comes from none.");
  onLocal(node, "session_start", async (thread, call) => {
    if (!thread) throw agentOnly();
    return { op: "session_start", ...(await b.open(thread, String(call.purpose ?? "a browser session"), undefined, call.clean === true)) };
  });
  onLocal(node, "session_end", async (thread) => {
    if (!thread) throw agentOnly();
    return { op: "session_end", ...(await b.end(thread)) };
  });
  onHub(node, "browser_watch", (f) => b.watch(f as unknown as BrowserWatchFrame));
  onHub(node, "browser_input", (f) => b.input(f as unknown as BrowserInputFrame));
  onHub(node, "browser_control", (f) => b.control(f as unknown as BrowserControlFrame));
  node.area("link").on("browser_rtc", (f) => b.rtc(f as unknown as BrowserRtcFrame));
  node.area("link").onEnded(() => b.closeRtcPeers());
  node.area("items").on((thread, item) => void b.item(thread, item));
  // As the Rust node lists them for its sessions (node/link.rs `hello`): live view and takeover, hosting a session for
  // an agent elsewhere (sealed to this node), and ending a screen whose task ended. The agents' Mac lists them too
  // (agents_mac `toolOnly` keeps them): its own screen is a session it hosts for agents on other machines.
  // The hub's runner hosts no session for an agent elsewhere: its screens are its own agents', in their boxes.
  node.area("caps").contribute(() =>
    node.config.runner === true ? [CAP_BROWSER, CAP_SESSION_END, CAP_VAULT_FILL] : [CAP_BROWSER, CAP_SESSION_HOST, CAP_SESSION_SEAL, CAP_SESSION_END, CAP_VAULT_FILL],
  );
  // An agent's claude drives its browser through agent-browser, at this node's proxy (Rust's `SessionHooks::env`
  // and `plugin_dirs`), through the node core's launch area.
  if ((node.config as { agentsMac?: boolean }).agentsMac !== true) {
    writeLauncher(node.home, b.proxy.port);
    node.area("launch").contribute({
      env: (thread, path) => agentBrowserEnv(node.home, thread, b.proxy.url(thread), path),
      pluginDirs: () => agentBrowserPlugins(node.home),
    });
  }
  // Its claude exited: its browser ends with it, before session_route's part ends its screens of other kinds.
  node.area("launch").contribute({ ended: (thread) => b.exited(thread) });
  node.area("hb").contribute((hb) => {
    hb.steps.push(...b.steps());
    hb.busy.screens = (hb.busy.screens ?? 0) + b.count();
  });
  // The sessions the node before left held go on (their agents' claudes ran on through the restart).
  void b.resumeHeld();
  return b;
}
