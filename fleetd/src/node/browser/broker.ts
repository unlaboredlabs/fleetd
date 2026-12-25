// An agent's browser sessions, one per agent session at most, with nothing of the machine's: where their Chrome runs,
// where their recordings go and how the hub is reached all come in (`BrokerHost`). The node's broker (./index.ts) gives
// its own: Chrome from its warm pool, recordings in a folder under its home sent to the hub, its link. A service with no
// node (fleetd cloud) gives its own, and every session's Chrome runs in its agent's box (../place/box_chrome.ts).
// Either way the agent reaches its browser only through the CDP proxy (cdp_proxy.ts), whose guard and the fills stay
// here, outside any box: the agent may be root in its box, and the no-read-back seal could not hold there.
//
// It answers agent-mcp's browser calls, the hub's `browser_watch`, `browser_input`, `browser_control` and
// `session_end` frames, reports each session to the hub as a `browser_session` lead call in its agent's name, and gives
// the heartbeat each live session's latest step. Each session is recorded (recording.ts): its action log from the
// agent's `agent-browser` commands and fleetd's own steps, its video, and its DOM trace (the page after each of the
// agent's commands and each fill, session.ts).
//
// What a session may do beyond driving: fill a login from the vault or 1Password (credentials.ts, vault.ts), an address
// from the vault (address.ts), pay at a checkout with its card (cards.ts), and take a value only the person may type
// (secure_input.ts). From the first fill on, the session is sealed: every answer to the agent is scrubbed of the
// values, and the proxy lets through a narrower list.
//
// A box's Chrome outlives a dropped connection for a while (box_chrome.ts GRACE_MS): the broker dials it again, and the
// session goes on as it was, sealed if it was. A new holder of the session (another instance of a service) takes it
// over from its `snapshot` with `adopt`. Either one that can't reach the Chrome again ends the session with a plain note.
import { randomBytes } from "node:crypto";
import type { Duplex } from "node:stream";
import type { ThreadItem } from "../../shared/sessions.ts";
import type { BrowserControl, BrowserControlTo, BrowserInput, BrowserSessionState } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import type { BrowserCallFrame, BrowserControlFrame, BrowserInputFrame, BrowserRtcFrame, BrowserWatchFrame, SessionEndFrame } from "../../shared/screens_wire.ts";
import type { SecretDeliver as LinkDeliver, SecretResult } from "../../shared/node_link.ts";
import { type FillAddressCall, fillAddress } from "./address.ts";
import { policy as agentBrowserPolicy } from "./agent_browser_policy.ts";
import { purchaseFill, purchaseRequest, WAIT_ON_PERSON_MS } from "./cards.ts";
import { opensPage } from "./cdp.ts";
import { Proxy, type Sessions } from "./cdp_proxy.ts";
import { Credentials, type FillCredentialCall, fillCredential, filledFieldRefusal, outgoing, remoteVault, type SessionVault, unread } from "./credentials.ts";
import { EGRESS_PORT, EgressAuth, type EgressKept, type EgressRoute, flags as egressFlags } from "./egress.ts";
import { serveGate } from "./gate.ts";
import type { ChromeHandle, Launched } from "./launch_args.ts";
import { type Credential, type VaultFor } from "./logins.ts";
import { checkPage } from "./outcome.ts";
import type { BrowserRtcEvents } from "./box_rtc_link.ts";
import { boxChrome, reattachChrome, type ScreenBox, timing } from "../place/box_chrome.ts";
import { type Meta, type Recording, type RecordingStore, Steps } from "./recording.ts";
import { requestSignIn } from "./sign_in.ts";
import { deliver as deliverSecureInput, fillApproved, request as requestSecureInput, type Waiting, waitingKey } from "./secure_input.ts";
import { Session, type DownloadList, type SessionState } from "./session.ts";
import { endWords, type Fetched, SAVE_END_MS, type SaveOutcome, SessionSignins, type SigninsCall, startWords } from "./signins.ts";
import { SAVE_EVERY_MS } from "../../shared/signins.ts";
import { toBrowserFrame } from "../screen/live.ts";
import { settingsPath } from "../../shared/settings_path.ts";
import type { MakeEncoder } from "../screen/live.ts";

/** A session no step touched this long ends (BrokerHost `idleMinutes`, else 30). */
const IDLE_MINUTES = 30;

/** `secret_deliver` as the node reads it (../wire.ts). */
type SecretDeliver = Omit<LinkDeliver, "sink"> & { sink: string };

const newId = () => `B${[...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("")}`;

/** Why a clean browser (`session_start` with `clean`) starts without the bot's saved sign-ins. */
const CLEAN = "you asked for a clean browser";

/** The node's log line for a session's sign-ins: what went in at its start, how a save went. Counts and reasons, never
 * a value or a site. */
function signinsLog(sessionId: string, at: "start" | "save" | "end", fields: Record<string, unknown>): void {
  const failed = (fields.loaded === false && fields.why !== CLEAN) || fields.saved === false;
  console.log(`${new Date().toISOString()} ${failed ? "WARN" : "INFO"} browser sign-ins ${JSON.stringify({ sessionId, at, ...fields })}`);
}

/** One open session: its browser, and what goes with it. */
type Open = {
  session: Session;
  browser: Launched;
  purpose: string;
  note?: string;
  /** The bot's saved sign-ins it started with, and saves back (./signins.ts); none when the workspace gave none. */
  signins?: SessionSignins;
  /** When it last saved them. */
  savedAt?: number;
  /** Why it started without them, when it did: its end says so too. */
  signinsOff?: string;
  /** Its agent asked for one without them, which saves nothing back: whoever holds it next keeps it so. */
  clean?: boolean;
  /** The bot's kept profile from before sign-ins were kept in the workspace, which its browser runs on, imported once
   * its last save lands. */
  legacy?: LegacyProfile;
  /** The box its Chrome runs in, to dial it again after a dropped connection. */
  box?: ScreenBox;
  /** How many connections to its Chrome came before this one's: each new one's ids start past the last's. */
  gen: number;
  /** Its Chrome runs on this machine, held past the node (held.ts), rather than in an agent's box. */
  here?: boolean;
  /** It goes out through its workspace's own address: the broker's answer to the gate's challenges (egress.ts). */
  egress?: EgressAuth;
  /** Whether the hub still needs frames relayed over the link (`false` when every watcher has a direct peer). */
  relay?: boolean;
  /** Its agent's commands run next to its Chrome, in its box (box_driver.ts): the box's port the guest sends to it. */
  driverIn?: number;
  /** Peers that the in-box bridge has answered (`answer` sent) and not yet closed: frames are only suppressed on the
   * hub link while at least one in-box peer is active, so `relay: false` never freezes a screen without cloud routing. */
  rtcPeers?: Set<string>;
};

/** Where an agent session's hosted box is, for its browser, which runs in it (../place/box_chrome.ts), or `starting`
 * while it is being made. */
export type BoxedFor = { box: ScreenBox } | "starting";

/**
 * A bot's browser profile from before its sign-ins were kept in the workspace (D221: a lead's with no repo, on its
 * machine's disk or in its box), which a session's browser runs on once, so its cookies are saved to the workspace:
 * `done` once that save landed (the profile can go), `release` once the browser on it closed, saved or not.
 */
export type LegacyProfile = { dir: string; done(): Promise<void>; release(): void };

/** A session's project, which may have a profile from before to import: a lead's, or a person's screen. */
export type KeptOwner = {
  name: string;
  /** Its browser runs on this machine, never one the hub would pick: a lead that does its own work. */
  staysHere: boolean;
};

/** What a broker needs of where it runs. */
export type BrokerHost = {
  /** What makes a watched page's H.264 (x264, ../screen/x264.ts); absent: JPEG only. */
  encoder?: MakeEncoder;
  /** A lead call to the hub in a session's name: its result, or its refusal thrown (a ToolError). */
  call(op: string, args: Record<string, unknown>, opts: { threadId?: string; cwd?: string; waitMs?: number }): Promise<Record<string, unknown>>;
  /** A frame to the hub: a watched session's `browser_frame`. */
  send(frame: { t: string } & Record<string, unknown>): void;
  /** The agent session's own secrets, which its recording is scrubbed of. */
  secrets(thread: string): [string, string][];
  /** The key the hub seals vault values to, for this broker's sessions. */
  boxKey(): { open(sealed: Uint8Array): Uint8Array | null };
  /** Where recordings go. */
  recordings: RecordingStore;
  /** agent-browser's action policy, empty when the browser ends. */
  policy(thread: string, text: string): Promise<void>;
  /** The proxy's key (64 hex characters), which a new holder signs the same tokens with (none: a random one, this
   * broker's alone); or the proxy itself. */
  proxyKey?: string;
  proxy?: (sessions: Sessions) => Proxy;
  /** The box an agent session runs in, if it runs in one: its browser then runs in it. */
  boxed?: (thread: string) => BoxedFor | undefined;
  /**
   * Bot `project`'s kept profile from before, for agent session `thread`'s browser to run on (in its box, if it runs
   * in one) and import, unless another browser runs on it now. `forgotten`: its sign-ins were forgotten since, so the
   * profile only goes. None: the browser opens on a fresh one.
   */
  legacyProfile?: (thread: string, project: string, o: { forgotten: boolean }) => Promise<LegacyProfile | undefined>;
  /**
   * Where agent session `thread`'s browser in its box goes out now (fleetd cloud, on its own computers, when the
   * workspace turned its own address on; egress.ts): asked as the session starts, and again for each connection its
   * Chrome makes through the gate (`serveEgress`). No hook (a node: the person's own machines): the computer's own
   * address. `down`, or a throw, refuses the session's start rather than let it go out from the computer's own address.
   */
  egress?: (thread: string) => Promise<EgressRoute>;
  /** 1Password, made with a session's token; none: a fill of a 1Password reference is refused. */
  vaultFor?: VaultFor;
  /** The idle limit: a session no step touched this long ends. */
  idleMinutes?: () => number;
  /** A session changed in what its `snapshot` holds (it started, filled a value, changed hands, ended). */
  changed?: (thread: string) => void;
  /**
   * A session's end answers once its sign-ins are saved, and closes its browser and finishes and stores its video after
   * (`finished`). Only for a host that keeps what the end still needs until then: the session's computer, and what it
   * kept of its `snapshot`. Else the end answers once all of it is done.
   */
  answersEarly?: boolean;
  /** Tells the hub a screen it sent a frame for isn't here (`browser_gone`), when it takes that word. */
  gone?: (sessionId: string) => void;
  /**
   * Where a session's browser saves what it downloads, and their list (downloads.ts): `box`, the hosted box its Chrome
   * runs in, if it runs in one. None: Chrome's own folder (the node's own gives none for a box).
   */
  downloads?: (sessionId: string, box?: ScreenBox) => DownloadList | undefined;
  /** Removes the downloads of ended sessions once they are a day old. */
  sweepDownloads?: (live: string[], now: number) => void | Promise<void>;
  /**
   * The box's port where the agent's AGENT_BROWSER_CDP points (`driver`), relayed to this broker's proxy: given, a
   * hosted session's agent-browser commands run next to its Chrome in the box (box_driver.ts), the guest sending that
   * port's connections to the driver there (../sandbox/guest.ts `redirect`). None, or a guest or bridge that can't:
   * every command comes through the proxy here, as before. The cloud's host gives it (its boxes relay 9333 here); the
   * node's own (./index.ts) gives none, so its sessions keep the proxy here.
   */
  boxDriverPort?: { driver: number };
  /** A session's phase times and counts (`BrowserTiming`), at its start and at its end: numbers only, never a page,
   * a value or a site. `thread`: the agent session's. */
  browserTiming?: (timing: Record<string, number>, thread: string) => void;
};

/** The keys `browserTiming` sends: milliseconds unless named a count. At the start: its whole time, the browser's
 * launch, its page check, the parallel restore (sign-ins, policy, recording) and each of its three parts (the policy's
 * from the launch, which it goes alongside), following its page, setting up the driver in its box, and whether that runs (`fastPath` 1, else 0). At the end: its whole time, how long its caller waited for the answer, the DOM captures'
 * flush, the sign-ins' save, the browser's close, the recording's end, and the driver's counts. */
export type BrowserTiming = {
  startMs: number;
  launchMs: number;
  pageCheckMs: number;
  restoreMs: number;
  signinsMs: number;
  policyMs: number;
  recordingOpenMs: number;
  followMs: number;
  fastPathMs: number;
  fastPath: number;
} | {
  endMs: number;
  answerMs: number;
  capturesMs: number;
  saveMs: number;
  closeMs: number;
  recordingMs: number;
  localCommands: number;
  upstreamCommands: number;
  localRefusals: number;
  pageRequests: number;
};

/** What a session's end answers: `files`, its recording's, where the end waited for it. */
export type EndedSession = { sessionId: string; kind: "browser"; files: { file: string; bytes: number }[]; signins: string; note?: string };

/** What carries a session to another holder (`BrowserBroker.snapshot`, `adopt`): plain JSON, its filled values in it,
 * so whoever keeps it seals it. */
export type BrowserSnapshot = {
  /** 2: it was started clean, so its next holder neither fetches the bot's sign-ins nor saves its own. A holder from
   * before clean browsers refuses a 2, rather than save its sign-ins over the bot's. */
  v: 1 | 2;
  session: SessionState;
  purpose: string;
  note?: string;
  handle: ChromeHandle;
  owned: { sessions: string[]; targets: string[] };
  gen: number;
  /** The values filled into the agent session's browsers (Credentials `filledSince`). */
  filled: [string, string][];
  /** The secure inputs a person was asked for that the session waits on: each request and where it types; a value
   * only once the person gave a sign-in form's fields and the agent hasn't used them yet (`Held`), as `filled` holds
   * the ones typed in. Absent in a snapshot from before they were carried. */
  waiting?: Waiting[];
  /** It goes out through its workspace's own address: enough to resume answering the gate, never its token. */
  egress?: EgressKept;
};

/** A connection's first id: each of ten generations takes its own span, far below Chrome's 32-bit ids. */
export const firstIdFor = (gen: number) => (gen % 10) * 200_000_000 + 1;

/** Why a session that reached its box's Chrome no more ends, in the agent's and the person's words. */
export const goneNote = (why: string) => `the browser in the box went: ${why}`;
/** And one whose Chrome ran on this machine. */
const heldGoneNote = (why: string) => `the browser went: ${why}`;

/** How a session ended other than by its agent's session_end: when, and why in plain words. */
export type Ended = { sessionId: string; at: string; why: string };

/** How long a browser has to open a page and run a line in it before a session is handed it, and how many browsers a
 * start tries before it says the browser didn't start (a test's own). A healthy one takes well under a second. */
export const pageCheck = { ms: 10_000, tries: 2 };

/** What the agent is told while its session is being taken over (a restarted node's, from the node before). */
export const TAKING_OVER = "Your browser session is being taken over after this machine's fleetd node restarted: try again in a moment.";

/** What the agent is told of a session that ended under it: at its next browser command, or its session_end. */
export const endedNote = (e: Ended) =>
  `Your browser session ${e.sessionId} ended at ${e.at.slice(11, 16)} UTC: ${e.why}. Start a new one with session_start.`;

const noBrowserHere = () => new ToolError("failed", "This browser runs only in an agent's box, and this session has none.", "say so in your result: a person can check the bot's computer");

export class BrowserBroker {
  readonly sessions = new Map<string, Open>();
  readonly proxy: Proxy;
  private readonly starting = new Set<string>();
  /** Why the Chrome of a session still starting went, which ends it once its start is done. */
  private readonly goneAsStarting = new Map<string, string>();
  readonly steps_: Steps;
  private readonly housekeeping: Timer;
  /** A session of this node's agent hosted on another machine (session_route): its relay and key. */
  remote: ((thread: string) => { url: string; key: Uint8Array } | undefined) | undefined;
  gone: ((thread: string) => void) | undefined;
  /** The box an agent session runs in, if it runs in one (the node's places): its browser then goes out through it, or
   * runs in it (a hosted box's). */
  boxed: ((thread: string) => BoxedFor | undefined) | undefined;
  /** How a hosted box's browser starts in it, on the bot's profile from before at `profile` there if given, with
   * `extra` flags (the workspace's own address's, egress.ts): the box's Chrome, or a test's. */
  inBox: (box: ScreenBox, profile?: string, extra?: string[], rtc?: { sessionId: string } & BrowserRtcEvents) => Promise<Launched> = (box, profile, extra = [], rtc) =>
    boxChrome(box, extra, { ...(profile ? { profile } : {}), ...(rtc ? { rtc } : {}) });
  /** The box's port its Chrome's gate is at, when it goes out through the workspace's own address (egress.ts): a test's
   * may differ. */
  egressPort = EGRESS_PORT;
  /** How the box's Chrome is reached again after its connection dropped: a test's may stand in. */
  reattach: (box: ScreenBox, handle: ChromeHandle, firstId: number, ms?: number, rtc?: { sessionId: string } & BrowserRtcEvents) => Promise<Launched> = reattachChrome;
  /** 1Password: each session's vault and what it resolved, and each agent session's filled values. */
  readonly credentials: Credentials;
  /** The typed secure inputs sessions wait for, by browser session and request (secure_input.ts). */
  readonly waiting = new Map<string, Waiting>();
  /** Payment-provider hosts a card may fill in beyond cards.ts's PAYMENT_FRAMES (tests: a fake provider). */
  readonly extraPaymentFrames: string[] = [];
  /** The project of each agent session that is a lead's or a person's screen (which may have a profile from before to
   * import), by the agent session. */
  protected readonly owners = new Map<string, KeptOwner>();
  /** Reports and calls for the hub, sent in order (a takeover request never reaches the hub before its session). */
  private reports: Promise<unknown> = Promise.resolve();
  /** Let go of (`letGo`): its connections dropped, nothing more reported or ended. */
  private lettingGo = false;
  /** Why a sealed session refuses the driver's DOM write (a test's stand-in, or credentials.ts's). */
  writeRefusal: (session: Session, command: Record<string, unknown>) => Promise<string | undefined> = filledFieldRefusal;

  /** `steps`: each live session's latest step, kept while its recording is (the node's: while its folder is there). */
  constructor(
    protected readonly host: BrokerHost,
    steps: Steps = new Steps(),
  ) {
    this.steps_ = steps;
    this.credentials = new Credentials(
      host.vaultFor ??
        (() => {
          throw new Error("this machine reads no 1Password: fill the login from the team vault");
        }),
    );
    this.boxed = host.boxed;
    const sessions: Sessions = {
      live: (thread) => this.live(thread),
      remote: (thread) => this.remote?.(thread),
      gone: (thread) => this.gone?.(thread),
      ended: (thread) => {
        if (this.takingOver.has(thread)) return TAKING_OVER;
        const e = this.endedFor.get(thread);
        return e && endedNote(e);
      },
      writeRefusal: (session, command) => this.writeRefusal(session, command),
    };
    // No key given: a random one, never one an agent could compute a token with.
    this.proxy = host.proxy ? host.proxy(sessions) : Proxy.serve(host.proxyKey ?? randomBytes(32).toString("hex"), sessions);
    this.housekeeping = setInterval(() => void this.housekeep(), 60_000);
  }

  live(thread: string): Session | undefined {
    return this.sessions.get(thread)?.session;
  }

  private entryById(id: string): Open | undefined {
    for (const open of this.sessions.values()) if (open.session.id === id) return open;
    return undefined;
  }

  private rtcFor(sessionId: string): { sessionId: string } & BrowserRtcEvents {
    return {
      sessionId,
      rtc: (r) => {
        const entry = this.entryById(sessionId);
        if (entry) {
          entry.rtcPeers ??= new Set();
          if (r.answer !== undefined) entry.rtcPeers.add(r.peer);
          if (r.closed || r.error !== undefined) entry.rtcPeers.delete(r.peer);
        }
        this.host.send({ t: "browser_rtc", ...r, sessionId });
      },
      input: (input) => this.input({ sessionId, input }),
      driver: (r) => {
        const session = this.entryById(sessionId)?.session;
        if (!session) return;
        // Before any event after the driver's seal: kept for the agent's connection on its way to the proxy here.
        if (r.sealed) session.holdForProxy();
        if (r.used) session.used();
        if (r.take) session.takeBack();
        if (r.driverTargets) session.driverTargetsSeen(r.driverTargets);
        if (r.driverPage) session.driverActed(r.driverPage);
      },
    };
  }

  /**
   * Runs the agent's commands next to its Chrome in its box, when the host names the box's driver port and the box's
   * guest and bridge can (box_driver.ts): the driver starts in the bridge, then the guest sends that port's connections
   * to it, and the driver what it doesn't run itself back over the guest's own port to the proxy here. Anything that
   * can't leaves every command on the proxy here, as before. A sealed session never runs there.
   */
  /**
   * Hands the bridge in a hosted box the page-request hooks it answers next to Chrome (./box_rtc_link.ts `PageHooks`):
   * the gate's plain requests and the UA hook's documents go on from there; auth challenges and failed loads still come
   * here. Opt-in with the in-box driver (`boxDriverPort`); a bridge before it ignores it, and they come here as before.
   */
  private pagesInBox(entry: Open): void {
    const link = entry.browser.rtcLink;
    if (!this.host.boxDriverPort || !link || entry.here) return;
    const ua = entry.session.uaHook();
    link.pages({ ...(entry.egress ? { egress: entry.egress.session } : {}), ...(ua ? { ua } : {}) });
  }

  private async driveInBox(thread: string, entry: Open): Promise<boolean> {
    const port = this.host.boxDriverPort?.driver;
    const box = entry.box;
    const link = entry.browser.rtcLink;
    entry.driverIn = undefined;
    if (!port || !box?.redirect || !link || entry.here) return false;
    const off = async () => {
      link.driverOff();
      await box.redirect?.(port, null).catch(() => {});
      return false;
    };
    if (entry.session.sealed()) return off();
    const at = await link.driver({
      path: new URL(this.proxy.url(thread)).pathname,
      own: entry.session.cdp.owned(),
      routed: entry.session.routed,
      control: entry.session.control(),
      gen: entry.gen,
    });
    if (at === undefined) return off();
    let upstream: number | null;
    try {
      upstream = await box.redirect(port, at);
    } catch {
      // A guest before redirects: the proxy here, as before.
      link.driverOff();
      return false;
    }
    // The connection it started on went meanwhile (a redial starts it again on the next).
    if (upstream === null || entry.browser.rtcLink !== link) return off();
    link.driverUpstream(upstream);
    entry.driverIn = port;
    return true;
  }

  byId(id: string): Session | undefined {
    for (const o of this.sessions.values()) if (o.session.id === id) return o.session;
    return undefined;
  }

  count(): number {
    return this.sessions.size;
  }

  /** The session's secrets for its start (session_route), to scrub its recording with: taken once by `open`; none
   * (`undefined`) drops what a start refused before it left. */
  secretsFor(thread: string, secrets: [string, string][] | undefined): void {
    if (secrets) this.pendingSecrets.set(thread, secrets);
    else this.pendingSecrets.delete(thread);
  }
  private readonly pendingSecrets = new Map<string, [string, string][]>();

  /** The agent session's own secrets, as where it runs holds them. */
  protected ownSecrets(thread: string): [string, string][] {
    return this.host.secrets(thread);
  }

  /** Writes to a box can finish out of order. Queue the clear before a replacement browser writes its policy. */
  private readonly policyWrites = new Map<string, Promise<void>>();

  private async writePolicy(thread: string, text: string): Promise<void> {
    const previous = this.policyWrites.get(thread);
    const write = () => this.host.policy(thread, text);
    const pending = previous ? previous.then(write, write) : write();
    this.policyWrites.set(thread, pending);
    try {
      await pending;
    } finally {
      if (this.policyWrites.get(thread) === pending) this.policyWrites.delete(thread);
    }
  }

  policy(thread: string, credentials: boolean): Promise<void> {
    return this.writePolicy(thread, agentBrowserPolicy(credentials));
  }

  clearPolicy(thread: string): Promise<void> {
    return this.writePolicy(thread, "").catch((e: Error) => console.warn(`Could not clear the browser policy: ${e.message}`));
  }

  /** The machine as a box, for a browser of its own held past it (held.ts): the node's; none elsewhere. */
  protected boxOf(_browser: Launched): ScreenBox | undefined {
    return undefined;
  }

  /** A browser for an agent session that runs in no box: the node's own (./index.ts); a broker with no machine of its
   * own has none. */
  protected launchHere(_thread: string, _profile?: string): Promise<Launched> {
    return Promise.reject(noBrowserHere());
  }

  /** The agent's `session_start`: a browser for its session, reported live to the hub. A `clean` one has none of the
   * bot's saved sign-ins and saves none, for another account on a site the bot is signed in to; the answer says it is. */
  async open(
    thread: string,
    purpose: string,
    given?: [string, string][],
    clean = false,
  ): Promise<{ sessionId: string; cdp: string; startMs: number; signins: string; clean?: true }> {
    const secrets = given ?? this.pendingSecrets.get(thread);
    this.pendingSecrets.delete(thread);
    const started = performance.now();
    const open = this.sessions.get(thread);
    if (open) {
      throw new ToolError(
        "invalid",
        `Your browser session ${open.session.id} is open already.`,
        "use it, or end it with session_end before starting another",
      );
    }
    if (this.takingOver.has(thread)) throw new ToolError("invalid", TAKING_OVER, "use it in a moment, with no session_start");
    if (this.starting.has(thread)) throw new ToolError("invalid", "Your browser session is starting already.", "wait for it");
    this.starting.add(thread);
    this.setEnded(thread, undefined);
    try {
      const boxed = this.boxed?.(thread);
      if (boxed === "starting") throw new ToolError("invalid", "Your sandbox is still starting.", "try session_start again in a moment");
      // A hosted box's browser runs in the box, with nothing of this machine's: no pool, no egress.
      const inside = boxed?.box;
      // Start fetching saved sign-ins immediately; when no legacy profile can exist, overlap with browser launch.
      const needLegacyCheck = !clean && this.owners.has(thread) && this.host.legacyProfile !== undefined;
      const signinsPromise: ReturnType<typeof this.fetchSignins> = clean ? Promise.resolve({ why: CLEAN }) : this.fetchSignins(thread);
      // Agent-browser's policy goes into its box alongside the launch: it needs nothing of the browser. Its failure
      // still fails the start, at the restore below.
      // Timed as it settles, not when the start gets to wait on it.
      const policyAt = performance.now();
      let policyMs = 0;
      const policyPromise = this.policy(thread, false).finally(() => {
        policyMs = Math.round(performance.now() - policyAt);
      });
      policyPromise.catch(() => {});
      let fetched: Fetched | undefined;
      let notFetched: string | undefined;
      let legacy: LegacyProfile | undefined;
      if (needLegacyCheck) {
        ({ fetched, why: notFetched } = await signinsPromise);
        legacy = fetched ? await this.legacyFor(thread, fetched) : undefined;
      }
      let browser: Launched;
      let egress: EgressAuth | undefined;
      const sessionId = newId();
      const timing = { launchMs: 0, pageCheckMs: 0, restoreMs: 0, signinsMs: 0, policyMs: 0, recordingOpenMs: 0, followMs: 0, fastPathMs: 0, fastPath: 0 };
      const since = (t: number) => Math.round(performance.now() - t);
      try {
        try {
          // A browser that opens no page is let go before anything goes into it, and another taken in its place: the
          // pool's next, or a new one. Handed out, its agent's every command would wait on it in vain.
          for (let tries = 1; ; tries++) {
            let t = performance.now();
            ({ browser, egress } = await this.launchFor(thread, inside, legacy?.dir, sessionId));
            timing.launchMs += since(t);
            t = performance.now();
            const why = await opensPage(browser.cdp, pageCheck.ms);
            timing.pageCheckMs += since(t);
            if (why === undefined) break;
            console.warn(`${new Date().toISOString()} WARN a browser that opens no page was let go {"try":${tries},"error":${JSON.stringify(why)}}`);
            egress?.end();
            await browser.close?.().catch(() => {});
            if (tries >= pageCheck.tries) throw new Error(`it opens no page (${why})`);
          }
        } catch (e) {
          legacy?.release();
          throw e;
        }
      } catch (e) {
        if (e instanceof ToolError) throw e;
        throw new ToolError(
          "failed",
          `The browser didn't start: ${(e as Error).message}`,
          `do without it and say so in your result; a person can check this machine's browser screens in ${settingsPath()} › Machines`,
        );
      }
      if (!needLegacyCheck) ({ fetched, why: notFetched } = await signinsPromise);
      let own: [string, string][];
      try {
        own = secrets ?? this.ownSecrets(thread);
      } catch (e) {
        await browser.close?.().catch(() => {});
        legacy?.release();
        throw new ToolError(
          "failed",
          `The node could not read this session's secrets to scrub its recording (${(e as Error).message}).`,
          "try again; if it keeps failing, check the node's log",
        );
      }
      const session = new Session(sessionId, thread, browser.cdp, own, undefined, browser.platform);
      session.routed = egress !== undefined;
      if (this.host.encoder) session.encodeWith(this.host.encoder);
      const here = inside ? undefined : this.boxOf(browser);
      const entry: Open = {
        session,
        browser,
        purpose,
        gen: 0,
        ...(clean ? { clean } : {}),
        ...(inside ? { box: inside } : here ? { box: here, here: true } : {}),
        ...(legacy ? { legacy } : {}),
        ...(egress ? { egress } : {}),
      };
      // Write agent-browser's policy, restore saved sign-ins into Chrome, and open the recording in parallel.
      const restorePromise = fetched
        ? SessionSignins.restore(browser.cdp, fetched).then(
            (s) => {
              entry.signins = s;
              entry.savedAt = Date.now();
            },
            (e: unknown) => {
              // Never the values: DevTools' refusal names a method, not a cookie.
              entry.signinsOff = `they didn't go into its browser (${(e as Error).message})`;
            },
          )
        : Promise.resolve().then(() => {
            entry.signinsOff = notFetched;
          });
      const restoreAt = performance.now();
      const timed = <T>(p: Promise<T>, key: "signinsMs" | "recordingOpenMs"): Promise<T> =>
        p.finally(() => {
          timing[key] = since(restoreAt);
        });
      // The agent's driver in its box starts alongside: its port reaches the proxy here until it does.
      const restoredAt = performance.now();
      const inBox = inside
        ? this.driveInBox(thread, entry)
            .catch(() => false)
            .then((on) => {
              timing.fastPathMs = since(restoredAt);
              timing.fastPath = on ? 1 : 0;
            })
        : Promise.resolve();
      let recording: Recording;
      try {
        const [, rec] = await Promise.all([
          policyPromise.finally(() => {
            timing.policyMs = policyMs;
          }),
          timed(
            Promise.resolve()
              .then(() => this.host.recordings.open(this.meta(session, purpose)))
              .catch((e: unknown) => {
                throw new ToolError("failed", `The browser's recording didn't start: ${(e as Error).message}`, "try session_start again in a moment");
              }),
            "recordingOpenMs",
          ),
          timed(restorePromise, "signinsMs"),
        ]);
        recording = rec;
        timing.restoreMs = since(restoredAt);
      } catch (e) {
        await restorePromise.catch(() => {});
        await inBox;
        if (entry.driverIn !== undefined) await this.driveHere(entry);
        await browser.close?.().catch(() => {});
        legacy?.release();
        throw e;
      }
      const signins = startWords(entry.signins?.restored, fetched, entry.signinsOff, legacy !== undefined);
      signinsLog(session.id, "start", signins.log);
      if (recording.note) entry.note = recording.note;
      this.attach(thread, entry, recording);
      // A browser saves its downloads where the person can have them put in the chat: the host says where, in its box
      // for a hosted one. Run download setup in parallel with following the initial page.
      const downloads = this.host.downloads?.(session.id, inside);
      if (downloads !== undefined) session.onDownload = () => void this.report(session, "live");
      const followAt = performance.now();
      try {
        await Promise.all([
          inBox,
          session.start().then(() => this.pagesInBox(entry)),
          downloads !== undefined
            ? session.downloadTo(downloads).catch((e: unknown) => console.warn(`browser ${session.id}: its downloads aren't kept: ${(e as Error).message}`))
            : Promise.resolve(),
        ]);
      } catch (e) {
        this.sessions.delete(thread);
        if (entry.driverIn !== undefined) await this.driveHere(entry);
        await browser.close?.().catch(() => {});
        legacy?.release();
        throw new ToolError("failed", `The browser didn't start: ${(e as Error).message}`);
      }
      timing.followMs = since(followAt);
      await this.report(session, "live");
      const startMs = since(started);
      this.timing({ startMs, ...timing }, thread);
      return { sessionId: session.id, cdp: this.proxy.url(thread), startMs, signins: signins.words, ...(clean ? { clean } : {}) };
    } finally {
      if (!this.sessions.has(thread)) await this.clearPolicy(thread);
      this.starting.delete(thread);
      // Its Chrome went as it started: it ends now, after its start was answered and reported.
      const why = this.goneAsStarting.get(thread);
      this.goneAsStarting.delete(thread);
      const entry = this.sessions.get(thread);
      if (why !== undefined && entry) this.browserGone(thread, entry, why);
    }
  }

  /** A browser for `thread`'s session: in its box when it runs in one (going out through the workspace's own address
   * when it should), else this machine's own; on the bot's profile from before at `profile`, when there is one. */
  private async launchFor(
    thread: string,
    inside: ScreenBox | undefined,
    profile: string | undefined,
    sessionId: string,
  ): Promise<{ browser: Launched; egress?: EgressAuth }> {
    if (!inside) return { browser: await this.launchHere(thread, profile) };
    const routed = await this.egressFor(thread);
    const browser = await this.inBox(inside, profile, routed ? egressFlags(this.egressPort) : [], this.rtcFor(sessionId));
    if (!routed) return { browser };
    try {
      return { browser, egress: await EgressAuth.start(browser.cdp, this.proxy, sessionId, this.egressPort) };
    } catch (e) {
      await browser.close?.().catch(() => {});
      throw new Error(`it couldn't go out through the workspace's own address: ${(e as Error).message}`);
    }
  }

  /** Whether the session's browser goes out through the workspace's own address. One that can't now, or a host that
   * can't say, refuses the start: the browser never goes out from the computer's own address in its place. */
  private async egressFor(thread: string): Promise<boolean> {
    if (!this.host.egress) return false;
    let route: EgressRoute;
    try {
      route = await this.host.egress(thread);
    } catch (e) {
      throw new ToolError(
        "failed",
        `The browser didn't start: the workspace's own address for browsers couldn't be read (${(e as Error).message}).`,
        `try session_start again in a moment; if it keeps failing, say so in your result: a workspace admin can check it in ${settingsPath("Machines", "Route browser traffic")}`,
      );
    }
    if (route.kind === "down") {
      throw new ToolError(
        "failed",
        `The browser didn't start: ${route.message}`,
        `say so in your result: the workspace's browsers go out only through that address, set in ${settingsPath("Machines", "Route browser traffic")}`,
      );
    }
    return route.kind === "via";
  }

  /**
   * One connection from agent session `thread`'s box to its browser's gate (egress.ts `EGRESS_PORT`, relayed by the
   * cloud): served only for that session's Chrome, by the workspace's route as it is now. Before its browser started, or
   * after it ended, it is refused.
   */
  serveEgress(thread: string, socket: Duplex): Promise<void> {
    const host = this.host.egress;
    const egress = this.sessions.get(thread)?.egress;
    const sessions = this.sessions;
    return serveGate(socket, {
      get token() {
        return host && sessions.get(thread)?.egress === egress ? egress?.token : undefined;
      },
      route: () => (host ? host(thread) : Promise.resolve<EgressRoute>({ kind: "direct" })),
      refused: (at, message) => egress?.refused(at, message),
    });
  }

  /** A session's calls to the workspace for the bot's sign-ins, in its agent session's name. */
  private signinsCall(thread: string, sessionId?: string): SigninsCall {
    return (op, args) => this.host.call(op, { ...args, ...(sessionId ? { sessionId } : {}) }, { threadId: thread });
  }

  /** The bot's saved sign-ins for a browser session of agent session `thread`; none when the workspace can't give
   * them now (the session then runs without, and saves nothing), with why. */
  private async fetchSignins(thread: string): Promise<{ fetched?: Fetched; why?: string }> {
    try {
      const fetched = await SessionSignins.fetch(this.signinsCall(thread), (sealed) => this.host.boxKey().open(sealed));
      return fetched ? { fetched } : { why: "this workspace keeps no browser sign-ins (update it)" };
    } catch (e) {
      return { why: `the workspace didn't give them (${(e as Error).message})` };
    }
  }

  /** The bot's profile from before, for a lead's or a person's screen to import once; none when there is none, or
   * another browser runs on it now. One whose sign-ins were forgotten since only goes. */
  private async legacyFor(thread: string, fetched: Fetched): Promise<LegacyProfile | undefined> {
    const owner = this.owners.get(thread);
    if (!owner || !this.host.legacyProfile) return undefined;
    try {
      return await this.host.legacyProfile(thread, owner.name, { forgotten: fetched.epoch > 0 });
    } catch (e) {
      console.warn(`browser: the bot's profile from before wasn't readied: ${(e as Error).message}`);
      return undefined;
    }
  }

  /** Saves the session's sign-ins to the workspace if they changed since its last save, and logs how that went
   * (never a value). */
  private async saveSignins(open: Open, atEnd = false): Promise<SaveOutcome> {
    const { signins, session } = open;
    if (!signins) return { saved: false, why: `it started without them: ${open.signinsOff ?? "the workspace gave none"}` };
    open.savedAt = Date.now();
    let out: SaveOutcome;
    try {
      out = await signins.save(open.browser.cdp, session.ownPages(), this.signinsCall(session.threadId, session.id), atEnd && open.legacy !== undefined);
    } catch (e) {
      out = { saved: false, why: `its browser didn't answer (${(e as Error).message})` };
    }
    // A save while it runs with nothing new is the usual case: only the end's, and every one that changed or failed.
    if (atEnd || !out.saved || out.changed) signinsLog(session.id, atEnd ? "end" : "save", out.saved ? { saved: true, changed: out.changed } : { saved: false, why: out.why });
    return out;
  }

  /** What a session's recording says of it. */
  private meta(session: Session, purpose: string, resumed = false): Meta {
    return {
      sessionId: session.id,
      kind: "browser",
      threadId: session.threadId,
      cwd: "/",
      purpose,
      startedAt: session.startedAt,
      credentialsFilled: session.credentialsFilled,
      ...(resumed ? { resumed: true } : {}),
    };
  }

  /** Puts an open session in the map, recorded to `recording`, with its hooks: its control's report, the driver's
   * scrub, a dial again when its box's Chrome's connection drops, and its end once its Chrome is gone. */
  private attach(thread: string, entry: Open, recording: Recording): void {
    const { session } = entry;
    session.onControl = () => {
      entry.browser.rtcLink?.controlTo(session.control());
      session.stepAt("agent_resumed", {}, true, undefined, 0);
      void this.report(session, "live");
    };
    session.onPage = (url, target, via) => entry.browser.rtcLink?.url(url, target, via);
    session.outgoingHook = outgoing;
    const localVideo = Boolean(entry.browser.rtcLink && recording.boxVideoPort);
    session.recording = {
      to: localVideo
        ? {
            key: recording.key,
            note: recording.note,
            boxVideoPort: recording.boxVideoPort,
            append: (file, line) => recording.append(file, line),
            filled: (count) => recording.filled(count),
            end: (ended, scrub, atMs) => recording.end(ended, scrub, atMs),
          }
        : recording,
      steps: this.steps_,
    };
    if (localVideo) entry.browser.rtcLink?.recordPort(recording.boxVideoPort!, entry.gen > 0, session.offsetMs());
    else entry.browser.rtcLink?.record(Boolean(recording.video));
    if (session.credentialsFilled > 0) entry.browser.rtcLink?.sealed(true);
    entry.browser.rtcLink?.controlTo(session.control());
    this.sessions.set(thread, entry);
    this.watchDrop(thread, entry);
    void entry.browser.exited?.then(() => this.browserGone(thread, entry, "its Chrome exited"));
  }

  /** When the connection to its Chrome drops while its session is open: a box's (or one held past the node) is dialled
   * again for as long as Chrome waits for a new one, the session going on as it was; Chrome on its own pipe is gone
   * with it. Gone, the session ends with a plain note. */
  private watchDrop(thread: string, entry: Open): void {
    const cdp = entry.session.cdp;
    const redials = entry.box !== undefined && entry.browser.handle !== undefined;
    cdp.onClose(() => {
      if (this.lettingGo || this.sessions.get(thread) !== entry || entry.session.cdp !== cdp) return;
      if (redials) void this.redial(thread, entry);
      else this.browserGone(thread, entry, "its Chrome exited");
    });
  }

  /**
   * The session's Chrome is gone for good: it exited, or no connection to it came back. The hub hears so (`browser_gone`)
   * after what was reported before, so its screen ends there now: a takeover card turns Ended rather than offering a
   * Take over of a page nothing answers. The session ends here with a plain note its agent is told.
   */
  private browserGone(thread: string, entry: Open, why: string): void {
    if (this.lettingGo || this.sessions.get(thread) !== entry) return;
    if (this.starting.has(thread)) return void this.goneAsStarting.set(thread, why);
    const { session } = entry;
    session.stepAt("browser_gone", { why }, false, undefined, 0);
    this.inOrder(async () => this.host.gone?.(session.id)).catch(() => {});
    void this.end(thread, entry.box && !entry.here ? goneNote(why) : heldGoneNote(why)).catch(() => {});
  }

  private async redial(thread: string, entry: Open): Promise<void> {
    const handle = entry.browser.handle!;
    let why: string;
    try {
      const again = await this.reattach(entry.box!, handle, firstIdFor(entry.gen + 1), timing.graceMs, this.rtcFor(entry.session.id));
      if (this.lettingGo || this.sessions.get(thread) !== entry) {
        again.cdp.shut();
        return;
      }
      entry.gen += 1;
      entry.browser = { ...again, handle };
      entry.rtcPeers?.clear();
      if (entry.session.recording?.to.boxVideoPort) {
        again.rtcLink?.recordPort(entry.session.recording.to.boxVideoPort, true, entry.session.offsetMs());
      } else {
        again.rtcLink?.record(Boolean(entry.session.recording?.to.video));
      }
      if (entry.session.credentialsFilled > 0) again.rtcLink?.sealed(true);
      again.rtcLink?.controlTo(entry.session.control());
      await entry.egress?.moveTo(again.cdp);
      await entry.session.reconnect(again.cdp);
      this.pagesInBox(entry);
      // Its last bridge went with the connection: the driver starts again in the new one.
      if (entry.driverIn !== undefined) await this.driveInBox(thread, entry).catch(() => false);
      this.watchDrop(thread, entry);
      entry.session.stepAt("browser_reconnected", {}, true, undefined, 0);
      this.host.changed?.(thread);
      return;
    } catch (e) {
      why = (e as Error).message;
    }
    this.browserGone(thread, entry, why);
  }

  /** The agent's `session_end`, or the end of a session under it: closes the browser and reports the session ended.
   * `note`: why it ended when the agent didn't end it (idle, its Chrome went, the node stopped), which the agent is
   * told at its next browser command (the proxy's answer) or session_end. Where the host says so (`answersEarly`), it
   * answers once the sign-ins are saved, with no files yet. */
  async end(thread: string, note?: string): Promise<EndedSession> {
    const open = this.sessions.get(thread);
    if (!open) throw this.noSession(thread);
    this.sessions.delete(thread);
    const cleared = this.clearPolicy(thread);
    const { session } = open;
    this.setEnded(thread, note ? { sessionId: session.id, at: new Date().toISOString(), why: note } : undefined);
    // Out of the map but not yet ended: housekeeping's sweep leaves its recording alone until it is.
    this.ending.add(session.id);
    const early = Promise.withResolvers<EndedSession>();
    const closing = this.close(open, note, this.host.answersEarly ? early.resolve : undefined).finally(() => {
      this.closing.delete(closing);
      this.ending.delete(session.id);
      this.host.changed?.(thread);
    });
    this.closing.set(closing, thread);
    let answered = false;
    closing.catch((e: unknown) => {
      if (answered) console.warn(`browser ${session.id}: its end after its answer failed: ${(e as Error).message}`);
    });
    try {
      const answer = await Promise.race([early.promise, closing]);
      answered = true;
      return answer;
    } finally {
      await cleared;
    }
  }

  /** Settles once every browser session of agent session `thread` that ended is over whole: its browser closed, its
   * recording stored (or reported lost). Until then its computer has to stay. */
  async finished(thread: string): Promise<void> {
    await Promise.allSettled([...this.closing].filter(([, t]) => t === thread).map(([closing]) => closing));
  }

  /** Sessions out of the map whose end is still under way (their video, their DOM captures), and those being taken
   * over: not yet a recording to send, nor one a stopped node left. */
  private readonly ending = new Set<string>();
  /** Those ends' closes, each with its agent session, which a node stopping waits for: a Chrome still closing writes
   * into its profile. */
  private readonly closing = new Map<Promise<unknown>, string>();

  /** The last session of each agent session that ended under it (`end`'s note), until its next session_start: kept
   * where the broker runs says (`endedChanged`), so a node that restarts still tells the agent. */
  protected readonly endedFor = new Map<string, Ended>();

  /** The agent sessions whose browser session is about to be taken over (a restarted node's, from the node before). */
  protected readonly takingOver = new Set<string>();

  protected setEnded(thread: string, e: Ended | undefined): void {
    if (e) this.endedFor.set(thread, e);
    else if (!this.endedFor.delete(thread)) return;
    this.endedChanged();
  }

  /** `endedFor` changed: the node keeps it on disk. */
  protected endedChanged(): void {}

  /** The refusal of a browser call with no session open: why the last one ended, when one ended under the agent. */
  noSession(thread: string): ToolError {
    return this.endedRefusal(thread) ?? new ToolError("not_found", "No browser session is open.", "start one with session_start");
  }

  /** Why the agent session's last browser session ended under it, as a browser call's refusal (or that it is being
   * taken over); none if none did. */
  endedRefusal(thread: string): ToolError | undefined {
    if (this.takingOver.has(thread)) return new ToolError("invalid", TAKING_OVER, "try again in a moment");
    const e = this.endedFor.get(thread);
    return e && new ToolError("not_found", endedNote(e), "start a new one with session_start");
  }

  /**
   * Lets go of the agent session's browser session without ending it (the node stops, and the next one takes it over
   * from its snapshot): its connection to Chrome drops, which waits for the next holder; nothing is reported or
   * recorded.
   */
  keep(thread: string): void {
    const open = this.sessions.get(thread);
    if (!open) return;
    this.sessions.delete(thread);
    open.session.end();
    open.session.cdp.shut();
  }

  /** `answer`: told the end's answer as soon as nothing the agent waits for is left; the rest goes on. */
  private async close(open: Open, why?: string, answer?: (a: EndedSession) => void): Promise<EndedSession> {
    const { session } = open;
    const started = performance.now();
    const since = (t: number) => Math.round(performance.now() - t);
    const timing = { answerMs: 0, capturesMs: 0, saveMs: 0, closeMs: 0, recordingMs: 0, localCommands: 0, upstreamCommands: 0, localRefusals: 0, pageRequests: 0 };
    // The agent's connections in its box go to the proxy here again, which says the session ended.
    const counts = open.driverIn !== undefined ? this.driveHere(open) : Promise.resolve(undefined);
    // Every step's DOM capture queued so far lands first, while the page is still there.
    await session.flushCaptures();
    timing.capturesMs = since(started);
    let t = performance.now();
    // Its sign-ins go to the workspace while its browser still holds them.
    const outcome = open.signins
      ? await Promise.race([
          this.saveSignins(open, true),
          Bun.sleep(SAVE_END_MS).then((): SaveOutcome => ({ saved: false, why: `the save took longer than ${SAVE_END_MS / 1000} s` })),
        ])
      : await this.saveSignins(open, true);
    const saved = outcome.saved;
    timing.saveMs = since(t);
    const signins = endWords(outcome);
    session.end();
    this.credentials.forget(session.id);
    for (const key of [...this.waiting.keys()]) if (key.startsWith(`${session.id}/`)) this.waiting.delete(key);
    open.egress?.end();
    Object.assign(timing, (await counts) ?? {});
    // The recording ends here, however long the browser takes to close.
    const endedAt = new Date().toISOString();
    const offsetMs = session.offsetMs();
    const early = why ?? open.note;
    answer?.({ sessionId: session.id, kind: "browser", files: [], signins, ...(early ? { note: early } : {}) });
    timing.answerMs = since(started);
    t = performance.now();
    // One that doesn't close cleanly still has its recording stored.
    await open.browser.close?.().catch((e: unknown) => console.warn(`browser ${session.id}: it didn't close cleanly: ${(e as Error).message}`));
    timing.closeMs = since(t);
    if (open.legacy) {
      if (saved) await open.legacy.done().catch((e: unknown) => console.warn(`browser ${session.id}: the bot's profile from before stays: ${(e as Error).message}`));
      open.legacy.release();
    }
    open.browser.rtcLink?.recordPort(null);
    const r = session.recording;
    if (!r) {
      const note = why ?? open.note;
      await this.report(session, "recorded", { endedAt, ...(note ? { note } : {}) }, open.purpose);
      if (!answer) timing.answerMs = since(started);
      this.timing({ endMs: since(started), ...timing }, session.threadId);
      return { sessionId: session.id, kind: "browser", files: [], signins, ...(note ? { note } : {}) };
    }
    t = performance.now();
    const done = await r.to.end({ endedAt, credentialsFilled: session.credentialsFilled, ...(why ? { note: why } : {}) }, session.scrub(), offsetMs);
    timing.recordingMs = since(t);
    if (!answer) timing.answerMs = since(started);
    this.timing({ endMs: since(started), ...timing }, session.threadId);
    return { sessionId: session.id, kind: "browser", files: done.files, signins, ...(done.note ? { note: done.note } : {}) };
  }

  /** Ends the driver in the box of a session that ends: its counts, and the guest's port to the proxy here alone. */
  private async driveHere(open: Open): Promise<Record<string, number> | undefined> {
    const port = open.driverIn;
    open.driverIn = undefined;
    const link = open.browser.rtcLink;
    const counts = await link?.driverCounts().catch(() => undefined);
    link?.driverOff();
    if (port !== undefined) await open.box?.redirect?.(port, null).catch(() => {});
    return counts;
  }

  /** Hands the host a session's timing (`BrowserTiming`); a host's failure is no session's. */
  private timing(t: BrowserTiming, thread: string): void {
    try {
      this.host.browserTiming?.(t as unknown as Record<string, number>, thread);
    } catch {}
  }

  /** A session's meta with how many values it filled, after a fill. */
  /** Notifies the in-box RTC bridge immediately when a session is sealed so URLs redact before any redirect or fill report. */
  sealRtc(session: Session): void {
    this.entryById(session.id)?.browser.rtcLink?.sealed(true);
  }

  filledMeta(session: Session): void {
    session.recording?.to.filled(session.credentialsFilled);
    if (session.credentialsFilled > 0) this.entryById(session.id)?.browser.rtcLink?.sealed(true);
    this.host.changed?.(session.threadId);
  }

  /** The key the hub seals vault values to. */
  boxKey(): { open(sealed: Uint8Array): Uint8Array | null } {
    return this.host.boxKey();
  }

  /** The session's 1Password vault: the one made at its first fill, or a new one with the token from its secrets. */
  vault(session: Session): SessionVault {
    return this.credentials.vaultBy(session.id, () => this.ownSecrets(session.threadId));
  }

  /** A reference read from this machine's 1Password, with the token from agent session `thread`'s secrets, for its
   * session whose browser runs on another machine: only the value goes there (sealed), never the token. */
  async resolveCredential(thread: string, reference: string): Promise<Credential> {
    const vault = this.credentials.vaultBy(remoteVault(thread), () => this.ownSecrets(thread));
    try {
      return await vault.cache.get(vault.vault, reference);
    } catch (e) {
      throw unread(reference, e);
    }
  }

  /** One browser call of an agent's for its session here, other than its start and end (node/device's router). */
  async call(thread: string, frame: BrowserCallFrame, given?: Credential): Promise<{ op: string } & Record<string, unknown>> {
    const call = frame.call as { op: string } & Record<string, unknown>;
    switch (call.op) {
      case "session_start":
        return { op: "session_start", ...(await this.open(thread, String(call.purpose ?? "a browser session"), undefined, call.clean === true)) };
      case "session_end":
        return { op: "session_end", ...(await this.end(thread)) };
      case "browser_check": {
        const session = this.live(thread);
        if (!session) throw this.noSession(thread);
        const checked = await checkPage(session, call, async () => {
          if (this.live(thread) !== session) throw this.noSession(thread);
          await this.requestTakeover(thread, "Complete the site's human check, then hand the browser back.");
        });
        return { op: "browser_check", ...checked };
      }
      case "request_takeover":
        return { op: "request_takeover", ...(await this.requestTakeover(thread, String(call.reason ?? ""))) };
      case "fill_credential":
      case "fill_variable":
        return { op: call.op, ...(await fillCredential(this, thread, call as FillCredentialCall, given)) };
      case "fill_address":
        return { op: "fill_address", ...(await fillAddress(this, thread, call as FillAddressCall)) };
      case "purchase_request":
        return { op: "purchase_request", ...(await purchaseRequest(this, thread, call)) };
      case "purchase_fill":
        return { op: "purchase_fill", ...(await purchaseFill(this, thread, call)) };
      case "request_secure_input":
        return { op: "request_secure_input", ...(await requestSecureInput(this, thread, call)) };
      case "secure_input_fill":
        return { op: "secure_input_fill", ...(await fillApproved(this, thread, call)) };
      case "request_sign_in":
        return { op: "request_sign_in", ...(await requestSignIn(this, thread, call)) };
      case "desktop":
        throw new ToolError("invalid", "The desktop tool drives desktop sessions, not browsers.", "drive the browser with agent-browser");
      case "device":
        throw new ToolError("not_found", "No iOS session is open.", "start a simulator with mac sim start; agent-device then drives it");
      default:
        throw new ToolError("invalid", `${call.op} is not a browser call.`);
    }
  }

  /** The sealed value of a `fill:` sink from the hub: a person's secure input, typed into its session's field. */
  deliver(frame: SecretDeliver, boxKey: { open(sealed: Uint8Array): Uint8Array | null } | undefined, machine: string): Promise<SecretResult> {
    return deliverSecureInput(this, frame, boxKey, machine);
  }

  /** An agent's `request_takeover`: the hub lists it under "waiting on you". */
  private async requestTakeover(thread: string, reason: string): Promise<{ message: string }> {
    const session = this.live(thread);
    if (!session) throw this.noSession(thread);
    await this.inTurn(session, "browser_takeover", { sessionId: session.id, reason });
    // A person may take a while (a bank's confirmation, a captcha): the session waits for them, and a held fare or room
    // with it.
    session.hold(WAIT_ON_PERSON_MS);
    session.stepAt("request_takeover", { reason }, true, undefined, 0);
    return {
      message:
        "Asked: it shows under waiting on you. Carry on with what you can, or end your turn: you are told the moment they hand it back, and your next browser command then sees the page as they left it.",
    };
  }

  /** A call about a session for the hub, after every report before it, and its answer. */
  inTurn(session: Session, op: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.inOrder(() => this.host.call(op, args, { threadId: session.threadId }));
  }

  /** Runs `fn` after every report and call queued before it: at once when none is. */
  private inOrder<T>(fn: () => Promise<T>): Promise<T> {
    const run = () => fn().finally(() => (this.queued -= 1));
    const answer = this.queued === 0 ? run() : this.reports.then(run);
    this.queued += 1;
    this.reports = answer.catch(() => {});
    return answer;
  }
  private queued = 0;

  /** A person's screen `key` for project `project` of this machine's, as the hub's own frame names it (D239): on its
   * profile from before, if it has one to import. */
  personScreen(key: string, project: string): void {
    this.owners.set(key, { name: project, staysHere: true });
  }

  /** The agent session's claude launched as a lead of `project` (ScreenHooks `launched`). */
  lead(thread: string, role: string, project: string): void {
    if (role === "assistant") this.owners.set(thread, { name: project, staysHere: true });
    else if (role === "lead") this.owners.set(thread, { name: project, staysHere: false });
  }

  /** Whether the agent session's browser runs on this machine whatever the hub would pick: a lead that does its own
   * work. */
  staysHere(thread: string): boolean {
    return this.owners.get(thread)?.staysHere ?? false;
  }

  /** Whether the session is a project's lead's, or a person's screen. */
  hasKept(thread: string): boolean {
    return this.owners.has(thread);
  }

  /** The session ended: it is no project's lead's or screen now. */
  dropKept(thread: string): void {
    this.owners.delete(thread);
  }

  /** The agent session's claude exited (the launch area's `ended`, before session_route ends its screens elsewhere):
   * its browser session here ends now, and what it filled is let go. */
  exited(thread: string): void {
    this.credentials.ended(thread);
    this.credentials.forget(remoteVault(thread));
    const lead = this.hasKept(thread);
    this.dropKept(thread);
    const open = this.sessions.get(thread);
    if (!open || (lead && open.session.control() === "human")) return;
    open.session.stepAt("agent_session_ended", {}, true, undefined, 0);
    void this.end(thread, "its agent's session ended").catch(() => {});
    this.setEnded(thread, undefined);
  }

  private housekeepingNow = false;

  /**
   * Every minute: ends sessions no step touched for the idle limit (none while they wait on a person), and sends the
   * recordings still waiting to go.
   */
  async housekeep(now = Date.now()): Promise<void> {
    // A run that outlasts the minute isn't joined by the next.
    if (this.housekeepingNow || this.lettingGo) return;
    this.housekeepingNow = true;
    try {
      await this.housekeepOnce(now);
    } finally {
      this.housekeepingNow = false;
    }
  }

  private async housekeepOnce(now: number): Promise<void> {
    const minutes = this.host.idleMinutes?.() ?? IDLE_MINUTES;
    for (const [thread, open] of this.sessions) {
      if (open.session.control() === "human" || open.session.idleFor(now) < minutes * 60_000) continue;
      await this.end(thread, `no browser command for ${minutes} minutes`).catch(() => {});
    }
    // A long session saves the bot's sign-ins as it goes (only what changed), so a crash loses little.
    for (const open of [...this.sessions.values()]) {
      if (open.signins && now - (open.savedAt ?? 0) >= SAVE_EVERY_MS) await this.saveSignins(open);
    }
    const live = [...this.sessions.values()].map((o) => o.session.id).concat([...this.ending]);
    await this.host.recordings.sweep?.(live, now);
    await this.host.sweepDownloads?.(live, now);
  }

  /** A finished thread item of `thread`'s: an `agent-browser` command is a step of its live session. */
  item(thread: string, item: ThreadItem): boolean {
    const open = this.sessions.get(thread);
    const kind = item.kind;
    if (!open || kind.type !== "command" || !drivesBrowser(kind.command)) return false;
    if (item.status !== "completed" && item.status !== "failed") return false;
    const end = item.completedAt ? Date.parse(item.completedAt) : Number.NaN;
    const durationMs = Number.isNaN(end) ? 0 : Math.max(end - Date.parse(item.startedAt), 0);
    const ok = item.status === "completed" && (kind.exitCode === undefined || kind.exitCode === 0);
    open.session.agentStep(kind.command, ok, kind.output, durationMs);
    return true;
  }

  /** Tells the hub how the session is now, in its agent's name, after what was reported before. */
  report(
    session: Session,
    state: BrowserSessionState,
    extra: { endedAt?: string; note?: string; files?: { file: string; bytes: number }[] } = {},
    purpose = [...this.sessions.values()].find((o) => o.session === session)?.purpose,
  ): Promise<void> {
    if (state === "live") this.host.changed?.(session.threadId);
    return this.inOrder(async () => {
      try {
        await this.host.call(
          "browser_session",
          {
            threadId: session.threadId,
            sessionId: session.id,
            kind: "browser",
            purpose: purpose ?? "a browser session",
            state,
            control: session.control(),
            startedAt: session.startedAt,
            files: [],
            credentialsFilled: session.credentialsFilled,
            ...(session.downloads === undefined || session.downloads.list().length === 0 ? {} : { downloads: session.downloads.list() }),
            ...extra,
          },
          { threadId: session.threadId },
        );
      } catch (e) {
        console.warn(`browser ${session.id}: not reported to the workspace: ${(e as Error).message}`);
      }
    });
  }

  watch(frame: BrowserWatchFrame): void {
    const entry = this.entryById(frame.sessionId);
    const session = entry?.session;
    if (!entry || !session) {
      if (frame.on) this.screenGone(frame.sessionId);
      return;
    }
    entry.browser.rtcLink?.watch(frame.on ? frame : null);
    entry.relay = frame.relay !== false;
    if (!frame.on) return session.setWatcher(undefined);
    if (session.watched()) {
      session.setBudget(frame.kbps, frame.video === true, frame.relay);
      if (frame.key) session.key();
      return;
    }
    session.setWatcher({
      kbps: frame.kbps,
      video: frame.video === true,
      relay: frame.relay,
      send: (f) => {
        if (entry.browser.rtcLink && entry.relay === false && (entry.rtcPeers?.size ?? 0) > 0) return;
        this.host.send(toBrowserFrame(f));
      },
    });
  }

  /** Closes every open in-box WebRTC peer (called when the hub link drops, so revoked access cannot outlive it). */
  closeRtcPeers(): void {
    for (const entry of this.sessions.values()) {
      entry.rtcPeers?.clear();
      entry.browser.rtcLink?.closePeers();
    }
  }

  /** An app's screen peer (`browser_rtc`): answered in the box by `box-browser-rtc` when the session is boxed.
   * Returns `false` when the session isn't boxed (or isn't here), so the node's own `Peers` can answer it. */
  rtc(frame: BrowserRtcFrame): boolean {
    const entry = this.entryById(frame.sessionId);
    if (!entry?.browser.rtcLink) return false;
    entry.browser.rtcLink.rtc({ peer: frame.peer, offer: frame.offer, input: frame.input });
    return true;
  }

  input(frame: BrowserInputFrame): void {
    const session = this.byId(frame.sessionId);
    if (!session) return;
    const inp = frame.input as BrowserInput & { kind?: string; action?: string };
    // Coalesce consecutive pointer moves while an earlier input is still in flight so rapid mouse motion never queues up.
    if (inp.kind === "mouse" && inp.action === "moved" && this.pendingInputs.length > 0) {
      const tail = this.pendingInputs.at(-1)!;
      if (tail.session === session && (tail.input as { kind?: string; action?: string }).kind === "mouse" && (tail.input as { action?: string }).action === "moved") {
        tail.input = frame.input as BrowserInput;
        return;
      }
    }
    this.pendingInputs.push({ session, input: frame.input as BrowserInput });
    if (!this.drainingInputs) void this.drainInputs();
  }
  private readonly pendingInputs: { session: Session; input: BrowserInput }[] = [];
  private drainingInputs = false;
  private async drainInputs(): Promise<void> {
    this.drainingInputs = true;
    try {
      while (this.pendingInputs.length > 0) {
        const next = this.pendingInputs.shift()!;
        await next.session.input(next.input).catch(() => {});
      }
    } finally {
      this.drainingInputs = false;
    }
  }

  /** A person takes a session over, or hands it back; the hub waits for the node to say who drives, changed or not. */
  control(frame: BrowserControlFrame): void {
    const entry = this.entryById(frame.sessionId);
    const session = entry?.session;
    if (!entry || !session) return this.screenGone(frame.sessionId);
    const to: BrowserControlTo = frame.control;
    const now = session.control();
    let next: BrowserControl | undefined;
    if (to === "human" && now !== "human") next = "human";
    else if (to === "agent" && now === "human") next = "handing_back";
    if (next) {
      session.setControl(next);
      entry.browser.rtcLink?.controlTo(next);
      session.stepAt(next === "human" ? "takeover" : "handback", { by: frame.by }, true, undefined, 0);
    }
    void this.report(session, "live");
  }

  /**
   * The hub sent a frame for screen `id`, which no holder on this node has (every other holder passes the ones it
   * doesn't have on to this broker): it ended, or went with a node that stopped or crashed with it, its end never
   * reported. The hub hears so, after what this broker reported before, so a person pressing Take over on it is told it
   * ended rather than waiting on an answer that never comes. Not while a session is starting, being taken over or
   * ending here: it may be that one.
   */
  private screenGone(id: string): void {
    if (this.ending.has(id) || this.starting.size > 0 || this.takingOver.size > 0) return;
    this.inOrder(async () => this.host.gone?.(id)).catch(() => {});
  }

  /** The hub ended the task of `threadId`: its screen `sessionId` goes, if it still holds it. Its claude runs on: it is
   * still its project's lead, for its next session_start. */
  sessionEnd(frame: SessionEndFrame): void {
    const open = this.sessions.get(frame.threadId);
    if (open?.session.id === frame.sessionId) void this.end(frame.threadId, "fleetd ended it, as its task ended").catch(() => {});
  }

  /** Each live session's latest step, for the heartbeat. */
  steps(): { sessionId: string; step: unknown }[] {
    return this.steps_.list();
  }

  /**
   * What carries the agent session's browser session to another holder: undefined for none, or one whose Chrome
   * doesn't run in a box (it can't be dialled again). Its filled values are in it: seal it.
   */
  snapshot(thread: string): BrowserSnapshot | undefined {
    const open = this.sessions.get(thread);
    if (!open?.box || !open.browser.handle) return undefined;
    return {
      v: open.clean ? 2 : 1,
      session: open.session.state(),
      purpose: open.purpose,
      ...(open.note ? { note: open.note } : {}),
      handle: open.browser.handle,
      owned: open.session.cdp.owned(),
      gen: open.gen,
      ...(open.egress ? { egress: open.egress.kept() } : {}),
      filled: this.credentials.filledSince(thread, 0) ?? [],
      waiting: [...this.waiting].filter(([key]) => key.startsWith(`${open.session.id}/`)).map(([, w]) => ({ ...w })),
    };
  }

  /**
   * Takes over agent session `thread`'s browser session from the holder before (`snapshot`): its box's Chrome dialled
   * again, the session as it was (sealed if it filled a value, the broker's own sessions on its Chrome still hidden from
   * the driver, the secure inputs it waits on still waiting), recording on from there. A Chrome that went meanwhile
   * (its grace ran out, or its box) ends the session plainly instead: its recording ends with a note, and it is
   * reported ended, so control never stays with a person on a session nobody drives. Throws for a snapshot it can't read, and when the recording store refuses to go on (its
   * Chrome then waits on in its grace, for a try again).
   */
  async adopt(thread: string, snapshot: BrowserSnapshot, here?: ScreenBox): Promise<{ adopted: true; sessionId: string } | { adopted: false; note: string }> {
    if ((snapshot?.v !== 1 && snapshot?.v !== 2) || snapshot.session?.threadId !== thread || !snapshot.handle) throw new Error("not a browser session's snapshot for this agent session");
    if (this.sessions.has(thread)) return { adopted: true, sessionId: this.sessions.get(thread)!.session.id };
    if (this.starting.has(thread)) throw new Error("a browser of this agent session is starting or being taken over here already");
    // Held until the session is in the map (or ended): a session_start meanwhile can't open a second browser. Its
    // recording, meanwhile, is no stopped node's to end.
    this.starting.add(thread);
    this.ending.add(snapshot.session.id);
    try {
      return await this.adoptHeld(thread, snapshot, here);
    } finally {
      if (!this.sessions.has(thread)) await this.clearPolicy(thread);
      this.starting.delete(thread);
      this.ending.delete(snapshot.session.id);
    }
  }

  /** `adopt`, with the agent session held; `here`: its Chrome is this machine's, held past the node before. */
  private async adoptHeld(thread: string, snapshot: BrowserSnapshot, here?: ScreenBox): Promise<{ adopted: true; sessionId: string } | { adopted: false; note: string }> {
    for (const [ref, value] of snapshot.filled) this.credentials.filled(thread, ref, value);
    const boxed = here ? undefined : this.boxed?.(thread);
    const box = here ?? (boxed && boxed !== "starting" ? boxed.box : undefined);
    const gone = (why: string) => (here ? heldGoneNote(`${why}, while the node restarted`) : goneNote(`${why}, while it moved to another server`));
    let browser: Launched | undefined;
    let why = "its box is gone";
    let egress: EgressAuth | undefined;
    if (box) {
      try {
        browser = await this.reattach(box, snapshot.handle, firstIdFor(snapshot.gen + 1), undefined, this.rtcFor(snapshot.session.id));
      } catch (e) {
        why = (e as Error).message;
      }
    }
    // Its Chrome goes out through the workspace's own address: answered here too, or the session ends rather than
    // browse on with nobody answering the proxy.
    if (browser && snapshot.egress) {
      try {
        const route = await this.host.egress?.(thread);
        if (!route || route.kind === "direct") throw new Error("the workspace's own address for browsers was turned off since it started");
        browser.cdp.adoptOwned(snapshot.owned);
        egress = await EgressAuth.start(browser.cdp, this.proxy, snapshot.session.id, this.egressPort, snapshot.egress);
      } catch (e) {
        why = (e as Error).message;
        browser.cdp.shut();
        browser = undefined;
      }
    }
    const state: SessionState = { ...snapshot.session, control: browser ? snapshot.session.control : "agent" };
    if (!browser) {
      // A Chrome that isn't there to drive: its session ends now, recorded as far as it went.
      // No connection: it records its end and nothing more.
      const session = Session.restore(state, undefined as never);
      const note = gone(why);
      const recording = await this.host.recordings.open(this.meta(session, snapshot.purpose, true));
      session.recording = { to: recording, steps: this.steps_ };
      session.stepAt("browser_gone", { why }, false, undefined, 0);
      await recording.end({ endedAt: new Date().toISOString(), credentialsFilled: session.credentialsFilled, note }, session.scrub(), session.offsetMs());
      this.setEnded(thread, { sessionId: session.id, at: new Date().toISOString(), why: note });
      this.host.changed?.(thread);
      return { adopted: false, note };
    }
    browser.cdp.adoptOwned(snapshot.owned);
    const session = Session.restore(state, browser.cdp);
    session.routed = egress !== undefined;
    const entry: Open = {
      session,
      browser: { ...browser, handle: snapshot.handle },
      purpose: snapshot.purpose,
      gen: snapshot.gen + 1,
      box,
      ...(here ? { here: true } : {}),
      ...(egress ? { egress } : {}),
      ...(snapshot.v === 2 ? { clean: true, signinsOff: CLEAN } : {}),
    };
    if (snapshot.note) entry.note = snapshot.note;
    // Its browser has the bot's sign-ins already: what it holds of them is what its saves are measured against. A
    // profile from before it ran on is imported by the next session that runs on it. A clean one has none, and stays so.
    const { fetched } = snapshot.v === 2 ? {} : await this.fetchSignins(thread);
    if (fetched) {
      const signins = await SessionSignins.adopt(browser.cdp, fetched).catch(() => undefined);
      if (signins) Object.assign(entry, { signins, savedAt: Date.now() });
    }
    let recording: Recording;
    try {
      recording = await this.host.recordings.open(this.meta(session, snapshot.purpose, true));
    } catch (e) {
      // Its Chrome waits on in its grace for a try again; only this connection goes.
      browser.cdp.shut();
      throw new Error(`the browser session's recording didn't go on: ${(e as Error).message}`);
    }
    this.attach(thread, entry, recording);
    // A secure input the person was asked for is typed in here once they give it: the hub's delivery finds it.
    // A sign-in form's with each field's selector, and with what the person gave that the agent hasn't used yet: without
    // them its fields would be typed as one value into its first field.
    for (const w of snapshot.waiting ?? []) {
      this.waiting.set(waitingKey(session.id, w.requestId), {
        requestId: w.requestId,
        domain: w.domain,
        target: w.target,
        label: w.label,
        ...(w.signIn ? { signIn: w.signIn } : {}),
        ...(w.held ? { held: w.held } : {}),
      });
    }
    try {
      await session.resume();
    } catch (e) {
      await this.end(thread, gone((e as Error).message)).catch(() => {});
      return { adopted: false, note: gone((e as Error).message) };
    }
    // A new holder's bridge: the agent's commands and its page requests run next to its Chrome again, where they can.
    this.pagesInBox(entry);
    if (!here) await this.driveInBox(thread, entry).catch(() => false);
    session.stepAt("browser_adopted", {}, true, undefined, 0);
    await this.report(session, "live");
    return { adopted: true, sessionId: session.id };
  }

  /**
   * Lets go of every session without ending one (this holder stops, or lost the team): each connection to its Chrome
   * drops, which waits in its box for the next holder's `adopt`, and the proxy stops with its sockets. Nothing is
   * reported or recorded: the next holder goes on with it.
   */
  letGo(): void {
    this.lettingGo = true;
    clearInterval(this.housekeeping);
    for (const open of this.sessions.values()) {
      open.session.end();
      open.session.cdp.shut();
    }
    this.sessions.clear();
    this.proxy.stop();
  }

  async shutdown(): Promise<void> {
    clearInterval(this.housekeeping);
    for (const thread of [...this.sessions.keys()]) await this.end(thread, "this machine's fleetd node stopped").catch(() => {});
    // Ends begun before (an agent's session_end, a lead's claude that exited) finish first.
    await Promise.allSettled([...this.closing.keys()]);
    this.proxy.stop();
  }
}

/** Whether a command the agent ran drove its browser. */
export const drivesBrowser = (command: string) => command.includes("agent-browser");
