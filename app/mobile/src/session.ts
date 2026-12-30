// One paired hub at work: the client, the state the screens read, and the calls behind them. A snapshot (on every
// connection) reads the open requests again, reloads the open chat's latest page and sends again what the link cut
// off; events re-read what they changed (store.ts effectsOf). Screens subscribe and dispatch nothing themselves. The
// person's pinned chats, their sections and how far they read each chat sync with the hub on each snapshot (pins.ts,
// sections.ts, reads.ts). A project's or
// agent's live screen is watched one at a time: its frames go to the live view's listener alone (onFrame), never
// through the state, which would draw the whole app again with each.
import { ASK_AGAIN_MS, mineOf, uploadCut, botsOf, holdSends, isBehind, isPendingRequest, loadRun, serves, PREVIEW_SIDE, readFile, readPreview, resetFlow, toResend, withBotOrders, type ApprovalDecision, type AttachmentGetOutput, type AttachmentRef, type BrowserFrame, type BrowserInput, type Chat, type ChatHistoryOutput, type ChatMention, type ChatMentionInput, type ChatMessage, type ChatReplyTo, type ChatSend, type ScreenThumb, type FlowDeps, type HubError, type HubEvent, type HubState, type ProjectRef, type Read, type ToolInput, type ToolName, type TransferCall } from "./desktop";
import { screensOfAgents, type Navigation } from "./screen";
import { HubClient, type HubFrame, type Transport, type Typed } from "./hub/client";
import type { ChatChip } from "./desktop";
import { memoryPins, Pins, type PinStore } from "./pins";
import { memorySections, Sections, type Section, type SectionStore } from "./sections";
import { deviceZone } from "./zone";
import { memoryReads, readOwner, Reads, type ReadCall, type ReadStore } from "./reads";
import { registerDevice, signOut, type PushDeps } from "./push";
import { farPageFrom, shownWindow, unmarked } from "./chatView";
import { FIND_PINS } from "./messagePins";
import { FOUND_LIMIT } from "./found";
import { cachedOf, parseCached, waitingBy, withCached, type Cached, type OpenAt } from "./cache";
import { perfMark, perfOn } from "./openPerf";
import { PartReads } from "./partReads";
import { initial, keyOf, LATEST, reduce, refOf, effectsOf, type Action, type Key, type State } from "./store";
import { LOOK, sayable, WARM } from "./store";

const CHAT_PAGE = 50;
/** A chat's screens read at once: its live ones are among its newest. */
const SCREENS_PAGE = 20;
const OPEN_REQUESTS = { state: "open", limit: 100 } as const;
/** Chats whose newest messages are read at once after a snapshot. */
const LATEST_AT_ONCE = 4;
/** How many warm reads (Session.warm) go at once: two, leaving room for an opened chat's page. */
const WARM_AT_ONCE = 2;
/** How many chats' newest pages are read at once when search opens (Session.readCorpus). */
const CORPUS_AT_ONCE = 6;

export interface SessionOptions {
  readonly hub: string;
  readonly key: string;
  readonly transport: Transport;
  readonly now?: () => number;
  readonly newId?: () => string;
  /** Registers this phone for push on each session's first live link, and again with each new token. */
  readonly push?: PushDeps;
  /** An approval's answer was taken. */
  readonly onAnswered?: () => void;
  /** Where this phone keeps its copy of this hub's pinned chats (prefsStore.ts pinStoreFor); in memory without one. */
  readonly pins?: PinStore;
  /** Where this phone keeps its copy of the person's sections on this hub (prefsStore.ts sectionStoreFor); in memory without one. */
  readonly sections?: SectionStore;
  /** How far this phone read each chat (prefsStore.ts readStoreFor); in memory without one. */
  readonly reads?: ReadStore;
  /** Where the chats as last seen and the messages on their way are kept between launches (cacheStore.ts); none without one. */
  readonly cache?: CacheStore;
  /** Where the pictures' previews are kept between launches (cacheStore.ts); in memory without one. */
  readonly previews?: PreviewStore;
}

export interface PreviewRef {
  readonly attachmentId: string;
  readonly uri: string;
  readonly mime: string;
  readonly name: string;
  readonly preview?: boolean | undefined;
  readonly dataB64?: string | undefined;
}

export interface PreviewStore {
  load(hub: string, attachmentId: string): AttachmentGetOutput | null;
  save(hub: string, attachmentId: string, preview: AttachmentGetOutput): void;
  /** Optional binary file URI cache: lets Image decode natively from disk with zero base64 retained in JS heap. */
  loadUri?(hub: string, attachmentId: string): PreviewRef | null;
  saveUri?(hub: string, attachmentId: string, preview: AttachmentGetOutput): PreviewRef | null;
}

export interface CacheStore {
  /** What was kept, as read back: parseCached says whether it's this hub's. */
  load(): unknown;
  save(cached: Cached): void;
}

/** An open chat at its newest end. */
const NEWEST: OpenAt = { offset: 0, rows: 0, oldestSeq: undefined };

/** In-session reading place kept across bot switches: either a main-thread scroll offset or a shown FarWindow anchor. */
type SavedScroll =
  | {
      readonly kind: "thread";
      readonly offset: number;
      readonly rows: number;
      readonly oldestSeq?: number | undefined;
      readonly anchorId?: string | undefined;
      readonly edge?: number | undefined;
      readonly newestSeq?: number | undefined;
      readonly newestSig?: string | undefined;
    }
  | {
      readonly kind: "window";
      readonly anchorId: string;
      readonly edge?: number | undefined;
    };

export interface ScrollUpdate extends Partial<OpenAt> {
  readonly anchorId?: string | undefined;
  readonly edge?: number | undefined;
  readonly newestSeq?: number | undefined;
  readonly windowed?: boolean;
}

export type ScrollPlace =
  | { readonly at: { readonly offset: number; readonly rows: number } }
  | { readonly restoreId: string; readonly edge?: number | undefined; readonly fallbackOffset?: number | undefined };

const newestSigOf = (chat: Chat | undefined): string | undefined => {
  if (chat === undefined || chat.messages.length === 0) return undefined;
  const last = chat.messages[chat.messages.length - 1]!;
  let streamLen = 0;
  for (const s of Object.values(chat.streams)) streamLen += s.text.length;
  return `${String(last.seq)}:${last.state}:${String(last.text.length)}:${String(last.parts?.length ?? 0)}:${String(streamLen)}`;
};

/**
 * How long after a change what the cache keeps is written: a message on its way soon, as iOS may end the app at any
 * time; the rest (the chats as last seen, the approvals), which the next snapshot reads again, in one write a while
 * later, as a busy workspace changes it several times a second and each write is the whole cache. Going behind writes
 * at once.
 */
export const CACHE_SAVE_MS = 1000;
export const CACHE_LATER_MS = 30_000;
/**
 * How many files read whole, pictures' previews and avatars the session keeps while the app runs, the ones used last:
 * each is the file itself, so keeping every one opened or scrolled past grew the app for as long as it ran. One past
 * them is read again (a preview from the disk, cacheStore.ts), as the first time.
 */
export const FILES_KEPT = 8;
export const PREVIEWS_KEPT = 120;
export const PICTURES_KEPT = 120;

/** `map` with `key` as its newest, and its oldest gone past `most`. */
const keep = <K, V>(map: Map<K, V>, key: K, value: V, most: number): void => {
  map.delete(key);
  map.set(key, value);
  for (const oldest of map.keys()) {
    if (map.size <= most) break;
    map.delete(oldest);
  }
};

/** What `map` holds for `key`, made its newest. */
const used = <K, V>(map: Map<K, V>, key: K): V | undefined => {
  const value = map.get(key);
  if (value !== undefined) {
    map.delete(key);
    map.set(key, value);
  }
  return value;
};

/** How long a switch to another hub waits for this one to drop its push registration. */
const LEAVE_TIMEOUT_MS = 5_000;

/** A transfer's read as the call outcome the screens take: the file, or the hub's or the link's error. */
const typed = (r: Read): Typed<"attachment_get"> => (r.ok ? { ok: true, output: r.file } : { ok: false, error: { code: r.code, message: r.message } });
/** The most screens' pictures kept. */
const MAX_THUMBS = 40;
/** What goes with a new message's words. */
interface SendExtra {
  readonly attachments?: readonly AttachmentRef[];
  readonly replyTo?: ChatReplyTo | undefined;
  readonly mentions?: readonly ChatMentionInput[] | undefined;
  readonly optimisticMentions?: readonly ChatMention[] | undefined;
  readonly chips?: readonly ChatChip[];
}
const randomId = (): string => `m${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;

export class Session {
  #state: State;
  readonly #client: HubClient;
  readonly #listeners = new Set<() => void>();
  /** Per-message live stream text listeners (`${key}\0${messageId}`), flushed at most once per animation frame. */
  readonly #streamListeners = new Map<string, Set<() => void>>();
  readonly #dirtyStreams = new Set<string>();
  #streamFlush: number | ReturnType<typeof setTimeout> | null = null;
  #streamFlushIsRaf = false;
  readonly #mentionsCache = new Map<Key, Promise<Typed<"chat_mentions">>>();
  /** Incremented on every snapshot so warm-chat skips re-fetch once after reconnect/resync. */
  #snapshotGen = 0;
  readonly #loadingLatest = new Map<Key, number>();
  readonly #loadedGen = new Map<Key, number>();
  readonly #pinsGen = new Map<Key, number>();
  readonly #pinsReq = new Map<Key, number>();
  readonly #screensGen = new Map<Key, number>();
  readonly #screensReq = new Map<Key, number>();
  readonly #readingMissing = new Set<Key>();
  #readingCorpus: Promise<void> | null = null;
  #cacheDirty = false;
  readonly #eventListeners = new Set<(event: HubEvent) => void>();
  readonly #frameListeners = new Set<(frame: BrowserFrame) => void>();
  readonly #inputErrorListeners = new Set<(error: HubError) => void>();
  /** Live screens' newest small pictures, by session: kept outside the state, as a frame is, for the sheet that shows them. */
  readonly #thumbs = new Map<string, ScreenThumb>();
  readonly #thumbListeners = new Set<() => void>();
  #thumbHolders = 0;
  readonly #liveListeners = new Set<() => void>();
  /** Chats read as far back as a row's line looks (store.ts LOOK) since this launch: not read again for that alone. */
  readonly #lookedBack = new Set<Key>();
  /** Chats read a screenful deep (store.ts WARM) since this launch: not read again for that alone. */
  readonly #warmed = new Set<Key>();
  /** Chats waiting for that read, the next first. */
  #warming: Key[] = [];
  #warmReads = 0;
  /** The snapshot's read of the list's chats, done: the warm reads wait on it, so the list's own come first. */
  #listed: Promise<void> | null = null;
  readonly #now: () => number;
  readonly #newId: () => string;
  /** The chat on screen, which gets streamed text and is reloaded on each connection. */
  #open: Key | null = null;
  /** Where the open chat is scrolled to, kept with it when the app goes behind (cache.ts OpenChat). */
  #openAt: OpenAt = NEWEST;
  /** Per-chat scroll places kept in memory across chat switches in this session so returning to a chat restores its place. */
  readonly #scrollPlaces = new Map<Key, SavedScroll>();
  /** The chat open when the app was last closed, until it opens again: where it was scrolled to. */
  #reopen: { readonly key: Key; readonly at: OpenAt } | undefined;
  #registered = false;
  readonly #key: string;
  readonly #push: PushDeps | undefined;
  readonly #onAnswered: (() => void) | undefined;
  #unsubscribeToken: (() => void) | undefined;
  readonly #pins: Pins;
  readonly #sections: Sections;
  readonly #reads: Reads;
  readonly #sectionsRefusedListeners = new Set<(words: string) => void>();
  readonly #hub: string;
  readonly #cache: CacheStore | undefined;
  readonly #previewStore: PreviewStore | undefined;
  #saveTimer: ReturnType<typeof setTimeout> | null = null;
  /** When the write on its way is due (epoch ms). */
  #saveAt = 0;
  /** Stopped: calls cut off by it still answer, and change nothing kept (the next hub's cache is its own). */
  #stopped = false;
  /** The open chat, when the link dropped with its latest page shown: a replay after the drop keeps it going. */
  #resumable: Key | null = null;
  readonly #board = new PartReads((bot) => this.#readBoard(bot));
  readonly #status = new PartReads(() => this.#readStatus());

  constructor(options: SessionOptions) {
    this.#now = options.now ?? Date.now;
    this.#newId = options.newId ?? randomId;
    this.#key = options.key;
    this.#push = options.push;
    this.#onAnswered = options.onAnswered;
    this.#hub = options.hub;
    this.#cache = options.cache;
    this.#previewStore = options.previews;
    const keyId = readOwner(options.hub, options.key);
    const empty = initial({ phase: "connecting", hub: options.hub, attempt: 0, key: keyId });
    const cached = options.cache === undefined ? null : parseCached(options.cache.load(), options.hub);
    this.#state = cached === null ? empty : withCached(empty, cached);
    const open = cached?.open;
    if (open !== undefined && this.#state.projects?.[open.key] !== undefined) this.#reopen = { key: open.key, at: { offset: open.offset, rows: open.rows, oldestSeq: open.oldestSeq } };
    this.#client = new HubClient({ hub: options.hub, key: options.key, keyId, transport: options.transport, emit: (f) => this.#onFrame(f) });
    this.#pins = new Pins((tool, input) => this.#client.call(tool, input), options.pins ?? memoryPins(), (key) => this.#state.projects?.[key] !== undefined);
    this.#sections = new Sections((tool, input) => this.#client.call(tool, input), options.sections ?? memorySections(), (words) => {
      for (const listener of this.#sectionsRefusedListeners) listener(words);
    });
    this.#reads = new Reads((tool, input) => this.#client.call(tool, input), options.reads ?? memoryReads(), () => Object.fromEntries(Object.entries(this.#state.chatStates).map(([key, c]) => [key, c.lastSeq])), () => (this.#state.hub.phase === "live" ? this.#state.hub.features : undefined));
  }

  get state(): State {
    return this.#state;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  getState = (): State => this.#state;

  /** Subscribe to live streaming text updates for one message (O(1), rAF-coalesced, bypasses full chat re-renders). */
  subscribeStream(key: Key, messageId: string, listener: () => void): () => void {
    const k = `${key}\0${messageId}`;
    let set = this.#streamListeners.get(k);
    if (set === undefined) {
      set = new Set();
      this.#streamListeners.set(k, set);
    }
    set.add(listener);
    return () => {
      const s = this.#streamListeners.get(k);
      if (s === undefined) return;
      s.delete(listener);
      if (s.size === 0) this.#streamListeners.delete(k);
    };
  }

  /** Latest streamed text for one message, or undefined once finalized. */
  streamText(key: Key, messageId: string): string | undefined {
    return this.#state.chats[key]?.streams[messageId]?.text;
  }

  #scheduleStreamNotify(streamKey: string): void {
    this.#dirtyStreams.add(streamKey);
    if (this.#streamFlush !== null) return;
    const flush = () => {
      this.#streamFlush = null;
      const dirty = [...this.#dirtyStreams];
      this.#dirtyStreams.clear();
      for (const k of dirty) {
        const set = this.#streamListeners.get(k);
        if (set === undefined) continue;
        for (const listener of set) listener();
      }
    };
    if (typeof requestAnimationFrame === "function") {
      this.#streamFlushIsRaf = true;
      this.#streamFlush = requestAnimationFrame(flush);
    } else {
      this.#streamFlushIsRaf = false;
      this.#streamFlush = setTimeout(flush, 16);
    }
  }

  start(): void {
    this.#client.start();
    this.#reads.start();
    this.#unsubscribeToken = this.#push?.onToken((token) => {
      if (this.#state.hub.phase === "live") void this.#register(token);
      else this.#registered = false;
    });
  }

  stop(): void {
    this.#stopped = true;
    this.#unsubscribeToken?.();
    this.#held.stop();
    this.#reads.stop();
    // Stopped for a Disconnect, or another hub: nothing more is kept (going behind kept what there was).
    if (this.#saveTimer !== null) clearTimeout(this.#saveTimer);
    this.#saveTimer = null;
    if (this.#streamFlush !== null) {
      if (this.#streamFlushIsRaf && typeof cancelAnimationFrame === "function") cancelAnimationFrame(this.#streamFlush as number);
      else clearTimeout(this.#streamFlush);
      this.#streamFlush = null;
    }
    this.#dirtyStreams.clear();
    this.#client.stop();
    // The update's run is this hub's: another paired after it starts from nothing.
    resetFlow();
  }

  /**
   * What the Update button's run (the desktop's flow.ts) does its calls with: the hub's, dialling again while it
   * restarts. The phone has no app update in it: it updates over the air.
   */
  readonly updates: FlowDeps = {
    call: (tool, input, options) => this.#client.call(tool, input, options?.timeoutMs),
    retry: () => this.wake(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    app: { state: () => null, check: () => undefined, install: () => undefined },
  };

  /** One hub call of a screen's own (a project's, screens/manage): answered, or the hub's or the link's error. */
  call<T extends ToolName>(tool: T, input: ToolInput<T>, timeoutMs?: number): Promise<Typed<T>> {
    return this.#client.call(tool, input, timeoutMs);
  }

  /** Each hub event as it arrives, for a screen that follows one through (a clone's progress). */
  onEvent(listener: (event: HubEvent) => void): () => void {
    this.#eventListeners.add(listener);
    return () => this.#eventListeners.delete(listener);
  }

  /**
   * Each time the link is live again after it was down (and the first time): a screen's own read that failed while
   * it was down reads again, rather than keep saying it couldn't (screens/manage/parts.tsx useRead).
   */
  onLive(listener: () => void): () => void {
    this.#liveListeners.add(listener);
    return () => this.#liveListeners.delete(listener);
  }

  /** Disconnect, on the hub: this phone's push registration removed and its key revoked. */
  signOut(): ReturnType<typeof signOut> {
    return signOut(this.#client, { loadDevice: this.#push?.loadDevice ?? (async () => null) }, this.#key);
  }

  /**
   * Leaving this hub to show another this phone keeps: its push registration goes, as the next hub gets a key pair of
   * its own (vault.ts pairWith) and this one would seal notifications nothing here opens. The key stays, to come back.
   */
  async leave(): Promise<void> {
    const deviceId = await (this.#push?.loadDevice() ?? Promise.resolve(null)).catch(() => null);
    if (deviceId !== null) await this.#client.call("push_device_remove", { deviceId }, LEAVE_TIMEOUT_MS);
  }

  /**
   * The app came back to the front from behind: its socket may have died while it slept, so it's asked for a sign of
   * life and dialled again only without one (client.ts wake). A live link keeps what the screens show.
   */
  wake(): void {
    this.#board.behind(false);
    this.#status.behind(false);
    if (this.#state.hub.phase === "refused") return;
    this.#client.wake();
    // The open chat's streamed text and turn line again (a delta past what's held reads its latest page).
    if (this.#open !== null) this.#client.chat(refOf(this.#open));
  }

  /**
   * The app went behind, where iOS may end it: what the cache keeps is written now, and the open chat's streamed text
   * and turn line stop, as nobody sees them; the link and its events stay, and what they change on the orders board and
   * in Status is read once it's back.
   */
  sleep(): void {
    this.#board.behind(true);
    this.#status.behind(true);
    this.#client.sleep();
    if (this.#open !== null) this.#client.chat(null);
    if (this.#open !== null || this.#cacheDirty || this.#saveTimer !== null) this.#saveNow();
  }

  /** The phone's network changed: the link is checked, or dialled now (client.ts networkChanged). */
  networkChanged(): void {
    if (this.#state.hub.phase === "refused") return;
    this.#client.networkChanged();
  }

  /** Pulled to refresh: a fresh snapshot (which reads the requests and the open chat again) while live, else a dial now. */
  refresh(): void {
    if (this.#state.hub.phase === "live") this.#client.resync();
    else this.wake();
  }

  /** The chats read here since the last send, to the hub now (reads.ts): as the app goes behind, over `call`. */
  sendReads(call: ReadCall): Promise<void> {
    return this.#reads.send(call);
  }

  /** A chat pinned, unpinned or moved here (`how`: the pins, changed): this phone's copy at once, then the hub, on its own list (pins.ts). */
  changePins(how: (keys: readonly Key[]) => readonly Key[]): Promise<void> {
    return this.#pins.change(how);
  }

  /** A chat moved, a section named, moved or removed here (`how`: the sections, changed): this phone's copy at once, then the hub, on its own list (sections.ts). */
  changeSections(how: (sections: readonly Section[]) => readonly Section[]): Promise<void> {
    return this.#sections.change(how);
  }

  /** A change to the sections the hub refused was taken back: its words, for the list to say. */
  onSectionsRefused(listener: (words: string) => void): () => void {
    this.#sectionsRefusedListeners.add(listener);
    return () => this.#sectionsRefusedListeners.delete(listener);
  }

  openChat(key: Key | null): void {
    const changed = key !== this.#open;
    if (changed) {
      const saved = key !== null ? this.#scrollPlaces.get(key) : undefined;
      this.#openAt =
        key !== null && key === this.#reopen?.key
          ? this.#reopen.at
          : saved?.kind === "thread"
            ? { offset: saved.offset, rows: saved.rows, oldestSeq: saved.oldestSeq }
            : NEWEST;
      this.#cacheDirty = true;
    }
    this.#reopen = undefined;
    this.#open = key;
    this.#push?.onScreen?.(key);
    this.#client.chat(key === null ? null : refOf(key));
    if (key === null) return;
    const chat = this.#state.chats[key];
    const alreadyLoaded =
      chat?.loaded === true &&
      chat.cached !== true &&
      chat.gap !== true &&
      chat.error === undefined &&
      this.#loadedGen.get(key) === this.#snapshotGen;
    this.#dispatch({ t: "chat_open", key });
    // Avoid firing guaranteed-offline RPCs on cold start before the socket is live (snapshot loads it as soon as live).
    if (this.#state.hub.phase !== "live") return;
    // A chat already loaded on this snapshot generation is kept up to date by live events; still recover any background missing seqs or post-snapshot pins/screens.
    if (!alreadyLoaded) void this.#loadLatest(key);
    else if (chat.missing.length > 0) void this.#readMissing(key);
    if (this.#state.screens[key] === undefined || this.#screensGen.get(key) !== this.#snapshotGen) void this.readScreens(key);
    if (this.#state.messagePins[key] === undefined || this.#pinsGen.get(key) !== this.#snapshotGen) void this.readMessagePins(key);
  }

  /** The chat followed now: on screen, on top. */
  get openKey(): Key | null {
    return this.#open;
  }

  /** A chat's screen went: it's followed no more, unless another was opened over it since. */
  leaveChat(key: Key): void {
    if (this.#open === key) this.openChat(null);
  }

  /** The chat open when the app was last closed, and where: App.tsx opens it again over the list. */
  get reopen(): { readonly key: Key; readonly at: OpenAt } | undefined {
    return this.#reopen;
  }

  /** Where the open chat is scrolled to now (Chat.tsx), for the cache and in-session switching. */
  scrolledTo(key: Key, at: ScrollUpdate): void {
    if (key !== this.#open) return;
    const prevSaved = this.#scrollPlaces.get(key);
    if (at.windowed === true) {
      // FarWindow keeps its own anchor across switches; disk cache stays at offset 0.
      if (this.#openAt.offset !== 0) {
        this.#openAt = { ...this.#openAt, offset: 0 };
        this.#cacheDirty = true;
      }
      const w = this.#state.windows[key];
      const anchorId =
        at.anchorId ??
        (prevSaved?.kind === "window" ? prevSaved.anchorId : undefined) ??
        (shownWindow(w) !== undefined ? w!.at : undefined);
      const edge = at.edge ?? (prevSaved?.kind === "window" && (at.anchorId === undefined || at.anchorId === prevSaved.anchorId) ? prevSaved.edge : undefined);
      if (anchorId !== undefined && (prevSaved?.kind !== "window" || prevSaved.anchorId !== anchorId || prevSaved.edge !== edge)) {
        this.#scrollPlaces.set(key, { kind: "window", anchorId, edge });
      }
      return;
    }
    const prev = this.#openAt;
    const openChanged =
      (at.offset !== undefined && at.offset !== prev.offset) ||
      (at.rows !== undefined && at.rows !== prev.rows) ||
      (at.oldestSeq !== undefined && at.oldestSeq !== prev.oldestSeq);
    if (openChanged) {
      this.#openAt = {
        offset: at.offset ?? prev.offset,
        rows: at.rows ?? prev.rows,
        oldestSeq: at.oldestSeq !== undefined ? at.oldestSeq : prev.oldestSeq,
      };
      this.#cacheDirty = true;
    }
    // Don't let an update without a scroll offset wipe out a saved FarWindow restore anchor.
    if (prevSaved?.kind === "window" && at.offset === undefined) return;
    if (this.#openAt.offset <= 0) {
      if (at.offset !== undefined) this.#scrollPlaces.delete(key);
      return;
    }
    const chat = this.#state.chats[key];
    const msgs = chat?.messages;
    const prevThread = prevSaved?.kind === "thread" ? prevSaved : undefined;
    const oldestSeq = this.#openAt.oldestSeq;
    const anchorId =
      at.anchorId ??
      (at.oldestSeq !== undefined && at.oldestSeq !== prevThread?.oldestSeq
        ? msgs?.find((m) => m.seq === at.oldestSeq)?.messageId
        : prevThread?.anchorId ?? (oldestSeq !== undefined ? msgs?.find((m) => m.seq === oldestSeq)?.messageId : undefined));
    const edge =
      at.edge ??
      (anchorId !== undefined && anchorId === prevThread?.anchorId ? prevThread.edge : undefined);
    const newestSeq =
      at.newestSeq ??
      prevThread?.newestSeq ??
      (msgs !== undefined && msgs.length > 0 ? msgs[msgs.length - 1]!.seq : undefined);
    const newestSig = newestSigOf(chat) ?? prevThread?.newestSig;
    const nextSaved: SavedScroll = {
      kind: "thread",
      offset: this.#openAt.offset,
      rows: this.#openAt.rows,
      oldestSeq,
      anchorId,
      edge,
      newestSeq,
      newestSig,
    };
    if (
      prevThread === undefined ||
      openChanged ||
      nextSaved.anchorId !== prevThread.anchorId ||
      nextSaved.edge !== prevThread.edge ||
      nextSaved.newestSeq !== prevThread.newestSeq ||
      nextSaved.newestSig !== prevThread.newestSig
    ) {
      this.#scrollPlaces.set(key, nextSaved);
    }
  }

  /**
   * Where `key` was last scrolled to during this session: returns an instant `{ at }` when the newest end did not
   * shift or grow and the visible `oldestSeq` (when known) was not trimmed away; otherwise falls back to `{ restoreId }`
   * (with its top-edge `edge` and plain `fallbackOffset`) so trimmed, updated, or FarWindow chats reopen on the exact line.
   */
  scrollPlace(key: Key): ScrollPlace | undefined {
    const saved = this.#scrollPlaces.get(key);
    if (saved === undefined) return undefined;
    if (saved.kind === "window") {
      return { restoreId: saved.anchorId, ...(saved.edge === undefined ? {} : { edge: saved.edge }) };
    }
    const chat = this.#state.chats[key];
    const msgs = chat?.messages;
    const hasMsgs = msgs !== undefined && msgs.length > 0;
    const newestUnchanged =
      hasMsgs &&
      saved.newestSeq !== undefined &&
      msgs[msgs.length - 1]!.seq === saved.newestSeq &&
      (saved.newestSig === undefined || newestSigOf(chat) === saved.newestSig);
    const startIntact = hasMsgs && (saved.oldestSeq === undefined || msgs[0]!.seq <= saved.oldestSeq);
    if (newestUnchanged && startIntact) return { at: { offset: saved.offset, rows: saved.rows } };
    if (saved.anchorId !== undefined) {
      return {
        restoreId: saved.anchorId,
        ...(saved.edge === undefined ? {} : { edge: saved.edge }),
        ...(saved.offset > 0 ? { fallbackOffset: saved.offset } : {}),
      };
    }
    return saved.offset > 0 ? { at: { offset: saved.offset, rows: saved.rows } } : undefined;
  }

  async loadOlder(key: Key): Promise<void> {
    const chat = this.#state.chats[key];
    const oldest = chat?.messages[0];
    if (chat === undefined || oldest === undefined || !chat.hasOlder || chat.loadingOlder) return;
    this.#dispatch({ t: "loading_older", key });
    const r = await this.#client.call("chat_history", { projectRef: refOf(key), before: oldest.seq, limit: CHAT_PAGE });
    if (r.ok) this.#dispatch({ t: "history", key, page: r.output, direction: "older" });
    else this.#dispatch({ t: "history_failed", key, error: r.error, direction: "older" });
  }

  /**
   * The chat opened at a message it doesn't hold (a search hit, a pin far back): the hub's page around it, in a window
   * of its own (chatView.ts FarWindow), rather than every page down to it.
   */
  async openAround(key: Key, messageId: string): Promise<void> {
    this.#dispatch({ t: "window_open", key, anchor: messageId });
    const r = await this.#client.call("chat_history", { projectRef: refOf(key), around: messageId, limit: CHAT_PAGE });
    if (r.ok) {
      this.#dispatch({ t: "window_page", key, anchor: messageId, page: r.output, end: "around" });
      // Only replace the reader's saved place once the FarWindow actually opened on the active chat.
      const w = this.#state.windows[key];
      if (key === this.#open && w !== undefined && w.at === messageId && shownWindow(w) !== undefined) {
        this.#scrollPlaces.set(key, { kind: "window", anchorId: messageId });
        if (this.#openAt.offset !== 0) {
          this.#openAt = { ...this.#openAt, offset: 0 };
          this.#cacheDirty = true;
        }
      }
    } else {
      this.#dispatch({ t: "window_failed", key, anchor: messageId, end: "around", error: r.error });
    }
  }

  /** The open window's next page, older or newer: one at a time, none once its end says there's no more. */
  async pageWindow(key: Key, end: "older" | "newer"): Promise<void> {
    const w = this.#state.windows[key];
    const from = w === undefined ? undefined : farPageFrom(w, end);
    if (w === undefined || from === undefined) return;
    this.#dispatch({ t: "window_loading", key, end });
    const r = await this.#client.call("chat_history", { projectRef: refOf(key), ...(end === "older" ? { before: from } : { after: from }), limit: CHAT_PAGE });
    if (r.ok) this.#dispatch({ t: "window_page", key, anchor: w.at, page: r.output, end });
    else this.#dispatch({ t: "window_failed", key, anchor: w.at, end, error: r.error });
  }

  /** Back to the chat's newest: the window goes. */
  closeWindow(key: Key): void {
    // Only clear a saved FarWindow place when closing a shown window (or a failed restore of that same anchor) while
    // still on this chat; unmount cleanup after openChat(other)/leaveChat(key) and failed jumps to another message keep it.
    const w = this.#state.windows[key];
    const saved = this.#scrollPlaces.get(key);
    if (
      key === this.#open &&
      saved?.kind === "window" &&
      w !== undefined &&
      (shownWindow(w) !== undefined || (w.error !== undefined && w.at === saved.anchorId))
    ) {
      this.#scrollPlaces.delete(key);
    }
    this.#dispatch({ t: "window_close", key });
  }

  /** A chat's pinned messages, read again: as it opens, on each connection, and when someone pins or unpins one. */
  async readMessagePins(key: Key): Promise<void> {
    const hub = this.#state.hub;
    if (hub.phase !== "live" || hub.features?.includes(FIND_PINS) !== true) return;
    const gen = this.#snapshotGen;
    const req = (this.#pinsReq.get(key) ?? 0) + 1;
    this.#pinsReq.set(key, req);
    const r = await this.#client.call("chat_message_pins", { projectRef: refOf(key) });
    if (this.#stopped || this.#pinsReq.get(key) !== req) return;
    if (r.ok) {
      if (gen === this.#snapshotGen) this.#pinsGen.set(key, gen);
      this.#dispatch({ t: "message_pins", key, pins: r.output.pins });
    }
  }

  /** A message pinned or unpinned, for everyone in the chat: the hub's list after it, shown at once. */
  async pinMessage(key: Key, messageId: string, pinned: boolean): Promise<Typed<"chat_message_pin">> {
    const gen = this.#snapshotGen;
    const req = (this.#pinsReq.get(key) ?? 0) + 1;
    this.#pinsReq.set(key, req);
    const r = await this.#client.call("chat_message_pin", { projectRef: refOf(key), messageId, pinned });
    if (r.ok && !this.#stopped && this.#pinsReq.get(key) === req) {
      if (gen === this.#snapshotGen) this.#pinsGen.set(key, gen);
      this.#dispatch({ t: "message_pins", key, pins: r.output.pins });
    }
    return r;
  }

  /** What holds the words in every bot the person may read (workspace_find, found.ts). */
  findEverywhere(words: string): Promise<Typed<"workspace_find">> {
    return this.#client.call("workspace_find", { words, limit: FOUND_LIMIT });
  }

  /** One page of a chat's search (chat_find, chatFind.ts): its hits, newest first, older than `before`'s. */
  find(key: Key, query: Omit<ToolInput<"chat_find">, "projectRef" | "before" | "limit">, before: string | undefined, limit: number): Promise<Typed<"chat_find">> {
    return this.#client.call("chat_find", { ...query, projectRef: refOf(key), limit, ...(before === undefined ? {} : { before }) });
  }

  /** Structured `@` mentions on sends still in flight (kept across resends/reconnects), by clientRequestId. */
  readonly #sendMentions = new Map<string, readonly ChatMentionInput[]>();
  /** Optimistic `ChatMention[]` for bubbles still in flight, by clientRequestId. */
  readonly #optimisticMentions = new Map<string, readonly ChatMention[]>();

  /** Who can be `@mentioned` in `key`'s chat (bots in the workspace and teammates who can see this bot), cached per live session. */
  mentions(key: Key): Promise<Typed<"chat_mentions">> {
    const known = this.#mentionsCache.get(key);
    if (known !== undefined) return known;
    const call = this.#client.call("chat_mentions", { projectRef: refOf(key) });
    this.#mentionsCache.set(key, call);
    void call.then((r) => {
      if (!r.ok && this.#mentionsCache.get(key) === call) this.#mentionsCache.delete(key);
    });
    return call;
  }

  /** Optimistic mentions for an in-flight send, so its bubble draws mention chips before the hub echoes it back. */
  pendingMentions(clientRequestId: string): readonly ChatMention[] | undefined {
    return this.#optimisticMentions.get(clientRequestId);
  }

  /** A new message's row, sending from now; its mentions are kept for the call and for its bubble. */
  #newRow(key: Key, text: string, extra: SendExtra): ChatSend {
    const clientRequestId = this.#newId();
    if (extra.mentions !== undefined && extra.mentions.length > 0) this.#sendMentions.set(clientRequestId, extra.mentions);
    if (extra.optimisticMentions !== undefined && extra.optimisticMentions.length > 0) this.#optimisticMentions.set(clientRequestId, extra.optimisticMentions);
    perfMark("send", { key });
    const by = this.#state.me;
    return {
      clientRequestId,
      text,
      attachments: extra.attachments ?? [],
      at: new Date(this.#now()).toISOString(),
      state: { t: "sending" },
      ...(extra.replyTo === undefined ? {} : { replyTo: extra.replyTo }),
      ...(extra.chips?.length ? { chips: extra.chips } : {}),
      ...(by === undefined ? { unnamed: readOwner(this.#hub, this.#key) } : { by }),
    };
  }

  /**
   * A new message, with the files already uploaded (upload.ts), the bubble it replies to, and any structured `@`
   * mentions; queued under its own id while there is no link, and sent when it comes back.
   */
  send(key: Key, text: string, extra: SendExtra = {}): void {
    this.#sendInOrder(key, this.#newRow(key, text, extra));
  }

  /**
   * A new message sent while a file of it still uploads: shown at once as sending, with the files up so far, and sent
   * by `release` once the rest are (or taken back by `discard`). Its id.
   */
  hold(key: Key, text: string, extra: SendExtra = {}): string {
    const row: ChatSend = { ...this.#newRow(key, text, extra), uploading: true };
    this.#dispatch({ t: "send", key, row });
    return row.clientRequestId;
  }

  /** A held message's files are all up: it goes with them, in its place; nothing when it was taken back meanwhile. */
  release(key: Key, clientRequestId: string, attachments: readonly AttachmentRef[]): void {
    const held = this.#state.sends[key]?.find((r) => r.clientRequestId === clientRequestId);
    if (held?.uploading !== true) return;
    const { uploading: _, ...row } = held;
    this.#sendInOrder(key, { ...row, attachments });
  }

  /** A held message whose writer's sign-in ended while its files uploaded: kept for them, as not sent. */
  cut(key: Key, clientRequestId: string): void {
    const held = this.#state.sends[key]?.find((r) => r.clientRequestId === clientRequestId);
    if (held?.uploading === true) this.#dispatch({ t: "send", key, row: uploadCut(held, "the sign-in ended") });
  }

  readonly #files = new Map<string, Promise<Typed<"attachment_get">>>();

  /** The hub's calls a file's transfer makes (desktop.ts readFile, readPreview). */
  readonly #transfer: TransferCall = (tool, input, ms) => this.#client.call(tool, input as never, ms);

  /**
   * A message's file, whole: read once, when it is opened or shared, in pieces that go on from where a drop stopped
   * them (readFile), and kept while the app runs; the hub's or the link's error when it can't be had, which isn't
   * kept: the next ask reads it again.
   */
  attachment(key: Key, attachmentId: string): Promise<Typed<"attachment_get">> {
    const known = used(this.#files, attachmentId);
    if (known !== undefined) return known;
    const read = readFile(this.#transfer, { projectRef: refOf(key), attachmentId }).then(typed);
    keep(this.#files, attachmentId, read, FILES_KEPT);
    void read.then((r) => {
      if (!r.ok) this.#files.delete(attachmentId);
    });
    return read;
  }

  readonly #previews = new Map<string, Promise<Typed<"attachment_get">>>();
  /** The previews read so far, for keptPreview (only when disk file-URI store isn't used). */
  readonly #previewsRead = new Map<string, AttachmentGetOutput>();
  /** Lightweight file:// preview references (zero base64 retained in JS heap). */
  readonly #previewUris = new Map<string, PreviewRef>();
  readonly #previewUriLoads = new Map<string, Promise<{ readonly ok: true; readonly output: PreviewRef } | { readonly ok: false; readonly error: HubError }>>();

  /**
   * A picture's preview as a file:// URI at once, when already cached on disk or in memory, retaining zero base64 in JS heap.
   */
  keptPreviewUri(attachmentId: string): PreviewRef | undefined {
    const known = used(this.#previewUris, attachmentId);
    if (known !== undefined) return known;
    const fromDisk = this.#previewStore?.loadUri?.(this.#hub, attachmentId) ?? null;
    if (fromDisk !== null) {
      keep(this.#previewUris, attachmentId, fromDisk, PREVIEWS_KEPT);
      return fromDisk;
    }
    const legacy = this.keptPreview(attachmentId);
    if (legacy === undefined) return undefined;
    const ref: PreviewRef = { attachmentId: legacy.attachmentId, uri: `data:${legacy.mime};base64,${legacy.dataB64}`, mime: legacy.mime, name: legacy.name, preview: legacy.preview, dataB64: legacy.dataB64 };
    keep(this.#previewUris, attachmentId, ref, PREVIEWS_KEPT);
    return ref;
  }

  /** Reads a picture preview and stores it as a binary file on disk so JS retains only a tiny file:// URI. */
  previewUri(key: Key, attachmentId: string): Promise<{ readonly ok: true; readonly output: PreviewRef } | { readonly ok: false; readonly error: HubError }> {
    const cached = this.keptPreviewUri(attachmentId);
    if (cached !== undefined) return Promise.resolve({ ok: true, output: cached });
    const inflight = used(this.#previewUriLoads, attachmentId);
    if (inflight !== undefined) return inflight;
    const load = readPreview(this.#transfer, { projectRef: refOf(key), attachmentId }, PREVIEW_SIDE.phone).then((r) => {
      if (!r.ok) return { ok: false as const, error: { code: r.code, message: r.message } };
      const file = r.file;
      if (file.preview !== true && !this.#files.has(attachmentId)) keep(this.#files, attachmentId, Promise.resolve({ ok: true, output: file }), FILES_KEPT);
      const saved = this.#previewStore?.saveUri?.(this.#hub, attachmentId, file) ?? null;
      if (saved !== null) {
        keep(this.#previewUris, attachmentId, saved, PREVIEWS_KEPT);
        return { ok: true as const, output: saved };
      }
      this.#previewStore?.save(this.#hub, attachmentId, file);
      const ref: PreviewRef = { attachmentId: file.attachmentId, uri: `data:${file.mime};base64,${file.dataB64}`, mime: file.mime, name: file.name, preview: file.preview, dataB64: file.dataB64 };
      keep(this.#previewUris, attachmentId, ref, PREVIEWS_KEPT);
      return { ok: true as const, output: ref };
    });
    keep(this.#previewUriLoads, attachmentId, load, PREVIEWS_KEPT);
    void load.finally(() => {
      if (this.#previewUriLoads.get(attachmentId) === load) this.#previewUriLoads.delete(attachmentId);
    });
    return load;
  }

  /**
   * A picture's preview at once, when it was read already or is on disk: a bubble draws it in its first frame rather
   * than as a stand-in that preview() replaces a frame later.
   */
  keptPreview(attachmentId: string): AttachmentGetOutput | undefined {
    const known = used(this.#previewsRead, attachmentId);
    if (known !== undefined) return known;
    const kept = this.#previewStore?.load(this.#hub, attachmentId) ?? null;
    if (kept === null) return undefined;
    keep(this.#previewsRead, attachmentId, kept, PREVIEWS_KEPT);
    return kept;
  }

  /**
   * A picture as its bubble shows it: its preview, at most PREVIEW_SIDE.phone pixels a side, read once and kept on
   * disk between launches; the error when it can't be had, which isn't kept. A hub that sent the picture itself (it
   * was small, or the hub reads no maxSide) gave the file too, which opening it then uses.
   */
  preview(key: Key, attachmentId: string): Promise<Typed<"attachment_get">> {
    const known = used(this.#previews, attachmentId);
    if (known !== undefined) return known;
    const kept = this.keptPreview(attachmentId) ?? null;
    const read: Promise<Typed<"attachment_get">> =
      kept !== null
        ? Promise.resolve({ ok: true, output: kept })
        : readPreview(this.#transfer, { projectRef: refOf(key), attachmentId }, PREVIEW_SIDE.phone).then((r) => {
            if (r.ok) this.#previewStore?.save(this.#hub, attachmentId, r.file);
            return typed(r);
          });
    keep(this.#previews, attachmentId, read, PREVIEWS_KEPT);
    void read.then((r) => {
      if (!r.ok) return void this.#previews.delete(attachmentId);
      keep(this.#previewsRead, attachmentId, r.output, PREVIEWS_KEPT);
      if (r.output.preview !== true && !this.#files.has(attachmentId)) keep(this.#files, attachmentId, Promise.resolve(r), FILES_KEPT);
    });
    return read;
  }

  readonly #pictures = new Map<string, Promise<string | null>>();

  /**
   * A project's or a person's picture by its id (its summary's or person's `avatar`), base64 JPEG, deduplicated while in
   * flight; Avatar.tsx persists it to disk and releases the base64 payload so JS heap holds only tiny file:// URIs.
   */
  picture(of: ProjectRef | { readonly personId: string }, avatar: string): Promise<string | null> {
    const known = used(this.#pictures, avatar);
    if (known !== undefined) return known;
    const call = "personId" in of ? this.#client.call("person_avatar_get", { personId: of.personId }) : this.#client.call("project_avatar_get", { machineId: of.machineId, projectId: of.projectId });
    const read = call.then((r) => (r.ok && r.output.avatar === avatar ? r.output.dataB64 : null));
    keep(this.#pictures, avatar, read, PICTURES_KEPT);
    void read.then((out) => {
      if (out === null) this.#pictures.delete(avatar);
    });
    return read;
  }

  /** Releases a cached base64 avatar promise once persisted to disk by Avatar.tsx. */
  dropPicture(avatar: string): void {
    this.#pictures.delete(avatar);
  }

  /** Search opened: each chat's newest page, read once per connection, for search to look through. */
  readCorpus(): Promise<void> {
    if (this.#readingCorpus !== null) return this.#readingCorpus;
    const run = this.#readCorpusLoop().finally(() => {
      if (this.#readingCorpus === run) this.#readingCorpus = null;
    });
    this.#readingCorpus = run;
    return run;
  }

  async #readCorpusLoop(): Promise<void> {
    while (!this.#stopped) {
      const gen = this.#snapshotGen;
      const missing: Key[] = [];
      const entries: Record<Key, State["corpus"][Key]> = {};
      let hasEntries = false;
      for (const key of Object.keys(this.#state.projects ?? {})) {
        if (this.#state.corpus[key] !== undefined) continue;
        const chat = this.#state.chats[key];
        if (chat !== undefined && chat.loaded && !chat.cached && !chat.gap && chat.missing.length === 0 && (chat.messages.length >= CHAT_PAGE || !chat.hasOlder)) {
          entries[key] = chat.messages.slice(-CHAT_PAGE);
          hasEntries = true;
        } else {
          missing.push(key);
        }
      }
      if (missing.length === 0) {
        if (hasEntries && !this.#stopped && gen === this.#snapshotGen) this.#dispatch({ t: "corpus_batch", entries });
        return;
      }
      let next = 0;
      let failed = false;
      const worker = async (): Promise<void> => {
        while (!failed && !this.#stopped && gen === this.#snapshotGen) {
          const key = missing[next++];
          if (key === undefined) return;
          const r = await this.#client.call("chat_history", { projectRef: refOf(key), limit: CHAT_PAGE });
          if (!r.ok) {
            failed = true;
            return;
          }
          entries[key] = r.output.messages;
          hasEntries = true;
        }
      };
      const count = Math.min(CORPUS_AT_ONCE, missing.length);
      await Promise.all(Array.from({ length: count }, worker));
      if (this.#stopped) return;
      if (gen !== this.#snapshotGen) continue;
      if (hasEntries) this.#dispatch({ t: "corpus_batch", entries });
      return;
    }
  }

  /** A failed or unanswered row, again under its own id: the hub keeps one message per id. */
  resend(key: Key, clientRequestId: string): void {
    const row = this.#state.sends[key]?.find((r) => r.clientRequestId === clientRequestId);
    if (row !== undefined && row.state.t !== "sending") this.#sendInOrder(key, row);
  }

  /** A failed or unanswered row deleted: it never goes (one the hub had anyway comes back as its message). */
  discard(key: Key, clientRequestId: string): void {
    this.#sendMentions.delete(clientRequestId);
    this.#optimisticMentions.delete(clientRequestId);
    this.#dispatch({ t: "discard", key, clientRequestId });
    void this.#held.next(key);
  }

  /** A chat's screens, read again: as it opens, its live view opens, and one of them changes. */
  async readScreens(key: Key): Promise<void> {
    const gen = this.#snapshotGen;
    const req = (this.#screensReq.get(key) ?? 0) + 1;
    this.#screensReq.set(key, req);
    const r = await this.#client.call("browser_sessions", { projectRef: refOf(key), limit: SCREENS_PAGE });
    if (this.#stopped || this.#screensReq.get(key) !== req) return;
    if (r.ok) {
      if (gen === this.#snapshotGen) this.#screensGen.set(key, gen);
      this.#dispatch({ t: "screens", key, sessions: r.output.sessions });
    }
  }

  /** Watch one screen's frames (null stops), which go to each onFrame listener. */
  watch(sessionId: string | null): void {
    this.#client.watch(sessionId);
  }

  /**
   * Asks the hub for the live screens' small pictures until the returned release: the first holder starts them, the
   * last one's release stops them.
   */
  holdThumbs(): () => void {
    this.#thumbHolders += 1;
    if (this.#thumbHolders === 1) this.#client.thumbs(true);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.#thumbHolders -= 1;
      if (this.#thumbHolders === 0) this.#client.thumbs(false);
    };
  }

  /** A screen's newest small picture, once the hub sent one. */
  thumbOf(sessionId: string): ScreenThumb | undefined {
    return this.#thumbs.get(sessionId);
  }

  /** Called as each new picture comes. */
  onThumbs(listener: () => void): () => void {
    this.#thumbListeners.add(listener);
    return () => this.#thumbListeners.delete(listener);
  }

  /** The watched screen's frames as they come, for its live view alone. */
  onFrame(listener: (frame: BrowserFrame) => void): () => void {
    this.#frameListeners.add(listener);
    return () => this.#frameListeners.delete(listener);
  }

  /** The hub's refusal of a touch, typing or page move just sent, for the live view to say. */
  onInputError(listener: (error: HubError) => void): () => void {
    this.#inputErrorListeners.add(listener);
    return () => this.#inputErrorListeners.delete(listener);
  }

  /** A touch or typing on a screen this phone's person took over. */
  input(sessionId: string, input: BrowserInput | Navigation): void {
    this.#client.input(sessionId, input);
  }

  /**
   * Takes a screen over (`human`) or hands it back to its agent (`agent`), once its machine says it acted; the screen
   * as the hub then has it replaces the listed one.
   */
  async control(sessionId: string, to: "human" | "agent"): Promise<Typed<"browser_control">> {
    const r = await this.#client.call("browser_control", { sessionId, control: to });
    if (r.ok) this.#dispatch({ t: "screen", session: r.output.session });
    return r;
  }

  /**
   * Asks the agent of a screen that ended before the person took it over to open a new one and ask again; the screen as
   * the hub then has it replaces the listed one, so its card goes from the chat.
   */
  async askAgain(sessionId: string): Promise<Typed<"browser_ask_again">> {
    const r = await this.#client.call("browser_ask_again", { sessionId });
    if (r.ok) this.#dispatch({ t: "screen", session: r.output.session });
    return r;
  }

  /** Whether the hub took the answer: false when it refused, the link failed, or an answer is already on its way. */
  async answer(requestId: string, decision: ApprovalDecision, confirmationId?: string): Promise<boolean> {
    if (this.#state.answering[requestId] === true) return false;
    this.#dispatch({ t: "answer", requestId });
    const r = await this.#client.call("approval_answer", {
      requestId,
      decision,
      ...(decision === "approve" && confirmationId !== undefined ? { confirmationId } : {}),
    });
    if (r.ok) this.#onAnswered?.();
    this.#dispatch({ t: "answered", requestId, result: r.ok ? { ok: true, request: r.output.request } : { ok: false, error: r.error } });
    return r.ok;
  }

  /** Each chat's messages on their way, one at a time, in the order they were written (the desktop's data/chat.ts). */
  readonly #held = holdSends({
    rows: (key) => mineOf(this.#state.sends[key], this.#state.me),
    put: (key, row) => this.#dispatch({ t: "send", key, row }),
    send: (key, row) => this.#send(key, row),
    holds: (key, row) => this.#state.me === undefined && !this.#told && isBehind(this.#state.sends[key], row),
  });
  /** This link's workspace has answered who is signed in (#readInfo), if it can. */
  #told = false;

  /** The message goes now, or after those of its chat before it. */
  #sendInOrder(key: Key, row: ChatSend): void {
    void this.#held.send(key, row, this.#state.hub.phase === "live");
  }

  async #send(key: Key, row: ChatSend): Promise<void> {
    this.#dispatch({ t: "send", key, row });
    const mentions = this.#sendMentions.get(row.clientRequestId);
    const r = await this.#client.call("chat_send", {
      projectRef: refOf(key),
      text: row.text,
      clientRequestId: row.clientRequestId,
      ...(row.attachments.length === 0 ? {} : { attachments: row.attachments.map((a) => a.attachmentId) }),
      ...(row.reached === true ? { again: true } : {}),
      ...(row.replyTo === undefined ? {} : { replyTo: row.replyTo }),
      ...(row.chips?.length ? { chips: [...row.chips] } : {}),
      ...(row.by === undefined ? {} : { by: row.by }),
      ...(mentions === undefined || mentions.length === 0 ? {} : { mentions: [...mentions] }),
      ...deviceZone(),
    });
    if (r.ok) {
      this.#sendMentions.delete(row.clientRequestId);
      this.#optimisticMentions.delete(row.clientRequestId);
    }
    this.#dispatch(
      r.ok
        ? { t: "sent", key, clientRequestId: row.clientRequestId, result: { ok: true, message: r.output.message }, leadWaiting: r.output.leadWaiting }
        : { t: "sent", key, clientRequestId: row.clientRequestId, result: r },
    );
    if (r.ok) this.#status.owe();
  }

  /**
   * Which bots are blocked and why (a usage pause, a machine offline), as the desktop's chat reads Status: the bot in
   * the reply's place says so (wake.ts). Read with the snapshot, as a chat opens and you send, and again as a machine or
   * its usage changes.
   */
  async #readStatus(): Promise<boolean> {
    const r = await this.#client.call("status_get", {});
    if (r.ok) this.#dispatch({ t: "status", rows: r.output.rows ?? [] });
    return r.ok;
  }

  async #loadLatest(key: Key, deferStatus = false): Promise<void> {
    const gen = this.#snapshotGen;
    if (this.#loadingLatest.get(key) === gen) return;
    this.#loadingLatest.set(key, gen);
    try {
      const asked = perfOn ? Date.now() : 0;
      const kept = this.#state.latest[key];
      const call = this.#client.call("chat_history", { projectRef: refOf(key), limit: CHAT_PAGE });
      // Send chat_history before status_get on the wire; on cold snapshot, status_get runs after chat_history returns.
      if (!deferStatus) this.#status.owe();
      const r = await call;
      if (perfOn) perfMark("call", { key, ms: Date.now() - asked, ok: r.ok, bytes: r.ok ? JSON.stringify(r.output).length : 0, messages: r.ok ? r.output.messages.length : 0 });
      if (this.#stopped || gen !== this.#snapshotGen) return;
      if (r.ok) {
        this.#loadedGen.set(key, gen);
        this.#dropAnswered(key, kept, r.output);
        this.#dispatch({ t: "history", key, page: r.output, direction: "latest" });
        if ((this.#state.chats[key]?.missing.length ?? 0) > 0) void this.#readMissing(key);
      } else if (r.error.code !== "offline") {
        this.#dispatch({ t: "history_failed", key, error: r.error, direction: "latest" });
      }
    } finally {
      if (this.#loadingLatest.get(key) === gen) this.#loadingLatest.delete(key);
    }
  }

  /**
   * Each chat's newest messages, for the chats list, a few chats at a time: what spoke last first. The open chat's
   * latest page is read whole (loadLatest); a chat opened earlier is read too, as it's held and may have moved on.
   * Coalesces completions into `latest_batch` dispatches so 48-bot cold boot/resume doesn't trigger 48 full-list renders.
   * `only`: that chat alone, stale or not.
   */
  async #readLatest(only?: Key): Promise<void> {
    const keys = Object.entries(this.#state.projects ?? {})
      .filter(([key]) => key !== this.#open && (only === undefined ? this.#stale(key) : key === only))
      .sort(([, a], [, b]) => b.lastActivityAt.localeCompare(a.lastActivityAt))
      .map(([key]) => key);
    if (keys.length === 0) return;
    let failed = false;
    let pending: Record<Key, readonly ChatMessage[]> = {};
    let pendingCount = 0;
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => {
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (pendingCount === 0 || this.#stopped) {
        pending = {};
        pendingCount = 0;
        return;
      }
      const entries = pending;
      pending = {};
      pendingCount = 0;
      this.#dispatch({ t: "latest_batch", entries });
    };
    const next = async (): Promise<void> => {
      const key = keys.shift();
      if (key === undefined || failed || this.#stopped) return;
      const kept = this.#state.latest[key];
      // A warm chat is read as deep, so it stays a screenful (store.ts withLatest).
      let r = await this.#client.call("chat_history", { projectRef: refOf(key), limit: (this.#state.latest[key]?.length ?? 0) > LATEST ? WARM : LATEST });
      // None of them one to show (fleetd's own lines): a few more, so its row has a line (store.ts keptLatest).
      if (r.ok && r.output.messages.length >= LATEST && !r.output.messages.some(sayable)) r = await this.#client.call("chat_history", { projectRef: refOf(key), limit: LOOK });
      if (!r.ok) {
        failed = true;
        return;
      }
      this.#lookedBack.add(key);
      this.#dropAnswered(key, kept, r.output);
      pending[key] = r.output.messages;
      pendingCount += 1;
      if (pendingCount >= LATEST_AT_ONCE * 2) flush();
      else if (flushTimer === null) flushTimer = setTimeout(flush, 60);
      return next();
    };
    try {
      await Promise.all(Array.from({ length: Math.min(LATEST_AT_ONCE, keys.length) }, next));
    } finally {
      flush();
    }
  }

  /**
   * The chats the list shows, or the one a finger is on (`first`): each read a screenful deep (store.ts WARM) once a
   * launch, unless it's held or already that deep, so opening one draws a whole screen of it from its first frame
   * (store.ts openingChat), not its newest few with the rest coming in above them. A few at a time, after the list's own
   * reads.
   */
  warm(keys: readonly Key[], first = false): void {
    const wanted = keys.filter((k) => this.#wantsWarm(k));
    if (wanted.length === 0) return;
    const rest = this.#warming.filter((k) => !wanted.includes(k));
    this.#warming = first ? [...wanted, ...rest] : [...rest, ...wanted];
    if (this.#listed !== null) this.#warmOn();
  }

  #wantsWarm(key: Key): boolean {
    return key !== this.#open && this.#state.chats[key] === undefined && !this.#warmed.has(key) && (this.#state.latest[key]?.length ?? 0) < WARM;
  }

  #warmOn(): void {
    while (this.#warmReads < WARM_AT_ONCE && this.#warming.length > 0) void this.#warmNext();
  }

  async #warmNext(): Promise<void> {
    const key = this.#warming.shift();
    if (key === undefined) return;
    this.#warmReads += 1;
    try {
      await this.#listed;
      if (this.#stopped || !this.#wantsWarm(key)) return;
      // Its screens with it, so each card is in its place from the first frame too, rather than coming in among the
      // messages on screen.
      const gen = this.#snapshotGen;
      const wantScreens = this.#state.screens[key] === undefined;
      const req = wantScreens ? (this.#screensReq.get(key) ?? 0) + 1 : 0;
      if (wantScreens) this.#screensReq.set(key, req);
      const [r, screens] = await Promise.all([
        this.#client.call("chat_history", { projectRef: refOf(key), limit: WARM }),
        wantScreens ? this.#client.call("browser_sessions", { projectRef: refOf(key), limit: SCREENS_PAGE }) : undefined,
      ]);
      if (this.#stopped) return;
      if (screens?.ok === true && this.#screensReq.get(key) === req) {
        if (gen === this.#snapshotGen) this.#screensGen.set(key, gen);
        this.#dispatch({ t: "screens", key, sessions: screens.output.sessions });
      }
      // Not had (the link down): asked again as the list shows it again.
      if (!r.ok) return;
      this.#warmed.add(key);
      this.#dispatch({ t: "latest", key, messages: r.output.messages });
    } finally {
      this.#warmReads -= 1;
      this.#warmOn();
    }
  }

  /**
   * Requests among `kept` (a chat's newest as its page was asked for) that the page should hold and doesn't: the hub
   * leaves an answered one out of what it reads, so nothing else says it ended while this phone was away.
   */
  #dropAnswered(key: Key, kept: readonly ChatMessage[] | undefined, page: ChatHistoryOutput): void {
    const from = page.moreBefore ? (page.messages[0]?.seq ?? Infinity) : 0;
    const messageIds = (kept ?? []).filter((m) => isPendingRequest(m) && m.seq >= from && !page.messages.some((x) => x.messageId === m.messageId)).map((m) => m.messageId);
    if (messageIds.length > 0 && !this.#stopped) this.#dispatch({ t: "requests_gone", key, messageIds });
  }

  /**
   * A chat's newest few that the snapshot says moved on: none read yet, a newer seq than the newest kept, one still
   * streaming, or a request that had not ended (its answer keeps its seq). Events keep them
   * current while live, and the cache across launches.
   */
  #stale(key: Key): boolean {
    const latest = this.#state.latest[key];
    if (latest === undefined) return true;
    const lastSeq = this.#state.chatStates[key]?.lastSeq;
    if (lastSeq === undefined || lastSeq > (latest.at(-1)?.seq ?? 0) || latest.some((m) => m.state === "streaming" || isPendingRequest(m))) return true;
    // Kept from a build that looked no further than its newest few: only fleetd's own lines, with older ones before them.
    // Read once a launch: one with nothing to say as far as LOOK keeps the same few, and would be read at every snapshot.
    return !this.#lookedBack.has(key) && !latest.some(sayable) && (latest[0]?.seq ?? 0) > 1;
  }

  /** What waits for whoever is signed in goes, each chat's in order. */
  #resendAll(): void {
    for (const [key, rows] of Object.entries(this.#state.sends)) this.#held.resend(key, toResend(mineOf(rows, this.#state.me)));
  }

  /**
   * Who this phone's person is, and whether an admin, who sees Update; then, for one, the hub's update, where the hub
   * serves it (not fleetd cloud, which leaves its update and restart out).
   */
  async #readInfo(): Promise<void> {
    const r = await this.#client.call("hub_info", {});
    if (!r.ok) {
      // A failure says nothing about who it is, so what waits stays as it is. A link that went asks on the next one.
      const again = () => {
        if (!this.#stopped && !this.#told && this.#state.me === undefined && this.#state.hub.phase === "live") void this.#readInfo();
      };
      return void setTimeout(again, ASK_AGAIN_MS);
    }
    const first = !this.#told;
    this.#told = true;
    const me = r.output.me;
    const was = this.#state.me;
    this.#dispatch({ t: "admin", admin: r.output.admin === true, me: me?.personId, meName: me?.name, meAvatar: me?.avatar, meRole: me?.role, people: r.output.people, leftOut: r.output.leftOut });
    // An older workspace says who a key is only now, after its snapshot: what waited for them goes.
    if (first || me?.personId !== was) this.#resendAll();
    if (r.output.admin === true && serves(r.output, "hub_update_status")) void loadRun(this.updates);
  }

  /** The open orders, for who works where (store.ts running), or one bot's, put among the others'. */
  async #readBoard(bot?: Key): Promise<boolean> {
    const r = await this.#client.call("orders_board", bot === undefined ? {} : { projectRef: refOf(bot) });
    if (!r.ok) return false;
    this.#dispatch({ t: "board", orders: bot === undefined ? r.output.orders : withBotOrders(this.#state.orders, bot, r.output.orders) });
    // An agent that finished or was woken changes whether its open screens are live (screen.ts liveNow): its
    // chat's screens read again, where one of them is an agent's.
    for (const key of screensOfAgents(this.#state.screens)) if (bot === undefined || key === bot) void this.readScreens(key);
    return true;
  }

  async #readRequests(): Promise<void> {
    const r = await this.#client.call("requests_list", OPEN_REQUESTS);
    if (r.ok) this.#dispatch({ t: "requests", requests: r.output.requests });
  }

  /** Messages an event named but didn't carry, read one by one. */
  async #readMissing(key: Key): Promise<void> {
    if (this.#readingMissing.has(key)) return;
    this.#readingMissing.add(key);
    try {
      while (!this.#stopped) {
        const seqs = this.#state.chats[key]?.missing ?? [];
        if (seqs.length === 0) return;
        let fetched = false;
        for (const seq of seqs) {
          const r = await this.#client.call("chat_history", { projectRef: refOf(key), after: seq - 1, limit: 1 });
          if (this.#stopped || !r.ok) return;
          if (r.output.messages.some((m) => m.seq === seq)) fetched = true;
          for (const message of r.output.messages) this.#dispatch({ t: "missing_read", key, message });
        }
        if (!fetched) return;
      }
    } finally {
      this.#readingMissing.delete(key);
    }
  }

  #onFrame(frame: HubFrame): void {
    if (frame.t === "browser_frame") {
      for (const listener of this.#frameListeners) listener(frame.frame);
      return;
    }
    if (frame.t === "screen_thumb") {
      this.#thumbs.delete(frame.thumb.sessionId);
      this.#thumbs.set(frame.thumb.sessionId, frame.thumb);
      // The oldest pictures go past a few dozen: those screens ended long ago.
      for (const old of this.#thumbs.keys()) {
        if (this.#thumbs.size <= MAX_THUMBS) break;
        this.#thumbs.delete(old);
      }
      for (const listener of this.#thumbListeners) listener();
      return;
    }
    if (frame.t === "browser_error") {
      for (const listener of this.#inputErrorListeners) listener(frame.error);
      return;
    }
    if (frame.t === "chat_delta") {
      const key = keyOf(frame.delta.projectRef);
      const id = frame.delta.messageId;
      const streamKey = `${key}\0${id}`;
      const prevChat = this.#state.chats[key];
      const prevStream = prevChat?.streams[id];
      const continuation =
        prevChat !== undefined &&
        prevChat.gap !== true &&
        prevStream !== undefined &&
        unmarked(prevStream.text).trim() !== "";
      const was = this.#state;
      const next = reduce(was, { t: "frame", frame, nowMs: this.#now() });
      if (next === was) return;
      this.#state = next;
      const open = next.chats[key];
      if (open !== undefined && open.gap === true && prevChat?.gap !== true) {
        this.#notify();
        void this.#loadLatest(key);
        return;
      }
      if (continuation && (this.#streamListeners.get(streamKey)?.size ?? 0) > 0) {
        // O(1) streaming path: notify only the active streaming bubble on the next animation frame.
        this.#scheduleStreamNotify(streamKey);
        return;
      }
      this.#notify();
      return;
    }
    const before = this.#state.chats[this.#open ?? ""];
    if (frame.t === "state" && frame.state.phase !== "live" && this.#state.hub.phase === "live") {
      this.#resumable = before?.loaded === true && before.gap !== true && before.missing.length === 0 ? this.#open : null;
    }
    const wasLive = this.#state.hub.phase === "live";
    this.#dispatch({ t: "frame", frame, nowMs: this.#now() });
    if (frame.t === "state") this.#onState(frame.state, wasLive);
    if (perfOn && frame.t === "state" && frame.state.phase === "live" && !wasLive) perfMark("live");
    if (frame.t === "snapshot") {
      this.#mentionsCache.clear();
      this.#snapshotGen += 1;
      // Prioritize the open (or about-to-reopen) chat's latest page first so cold-start-with-chat-open isn't queued behind 30-bot background reads.
      const active = this.#open ?? this.#reopen?.key ?? null;
      let openPage: Promise<void> | undefined;
      if (active !== null && frame.replay === true && this.#resumable === active) {
        this.#dispatch({ t: "resume", key: active });
        this.#loadedGen.set(active, this.#snapshotGen);
      } else if (active !== null) openPage = this.#loadLatest(active, true);
      this.#resumable = null;
      // Open requests are small and needed for inline approval cards; send right after chat_history goes on the wire.
      void this.#readRequests();
      // Background metadata reads run after the open chat's page finishes (or immediately on the Chats list).
      const background = () => {
        if (this.#stopped) return;
        if (active !== null) void this.readMessagePins(active);
        this.#board.owe();
        this.#status.owe();
        // After the snapshot: an older build's pins go up only for this hub's own chats.
        void this.#pins.read();
        void this.#sections.read();
        void this.#reads.read();
        this.#listed = this.#readLatest().then(() => this.#warmOn());
        // An admin's: the build the hub has ready, and a run going on, followed.
        if (this.#state.admin === true && serves(this.#state, "hub_update_status")) void loadRun(this.updates);
        // The screens of the chats looked at may have changed while the link was down; the open chat's too, which a
        // cold start opens before the link is up, when its read can't go.
        const looked = Object.keys(this.#state.screens);
        if (active !== null && !looked.includes(active)) looked.push(active);
        for (const key of looked) {
          if (this.#screensGen.get(key) !== this.#snapshotGen) void this.readScreens(key);
        }
      };
      if (openPage === undefined) background();
      else void openPage.finally(background);
      this.#resendAll();
      // Not before: which chats muted or marked unread on this phone are this hub's, its list says.
      if (!this.#registered) {
        this.#registered = true;
        void this.#register();
      }
    }
    // What a missed event changed, the snapshot before it already read again (requests, pins, sections, reads, screens, projects).
    if (frame.t === "event" && frame.replayed === true) for (const listener of this.#eventListeners) listener(frame.event);
    else if (frame.t === "event") {
      for (const listener of this.#eventListeners) listener(frame.event);
      const effects = effectsOf(frame.event, this.#state.projects);
      if (effects.requests) void this.#readRequests();
      const bots = effects.board ? botsOf(frame.event, this.#state.projects ?? {}, this.#state.orders) : [];
      if (effects.board) this.#board.owe(bots);
      // A blocked bot whose agents moved may be blocked no more, as the desktop reads it (queries.ts invalidateNow).
      const blocks = this.#state.blocks ?? {};
      const mayFree = (bots ?? Object.keys(blocks)).some((bot) => blocks[bot] !== undefined);
      // Of every bot: a machine and an account's usage reach all that are on them, whichever the event names.
      if (effects.status || mayFree) this.#status.owe();
      if (effects.snapshot) this.#client.resync();
      if (effects.pins) void this.#pins.read();
      if (effects.sections) void this.#sections.read();
      if (effects.reads) void this.#reads.read();
      this.#reads.event(frame.event, this.#state.me);
      if (effects.info) void this.#readInfo();
      // The open chat reads it by seq, below.
      if (effects.latest !== undefined && effects.latest !== this.#open) void this.#readLatest(effects.latest);
      if (effects.messagePins !== undefined && (effects.messagePins === this.#open || this.#state.messagePins[effects.messagePins] !== undefined)) {
        this.#pinsGen.delete(effects.messagePins);
        void this.readMessagePins(effects.messagePins);
      }
      if (effects.screens !== undefined && (effects.screens === this.#open || this.#state.screens[effects.screens] !== undefined)) {
        this.#screensGen.delete(effects.screens);
        void this.readScreens(effects.screens);
      }
    }
    const open = this.#open === null ? undefined : this.#state.chats[this.#open];
    if (this.#open !== null && open !== undefined && open !== before) {
      // A delta skipped a frame: the latest page has the text. A message too big for its event: read by seq.
      if (open.gap === true && before?.gap !== true) void this.#loadLatest(this.#open);
      if (open.missing.length > (before?.missing.length ?? 0)) void this.#readMissing(this.#open);
    }
  }

  #onState(state: HubState, wasLive: boolean): void {
    if (!wasLive) this.#told = false;
    if (state.phase === "live") void this.#readInfo();
    if (state.phase === "live" && !wasLive) for (const listener of this.#liveListeners) listener();
  }

  /** Registers for notifications again, once they were allowed after the hub went live (NotifyAsk, Settings). */
  registerPush(): void {
    if (this.#state.hub.phase === "live") void this.#register();
    else this.#registered = false;
  }

  async #register(token?: string): Promise<void> {
    if (this.#push === undefined) return;
    const r = await registerDevice(this.#client, this.#push, token);
    // The link went before the hub answered: again on the next.
    if (r.t === "failed" && r.error.code === "offline") this.#registered = false;
  }

  #dispatch(action: Action): void {
    const was = this.#state;
    const next = reduce(was, action);
    if (next === was) return;
    this.#state = next;
    if (next.chatStates !== was.chatStates) this.#reads.known();
    if (next.sends !== was.sends) {
      this.#cacheDirty = true;
      this.#saveSoon(CACHE_SAVE_MS);
    } else if (next.projects !== was.projects || next.chatStates !== was.chatStates || next.latest !== was.latest || next.requests !== was.requests || next.meName !== was.meName) {
      this.#cacheDirty = true;
      this.#saveSoon(CACHE_LATER_MS);
    } else if (this.#open !== null && next.chats[this.#open] !== was.chats[this.#open]) {
      this.#cacheDirty = true;
    }
    this.#notify();
  }

  /** A write within `ms`: the one on its way, or sooner. */
  #saveSoon(ms: number): void {
    if (this.#cache === undefined || this.#stopped) return;
    const at = Date.now() + ms;
    if (this.#saveTimer !== null && this.#saveAt <= at) return;
    if (this.#saveTimer !== null) clearTimeout(this.#saveTimer);
    this.#saveAt = at;
    this.#saveTimer = setTimeout(() => this.#saveNow(), ms);
  }

  #saveNow(): void {
    if (this.#saveTimer !== null) clearTimeout(this.#saveTimer);
    this.#saveTimer = null;
    this.#cacheDirty = false;
    if (this.#cache === undefined) return;
    const now = cachedOf(this.#hub, this.#state, this.#open === null ? undefined : { key: this.#open, at: this.#openAt });
    // The file is every workspace's of this phone: what waits for the others stays in it.
    this.#cache.save({ ...now, others: waitingBy(this.#cache.load(), [this.#hub]) });
  }

  #notify(): void {
    for (const listener of this.#listeners) listener();
  }
}
