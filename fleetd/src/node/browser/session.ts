// One browser session of an agent's: its Chrome's connection, who drives
// it, the page it follows (the last one opened or used) and that page's screencast, which goes to the hub's live view while
// the hub watches, at most one frame per LIVE_GAP and as the watcher's link has room. A person's input lands on the
// followed page while they have control; the agent's commands are refused meanwhile.
import type { BrowserAction, BrowserControl, BrowserFrame, BrowserInput, ScreenDownload } from "../../shared/contracts.ts";
import { LIVE_VIDEO_FPS } from "../../shared/screens_wire.ts";
import type { Cdp, Event } from "./cdp.ts";
import { jpegSize, Pacer } from "./fit.ts";
import { refusal as guardRefusal, type DriverPage, type GuardSession } from "./guard.ts";
import { hostOf } from "./logins.ts";
import { Scrub } from "../mask.ts";
import { attachBytes, carryBytes, rawBytesOf, type Encoded, type Input, type LiveEncoding, type MakeEncoder } from "../screen/live.ts";
import * as perf from "../screen/perf.ts";
import type { Recording, Steps } from "./recording.ts";
import { applyUserAgentOverride, type HostPlatform, type UserAgentHandle } from "./user_agent.ts";

export const WIDTH = 1280;
export const HEIGHT = 800;
/** What Chrome answers `Page.startScreencast` on a page between renderers, and the longest a start waits it out. */
const NO_ACTIVE_PAGE = "Not attached to an active page";
const SCREENCAST_START = 10_000;
/** The live view's frame rate: 60 fps when streaming H.264, 30 fps for JPEG fallback. */
const LIVE_GAP = 33.333;
const LIVE_GAP_H264 = 1000 / LIVE_VIDEO_FPS;
const SETTLE_MS = 200;
/** A page's HTML past this is cut in the DOM trace. */
const DOM_MAX_BYTES = 2 << 20;
/** The longest the session's end waits for the DOM captures queued before it. */
const CAPTURES_WAIT = 30_000;

/** What a session's browser downloaded, kept in a folder of its own (downloads.ts, which the node's host makes). */
export interface DownloadList {
  /** The folder Chrome saves them in. */
  readonly dir: string;
  list(): ScreenDownload[];
  /** `Browser.downloadWillBegin`. */
  began(params: Record<string, unknown>): void;
  /** `Browser.downloadProgress`: true when one completed and the list changed. */
  progress(params: Record<string, unknown>): boolean;
  /** Makes its folder where Chrome runs (a hosted box's list, in the box) before Chrome is told to save there. */
  ready?(): Promise<void>;
}

export const PAUSED =
  "A person has control of the browser now. You are told the moment they hand it back (carry on with other work meanwhile, or end your turn); your next command after that sees the page as they left it.";

/** Where a watched session's frames go, the budget the hub last named for it, whether every watcher decodes H.264,
 * and whether the hub still relays frames over JSON (`relay !== false`). */
export type Watcher = { send: (frame: BrowserFrame) => void; kbps: number | undefined; video?: boolean; relay?: boolean };

/** Chromium's own windows can be page targets too. Keep blank tabs and failed site loads (chrome-error:). */
export function browserPage(url: string | undefined): boolean {
  return /^(?:chrome|chrome-untrusted|chrome-extension|chrome-search|chrome-native|devtools):/i.test(url ?? "");
}

/** A session as it carries over to another connection or holder (`Session.state`), plain JSON. */
export type SessionState = {
  id: string;
  threadId: string;
  startedAt: string;
  control: BrowserControl;
  credentialsFilled: number;
  secrets: [string, string][];
  filledFields: [target: string, site: string, nodes: number[]][];
  fieldMasks?: string[];
  driverTargets: [session: string, target: string][];
  pages: [target: string, session: string][];
  urls: [target: string, url: string][];
  steps: number;
  heldUntil: number;
  heldForAnswer: boolean;
  /** The machine running Chrome, carried across reconnects/adopts for User-Agent Client Hints. */
  platform?: HostPlatform;
  /** The broker's browser-target session that auto-attaches UA overrides, detached by the next holder before replacing. */
  uaSession?: string;
};

export class Session implements GuardSession {
  private controlNow: BrowserControl = "agent";
  /** Pages open, most recently used last: the target and the broker's own session on it. Keep even browser windows, which can navigate to a site. */
  private readonly pages: [target: string, session: string][] = [];
  private readonly urls = new Map<string, string>();
  /** A sign-in popup can come from a click inside a frame or from the login page as it loads. */
  private gestureOpener: string | undefined;
  private loadingPage: string | undefined;
  private pageChoice = 0;
  private watcher: Watcher | undefined;
  private seq = 0;
  private last: BrowserFrame | undefined;
  /** The followed page's size in CSS pixels: a person's clicks come in frame pixels. */
  private pageSize: [number, number] = [WIDTH, HEIGHT];
  private sent: { at: number; seq: number; encoded: boolean } | undefined;
  private flushTimer: Timer | undefined;
  private fitting: BrowserFrame | undefined;
  private readonly pacer = new Pacer();
  private sharpenTimer: Timer | undefined;
  private paintedAt = -Infinity;
  private motion = false;
  private stopEvents: (() => void) | undefined;
  private ua: UserAgentHandle | undefined;
  private uaSession: string | undefined;
  private readonly platform: HostPlatform | undefined;
  credentialsFilled = 0;
  /** The latest step, for the heartbeat. */
  step: BrowserAction | undefined;
  /** What its browser downloaded (downloads.ts), once `downloadTo` named its folder; none where its host keeps none. */
  downloads: DownloadList | undefined;
  /** Who is told when a download completes. */
  onDownload: (() => void) | undefined;
  /** Who is told when control changes here (the agent's first command after a hand-back takes it). */
  onControl: ((control: BrowserControl) => void) | undefined;
  /** The box's direct video and recording follow this same CDP session. */
  onPage?: (url: string, target: string, via: string) => void;
  readonly startedAt: string;
  private readonly start0: number;
  private steps_ = 0;
  /** Where its recording goes; none for a session that records nothing (tests). */
  recording: { to: Recording; steps: Steps } | undefined;
  private ticker: Timer | undefined;
  /** The DOM captures after each step, in order, and the hash of the page the last one wrote. */
  private captures: Promise<void> = Promise.resolve();
  private lastDom: string | undefined;
  /** Its own secrets, then every value filled into its browser, and their scrub: what it records and answers. */
  private readonly secrets: [string, string][];
  private scrubNow: Scrub;
  /** The fields filled from 1Password, by target: the site the target was on then and their `backendNodeId`s. The
   * driver may not write to them (credentials.ts `filledFieldRefusal`). */
  private readonly filledFields = new Map<string, { site: string; nodes: Set<number> }>();
  private readonly fieldMasks = new Set<string>();
  /** The driver's own target sessions, by session id: the target each is on, from its attach events. */
  private readonly driverTargets = new Map<string, string>();
  private readonly frameSessions = new Map<string, string>();
  /** Until when the session waits on a person (a purchase's approval, a takeover such as a bank's confirmation): it
   * isn't idle meanwhile, so a held fare or room isn't lost. */
  private heldUntil = 0;
  /** The hold waits for an answer the project is woken with (a purchase, a secure input): its next browser command ends
   * it, whatever the answer was. */
  private heldForAnswer = false;

  /** `startedAt`: a session that started before, on another connection (`restore`); its clock goes on from then. */
  constructor(
    readonly id: string,
    readonly threadId: string,
    /** Its Chrome's connection: another one after a dropped one (`reconnect`). */
    public cdp: Cdp,
    secrets: [string, string][] = [],
    startedAt?: string,
    platform?: HostPlatform,
  ) {
    this.secrets = [...secrets];
    this.scrubNow = new Scrub(this.secrets);
    this.startedAt = startedAt ?? new Date().toISOString();
    this.start0 = startedAt === undefined ? performance.now() : performance.now() - Math.max(Date.now() - Date.parse(startedAt), 0);
    this.platform = platform;
  }

  /** The live view's H.264 encoder, once the broker gave it one (encodeWith). */
  private encoder: LiveEncoding | undefined;
  /** Where the driver's answers and events go (the proxy's socket), on this connection and the next. */
  private driver: ((message: Record<string, unknown>) => void) | undefined;
  /** Closes the driver's socket: at the session's end, so its next command connects again and hears why. */
  private dropDriver: (() => void) | undefined;

  /** The in-box driver sealed (box_driver.ts `seal`): the events from now on wait for the agent's connection, on its
   * way here, unless one is here already. */
  holdForProxy(): void {
    if (!this.driver) this.cdp.holdProxyEvents();
  }

  /** The driver's listener of its answers and the events it may see, and its socket's close: one at a time. */
  proxyTo(fn: ((message: Record<string, unknown>) => void) | undefined, close?: () => void): void {
    this.driver = fn;
    this.dropDriver = fn ? close : undefined;
    this.cdp.proxyEvents(fn);
  }

  /** What carries the session to another connection to its Chrome, or another holder's: who drives, what it filled
   * (the values, so the next one scrubs them too, and the fields, which the driver may still not write to), the pages
   * it follows and the driver's sessions. Its values are secrets: whoever keeps this seals it. */
  state(): SessionState {
    return {
      id: this.id,
      threadId: this.threadId,
      startedAt: this.startedAt,
      control: this.controlNow,
      credentialsFilled: this.credentialsFilled,
      secrets: [...this.secrets],
      filledFields: [...this.filledFields].map(([target, on]) => [target, on.site, [...on.nodes]]),
      fieldMasks: [...this.fieldMasks],
      driverTargets: [...this.driverTargets],
      pages: this.pages.map(([t, s]) => [t, s]),
      urls: [...this.urls],
      steps: this.steps_,
      heldUntil: this.heldUntil,
      heldForAnswer: this.heldForAnswer,
      ...(this.platform ? { platform: this.platform } : {}),
      ...(this.uaSession ? { uaSession: this.uaSession } : {}),
    };
  }

  /** The session `state` says, on `cdp`, a new connection to its Chrome: `resume` follows its page again. */
  static restore(state: SessionState, cdp: Cdp): Session {
    const s = new Session(state.id, state.threadId, cdp, state.secrets, state.startedAt, state.platform);
    s.controlNow = state.control;
    s.credentialsFilled = state.credentialsFilled;
    for (const [target, site, nodes] of state.filledFields) s.filledFields.set(target, { site, nodes: new Set(nodes) });
    for (const mask of state.fieldMasks ?? []) s.fieldMasks.add(mask);
    for (const [session, target] of state.driverTargets) s.driverTargets.set(session, target);
    s.pages.push(...state.pages.map(([t, p]) => [t, p] as [string, string]));
    for (const [target, url] of state.urls) s.urls.set(target, url);
    s.steps_ = state.steps;
    s.heldUntil = state.heldUntil;
    s.heldForAnswer = state.heldForAnswer;
    s.uaSession = state.uaSession;
    return s;
  }

  /** Goes on over `cdp`, a new connection to the same Chrome: the broker's own sessions on it carried over (still
   * hidden from the driver), the driver's listener moved, and the page followed again. */
  async reconnect(cdp: Cdp): Promise<void> {
    this.stopEvents?.();
    this.ua?.stop();
    this.ua = undefined;
    cdp.adoptOwned(this.cdp.owned());
    this.cdp = cdp;
    this.cdp.proxyEvents(this.driver);
    await this.resume();
  }

  /**
   * Follows the browser's pages again on a connection that took over from another: what changed while none was there
   * (a page opened or closed) is looked at now, and the followed page's screencast started again, as a frame it sent
   * meanwhile went unacknowledged.
   */
  async resume(): Promise<void> {
    const before = this.page()?.[1];
    await this.applyUserAgent();
    await this.openPages();
    const now = this.page()?.[1];
    if (now) await this.cdp.call(now, "Page.stopScreencast").catch(() => {});
    await this.follow(before);
  }

  /** Reconcile the initial target list before starting any screencast, even when Chrome lists its own window first. */
  private async openPages(): Promise<void> {
    this.stopEvents = this.cdp.events((e) => void this.event(e));
    const { targetInfos } = (await this.cdp.call(undefined, "Target.getTargets")) as { targetInfos: { targetId: string; type: string; url: string }[] };
    const open = new Set(targetInfos.filter((t) => t.type === "page").map((t) => t.targetId));
    for (const t of targetInfos) if (t.type === "page") this.urls.set(t.targetId, t.url);
    this.pages.splice(0, this.pages.length, ...this.pages.filter(([t]) => open.has(t)));
    for (const target of open) {
      // Skip the broker's own checks and sign-in restore pages if still closing.
      if (!this.cdp.isOwnTarget(target)) await this.attachPage(target, false);
    }
  }

  private async attachPage(target: string, follow: boolean, opener?: string): Promise<void> {
    if (this.pages.some(([t]) => t === target)) return;
    const choice = this.pageChoice;
    const session = await this.cdp.attach(target).catch(() => undefined);
    // A popup can close or change address while the attach is in flight.
    if (!session || !this.urls.has(target)) return;
    const current = this.page();
    const before = current?.[1];
    // An attach may finish after the agent has switched back, or after a person took control.
    if (current && (choice !== this.pageChoice || (this.controlNow === "human" && current[0] !== opener))) {
      this.pages.unshift([target, session]);
    } else this.pages.push([target, session]);
    if (!follow) return;
    // A foreground browser window hides the site even when the screencast session hasn't changed.
    if (before && before === this.page()?.[1]) this.cdp.post(before, "Page.bringToFront");
    else await this.follow(before);
  }

  /** When a step, a person's input or a change of control last touched the session: what its idle end goes by. */
  touched = Date.now();

  /** A command of the driver's came: whatever ran agent-browser, the session is in use. */
  used(): void {
    this.touched = Date.now();
  }

  /** How long nothing touched it; none while it waits on a person (`hold`). */
  idleFor(now = Date.now()): number {
    return this.heldUntil > now ? 0 : now - this.touched;
  }

  /** The session waits on a person for at most `forMs` (undefined: no more): it doesn't idle out meanwhile. */
  hold(forMs: number | undefined): void {
    this.heldUntil = forMs === undefined ? 0 : Date.now() + forMs;
    this.heldForAnswer = false;
    this.touched = Date.now();
  }

  /** As `hold`, until the project's next browser command, which comes once it is woken with the person's answer. */
  holdForAnswer(forMs: number): void {
    this.hold(forMs);
    this.heldForAnswer = true;
  }

  /** What it scrubs everything it records or answers with. */
  scrub(): Scrub {
    return this.scrubNow;
  }

  /** A value the session must never show: scrubbed from everything recorded or answered from now on. */
  addSecret(name: string, value: string): void {
    if (this.secrets.some(([, v]) => v === value)) return;
    this.secrets.push([name, value]);
    this.scrubNow = new Scrub(this.secrets);
  }

  /**
   * A field the node filled from 1Password, by its target, the site the target was on and its `backendNodeId`, which
   * is unique only within one renderer process: it counts until that target moves to another site (`targetMoved`).
   * `fieldSite` is the field's own document's host, for a target the browser hasn't said the address of.
   */
  filledField(target: string, fieldSite: string, backend: number): void {
    const known = this.urls.get(target);
    const site = (known === undefined ? undefined : hostOf(known)) ?? fieldSite;
    let on = this.filledFields.get(target);
    if (!on) this.filledFields.set(target, (on = { site, nodes: new Set() }));
    on.nodes.add(backend);
  }

  /** Whether `backend` is a field the node filled on `target`; with no target known, on any. */
  isFilledField(target: string | undefined, backend: number): boolean {
    if (target !== undefined) return this.filledFields.get(target)?.nodes.has(backend) ?? false;
    return [...this.filledFields.values()].some((on) => on.nodes.has(backend));
  }

  /** The target the driver's session `driver` is on, if its attach was seen. */
  driverTarget(driver: string): string | undefined {
    return this.driverTargets.get(driver);
  }

  async frameSession(target: string): Promise<string> {
    const attached = this.frameSessions.get(target);
    if (attached) return attached;
    const via = await this.cdp.attach(target);
    this.frameSessions.set(target, via);
    return via;
  }

  /** The target now shows `url`: on another site (or gone, undefined), its filled fields are no more. */
  private targetMoved(target: string, url: string | undefined): void {
    const on = this.filledFields.get(target);
    if (on && (url === undefined ? undefined : hostOf(url)) !== on.site) this.filledFields.delete(target);
  }

  /** A message from the browser on its way to the driver: the driver's attaches say which target each of its sessions
   * is on, and once the session filled a credential every form of the values is scrubbed (credentials.ts). */
  outgoing(message: Record<string, unknown>): Record<string, unknown> {
    const params = (message.params ?? {}) as Record<string, unknown>;
    if (message.method === "Target.attachedToTarget") {
      const target = (params.targetInfo as { targetId?: unknown } | undefined)?.targetId;
      if (typeof params.sessionId === "string" && typeof target === "string") this.driverTargets.set(params.sessionId, target);
    } else if (message.method === "Target.detachedFromTarget" && typeof params.sessionId === "string") {
      this.driverTargets.delete(params.sessionId);
    }
    return this.outgoingHook ? this.outgoingHook(this, message) : message;
  }
  /** credentials.ts `outgoing`, set by the broker: kept out of this module so the guard stays one place. */
  outgoingHook: ((session: Session, message: Record<string, unknown>) => Record<string, unknown>) | undefined;
  /** Milliseconds since the session started: the recording's clock. */
  offsetMs(): number {
    return Math.round(performance.now() - this.start0);
  }

  /** Logs one step of the session's, a tool call of the agent's or fleetd's own, and returns its number. */
  stepAt(tool: string, args: unknown, ok: boolean, result: string | undefined, durationMs: number): number {
    this.touched = Date.now();
    const seq = ++this.steps_;
    const action: BrowserAction = {
      seq,
      at: new Date().toISOString(),
      offsetMs: Math.max(this.offsetMs() - durationMs, 0),
      tool,
      args,
      ok,
      ...(result === undefined ? {} : { result: [...result].slice(0, 500).join("") }),
      durationMs,
    };
    const r = this.recording;
    if (r) {
      try {
        const clean = this.scrubNow.value(action);
        r.steps.note(r.to.key ?? this.id, this.id, clean);
        r.to.append("actions", JSON.stringify(clean));
      } catch (e) {
        console.warn(`browser ${this.id}: action not logged: ${(e as Error).message}`);
      }
      this.step = this.scrubNow.value(action);
    } else this.step = this.scrubNow.value(action);
    return seq;
  }

  /** A finished `agent-browser` command of the agent's, logged, and the page after it in the DOM trace. */
  agentStep(command: string, ok: boolean, output: string | undefined, durationMs: number): number {
    // The project drives again: a hold for an answer it is woken with has done its work, approved or denied.
    if (this.heldForAnswer) {
      this.heldForAnswer = false;
      this.heldUntil = 0;
    }
    const seq = this.stepAt("agent-browser", { command }, ok, output, durationMs);
    this.queueCapture(seq);
    return seq;
  }

  /** Queues the DOM capture after action `seq`, behind those before it. */
  queueCapture(seq: number): void {
    if (!this.recording) return;
    this.captures = this.captures.then(() => this.captureDom(seq)).catch(() => {});
  }

  /** Every DOM capture queued so far, landed (at most CAPTURES_WAIT): the session's end waits for them first. */
  async flushCaptures(): Promise<void> {
    const done = await Promise.race([this.captures.then(() => true), Bun.sleep(CAPTURES_WAIT).then(() => false)]);
    if (!done) console.warn(`browser ${this.id}: DOM captures not finished in ${CAPTURES_WAIT / 1000} s`);
  }

  /** Writes the page's HTML to the DOM trace after action `seq`, unless it is as the last one left it. */
  private async captureDom(seq: number): Promise<void> {
    const r = this.recording;
    const page = this.page();
    if (!r || !page) return;
    const doc = (await this.cdp.call(page[1], "DOM.getDocument", { depth: 0 })) as { root?: { nodeId?: number } };
    const root = doc.root?.nodeId;
    if (typeof root !== "number") return;
    const outer = (await this.cdp.call(page[1], "DOM.getOuterHTML", { nodeId: root })) as { outerHTML?: unknown };
    let html = typeof outer.outerHTML === "string" ? outer.outerHTML : "";
    if (html.includes("data-fleetd-filled")) {
      html = new HTMLRewriter().on("[data-fleetd-filled]", {
        element(field) { field.replace("***filled***"); },
      }).transform(html);
    }
    const info = ((await this.cdp.call(undefined, "Target.getTargetInfo", { targetId: page[0] }).catch(() => ({}))) ?? {}) as {
      targetInfo?: { url?: unknown; title?: unknown };
    };
    const recorded = (part: unknown) => typeof part !== "string" ? "" : this.sealed() ? part.replace(/[?#].*$/, "") : part;
    const url = recorded(info.targetInfo?.url);
    const title = recorded(info.targetInfo?.title);
    const hash = new Bun.CryptoHasher("sha256").update(`${url}\n${html}`).digest("hex");
    if (hash === this.lastDom) return;
    this.lastDom = hash;
    const bytes = Buffer.from(html, "utf8");
    if (bytes.length > DOM_MAX_BYTES) {
      let end = DOM_MAX_BYTES;
      while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
      html = bytes.subarray(0, end).toString("utf8");
    }
    try {
      r.to.append("dom", JSON.stringify(this.scrubNow.value({ seq, offsetMs: this.offsetMs(), url, title, html })));
    } catch (e) {
      console.warn(`browser ${this.id}: DOM snapshot not written: ${(e as Error).message}`);
    }
  }

  /** Keeps a still page's frame showing in the video, once a second. */
  private tick(): void {
    this.ticker ??= setInterval(() => this.recording?.to.video?.tick(this.offsetMs()), 1000);
  }

  /** The UA hook's session on the browser target and the header values it gives documents, while it runs. */
  uaHook(): { session: string; expected: Record<string, string> } | undefined {
    return this.ua ? { session: this.ua.session, expected: this.ua.expected } : undefined;
  }

  /** Applies normal Chrome UA and client hints to every target on this Chrome, replacing any earlier holder's session. */
  private async applyUserAgent(): Promise<void> {
    this.ua?.stop();
    this.ua = undefined;
    const prev = this.uaSession;
    this.uaSession = undefined;
    const handle = await applyUserAgentOverride(this.cdp, this.platform, prev);
    if (handle) {
      this.ua = handle;
      this.uaSession = handle.session;
    }
  }

  /** Follows the browser's pages and their screencast, from the page it has now. */
  async start(): Promise<void> {
    await this.applyUserAgent();
    await this.cdp.call(undefined, "Target.setDiscoverTargets", { discover: true });
    await this.openPages();
    await this.follow();
  }

  /** Saves what its browser downloads in `list`'s folder, and lists each file as it completes (`downloads`). */
  async downloadTo(list: DownloadList): Promise<void> {
    this.downloads = list;
    await list.ready?.();
    await this.cdp.call(undefined, "Browser.setDownloadBehavior", { behavior: "allow", downloadPath: list.dir, eventsEnabled: true });
  }

  control(): BrowserControl {
    return this.controlNow;
  }

  setControl(control: BrowserControl): void {
    this.touched = Date.now();
    this.controlNow = control;
    this.gestureOpener = undefined;
  }

  sealed(): boolean {
    return this.credentialsFilled > 0;
  }
  /** It goes out through its workspace's own address (egress.ts), set by the broker as it starts or takes it over. */
  routed = false;
  isOwn(session: string): boolean {
    return this.cdp.isOwn(session);
  }
  isOwnTarget(target: string): boolean {
    return this.cdp.isOwnTarget(target);
  }

  /** Why the agent's command is refused here; undefined sends it to the browser. */
  refusal(command: { id?: unknown; method?: unknown; params?: Record<string, unknown>; sessionId?: unknown }): string | undefined {
    return guardRefusal(this, command) ?? this.controlRefusal();
  }

  controlRefusal(): string | undefined {
    switch (this.controlNow) {
      case "agent":
        return undefined;
      // Handed back: the agent's first command takes control again and sees the page as the person left it.
      case "handing_back":
        this.takeBack();
        return undefined;
      default:
        return PAUSED;
    }
  }

  /** The agent's first command after a person handed control back takes it (here, or in its box's driver). */
  takeBack(): void {
    if (this.controlNow !== "handing_back") return;
    this.controlNow = "agent";
    this.heldUntil = 0;
    this.onControl?.("agent");
  }

  /** Which target each of the driver's sessions is on (null: detached), as its driver in the box saw them attach
   * (box_driver.ts): what `outgoing` learns of them on the proxy here. */
  driverTargetsSeen(seen: [string, string | null][]): void {
    for (const [session, target] of seen) {
      if (typeof session !== "string") continue;
      if (typeof target === "string") this.driverTargets.set(session, target);
      else this.driverTargets.delete(session);
    }
  }

  /** The proxy and the driver in the box report only commands they let through. */
  driverActed(page: DriverPage): void {
    if (this.controlNow !== "agent") return;
    const target = "targetId" in page ? page.targetId : this.driverTarget(page.sessionId);
    if (!target) return;
    const i = this.pages.findIndex(([id]) => id === target);
    if (i < 0) return;
    const current = this.page();
    if (browserPage(this.urls.get(target))) {
      if (current && current[0] !== target) this.cdp.post(current[1], "Page.bringToFront");
      return;
    }
    this.pageChoice++;
    if (current?.[0] === target) return;
    this.pages.push(...this.pages.splice(i, 1));
    void this.follow(current?.[1]);
  }

  /** The pages open now: the broker's own session on each, and the URL it shows. */
  ownPages(): [session: string, url: string][] {
    return this.pages.map(([target, session]) => [session, this.urls.get(target) ?? ""]);
  }

  page(): [string, string] | undefined {
    // Only show a browser page (e.g. chrome://newtab) when there is nothing else to show.
    return this.pages.findLast(([target]) => !browserPage(this.urls.get(target))) ?? this.pages.at(-1);
  }

  /** Sends this session's frames to the hub from now on (a watcher), the newest at once, or no more. */
  setWatcher(watcher: Watcher | undefined): void {
    clearTimeout(this.sharpenTimer);
    this.watcher = watcher;
    this.encoder?.key();
    if (!watcher) this.encoder?.stop();
    if (watcher && this.last) {
      // As things are now: a still page sends no new frame, so the newest says who drives and where it is.
      this.offer(carryBytes({ ...this.last, control: this.controlNow, ...this.frameUrl() }, this.last));
    }
  }

  /** The watchers' budget and whether they all decode H.264, as the hub says it. Only a switch between H.264 and
   * JPEG sends the page anew: a budget told again costs nothing. */
  setBudget(kbps: number | undefined, video = this.watcher?.video, relay = this.watcher?.relay): void {
    const w = this.watcher;
    if (!w) return;
    const switched = (w.video === true) !== (video === true);
    w.kbps = kbps;
    w.video = video;
    w.relay = relay;
    if (switched) this.key();
  }

  /** A watcher lost an H.264 frame, or just came (the hub's `key`): the page now, under a seq newer than any frame
   * sent, as a keyframe of a new encoder where H.264 goes, else as the JPEG it is, even if it doesn't change. */
  key(): void {
    const last = this.last;
    if (!this.watcher || !last) return;
    this.encoder?.key();
    this.seq += 1;
    this.last = carryBytes({ ...last, seq: this.seq, control: this.controlNow, ...this.frameUrl() }, last);
    this.sendNewest();
  }

  /** Makes the live view's H.264 with `make` (x264, ../screen/x264.ts) for watchers that decode it. */
  encodeWith(make: MakeEncoder): void {
    this.encoder ??= make(
      (f, input) => this.encoded(f, input),
      (why) => console.warn(`browser ${this.id}: the live view stays JPEG: ${why}`),
    );
  }

  private encoded(f: Encoded, input: Input): void {
    const w = this.watcher;
    if (!w?.video || !("jpeg" in input)) return;
    const [width, height] = input.jpeg;
    this.seq += 1;
    if (f.ms !== undefined) perf.encoded(this.id, f.ms);
    const h264B64 = w.relay === false ? "" : Buffer.from(f.data).toString("base64");
    w.send(attachBytes({ sessionId: this.id, seq: this.seq, width, height, control: this.controlNow, h264B64, key: f.key, ...this.frameUrl() }, f.data));
  }

  watched(): boolean {
    return this.watcher !== undefined;
  }

  private frameUrl(): { url?: string } {
    const target = this.page()?.[0];
    const url = target === undefined ? undefined : this.urls.get(target);
    if (url === undefined) return {};
    // Once the session filled a credential, its query and fragment go: a value may be there.
    const shown = this.credentialsFilled > 0 ? url.replace(/[?#].*$/, "") : url;
    return { url: [...shown].slice(0, 2000).join("") };
  }

  private offer(frame: BrowserFrame, motion = false): void {
    const w = this.watcher;
    if (!w) return;
    this.fitting = frame;
    void this.pacer.fit(w.kbps, frame, motion).then((fitted) => {
      if (this.fitting !== frame) return;
      this.fitting = undefined;
      if (this.watcher === w && (!this.sent || this.sent.seq <= frame.seq)) w.send(fitted);
      if (motion && fitted !== frame && this.watcher === w && this.last === frame) {
        this.sharpenTimer = setTimeout(() => this.key(), Math.max(SETTLE_MS, this.pacer.wait(w.kbps)));
      }
      if (this.last && this.last.seq > frame.seq && this.last.seq !== this.sent?.seq) this.schedule();
    });
  }

  /** One screencast frame of the followed page: the newest, and sent while the hub watches, as the frame gap allows. */
  private liveFrame(data: string, metadata: Record<string, unknown>): void {
    const raw = Buffer.from(data, "base64");
    const video = this.recording?.to.video;
    if (video) {
      video.frame(raw, this.offsetMs());
      this.tick();
    }
    const size = jpegSize(raw);
    if (!size) return;
    const [width, height] = size;
    this.seq += 1;
    const css = (key: string, or: number) => (typeof metadata[key] === "number" && (metadata[key] as number) > 0 ? (metadata[key] as number) : or);
    this.pageSize = [css("deviceWidth", width), css("deviceHeight", height)];
    this.last = attachBytes({ sessionId: this.id, seq: this.seq, jpegB64: data, width, height, control: this.controlNow, ...this.frameUrl() }, raw);
    clearTimeout(this.sharpenTimer);
    const at = performance.now();
    this.motion = at - this.paintedAt < SETTLE_MS;
    this.paintedAt = at;
    if (!this.fitting) this.schedule();
  }

  private schedule(): void {
    if (!this.watcher) return;
    const now = performance.now();
    const video = this.watcher.video === true && this.encoder !== undefined && this.sent?.encoded !== false;
    const gap = video ? LIVE_GAP_H264 : LIVE_GAP;
    const budgetWait = video ? 0 : this.pacer.wait(this.watcher.kbps);
    const due = this.sent ? Math.max(this.sent.at + gap, now + budgetWait) : now;
    // What gets through holds it where the budget waits longer than its own frame gap (../screen/perf.ts).
    const limited = budgetWait > 0 && this.sent !== undefined && now + budgetWait > this.sent.at + gap && this.pacer.linkLimited(this.watcher.kbps);
    perf.note(this.id, { capBy: limited ? "link" : undefined });
    if (due > now) {
      // A frame that waits for its turn goes then, unless a newer one went first.
      this.flushTimer ??= setTimeout(() => {
        this.flushTimer = undefined;
        if (this.last && (!this.sent || this.sent.seq < this.last.seq)) this.sendNewest(this.motion);
      }, due - now);
      return;
    }
    this.sendNewest(this.motion);
  }

  private sendNewest(motion = false): void {
    const w = this.watcher;
    const last = this.last;
    if (!w || !last) return;
    clearTimeout(this.flushTimer);
    clearTimeout(this.sharpenTimer);
    this.flushTimer = undefined;
    // Stream H.264 whenever every watcher decodes it (~10x less bandwidth than MJPEG at 60 fps); falls back to JPEG
    // automatically if the encoder isn't ready yet or fails.
    const raw = rawBytesOf(last) ?? (last.jpegB64 !== undefined ? Buffer.from(last.jpegB64, "base64") : undefined);
    const encoded = w.video === true && this.encoder !== undefined && raw !== undefined
      && this.encoder.put({ jpeg: [last.width, last.height] }, raw, w.kbps);
    if (!encoded) this.encoder?.stop();
    // Chrome makes its screencast at the rate the page paints, which nothing here holds.
    perf.note(this.id, { encoder: encoded ? "x264" : "jpeg" });
    if (!encoded) this.offer(last, motion);
    this.sent = { at: performance.now(), seq: last.seq, encoded };
  }

  private async event(e: Event): Promise<void> {
    switch (e.method) {
      case "Page.screencastFrame": {
        const page = e.sessionId;
        if (!page) return;
        if (e.params.sessionId !== undefined) this.cdp.post(page, "Page.screencastFrameAck", { sessionId: e.params.sessionId });
        if (this.page()?.[1] !== page) return;
        this.liveFrame(String(e.params.data ?? ""), (e.params.metadata ?? {}) as Record<string, unknown>);
        return;
      }
      case "Browser.downloadWillBegin":
        this.downloads?.began(e.params);
        return;
      case "Browser.downloadProgress":
        if (this.downloads?.progress(e.params)) this.onDownload?.();
        return;
      case "Page.frameStartedLoading": {
        const current = this.page();
        if (current && e.sessionId === current[1] && e.params.frameId === current[0]) this.loadingPage = current[0];
        return;
      }
      case "Page.frameStoppedLoading":
        if (e.params.frameId === this.loadingPage) this.loadingPage = undefined;
        return;
      case "Page.windowOpen":
        // Cross-site frames report the gesture on their own session. Chrome names the top-level opener on creation.
        if (this.controlNow === "human") this.gestureOpener = e.params.userGesture === true ? this.page()?.[0] : undefined;
        return;
      case "Target.targetInfoChanged": {
        const info = e.params.targetInfo as { targetId?: string; url?: string };
        if (info.targetId && info.url !== undefined) {
          const before = this.page()?.[1];
          const wasBrowser = browserPage(this.urls.get(info.targetId));
          this.targetMoved(info.targetId, info.url);
          this.urls.set(info.targetId, info.url);
          if (wasBrowser && !browserPage(info.url)) {
            // A previously skipped window has just opened a site.
            const i = this.pages.findIndex(([target]) => target === info.targetId);
            if (i >= 0 && this.controlNow !== "human") this.pages.push(...this.pages.splice(i, 1));
            else if (i >= 0 && this.pages[i]![1] !== before) this.pages.unshift(...this.pages.splice(i, 1));
          }
          const now = this.page();
          if (before !== now?.[1]) await this.follow(before);
          else if (now?.[0] === info.targetId && !wasBrowser && browserPage(info.url)) {
            // The only page became browser UI. Confirm to the bridge that it is still the fallback.
            this.onPage?.(info.url, now[0], now[1]);
          }
        }
        return;
      }
      case "Target.targetCreated": {
        const info = e.params.targetInfo as { targetId: string; type: string; url?: string; openerId?: string };
        if (info.type !== "page") return;
        const opener = info.openerId === this.gestureOpener || info.openerId === this.loadingPage ? info.openerId : undefined;
        this.gestureOpener = undefined;
        this.urls.set(info.targetId, info.url ?? "");
        await this.attachPage(info.targetId, true, opener);
        return;
      }
      case "Target.targetDestroyed":
      case "Target.detachedFromTarget": {
        // A page closed, or the broker's own session to it ended; the driver detaching changes nothing.
        const target = e.method === "Target.targetDestroyed" ? String(e.params.targetId ?? "") : "";
        const gone = e.method === "Target.detachedFromTarget" ? String(e.params.sessionId ?? "") : "";
        if (target) this.frameSessions.delete(target);
        if (gone) for (const [frame, via] of this.frameSessions) if (via === gone) this.frameSessions.delete(frame);
        const current = this.page();
        this.urls.delete(target);
        if (target) this.targetMoved(target, undefined);
        const left = this.pages.filter(([t, s]) => t !== target && s !== gone);
        this.pages.splice(0, this.pages.length, ...left);
        if (current && (current[0] === target || current[1] === gone)) await this.follow();
        return;
      }
    }
  }

  async keepMask(page: string, source: string): Promise<void> {
    this.fieldMasks.add(source);
    await this.cdp.call(page, "Page.addScriptToEvaluateOnNewDocument", { source, worldName: "fleetd input", runImmediately: true });
  }

  /** Switch the screencast to the same page that receives a person's input. */
  private async follow(before?: string): Promise<void> {
    const page = this.page();
    if (!page) return;
    const [target, now] = page;
    // A watcher arriving before the first new frame must not see the previous tab under the new URL.
    this.last = undefined;
    this.fitting = undefined;
    // Chrome stops painting hidden tabs, including when a blank popup turns into browser UI.
    this.cdp.post(now, "Page.bringToFront");
    this.onPage?.(this.urls.get(target) ?? "", target, now);
    if (before && before !== now) await this.cdp.call(before, "Page.stopScreencast").catch(() => {});
    await this.cdp.call(now, "Page.enable").catch(() => {});
    try {
      for (const mask of this.fieldMasks) await this.keepMask(now, mask);
    } catch {
      return;
    }
    // A page swapping renderers has none to screencast for a moment, and Chrome refuses: start again once it has one.
    const deadline = performance.now() + SCREENCAST_START;
    while (this.page()?.[1] === now) {
      try {
        await this.cdp.call(now, "Page.startScreencast", { format: "jpeg", quality: 70, maxWidth: WIDTH, maxHeight: HEIGHT });
        return;
      } catch (e) {
        if (!(e as Error).message.includes(NO_ACTIVE_PAGE) || performance.now() >= deadline) {
          console.warn(`browser ${this.id}: screencast not started: ${(e as Error).message}`);
          return;
        }
        await Bun.sleep(20);
      }
    }
  }

  /** A person's input, on the followed page, while they have control. Coordinates come in the last frame's pixels. */
  async input(input: BrowserInput): Promise<void> {
    if (this.controlNow !== "human") throw new Error("the agent has control");
    this.touched = Date.now();
    const page = this.page()?.[1];
    if (!page) throw new Error("no page");
    const [scaleX, scaleY] = this.last ? [this.pageSize[0] / this.last.width, this.pageSize[1] / this.last.height] : [1, 1];
    const i = input as BrowserInput & Record<string, unknown>;
    switch (i.kind) {
      case "navigate":
        await this.cdp.call(page, "Page.navigate", { url: navigable(String(i.url)) });
        return;
      case "reload":
        await this.cdp.call(page, "Page.reload");
        return;
      case "back":
      case "forward": {
        const history = await this.cdp.call(page, "Page.getNavigationHistory");
        const entry = historyEntry(history, i.kind === "back" ? -1 : 1);
        if (entry !== undefined) await this.cdp.call(page, "Page.navigateToHistoryEntry", { entryId: entry });
        return;
      }
    }
    const command = cdpInput(input, scaleX, scaleY);
    if (!command) return;
    // Stream pointer moves and wheel events without waiting for a CDP round-trip reply; Chrome executes pipe messages in order.
    if (i.kind === "mouse" && (i.action === "moved" || i.action === "wheel")) {
      this.cdp.post(page, command[0], command[1]);
      return;
    }
    await this.cdp.call(page, command[0], command[1]);
  }

  end(): void {
    perf.forget(this.id);
    this.stopEvents?.();
    this.ua?.stop();
    this.ua = undefined;
    clearTimeout(this.flushTimer);
    clearInterval(this.ticker);
    clearTimeout(this.sharpenTimer);
    this.watcher = undefined;
    const drop = this.dropDriver;
    this.dropDriver = undefined;
    drop?.();
  }
}

/** Where a person's address bar may take the page: an http or https URL, as the URL parser writes it. */
export function navigable(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch (e) {
    throw new Error(`not a URL: ${(e as Error).message}`);
  }
  if ((parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname) return parsed.href;
  throw new Error(`a person's browser goes only to http and https pages, not ${parsed.protocol}`);
}

/** The id of the history entry `step` from the current one; undefined at either end. */
export function historyEntry(history: Record<string, unknown>, step: number): number | undefined {
  const at = (history.currentIndex as number | undefined) ?? Number.NaN;
  const entry = (history.entries as { id: number }[] | undefined)?.[at + step];
  return entry?.id;
}

const KEY_CODES: Record<string, number> = {
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  Escape: 27,
  " ": 32,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Delete: 46,
};

/** The Windows virtual key code of a key the browser names, for the keys whose default action needs one. */
function keyCode(key: string): number | undefined {
  if (key in KEY_CODES) return KEY_CODES[key];
  if ([...key].length !== 1) return undefined;
  const c = key.toUpperCase();
  return /^[A-Z0-9]$/.test(c) ? c.charCodeAt(0) : undefined;
}

const MOUSE: Record<string, string> = { pressed: "mousePressed", released: "mouseReleased", moved: "mouseMoved", wheel: "mouseWheel" };

/** The CDP command for a person's pointer or key input, its coordinates scaled from frame to page pixels. */
export function cdpInput(input: BrowserInput, scaleX: number, scaleY: number): [string, Record<string, unknown>] | undefined {
  const i = input as BrowserInput & Record<string, unknown>;
  switch (i.kind) {
    case "mouse":
      return [
        "Input.dispatchMouseEvent",
        {
          type: MOUSE[String(i.action)] ?? "mouseMoved",
          x: Number(i.x) * scaleX,
          y: Number(i.y) * scaleY,
          button: (i.button as string | undefined) ?? "none",
          clickCount: (i.clickCount as number | undefined) ?? 0,
          deltaX: (i.deltaX as number | undefined) ?? 0,
          deltaY: (i.deltaY as number | undefined) ?? 0,
          modifiers: (i.modifiers as number | undefined) ?? 0,
        },
      ];
    case "key": {
      const key = String(i.key);
      const text = (i.text as string | undefined) ?? (key === "Enter" ? "\r" : undefined);
      const down = i.action === "down";
      const params: Record<string, unknown> = {
        type: down ? (text !== undefined ? "keyDown" : "rawKeyDown") : "keyUp",
        key,
        modifiers: (i.modifiers as number | undefined) ?? 0,
      };
      if (typeof i.code === "string") params.code = i.code;
      const vk = keyCode(key);
      if (vk !== undefined) {
        params.windowsVirtualKeyCode = vk;
        params.nativeVirtualKeyCode = vk;
      }
      if (text !== undefined && down) {
        params.text = text;
        params.unmodifiedText = text;
      }
      return ["Input.dispatchKeyEvent", params];
    }
    case "text":
      return ["Input.insertText", { text: String(i.text) }];
    default:
      return undefined;
  }
}

/** The ref an `agent-browser` command names an element by (`@e3`), if any. */
export function elementRef(command: string): string | undefined {
  return command.split(/[\s"']/).find((w) => /^@e\d+$/.test(w));
}
