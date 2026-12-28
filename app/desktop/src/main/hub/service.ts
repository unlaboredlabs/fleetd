import { createHash } from "node:crypto";
import type { WebContents } from "electron";
import { cloudDomain, inDomain } from "../../shared/accounts";
import { builtCloudConfig } from "../cloud/config";
import { IPC } from "../../shared/channels";
import type { BrowserInput } from "../../shared/contracts";
import type { CallOutcome, ConnectOutcome, HubFrame, HubState } from "../../shared/hub";
import type { HubId } from "../../shared/hubs";
import type { CallRequest, ChatScope, OrderFocus } from "../../shared/ipc";
import type { HubCacheFile } from "./cache";
import { HubClient } from "./client";
import { clearCredentials, saveCredentials, type CredentialEnv, type Loaded } from "./credentials";
import { FixtureSource, type FixtureFile } from "./fixture";
import type { PresenceFrame } from "../presence";
import { appUrl } from "./protocol";
import { systemCAs } from "../trust";
import type { HubSource } from "./source";
import type { Transport } from "./transport";

/** One hub of the app's (main/hub/hubs.ts loads its key). */
export type HubMode =
  | {
      readonly kind: "hub";
      readonly id: HubId;
      readonly credentials: CredentialEnv;
      /** Its key as the store gave it; `ephemeral` when it came from FLEETD_HUB_URL + FLEETD_AGENT_KEY. */
      readonly loaded: Loaded;
      readonly ephemeral: boolean;
      readonly transport: Transport;
      /** The renderer's offline cache (main/hub/cache.ts). */
      readonly cache: HubCacheFile;
    }
  | { readonly kind: "fixture"; readonly id: HubId; readonly fixture: FixtureFile };

/** At most this many events after the held snapshot are kept for a window still to subscribe; past it, it reads afresh. */
export const HELD_EVENTS_MAX = 200;

/** HubState's `key`, the same at each start. */
const keyIdOf = (key: string): string => createHash("sha256").update(key).digest("hex").slice(0, 16);

/**
 * One hub as main offers it to windows: one source (a connection or a fixture), fanned out to every subscriber, each
 * frame tagged with the hub's id.
 */
export class HubService {
  readonly id: HubId;
  readonly #mode: HubMode;
  readonly #subscribers = new Set<WebContents>();
  /** Windows that subscribed and haven't had their snapshot yet: events and live diffs would mean nothing to them. */
  readonly #awaitingSnapshot = new Set<WebContents>();
  #source: HubSource | null = null;
  /** Set from FLEETD_HUB_URL + FLEETD_AGENT_KEY: used for this run, never stored. */
  readonly #ephemeral: boolean;
  #unpaired: HubState = { phase: "unpaired" };
  /** The chat on screen, kept here so a client made later (a first pairing, a re-pair) starts with it. */
  #chat: ChatScope | null = null;
  #focus: OrderFocus | null = null;
  /** Whether any window shows, kept here like the chat for a client made later. */
  #shown = true;
  /** Each window's watched browser session: the hub watches the one asked for last (a pop-out over its main window). */
  readonly #watches = new Map<WebContents, string>();
  #watching: string | null = null;
  /** The windows showing the Screens page: the hub sends its pictures while one does. */
  readonly #thumbs = new Set<WebContents>();
  /** Dialling is held until `start`: main calls it as it creates the first window. */
  #started = false;
  /**
   * The connection's newest snapshot and the events since, while it is live: a window that subscribes after them (the
   * first one, still loading as the hub answers; a reload) starts from these at once, not a round trip later. Null
   * when there is none to give, or too many events came since (HELD_EVENTS_MAX): that window asks for a snapshot.
   */
  #held: HubFrame[] | null = null;
  /** stop() was called: a dial still waiting on the CAs stays undone. */
  #stopped = false;
  /** The address and key the connection uses, for a call outside /app (a cloud team's invites by email). */
  #paired: { readonly url: string; readonly key: string } | null = null;
  /** Called each time the link becomes live (a first link, a reconnect, a re-pair). */
  readonly #onLive = new Set<() => void>();
  #live = false;

  constructor(mode: HubMode) {
    this.id = mode.id;
    this.#mode = mode;
    if (mode.kind === "fixture") {
      this.#ephemeral = true;
      this.#source = new FixtureSource(mode.fixture, (frame) => this.#broadcast(frame));
      return;
    }
    this.#ephemeral = mode.ephemeral;
    const { loaded } = mode;
    if (loaded.note !== undefined) this.#unpaired = { phase: "unpaired", note: loaded.note };
    if (loaded.saved !== null) this.#use(loaded.saved.url, loaded.saved.key);
  }

  /**
   * Dials the hub, and from now on any it pairs with. A wss:// hub's first dial waits for the OS's CAs, read off the
   * main thread (trust.ts): read on it, they held the window's first paint back ~70 ms.
   */
  start(): void {
    if (this.#started) return;
    this.#started = true;
    const source = this.#source;
    const url = this.url();
    const dialled = url === null ? null : appUrl(url);
    if (this.#mode.kind !== "hub" || source === null || dialled?.ok !== true || !dialled.url.startsWith("wss:")) {
      source?.start();
      return;
    }
    void systemCAs().then(() => {
      // Not if it was stopped meanwhile (the app quit) or another pairing replaced it, which dials itself.
      if (!this.#stopped && this.#source === source) source.start();
    });
  }

  /** The address it is paired with, or null. */
  url(): string | null {
    const state = this.state();
    return state.phase === "unpaired" ? null : state.hub;
  }

  state(): HubState {
    return this.#source?.state ?? this.#unpaired;
  }

  /** The address and key it is paired with, for main's own HTTP calls to it; null in a fixture or unpaired. */
  keyed(): { readonly url: string; readonly key: string } | null {
    return this.#paired;
  }

  /**
   * Each subscribe starts the window from the current state, then (when connected) a fresh snapshot and live frame.
   * A window that loads a new page (a reload) is no subscriber until that page subscribes itself: frames meant for the
   * page before (a fixture's replay still running) would reach the new one ahead of its own reads, the cache's too.
   */
  subscribe(contents: WebContents): void {
    if (!this.#subscribers.has(contents)) {
      this.#subscribers.add(contents);
      const gone = () => {
        contents.off("destroyed", gone);
        contents.off("did-navigate", gone);
        this.unsubscribe(contents);
      };
      contents.once("destroyed", gone);
      contents.once("did-navigate", gone);
    }
    this.#send(contents, { t: "state", state: this.state() });
    const held = this.#held;
    if (held !== null && this.state().phase === "live") {
      // What a window subscribed all along has had: the snapshot, then the events after it, in order.
      this.#awaitingSnapshot.delete(contents);
      for (const frame of held) this.#send(contents, frame);
    } else {
      this.#awaitingSnapshot.add(contents);
      this.#source?.resync();
    }
    this.#source?.refreshLive();
  }

  unsubscribe(contents: WebContents): void {
    this.#subscribers.delete(contents);
    this.#awaitingSnapshot.delete(contents);
    if (this.#watches.delete(contents)) this.#rewatch();
    if (this.#thumbs.delete(contents)) this.#source?.thumbs(this.#thumbs.size > 0);
  }

  /** The browser session `contents` shows live, or null when it shows none. `video` false: its decoder failed, so
   * H.264 is asked no more on this hub (every window gets JPEG). */
  watch(contents: WebContents, session: string | null, video?: boolean): void {
    if (video === false) this.#source?.setVideo?.(false);
    // Asked again, it is the newest ask.
    this.#watches.delete(contents);
    if (session !== null) this.#watches.set(contents, session);
    this.#rewatch();
  }

  #rewatch(): void {
    const last = [...this.#watches.values()].at(-1) ?? null;
    if (last === this.#watching) return;
    this.#watching = last;
    this.#source?.watch(last);
  }

  /** Whether `contents` shows the Screens page. */
  thumbs(contents: WebContents, on: boolean): void {
    const before = this.#thumbs.size > 0;
    if (on) this.#thumbs.add(contents);
    else this.#thumbs.delete(contents);
    if (before !== this.#thumbs.size > 0) this.#source?.thumbs(!before);
  }

  input(session: string, input: BrowserInput): void {
    this.#source?.input(session, input);
  }

  /** A window's screen peer: its offer, or null to close it. A source with none says so at once. */
  rtc(session: string, peer: string, offer: string | null): void {
    if (this.#source?.rtc) this.#source.rtc(session, peer, offer);
    else if (offer !== null) this.#broadcast({ t: "browser_rtc", session, peer, error: "This workspace can't pass live screens on to this app. Update fleetd on the workspace." });
  }

  rtcWatch(session: string, peer: string | null): void {
    this.#source?.rtcWatch?.(session, peer);
  }

  call(request: CallRequest): Promise<CallOutcome> {
    return this.#source?.call(request) ?? Promise.resolve({ ok: false, error: { code: "offline", message: "Not paired with a workspace." } });
  }

  chat(project: ChatScope | null): void {
    this.#chat = project;
    this.#source?.chat(project);
  }

  focus(workstreamId: OrderFocus | null): void {
    this.#focus = workstreamId;
    this.#source?.focus(workstreamId);
  }

  resync(): void {
    this.#source?.resync();
  }

  /** The project whose chat is on screen, which is the project the app shows. */
  onScreen(): ChatScope | null {
    return this.#chat;
  }

  presence(frame: PresenceFrame): void {
    this.#source?.presence(frame);
  }

  /** The offline banner's Retry now: dial at once rather than at the next retry. */
  retryNow(): void {
    this.#source?.reconnectNow();
  }

  /** The disk cache for the hub this app is paired with; a fixture's own, which it never overwrites. */
  cacheRead(): string | null {
    if (this.#mode.kind === "fixture") return this.#mode.fixture.cache === undefined ? null : JSON.stringify(this.#mode.fixture.cache);
    const hub = this.url();
    return hub === null ? null : this.#mode.cache.read(hub);
  }

  cacheReadAsync(): Promise<string | null> {
    if (this.#mode.kind === "fixture") return Promise.resolve(this.#mode.fixture.cache === undefined ? null : JSON.stringify(this.#mode.fixture.cache));
    const hub = this.url();
    return hub === null ? Promise.resolve(null) : this.#mode.cache.readAsync(hub);
  }

  cacheWrite(text: string): void {
    if (this.#mode.kind !== "hub") return;
    const hub = this.url();
    if (hub !== null) this.#mode.cache.write(text, hub);
  }

  cacheWriteAsync(text: string): Promise<void> {
    if (this.#mode.kind !== "hub") return Promise.resolve();
    const hub = this.url();
    return hub === null ? Promise.resolve() : this.#mode.cache.writeAsync(text, hub);
  }


  windowFocused(): void {
    this.#source?.refreshLive();
    this.#source?.check();
  }

  windowsShown(on: boolean): void {
    this.#shown = on;
    this.#source?.shown(on);
  }

  systemResumed(): void {
    this.#source?.woke();
  }

  linkInDoubt(): void {
    this.#source?.probe();
  }

  connect(request: { readonly url: string; readonly key: string }): ConnectOutcome {
    if (this.#source instanceof FixtureSource) return this.#source.connectAnswer;
    if (this.#mode.kind !== "hub") return { ok: false, message: "Not available." };
    const url = appUrl(request.url);
    if (!url.ok) return { ok: false, message: url.message };
    if (!this.#ephemeral) {
      try {
        saveCredentials(this.#mode.credentials, { url: request.url, key: request.key }, this.id);
      } catch (error) {
        return { ok: false, message: `Couldn't save the key: ${String(error)}` };
      }
    }
    this.#use(request.url, request.key);
    return { ok: true };
  }

  /**
   * Forgets the key and cache on this computer, and tells the windows it shows in that it's gone, but keeps the link
   * open: a sign-out's last calls go on it (Hubs.detach). forget() and stop() end it.
   */
  leave(): void {
    if (this.#mode.kind !== "hub") return;
    if (!this.#ephemeral) clearCredentials(this.#mode.credentials, this.id);
    this.#mode.cache.clear();
    this.#broadcast({ t: "state", state: { phase: "unpaired" } });
    this.#subscribers.clear();
  }

  forget(): void {
    if (this.#mode.kind !== "hub") return;
    this.#source?.stop();
    this.#source = null;
    this.#paired = null;
    if (!this.#ephemeral) clearCredentials(this.#mode.credentials, this.id);
    this.#mode.cache.clear();
    this.#unpaired = { phase: "unpaired" };
    this.#broadcast({ t: "state", state: this.#unpaired });
  }

  stop(): void {
    this.#stopped = true;
    this.#source?.stop();
  }

  #use(hub: string, key: string): void {
    if (this.#mode.kind !== "hub") return;
    this.#source?.stop();
    this.#held = null;
    this.#paired = { url: hub, key };
    // The app's windows are Chromium's: WebCodecs decodes H.264 there.
    const config = builtCloudConfig();
    const cloud = config !== null && inDomain(hub, cloudDomain(config.accountsUrl));
    const client = new HubClient({ hub, key, keyId: keyIdOf(key), transport: this.#mode.transport, emit: (frame) => this.#broadcast(frame), video: true, cloud });
    this.#source = client;
    client.chat(this.#chat);
    client.focus(this.#focus);
    client.shown(this.#shown);
    client.watch(this.#watching);
    client.thumbs(this.#thumbs.size > 0);
    if (this.#started) client.start();
  }

  /** `listener` is called each time the link becomes live: a first link, a reconnect, a re-pair. */
  onLive(listener: () => void): void {
    this.#onLive.add(listener);
  }

  #broadcast(frame: HubFrame): void {
    this.#hold(frame);
    if (frame.t === "state") {
      const live = frame.state.phase === "live";
      if (live && !this.#live) for (const listener of this.#onLive) listener();
      this.#live = live;
    }
    for (const contents of this.#subscribers) {
      if (frame.t === "snapshot") this.#awaitingSnapshot.delete(contents);
      else if ((frame.t === "event" || frame.t === "live") && this.#awaitingSnapshot.has(contents)) continue;
      this.#send(contents, frame);
    }
  }

  #hold(frame: HubFrame): void {
    // A fixture plays its frames again for each window that subscribes (its resync), so it holds none.
    if (this.#mode.kind !== "hub") return;
    if (frame.t === "snapshot") this.#held = [frame];
    else if (frame.t === "state" && frame.state.phase !== "live") this.#held = null;
    else if (frame.t === "event" && this.#held !== null) {
      if (this.#held.length > HELD_EVENTS_MAX) this.#held = null;
      else this.#held.push(frame);
    }
  }

  #send(contents: WebContents, frame: HubFrame): void {
    if (!contents.isDestroyed()) contents.send(IPC.hubFrame, this.id, frame);
  }
}
