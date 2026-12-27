// The last hub data the app saw, on disk: a launch with no hub still shows the project list and the recent chats,
// marked offline as of when they were current, and messages queued with no hub survive a quit. Main keeps the text
// in <userData>/hub-cache.json, for the hub it came from only (main/hub/cache.ts); Forget deletes it.
//
// Never secrets or file contents: chat messages carry attachment references (name, type, size), a secret's value
// never reaches the renderer, and the person's own messages are kept only while they wait to go. The one exception
// is the chat pictures' previews (previews.ts): small copies of the pictures this person saw, never a file itself,
// kept apart from this file and gone with it at Forget and at sign-out.
import type { ChatMessage, ProjectChatState, ProjectSummary } from "../../../shared/contracts";
import { HUB_CACHE_MAX_BYTES, HUB_CACHE_VERSION, type UnsentIo } from "../../../shared/cache";
import { CHAT_PAGE, emptyChat, keptRows, type Chat, type ChatSend } from "./chat";
import { pairingChanged, projectKey, type DataState, type DataStore, type OpenRequest, type ProjectKey } from "./store";

export interface CachedChat {
  readonly key: ProjectKey;
  /** The newest messages, oldest first. */
  readonly messages: readonly ChatMessage[];
  readonly hasOlder: boolean;
}

export interface HubCache {
  readonly version: typeof HUB_CACHE_VERSION;
  /** The hub address as saved; main hands the cache back only while that hub is the one paired. */
  readonly hub: string;
  /** When the data was last current (ISO). */
  readonly asOf: string;
  readonly projects: readonly ProjectSummary[];
  readonly chatStates: readonly ProjectChatState[];
  /** The chat on screen first, then the most recently active. */
  readonly chats: readonly CachedChat[];
  /** The person's messages not yet on the hub, by project. */
  readonly sends: Readonly<Record<ProjectKey, readonly ChatSend[]>>;
  /** What the sidebar's marks count (DataState.openRequests); absent in a cache written before it was kept. */
  readonly openRequests?: readonly OpenRequest[];
  /** Who you are on the hub (DataState.me), so held marks stay yours offline; absent in an older cache. */
  readonly me?: string;
}

/**
 * How many chats, and how much of each, the cache keeps: enough chats that a bot you go back to opens from disk at
 * once, each small enough that all of them still fit HUB_CACHE_MAX_BYTES (16 × 100,000 characters).
 */
export const CACHE_CHATS = 16;
const CHAT_CHARS = 100_000;

const newestAt = (chat: Chat): string => chat.messages.at(-1)?.createdAt ?? "";

/** A chat's newest messages within the cache's bounds; at least the newest one, cut to fit. */
const cachedChat = (key: ProjectKey, chat: Chat): CachedChat => {
  const out: ChatMessage[] = [];
  let chars = 0;
  for (let i = chat.messages.length - 1; i >= 0 && out.length < CHAT_PAGE; i--) {
    const m = chat.messages[i];
    if (m === undefined) break;
    chars += m.text.length;
    if (chars > CHAT_CHARS && out.length > 0) break;
    out.push(chars > CHAT_CHARS ? { ...m, text: m.text.slice(0, CHAT_CHARS) } : m);
  }
  out.reverse();
  return { key, messages: out, hasOlder: chat.hasOlder || out.length < chat.messages.length };
};

/** The rows worth keeping across a quit: everything still on its way; one mid-call is queued, as one the hub may hold. */
const keptSends = (rows: readonly ChatSend[]): readonly ChatSend[] =>
  keptRows(rows).map((r) => (r.state.t === "sending" ? { ...r, state: { t: "queued" as const }, reached: true } : r));

/**
 * What goes on disk now. `asOf` is now while the data is current, else when it last was. Undefined when there is
 * nothing worth keeping (no projects yet).
 */
export const toCache = (s: DataState, hub: string, nowMs: number, focus: ProjectKey | null): HubCache | undefined => {
  const projects = Object.values(s.projects);
  if (projects.length === 0 || hub === "") return undefined;
  const chats = Object.entries(s.chats)
    .filter(([key, c]) => c.messages.length > 0 && key in s.projects)
    .sort(([a, x], [b, y]) => Number(b === focus) - Number(a === focus) || newestAt(y).localeCompare(newestAt(x)))
    .slice(0, CACHE_CHATS)
    .map(([key, c]) => cachedChat(key, c));
  const sends = Object.fromEntries(
    Object.entries(s.chatSends)
      .map(([key, rows]) => [key, keptSends(rows)] as const)
      .filter(([, rows]) => rows.length > 0),
  );
  return {
    version: HUB_CACHE_VERSION,
    hub,
    asOf: new Date(s.fresh ? nowMs : (s.asOf ?? nowMs)).toISOString(),
    projects,
    chatStates: Object.values(s.chatStates),
    chats,
    sends,
    ...(s.openRequests === undefined ? {} : { openRequests: s.openRequests }),
    ...(s.me === undefined ? {} : { me: s.me }),
  };
};

/** The cache as text for main, the least active chats dropped until it fits. */
export const encodeCache = (cache: HubCache): string | undefined => {
  let chats = cache.chats;
  for (;;) {
    const text = JSON.stringify({ ...cache, chats });
    if (text.length * 3 <= HUB_CACHE_MAX_BYTES || new TextEncoder().encode(text).length <= HUB_CACHE_MAX_BYTES) return text;
    if (chats.length === 0) return undefined;
    chats = chats.slice(0, -1);
  }
};

const isCache = (v: unknown): v is HubCache => {
  if (v === null || typeof v !== "object") return false;
  const c = v as Record<keyof HubCache, unknown>;
  return (
    c.version === HUB_CACHE_VERSION &&
    typeof c.hub === "string" &&
    typeof c.asOf === "string" &&
    Array.isArray(c.projects) &&
    Array.isArray(c.chatStates) &&
    Array.isArray(c.chats) &&
    typeof c.sends === "object" &&
    c.sends !== null
  );
};

export const decodeCache = (text: string): HubCache | undefined => {
  try {
    const parsed: unknown = JSON.parse(text);
    return isCache(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
};

const backQueued = ({ tries: _, ...r }: ChatSend): ChatSend => (r.state.t === "failed" ? r : { ...r, state: { t: "queued" } });

/**
 * The cache read at launch, applied only while nothing newer is held: a snapshot that beat it, or data this window
 * already had, wins. Queued and cut-off messages come back queued, to go when the link is back.
 */
export const restoreCache = (s: DataState, cache: HubCache): DataState => {
  if (s.fresh || Object.keys(s.projects).length > 0) return s;
  const asOf = Date.parse(cache.asOf);
  const chats: Record<ProjectKey, Chat> = {};
  for (const c of cache.chats) chats[c.key] = { ...emptyChat, messages: c.messages, hasOlder: c.hasOlder, cached: true };
  const chatSends: Record<ProjectKey, readonly ChatSend[]> = {};
  for (const [key, rows] of Object.entries(cache.sends)) chatSends[key] = rows.map(backQueued);
  return {
    ...s,
    asOf: Number.isNaN(asOf) ? undefined : asOf,
    projects: Object.fromEntries(cache.projects.map((p) => [projectKey(p), p])),
    chatStates: Object.fromEntries(cache.chatStates.map((c) => [projectKey(c.projectRef), c])),
    chats: { ...chats, ...s.chats },
    chatSends: { ...chatSends, ...s.chatSends },
    openRequests: s.openRequests ?? (Array.isArray(cache.openRequests) ? cache.openRequests : undefined),
    me: s.me ?? (typeof cache.me === "string" ? cache.me : undefined),
  };
};

/** What the layer needs of main for the cache. */
export interface CacheIo {
  read(): Promise<string | null>;
  write(text: string): Promise<void>;
  /** A place of their own for the person's messages waiting to go; without one they are kept in the cache. */
  readonly unsent?: UnsentIo | undefined;
}

interface KeptSend {
  readonly key: ProjectKey;
  readonly send: ChatSend;
}

const readSends = (texts: readonly string[]): readonly KeptSend[] =>
  texts.flatMap((text) => {
    try {
      return [JSON.parse(text) as KeptSend];
    } catch {
      return [];
    }
  });

/** `kept` back in their chats, those not there already, in the order they were written: they go when the link is up. */
const withSends = (s: DataState, kept: readonly KeptSend[]): DataState => {
  if (kept.length === 0) return s;
  const chatSends = { ...s.chatSends };
  for (const { key, send } of kept) {
    const rows = chatSends[key] ?? [];
    if (!rows.some((r) => r.clientRequestId === send.clientRequestId)) chatSends[key] = [...rows, backQueued(send)].sort((a, b) => a.at.localeCompare(b.at));
  }
  return { ...s, chatSends };
};

/**
 * What changed of the messages waiting to go, kept: written as one is queued, gone as it is sent or taken back.
 * `saved`: those that are.
 */
const keepSends = (unsent: UnsentIo, saved: Set<string>, s: DataState, prev: DataState): void => {
  if (s.chatSends === prev.chatSends || pairingChanged(prev.hub, s.hub)) return;
  for (const key of new Set([...Object.keys(prev.chatSends), ...Object.keys(s.chatSends)])) {
    const was = prev.chatSends[key] ?? [];
    const rows = s.chatSends[key] ?? [];
    for (const send of keptSends(rows.filter((r) => !was.includes(r)))) {
      const id = send.clientRequestId;
      const keep = (kept: boolean) => {
        if (kept) saved.add(id);
      };
      const put = unsent.put(id, JSON.stringify({ key, send }));
      if (typeof put === "boolean") keep(put);
      else void put.then(keep);
    }
    for (const { clientRequestId: id } of was) if (!rows.some((r) => r.clientRequestId === id)) unsent.delete(id);
  }
};

const messagesChanged = (a: DataState["chats"], b: DataState["chats"]): boolean => {
  if (a === b) return false;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) if (a[key]?.messages !== b[key]?.messages) return true;
  return false;
};

/** Background data is written at most this often; a queued message goes at once. */
const WRITE_EVERY_MS = 3_000;

/**
 * Reads the cache once and keeps it written: at most every WRITE_EVERY_MS for the hub's data, at once when the
 * person's own messages change, and when the window goes away. With a place of their own (`io.unsent`), the messages
 * waiting to go are in the store before this returns, so before the hub is heard, and kept there; the cache holds only
 * those that place didn't take. Returns the stop.
 */
export const keepCache = (store: DataStore, io: CacheIo, focus: () => ProjectKey | null, now: () => number = Date.now): (() => void) => {
  let stopped = false;
  const { unsent } = io;
  const waiting = readSends(unsent?.all() ?? []);
  const saved = new Set(waiting.map(({ send }) => send.clientRequestId));
  store.setState((s) => withSends(s, waiting), true);
  void unsent?.rest().then((texts) => {
    if (!stopped) store.setState((s) => withSends(s, readSends(texts)), true);
  });
  void io.read().then((text) => {
    const cache = text === null || stopped ? undefined : decodeCache(text);
    if (cache === undefined) return;
    if (unsent === undefined) return store.setState((s) => restoreCache(s, cache), true);
    // An older build kept them in the cache: from here on they are in their own place. It didn't say whether a call was
    // cut off, so each is one that may be on the hub.
    const older = Object.entries(cache.sends).flatMap(([key, rows]) => rows.map((send) => ({ key, send: { ...send, reached: true } })));
    store.setState((s) => withSends(restoreCache(s, { ...cache, sends: {} }), older), true);
  });

  const unsavedOf = (sends: HubCache["sends"]): HubCache["sends"] =>
    Object.fromEntries(Object.entries(sends).flatMap(([key, rows]) => {
      const left = rows.filter((r) => !saved.has(r.clientRequestId));
      return left.length === 0 ? [] : [[key, left]];
    }));
  let timer: ReturnType<typeof setTimeout> | undefined;
  let idle: number | undefined;
  const cancelScheduled = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (idle !== undefined && typeof cancelIdleCallback === "function") cancelIdleCallback(idle);
    idle = undefined;
  };
  const write = () => {
    cancelScheduled();
    const s = store.getState();
    const hub = s.hub.phase === "unpaired" ? "" : s.hub.hub;
    const cache = toCache(s, hub, now(), focus());
    const text = cache === undefined ? undefined : encodeCache({ ...cache, sends: unsavedOf(cache.sends) });
    if (text !== undefined) void io.write(text);
  };
  const writeWhenIdle = () => {
    timer = undefined;
    if (typeof requestIdleCallback === "function") {
      idle = requestIdleCallback(() => {
        idle = undefined;
        write();
      }, { timeout: 2_000 });
    } else {
      write();
    }
  };
  const stop = store.subscribe((s, prev) => {
    if (unsent !== undefined) keepSends(unsent, saved, s, prev);
    // The person's words, and the moment the link drops (the "as of" time), go at once.
    if (s.chatSends !== prev.chatSends || (prev.fresh && !s.fresh)) {
      write();
      return;
    }
    // Only what the cache holds: streamed text, live frames and the board change far more often and aren't in it.
    const changed =
      s.projects !== prev.projects || s.chatStates !== prev.chatStates || s.openRequests !== prev.openRequests || s.me !== prev.me || messagesChanged(s.chats, prev.chats);
    if (changed && timer === undefined && idle === undefined) timer = setTimeout(writeWhenIdle, WRITE_EVERY_MS);
  });
  // Going away while current: the cache says it was current until now.
  const flush = () => {
    if (timer !== undefined || idle !== undefined || store.getState().fresh) write();
  };
  if (typeof window !== "undefined") window.addEventListener("pagehide", flush);
  return () => {
    stopped = true;
    stop();
    flush();
    if (typeof window !== "undefined") window.removeEventListener("pagehide", flush);
  };
};
