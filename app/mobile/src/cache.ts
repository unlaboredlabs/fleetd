// What the phone keeps of a hub between launches, so it opens on the chats as it last saw them, as Messages and
// other chat apps do, rather than on skeleton rows: the projects and their chat states, how many agents work in each, each chat's newest few messages (the
// list's previews), the open approvals (each chat's count and place), who the person is, the messages on their way,
// which an app iOS kills must not lose, and the chat that was open, which opens again where it was, as in Messages.
// The snapshot and pages replace it all once the link is live. Pure, so it is unit-tested; cacheStore.ts keeps it on
// disk.
import { emptyChat, keptRows, settleSends, underKey, unsureOf, type BrowserSession, type Chat, type ChatMessage, type ChatSend, type HubRole, type HumanRequest, type ProjectChatState, type ProjectSummary } from "./desktop";
import { keptInbox, parseInbox, type InboxState } from "./inbox";
import { keptLatest, LATEST, type Key, type State } from "./store";

/** Where the open chat was scrolled to, as Chat.tsx says: kept with it. */
export interface OpenAt {
  /** How far up from its newest end, in points. */
  readonly offset: number;
  /** How many of its rows, from the newest, reach the oldest that showed. */
  readonly rows: number;
  /** The oldest message that showed. */
  readonly oldestSeq: number | undefined;
}

/** The chat that was open when the app went: what it showed and a screen more, and where it was scrolled to. */
export interface OpenChat extends OpenAt {
  readonly key: Key;
  readonly messages: readonly ChatMessage[];
  readonly hasOlder: boolean;
}

/** How many messages older than the oldest that showed are kept, for a scroll on; and the most an open chat keeps. */
const OPEN_MORE = 30;
const OPEN_MOST = 400;

/** The messages waiting to go to one workspace. */
export interface Waiting {
  readonly hub: string;
  readonly sends: Readonly<Record<Key, readonly ChatSend[]>>;
}

export interface Cached {
  /** The hub it was read from (Paired.hub): another's is never shown. */
  readonly hub: string;
  readonly projects: Readonly<Record<Key, ProjectSummary>> | undefined;
  readonly chatStates: Readonly<Record<Key, ProjectChatState>>;
  /** Each chat's agents at work (store.ts running), so a busy bot's row says so from the first frame, not "Idle". */
  readonly running?: Readonly<Record<Key, number>> | undefined;
  readonly latest: Readonly<Record<Key, readonly ChatMessage[]>>;
  readonly sends: Readonly<Record<Key, readonly ChatSend[]>>;
  readonly requests: readonly HumanRequest[] | undefined;
  /** Which key it was kept under (HubState.key), which `me` is; absent in an older cache. */
  readonly key?: string | undefined;
  /** What waits for the other workspaces of this phone, as they last kept it: they share this one file. */
  readonly others?: readonly Waiting[] | undefined;
  readonly me: string | undefined;
  readonly meName: string | undefined;
  readonly meAvatar?: string | undefined;
  readonly meRole?: HubRole | undefined;
  /** hub_info's `leftOut`, so a cloud team paired with a code opens as a team before the hub answers again. */
  readonly leftOut?: readonly string[] | undefined;
  readonly open?: OpenChat | undefined;
  /** The experimental inbox (inbox.ts): what waited, so its button and pages are there from the first frame, and the answers still to go. */
  readonly inbox?: InboxState | undefined;
  /** The screens of the chats kept a screenful deep, so each card is in its place from the chat's first frame. */
  readonly screens?: Readonly<Record<Key, readonly BrowserSession[]>> | undefined;
}

/** Where a send stands in the cache: one on its way when the app went may have reached the hub, so it goes again. */
const keptSend = ({ tries: _, ...row }: ChatSend): ChatSend =>
  row.state.t === "sending" ? { ...row, state: { t: "reconnecting" }, reached: true } : row.state.t === "waiting" ? { ...row, state: { t: "queued" } } : row;

/**
 * The open chat as kept: its messages from a screen before the oldest that showed to the newest. One scrolled further
 * back than OPEN_MOST messages opens again at its newest end.
 */
export const openChatOf = (key: Key, chat: Chat, at: OpenAt): OpenChat | undefined => {
  if (chat.messages.length === 0) return undefined;
  const from = at.oldestSeq === undefined ? -1 : chat.messages.findIndex((m) => m.seq >= at.oldestSeq!);
  const start = from < 0 ? Math.max(0, chat.messages.length - OPEN_MORE) : Math.max(0, from - OPEN_MORE);
  if (chat.messages.length - start > OPEN_MOST) return { key, messages: chat.messages.slice(-OPEN_MORE), hasOlder: true, offset: 0, rows: 0, oldestSeq: undefined };
  return { key, messages: chat.messages.slice(start), hasOlder: start > 0 || chat.hasOlder, ...at };
};

/** How many chats keep their screenful (store.ts WARM) on disk: those that spoke last, as the list's top shows them. */
export const WARM_KEPT = 12;

/** Each chat's newest messages as kept on disk: a screenful for the WARM_KEPT that spoke last, the newest few for the rest. */
export const keptOnDisk = (s: Pick<State, "latest" | "projects">): Readonly<Record<Key, readonly ChatMessage[]>> => {
  const warm = Object.entries(s.latest).filter(([, ms]) => ms.length > LATEST);
  if (warm.length <= WARM_KEPT) return s.latest;
  const at = (key: Key) => s.projects?.[key]?.lastActivityAt ?? "";
  const top = new Set(warm.sort(([a], [b]) => at(b).localeCompare(at(a)) || a.localeCompare(b)).slice(0, WARM_KEPT).map(([k]) => k));
  return Object.fromEntries(Object.entries(s.latest).map(([k, ms]) => [k, ms.length <= LATEST || top.has(k) ? ms : keptLatest(ms)]));
};

/** The screens kept on disk: those of the chats kept a screenful deep, and the open one's. */
const screensKept = (s: Pick<State, "screens">, latest: Readonly<Record<Key, readonly ChatMessage[]>>, open: Key | undefined): Readonly<Record<Key, readonly BrowserSession[]>> =>
  Object.fromEntries(Object.entries(s.screens).filter(([k]) => k === open || (latest[k]?.length ?? 0) > LATEST));

const keyIn = (s: Pick<State, "hub">): string | undefined => (s.hub.phase === "unpaired" ? undefined : s.hub.key);

export const cachedOf = (hub: string, s: State, open?: { readonly key: Key; readonly at: OpenAt }): Cached => {
  const latest = keptOnDisk(s);
  return {
    hub,
    projects: s.projects,
    chatStates: s.chatStates,
    running: s.running,
    latest,
    screens: screensKept(s, latest, open?.key),
    // Not a message still waiting on its files: their uploads end with the app.
    sends: Object.fromEntries(Object.entries(s.sends).flatMap(([key, all]) => {
      const rows = keptRows(all);
      return rows.length === 0 ? [] : [[key, rows.map(keptSend)]];
    })),
    requests: s.requests,
    key: keyIn(s),
    me: s.me,
    meName: s.meName,
    meAvatar: s.meAvatar,
    meRole: s.meRole,
    leftOut: s.leftOut,
    inbox: keptInbox(s.inbox),
    open: open === undefined || s.chats[open.key] === undefined ? undefined : openChatOf(open.key, s.chats[open.key]!, open.at),
  };
};

/**
 * A state opened on what was kept: shown until the snapshot replaces it. No lead is shown working, as none may be;
 * the sends go once the link is live (session.ts toResend). The open chat is a cached one, shown as it was until its
 * latest page starts it over.
 */
export const withCached = (s: State, c: Cached): State => ({
  ...s,
  projects: c.projects,
  chatStates: Object.fromEntries(Object.entries(c.chatStates).map(([key, state]) => [key, state.leadWorking ? { ...state, leadWorking: false } : state])),
  running: c.running ?? s.running,
  latest: c.latest,
  // One the workspace has already, as the messages kept say, is done.
  sends: Object.fromEntries(Object.entries(underKey(unsureOf(c.sends, c.me), keyIn(s), undefined)).map(([key, rows]) => [key, settleSends(rows, [...(c.latest[key] ?? []), ...(c.open?.key === key ? c.open.messages : [])])])),
  requests: c.requests,
  // Whose copy it is says who is signed in only while the key is the one it was kept under.
  me: c.key === keyIn(s) ? c.me : undefined,
  meName: c.meName,
  meAvatar: c.meAvatar,
  meRole: c.meRole,
  leftOut: c.leftOut ?? s.leftOut,
  // Theirs alone, as `me` is: the switch and the answers waiting.
  ...(c.inbox === undefined || c.key !== keyIn(s) ? {} : { inbox: c.inbox }),
  screens: c.screens ?? s.screens,
  chats: c.open === undefined ? s.chats : { ...s.chats, [c.open.key]: { ...emptyChat, messages: c.open.messages, hasOlder: c.open.hasOlder, cached: true } },
});

const record = (v: unknown): Record<string, unknown> | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);

const NOTHING = { projects: undefined, chatStates: {}, latest: {}, sends: {}, requests: undefined, me: undefined, meName: undefined } as const;

/** The messages waiting in a copy that say who wrote them, or under which key, workspace by workspace, but for `gone`'s. */
export const waitingBy = (raw: unknown, gone: readonly string[]): readonly Waiting[] => {
  const o = record(raw);
  return [o, ...(Array.isArray(o?.others) ? (o.others as unknown[]) : [])].flatMap((w) => {
    const hub = record(w)?.hub;
    if (typeof hub !== "string" || gone.includes(hub)) return [];
    const sends = Object.entries(record(record(w)?.sends) ?? {}).flatMap(([key, all]) => {
      const rows = Array.isArray(all) ? (all as ChatSend[]).filter((r) => (r.by ?? r.unnamed ?? "") !== "") : [];
      return rows.length === 0 ? [] : [[key, rows] as const];
    });
    return sends.length === 0 ? [] : [{ hub, sends: Object.fromEntries(sends) }];
  });
};

/**
 * What stays of a copy when someone else signs in: the messages waiting there that say whose they are, for when they are
 * back, and nothing of what it showed. Undefined when none wait.
 */
export const waitingIn = (raw: unknown): Cached | undefined => {
  const [first, ...others] = waitingBy(raw, []);
  return first === undefined ? undefined : { ...NOTHING, ...first, others };
};

/** A copy once `gone` are signed out of: nothing of theirs is left. */
export const withoutHubs = (raw: unknown, gone: readonly string[]): Cached => {
  const hub = record(raw)?.hub;
  return typeof hub !== "string" || gone.includes(hub) ? { ...NOTHING, hub: "", others: waitingBy(raw, gone) } : { ...(raw as Cached), others: waitingBy(raw, [hub, ...gone]) };
};

/** Read back from disk for `hub`: of another hub's, only what waits for this one; null when nothing does, or it isn't a Cached's shape. */
export const parseCached = (raw: unknown, hub: string): Cached | null => {
  const o = record(raw);
  if (o === undefined) return null;
  if (o.hub !== hub) {
    const waiting = waitingBy(raw, []).find((w) => w.hub === hub);
    return waiting === undefined ? null : { ...NOTHING, ...waiting };
  }
  const projects = record(o.projects);
  const chatStates = record(o.chatStates);
  const latest = record(o.latest);
  const sends = record(o.sends);
  if (chatStates === undefined || latest === undefined || sends === undefined) return null;
  const lists = <T>(r: Record<string, unknown>): Record<Key, readonly T[]> => Object.fromEntries(Object.entries(r).filter((e): e is [string, T[]] => Array.isArray(e[1])));
  return {
    hub,
    projects: projects as Cached["projects"],
    chatStates: chatStates as Cached["chatStates"],
    running: Object.fromEntries(Object.entries(record(o.running) ?? {}).filter((e): e is [string, number] => typeof e[1] === "number")),
    latest: lists<ChatMessage>(latest),
    sends: lists<ChatSend>(sends),
    requests: Array.isArray(o.requests) ? (o.requests as HumanRequest[]) : undefined,
    key: typeof o.key === "string" ? o.key : undefined,
    me: typeof o.me === "string" ? o.me : undefined,
    meName: typeof o.meName === "string" ? o.meName : undefined,
    meAvatar: typeof o.meAvatar === "string" ? o.meAvatar : undefined,
    meRole: o.meRole === "owner" || o.meRole === "admin" || o.meRole === "member" ? o.meRole : undefined,
    leftOut: Array.isArray(o.leftOut) ? o.leftOut.filter((t): t is string => typeof t === "string") : undefined,
    open: openOf(o.open),
    inbox: parseInbox(o.inbox),
    screens: lists<BrowserSession>(record(o.screens) ?? {}),
  };
};

const openOf = (v: unknown): OpenChat | undefined => {
  const o = record(v);
  if (o === undefined || typeof o.key !== "string" || !Array.isArray(o.messages) || typeof o.offset !== "number" || typeof o.rows !== "number") return undefined;
  return {
    key: o.key,
    messages: o.messages as ChatMessage[],
    hasOlder: o.hasOlder === true,
    offset: o.offset,
    rows: o.rows,
    oldestSeq: typeof o.oldestSeq === "number" ? o.oldestSeq : undefined,
  };
};
