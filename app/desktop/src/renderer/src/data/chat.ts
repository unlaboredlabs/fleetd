// Each project's lead chat: its history pages, the live messages and streamed text, and the person's own messages
// on their way to the hub. Pure reducers over DataState; the layer (chat-layer.ts) does the calls.
//
// One message, one row. History, `chat.message` events and send answers can all carry the same message, in any
// order: rows merge by messageId, and the newer copy (updatedAt, then a final over a streaming one) wins, so an
// older answer never overwrites a newer one.
//
// The person's sends keep the steer rules (screens/order/sending.ts): one clientRequestId per composed message,
// reused on every resend, so the hub (which dedupes on it) never stores it twice. A call cut off by the link may
// have reached the hub: it waits and goes again on reconnect, and is never called "not sent". A message written
// with no hub to send it to is queued under its id and goes when the link is back. A chat's go one at a time, in the
// order they were written, after a break too; one the hub refuses for the moment goes again by itself (holdSends).
//
// A chat outlives its connection: after a drop or a reconnect it is `cached`, still shown, until this connection's
// latest page replaces it (or, at launch, it came from the disk cache, cache.ts).
import { KEY_REFUSED, type HubError } from "../../../shared/hub";
import { NOT_NOW, OTHER_MEMBER } from "../../../shared/contracts";
import { isChatVisible } from "../../../shared/chatActivity";
import type { AttachmentRef, ChatChip, ChatDelta, ChatHistoryOutput, ChatMention, ChatMessage, ChatReplyTo, KnownChatAuthor } from "./chat-contract";

/**
 * How many messages a chat keeps as live ones arrive; older ones are paged back in from history. Paging back only
 * adds: the newest messages are never evicted, so there is one direction to page and live messages always land.
 */
export const CHAT_KEEP = 2000;
export const CHAT_PAGE = 50;

/** A lead message's streamed text so far. */
export interface Stream {
  readonly text: string;
  /** When its first frame arrived, on the hub's clock: the row's time while its message isn't listed yet. */
  readonly at: string;
}

export interface Chat {
  /** Oldest first, by seq. */
  readonly messages: readonly ChatMessage[];
  readonly streams: Readonly<Record<string, Stream>>;
  /** Why the lead doesn't have a sent message yet, from chat_send, by messageId. */
  readonly leadWaiting: Readonly<Record<string, string>>;
  readonly hasOlder: boolean;
  readonly loadingOlder: boolean;
  /** A cached chat's live messages, kept aside for the latest page that starts it over (mergeLive). */
  readonly held: readonly ChatMessage[];
  /** The latest page landed this generation. */
  readonly loaded: boolean;
  readonly error?: HubError | undefined;
  /** A delta skipped a frame: some text went missing, so the latest page is read again. */
  readonly gap?: boolean | undefined;
  /** Messages an event named but didn't carry (over its 2 KB): read one by one, by seq. */
  readonly missing: readonly number[];
  /** From an earlier connection or the disk: shown as it was until this connection's latest page replaces it. */
  readonly cached?: boolean | undefined;
}

export const emptyChat: Chat = {
  messages: [],
  streams: {},
  leadWaiting: {},
  hasOlder: false,
  loadingOlder: false,
  held: [],
  loaded: false,
  missing: [],
};

/**
 * A chat kept past its connection (a drop, then a new snapshot): what it showed, with nothing in flight. The next
 * latest page starts it over. Undefined when it never showed anything.
 */
export const heldChat = (chat: Chat): Chat | undefined =>
  chat.loaded || chat.cached === true
    ? { ...chat, loaded: false, cached: true, loadingOlder: false, error: undefined, gap: false, missing: [] }
    : undefined;

const streaming = (m: ChatMessage): boolean => m.state === "streaming";
const stamp = (m: ChatMessage): string => m.updatedAt ?? m.createdAt;

/** Whether `incoming` should replace `current` (same messageId). */
const newer = (incoming: ChatMessage, current: ChatMessage): boolean => {
  const a = stamp(incoming);
  const b = stamp(current);
  if (a !== b) return a > b;
  return streaming(current) && !streaming(incoming);
};

const without = <T>(map: Readonly<Record<string, T>>, key: string): Readonly<Record<string, T>> =>
  key in map ? Object.fromEntries(Object.entries(map).filter(([k]) => k !== key)) : map;

/**
 * Requests that ended in a chat that showed them open: they stay in their place, quiet, until the chat is read afresh,
 * so nothing around an answered card moves (storedItems).
 */
const endedHere = new WeakSet<ChatMessage>();

/** The hub sends an ended request bare, without what it asked for: a card that stays keeps what it showed. */
const asShown = (sent: ChatMessage, was: ChatMessage): ChatMessage => {
  const m = sent.text === "" ? { ...sent, text: was.text } : sent;
  if (m.vaultImport !== undefined && was.vaultImport !== undefined) return { ...m, vaultImport: { ...was.vaultImport, ...m.vaultImport, why: was.vaultImport.why, items: was.vaultImport.items } };
  if (m.item === undefined || was.item === undefined) return m;
  const { note: _, ...asked } = was.item;
  return { ...m, item: { ...asked, ...m.item, ...("text" in was.item ? { text: was.item.text } : {}) } };
};

/**
 * Messages folded into a chat. A final message ends its stream. Past CHAT_KEEP (or what paging back has grown it to)
 * the oldest go; an older page is kept whole.
 */
export const mergeMessages = (chat: Chat, incoming: readonly ChatMessage[], older = false): Chat => {
  if (incoming.length === 0) return chat;
  const byId = new Map(chat.messages.map((m) => [m.messageId, m]));
  let streams = chat.streams;
  for (const sent of incoming) {
    const current = byId.get(sent.messageId);
    const here = current !== undefined && (sent.item ?? sent.vaultImport) !== undefined && ((current.item ?? current.vaultImport)?.state === "open" || endedHere.has(current));
    const m = here && (sent.item ?? sent.vaultImport)?.state !== "open" ? asShown(sent, current) : sent;
    if (current === undefined || newer(m, current)) byId.set(m.messageId, m);
    if (here) endedHere.add(m);
    const kept = byId.get(m.messageId);
    const streamed = streams[m.messageId];
    // A final message ends its stream; a streaming copy with more text than streamed so far replaces it.
    if (streamed !== undefined && (kept === undefined || !streaming(kept) || kept.text.length > streamed.text.length)) {
      streams = without(streams, m.messageId);
    }
  }
  const sorted = [...byId.values()].sort((a, b) => a.seq - b.seq);
  const keep = older ? Infinity : Math.max(CHAT_KEEP, chat.messages.length);
  const trimmed = sorted.length > keep;
  const got = new Set(incoming.map((m) => m.seq));
  return {
    ...chat,
    missing: chat.missing.some((seq) => got.has(seq)) ? chat.missing.filter((seq) => !got.has(seq)) : chat.missing,
    messages: trimmed ? sorted.slice(sorted.length - keep) : sorted,
    streams,
    hasOlder: chat.hasOlder || trimmed,
  };
};

/**
 * A live message, folded in. A cached chat (kept past its connection, or from the disk cache) keeps it aside: the
 * latest page starts the chat over, and they join that page, newer copy winning, so a reply finished while the page
 * was out isn't lost to the page's older copy.
 */
export const mergeLive = (chat: Chat, message: ChatMessage): Chat =>
  chat.cached !== true
    ? mergeMessages(chat, [message])
    : { ...chat, held: [...chat.held.filter((m) => m.messageId !== message.messageId || !newer(message, m)), message] };

/**
 * The person's own line (a send, a Stop): a held chat shows it at once, so their words never vanish into a chat that
 * can't place them, and keeps it aside too, for the latest page that starts the chat over.
 */
export const mergeOwn = (chat: Chat, message: ChatMessage): Chat =>
  chat.cached === true ? mergeMessages(mergeLive(chat, message), [message]) : mergeLive(chat, message);

/**
 * A history page: the latest one, or one before the oldest message held. The latest page starts a cached chat over:
 * the page is the truth now. What it showed from before the page's first message stays when the page joins up with
 * it (reaches back to its newest message) and says there is more before, so older pages read before aren't lost to a
 * reconnect. Its live messages
 * kept aside then go in.
 */
export const applyHistory = (chat: Chat, page: ChatHistoryOutput, direction: "latest" | "older"): Chat => {
  const restart = direction === "latest" && chat.cached === true;
  const first = page.messages[0]?.seq;
  const newest = chat.messages.at(-1)?.seq;
  const kept = restart && page.moreBefore && first !== undefined && newest !== undefined && first <= newest + 1 ? chat.messages.filter((m) => m.seq < first) : [];
  const base = restart ? { ...chat, messages: kept, streams: {}, hasOlder: kept.length > 0 && chat.hasOlder, cached: false } : chat;
  const merged = mergeMessages(base, page.messages, direction === "older");
  const fresh = (!chat.loaded || restart) && kept.length === 0;
  const next = {
    ...merged,
    // The latest page says nothing about what's older than messages already held from an earlier page.
    hasOlder: direction === "older" ? page.moreBefore : fresh ? page.moreBefore || merged.hasOlder : merged.hasOlder,
    loadingOlder: direction === "older" ? false : chat.loadingOlder,
    loaded: true,
    error: undefined,
    gap: false,
  };
  return next.held.length === 0 ? next : { ...mergeMessages(next, next.held), held: [] };
};

/**
 * One streamed frame, placed by its offset (the text's UTF-16 length before it): it extends the text when it starts
 * at its end, a repeat (or the part already held) is skipped, and one starting past the end marks a gap (the latest
 * page is read again). A final message takes no more. A chat joined mid-message goes on from history's text.
 * `hubNowMs` stamps a new stream with its arrival.
 */
export const applyDelta = (chat: Chat, d: ChatDelta, hubNowMs: number): Chat => {
  const message = chat.messages.find((m) => m.messageId === d.messageId);
  if (message !== undefined && !streaming(message)) return chat;
  const text = chat.streams[d.messageId]?.text ?? message?.text ?? "";
  if (d.offset > text.length) return { ...chat, gap: true };
  if (d.offset + d.append.length <= text.length) return chat;
  const next = text + d.append.slice(text.length - d.offset);
  const at = chat.streams[d.messageId]?.at ?? new Date(hubNowMs).toISOString();
  return { ...chat, streams: { ...chat.streams, [d.messageId]: { text: next, at } } };
};

// A window on a far-back part of the chat: a search hit or a pin opened where the chat isn't loaded, read around its
// message (chat_history's `around`) rather than everything up to it. It pages both ways on its own while the chat goes
// on underneath (live messages land there, never in it), and once its newest message reaches the chat's oldest it
// joins the chat, which then holds it all, as if paged back to.

export interface ChatWindow {
  /** The message it was opened at. */
  readonly at: string;
  /** Oldest first, by seq, with no gap. */
  readonly messages: readonly ChatMessage[];
  readonly hasOlder: boolean;
  readonly hasNewer: boolean;
  readonly loadingOlder: boolean;
  readonly loadingNewer: boolean;
  /** Read before the last reconnect, and not again since: shown as last known, nothing pages. */
  readonly held?: true;
}

/** A window kept past its connection, until it is read again (chat-layer.ts). */
export const heldWindow = (w: ChatWindow): ChatWindow => ({ ...w, loadingOlder: false, loadingNewer: false, held: true });

export function mergeChatUpdate(chat: Chat, window: ChatWindow | undefined, message: ChatMessage) {
  const read = chat.missing.includes(message.seq) ? { ...chat, missing: chat.missing.filter((seq) => seq !== message.seq) } : chat;
  const held = window?.messages.find((current) => current.messageId === message.messageId);
  if (!window || !held) return { chat: mergeLive(read, message), window };
  const updated = newer(message, held) ? { ...window, messages: window.messages.map((current) => current === held ? message : current) } : window;
  return { chat: holds(read, message.messageId) ? mergeLive(read, message) : read, window: updated };
}

/** A window from its first page, around message `at`. */
export const openWindow = (at: string, page: Pick<ChatHistoryOutput, "messages" | "moreBefore" | "moreAfter">): ChatWindow => ({
  at,
  messages: [...page.messages].sort((a, b) => a.seq - b.seq),
  hasOlder: page.moreBefore,
  hasNewer: page.moreAfter,
  loadingOlder: false,
  loadingNewer: false,
});

/** A page before (`older`) or after the window's messages, folded in. */
export const pageWindow = (w: ChatWindow, page: Pick<ChatHistoryOutput, "messages" | "moreBefore" | "moreAfter">, older: boolean): ChatWindow => {
  const byId = new Map(w.messages.map((m) => [m.messageId, m]));
  for (const m of page.messages) {
    const current = byId.get(m.messageId);
    if (current === undefined || newer(m, current)) byId.set(m.messageId, m);
  }
  const messages = [...byId.values()].sort((a, b) => a.seq - b.seq);
  return older
    ? { ...w, messages, hasOlder: page.moreBefore, loadingOlder: false }
    : { ...w, messages, hasNewer: page.moreAfter && page.messages.length > 0, loadingNewer: false };
};

/** Whether the window reaches the chat's loaded messages: nothing lies between its newest and the chat's oldest. */
export const windowJoins = (w: ChatWindow, chat: Chat): boolean => {
  const newest = w.messages.at(-1)?.seq;
  const oldest = chat.messages[0]?.seq;
  return !w.hasNewer || (newest !== undefined && oldest !== undefined && newest + 1 >= oldest);
};

/** The chat with the window joined to it: its messages as an older page, and what lies before them. */
export const joinWindow = (chat: Chat, w: ChatWindow): Chat => ({ ...mergeMessages(chat, w.messages, true), hasOlder: w.hasOlder });

/** Whether the chat already holds message `id`, so it opens there with no window. */
export const holds = (chat: Chat, id: string): boolean => chat.messages.some((m) => m.messageId === id);

// The person's messages on their way.

export type SendState =
  | { readonly t: "sending" }
  /** Written with no hub to send it to: it goes, under its own id, when the link is back. */
  | { readonly t: "queued" }
  /** The link dropped with it in flight: resent with the same id when it is back. */
  | { readonly t: "reconnecting" }
  /** The call timed out twice: the hub may have it. Resent on the next reconnect, or by hand. */
  | { readonly t: "unanswered" }
  /** It stands behind an earlier one, or the hub refused it for the moment (NOT_NOW): it goes by itself (holdSends). */
  | { readonly t: "waiting" }
  /** The hub refused it. */
  | { readonly t: "failed"; readonly error: HubError };

export interface ChatSend {
  readonly clientRequestId: string;
  readonly text: string;
  readonly attachments: readonly AttachmentRef[];
  readonly at: string;
  readonly state: SendState;
  /** Sent with ⌘Enter: chat_send's `now`, kept for every resend. */
  readonly now?: boolean;
  /** A reply: the bubble it answers (the lead's or yours), kept for every resend. */
  readonly replyTo?: ChatReplyTo;
  /** The skills named with `$name`, which the lead's copy lists. */
  readonly skills?: readonly string[];
  /** Bots and teammates `@mentioned` alongside the text, kept for optimistic bubbles and resends. */
  readonly mentions?: readonly ChatMention[];
  readonly chips?: readonly ChatChip[];
  /** An earlier call was cut off: the hub may hold it, so it is never called "not sent". */
  readonly reached?: boolean;
  /** Read back from the cache at launch, not refused: it goes as one the hub may hold, and in all else as any other. */
  readonly restored?: boolean;
  /** How many times it was refused for the moment, while it waits to go again (holdSends). */
  readonly tries?: number;
  /**
   * Sent while a file of it still uploaded: shown as sending with the files up so far, and called once the rest are
   * (the composer does, under this row's id). Never resent meanwhile: its files aren't the hub's yet. Kept on disk as
   * not sent (keptRows), its words and the files that were up, as the uploads end with the app.
   */
  readonly uploading?: true;
  /** The member who wrote it, as the workspace named them. It never changes: theirs to see and send (mineOf). */
  readonly by?: string;
  /** Written while the workspace hadn't named who is signed in: under which key (HubState.key; underKey). */
  readonly unnamed?: string | undefined;
  /** One sent with no words: the names of its files that still upload, shown until they are up. */
  readonly names?: readonly string[];
}

export type CallResult = { readonly ok: true; readonly message: ChatMessage } | { readonly ok: false; readonly error: HubError };

/**
 * What a chat_send answer does to its row: the hub's message removes it, a cut-off keeps it for a resend, no hub at
 * all queues it, and a refusal that passes by itself has it wait and go again while it has tries left.
 */
export const afterCall = (sent: ChatSend, r: CallResult): ChatSend | undefined => {
  if (r.ok) return undefined;
  const { tries = 0, ...row } = sent;
  const code = r.error.code;
  if (r.error.reason === NOT_NOW && tries < HOLD_MS.length) return { ...row, state: { t: "waiting" }, tries: tries + 1 };
  if (code === "disconnected" || r.error.reason === KEY_REFUSED || (code === "offline" && row.reached === true)) {
    return { ...row, state: { t: "reconnecting" }, reached: true };
  }
  // Its writer isn't the one signed in any more: it waits for them.
  if (code === "offline" || r.error.reason === OTHER_MEMBER) return { ...row, state: { t: "queued" } };
  if (code === "timeout") return { ...row, state: { t: "unanswered" }, reached: true };
  return { ...row, state: { t: "failed", error: r.error } };
};

/** Upsert by clientRequestId: a resend is the same row, in its place, and remembers an earlier cut-off. */
export const upsertSend = (rows: readonly ChatSend[], row: ChatSend): readonly ChatSend[] => {
  const at = rows.findIndex((r) => r.clientRequestId === row.clientRequestId);
  if (at === -1) return [...rows, row];
  const next = rows[at]?.reached === true ? { ...row, reached: true } : row;
  return rows.map((r, i) => (i === at ? next : r));
};

/**
 * How long a message waits before each time it goes again after a refusal that passes by itself: short at first, for a
 * blip, and long enough in all (about three minutes) for a limit that counts by the minute.
 */
export const HOLD_MS: readonly number[] = [2_000, 5_000, 10_000, 20_000, 30_000, 30_000, 30_000, 30_000, 30_000];

/** How long after a failed answer the hub is asked again who is signed in, while messages wait for it (isBehind). */
export const ASK_AGAIN_MS = 5_000;

export interface HoldSends {
  /**
   * `row` goes once those before it have. `live`: the link is up, so any before it still left from a break go first,
   * under their own ids. Resolves once the message this sent, if any, has its answer.
   */
  send(key: string, row: ChatSend, live: boolean): Promise<void>;
  /** The link is back: `rows` of the chat go again, in their places. */
  resend(key: string, rows: readonly ChatSend[]): void;
  /** The chat's first goes, if its time has come: after one is taken back. */
  next(key: string): Promise<void>;
  stop(): void;
}

/**
 * Each chat's messages on their way, one at a time and oldest first: the hub runs a connection's calls side by side, so
 * only a message sent once the one before it is answered is sure to land after it. One refused for good, or taken back,
 * holds up none; one refused for the moment (NOT_NOW) holds those behind it and goes again by itself; and with the link
 * gone they all wait for the next. `send` makes the call and settles the row by its answer.
 */
export const holdSends = (o: {
  readonly rows: (key: string) => readonly ChatSend[];
  readonly put: (key: string, row: ChatSend) => void;
  readonly send: (key: string, row: ChatSend) => Promise<unknown>;
  /** Whether `row` may not go yet, for one before it (isBehind): `resend` once that is known. */
  readonly holds: (key: string, row: ChatSend) => boolean;
}): HoldSends => {
  /** The chats with a message on its way. */
  const going = new Set<string>();
  /** Each chat's timer, while its first was refused for the moment. */
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  let stopped = false;
  const waiting = (key: string) => o.rows(key).filter((r) => r.state.t === "waiting");
  const disarm = (key: string) => {
    clearTimeout(timers.get(key));
    timers.delete(key);
  };
  const wait = (key: string, row: ChatSend) => o.put(key, { ...row, state: { t: "waiting" } });
  const go = async (key: string, row: ChatSend): Promise<void> => {
    disarm(key);
    going.add(key);
    try {
      await o.send(key, { ...row, state: { t: "sending" } });
    } finally {
      going.delete(key);
      const left = o.rows(key).find((r) => r.clientRequestId === row.clientRequestId)?.state.t;
      if (left === "queued" || left === "reconnecting") for (const r of waiting(key)) o.put(key, parked(r));
      void next(key);
    }
  };
  const next = async (key: string): Promise<void> => {
    const row = waiting(key)[0];
    if (stopped || row === undefined || going.has(key)) return;
    if (o.holds(key, row)) return waiting(key).forEach((r) => o.put(key, parked(r)));
    if (row.tries === undefined) return go(key, row);
    if (timers.has(key)) return;
    const again = () => {
      disarm(key);
      const first = waiting(key)[0];
      if (first !== undefined) void go(key, first);
    };
    timers.set(key, setTimeout(again, HOLD_MS[row.tries - 1]));
  };
  return {
    send: (key, row, live) => {
      const rows = o.rows(key);
      const at = rows.findIndex((r) => r.clientRequestId === row.clientRequestId);
      if (live) for (const r of toResend(at === -1 ? rows : rows.slice(0, at))) wait(key, r);
      wait(key, row);
      return next(key);
    },
    resend: (key, rows) => {
      for (const row of rows) wait(key, row);
      void next(key);
    },
    next,
    stop: () => {
      stopped = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    },
  };
};

/** A row with no link to go on: it goes with the next one. */
export const parked = ({ tries: _, ...row }: ChatSend): ChatSend => ({ ...row, state: { t: row.reached === true ? "reconnecting" : "queued" } });

/** Rows to send again, under their own ids, once the link is back after it was really lost. */
export const toResend = (rows: readonly ChatSend[]): readonly ChatSend[] =>
  rows.filter((r) => r.uploading !== true && (r.state.t === "queued" || r.state.t === "reconnecting" || r.state.t === "unanswered"));

/** Whose rows `me` may see and send: their own, and those with no writer named (a workspace that doesn't say who `me` is). */
const isMine = (r: ChatSend, me: string | undefined): boolean => r.by === undefined || r.by === me;

/**
 * Whether `row` stands behind a message that names its writer. While the workspace hasn't said who is signed in, that
 * one may be theirs too, and goes first.
 */
export const isBehind = (rows: readonly ChatSend[] | undefined, row: ChatSend): boolean =>
  rows !== undefined && rows.slice(0, rows.indexOf(row)).some((r) => r.by && r.uploading !== true && r.state.t !== "failed");

const noRows: readonly ChatSend[] = [];
const minePicked = new WeakMap<readonly ChatSend[], { readonly me: string | undefined; readonly rows: readonly ChatSend[] }>();

/**
 * The rows of a chat that are `me`'s: every screen and every send reads them here. Another member's stay on the device,
 * neither shown nor sent, until they are back. The same list for the same rows and member.
 */
export const mineOf = (rows: readonly ChatSend[] | undefined, me: string | undefined): readonly ChatSend[] => {
  if (rows === undefined) return noRows;
  if (rows.every((r) => isMine(r, me))) return rows;
  let picked = minePicked.get(rows);
  if (picked === undefined || picked.me !== me) minePicked.set(rows, (picked = { me, rows: rows.filter((r) => isMine(r, me)) }));
  return picked.rows;
};

type Sends = Readonly<Record<string, readonly ChatSend[]>>;
/** `sends` itself when `f` changes no row. */
const eachRow = (sends: Sends, f: (r: ChatSend) => ChatSend): Sends => {
  const next = Object.entries(sends).map(([key, rows]) => [key, rows.map(f)] as const);
  return next.every(([key, rows]) => rows.every((r, i) => r === sends[key]?.[i])) ? sends : Object.fromEntries(next);
};

/** The error of a message from a copy that doesn't say who wrote it: it goes only on a press. The shell's own code. */
export const UNSURE = "unsure";
const NOBODY = "";

/**
 * Rows of a copy from before this build, which don't say who wrote them: never sent by themselves, on any workspace.
 * `me`, whose copy it was, sees each as not sent, and nobody does when that isn't known.
 */
export const unsureOf = (sends: Sends, me: string | undefined): Sends =>
  eachRow(sends, (r) => {
    if (r.by !== undefined || r.unnamed !== undefined) return r;
    const state: SendState = r.state.t === "failed" ? r.state : { t: "failed", error: { code: UNSURE, message: "it was written before the app was updated. Try again sends it." } };
    return { ...r, by: me ?? NOBODY, state };
  });

/**
 * The rows while `key` is in use, which the workspace has named `me` (undefined: not yet). One written before its
 * writer was named becomes `me`'s only when it was written under that very key. Under any other, or none known, it is
 * nobody's: never shown, never sent.
 */
export const underKey = (sends: Sends, key: string | undefined, me: string | undefined): Sends =>
  eachRow(sends, (r) => {
    const same = r.unnamed === key;
    if (r.by !== undefined || (same && me === undefined)) return r;
    const { unnamed, ...row } = r;
    return { ...row, by: (same && unnamed !== undefined ? me : undefined) ?? NOBODY };
  });

/** The error of a message whose files were still uploading when the app closed, or its writer's sign-in ended: the shell's own code. */
export const UPLOAD_CUT = "upload_cut";

/** `row`, waiting on its files, as not sent: `why` they never came. */
export const uploadCut = ({ uploading: _, ...row }: ChatSend, why: string): ChatSend => ({
  ...row,
  state: { t: "failed", error: { code: UPLOAD_CUT, message: `${why} before its files finished uploading. Try again sends it with the files that finished.` } },
});

/**
 * The rows as kept across a restart. One still waiting on its files is kept as not sent, with its words and the files
 * that were up: its uploads end with the app, and the words are never lost (Edit puts them back in the box).
 */
export const keptRows = (rows: readonly ChatSend[]): readonly ChatSend[] =>
  rows.some((r) => r.uploading === true) ? rows.map((r) => (r.uploading === true ? uploadCut(r, "the app closed") : r)) : rows;

/** Whether a message didn't go and waits for its Resend: refused, or unanswered. */
export const notSent = (rows: readonly ChatSend[] | undefined): boolean => rows?.some((r) => r.state.t === "failed" || r.state.t === "unanswered") === true;

/** Rows that go as soon as there is a connection, whether or not one was lost first. */
export const queued = (rows: readonly ChatSend[]): readonly ChatSend[] => rows.filter((r) => r.uploading !== true && r.state.t === "queued");

/**
 * The clientRequestId a message's chat_send carried. The hub keeps it under the key that sent it, "key_…:<id>" (one
 * message per key and id), and gives it back that way.
 */
export const sentAs = (m: ChatMessage): string | undefined => m.clientRequestId?.slice(m.clientRequestId.indexOf(":") + 1);

/** A message the hub now has settles its row (echo or answer, whichever comes first); a failed row stays, unless it was only not sure (UNSURE). */
export const settleSends = (rows: readonly ChatSend[], messages: readonly ChatMessage[]): readonly ChatSend[] => {
  const echoed = new Set(messages.flatMap((m) => sentAs(m) ?? []));
  if (echoed.size === 0) return rows;
  const next = rows.filter((r) => (r.state.t === "failed" && r.state.error.code !== UNSURE) || !echoed.has(r.clientRequestId));
  return next.length === rows.length ? rows : next;
};

// What the chat view lists.

export type ChatItemState = "sent" | "streaming" | "pending" | "queued" | "reconnecting" | "unanswered" | "failed";
/** A message; a PR / merge one-liner, system line or migrated history line; or one of the two inline items. */
export type ChatItemKind = "message" | "event" | "secret" | "gated";

export interface ChatItem {
  /** The messageId; the clientRequestId while the hub doesn't have it yet. */
  readonly id: string;
  /** A newer hub's author shows as a system line. */
  readonly author: KnownChatAuthor;
  readonly kind: ChatItemKind;
  /** Markdown; while streaming, the text so far. Empty on inline items: they read `message.item`. */
  readonly text: string;
  readonly at: string;
  /** Each with its name, type and size; attachment_get reads its bytes. */
  readonly attachments: readonly AttachmentRef[];
  readonly state: ChatItemState;
  readonly error?: HubError | undefined;
  readonly clientRequestId?: string | undefined;
  /** How a human message reached the lead (turn, steer, queued). */
  readonly delivery?: ChatMessage["delivery"] | undefined;
  /** Why the lead doesn't have it yet, with the fix (chat_send's answer). */
  readonly leadWaiting?: string | undefined;
  /** Structured `@mentions` carried by this message (optimistic while sending, or from the hub). */
  readonly mentions?: readonly ChatMention[] | undefined;
  readonly chips?: readonly ChatChip[] | undefined;
  /** A send's reply, while the hub doesn't have it yet: the bubble it answers (the hub's is `message.replyTo`). */
  readonly replyTo?: ChatReplyTo | undefined;
  /** A send with no words: the files of it that aren't up yet, by name. */
  readonly names?: readonly string[] | undefined;
  /** The hub's message: inline items, migrated history and the rest of its fields. */
  readonly message?: ChatMessage | undefined;
}

const noAttachments: readonly AttachmentRef[] = [];

const authorOf = (a: ChatMessage["author"]): KnownChatAuthor =>
  a === "human" ? "human" : a === "lead" ? "lead" : a === "agent" ? "agent" : "system";

const kindOf = (m: ChatMessage): ChatItemKind => {
  if (m.item?.kind === "secret_request") return "secret";
  if (m.item?.kind === "command_approval") return "gated";
  if (m.vaultImport !== undefined) return "event";
  return m.history !== undefined || authorOf(m.author) === "system" ? "event" : "message";
};

const messageItem = (m: ChatMessage, chat: Chat, answered = false): ChatItem => ({
  id: m.messageId,
  author: authorOf(m.author),
  kind: kindOf(m),
  text: m.text,
  at: m.createdAt,
  attachments: m.attachments ?? noAttachments,
  state: streaming(m) ? "streaming" : "sent",
  clientRequestId: sentAs(m),
  delivery: m.delivery,
  leadWaiting: answered ? undefined : chat.leadWaiting[m.messageId],
  ...(m.mentions !== undefined && m.mentions.length > 0 ? { mentions: m.mentions } : {}),
  ...(m.chips?.length ? { chips: m.chips } : {}),
  message: m,
});

/** A message of a page read by itself (chat_history), outside the chat's own. */
export const pageItem = (m: ChatMessage): ChatItem => messageItem(m, emptyChat, true);

const sendItem = (r: ChatSend): ChatItem => ({
  id: r.clientRequestId,
  author: "human",
  kind: "message",
  text: r.text,
  at: r.at,
  attachments: r.attachments,
  state: r.state.t === "sending" || r.state.t === "waiting" ? "pending" : r.state.t,
  error: r.state.t === "failed" ? r.state.error : undefined,
  clientRequestId: r.clientRequestId,
  ...(r.mentions !== undefined && r.mentions.length > 0 ? { mentions: r.mentions } : {}),
  ...(r.chips?.length ? { chips: r.chips } : {}),
  ...(r.replyTo !== undefined ? { replyTo: r.replyTo } : {}),
  ...(r.names !== undefined ? { names: r.names } : {}),
});

/**
 * The sends (their ids) that only say the person's last message again while the lead's turn on it failed or it works on
 * it again (`retrying`): the same words, no files and nothing more, with no lead message after it. The hub keeps the one
 * message and asks the lead again (its chat/resend.ts), so such a send draws no second bubble and, on its way, doesn't
 * clear the failure line: that stays until the lead works on it again or replies.
 */
export const resendsOf = (sends: readonly ChatSend[], messages: readonly ChatMessage[], retrying: boolean): ReadonlySet<string> => {
  if (!retrying || sends.length === 0) return noIds;
  const last = messages.findLast((m) => m.author === "human" || m.author === "lead");
  if (last?.author !== "human" || last.chips?.length || (last.attachments?.length ?? 0) > 0 || last.text.trim() === "") return noIds;
  const again = sends.filter(
    (r) =>
      r.state.t !== "failed" &&
      r.text.trim() === last.text.trim() &&
      r.attachments.length === 0 &&
      r.now !== true &&
      r.replyTo === undefined &&
      !r.chips?.length &&
      (r.skills?.length ?? 0) === 0 &&
      (r.mentions?.length ?? 0) === 0,
  );
  return again.length === 0 ? noIds : new Set(again.map((r) => r.clientRequestId));
};
const noIds: ReadonlySet<string> = new Set();

/** Whether a resend now would ask the lead again (resendsOf): its turn failed (a danger notice ended the wait), or it works. */
export const retrying = (state: { readonly leadWorking: boolean; readonly waitEndedNotice?: { readonly tone: string } | undefined } | undefined): boolean =>
  state?.waitEndedNotice?.tone === "danger" || state?.leadWorking === true;

const storedItems = (chat: Chat): ChatItem[] => {
  // Chat keeps only messages and open waits on the person (shared/chatActivity.ts): old stored system lines and
  // settled inline items stay in the hub's data and Activity, never cluttering the chat view.
  const visible = chat.messages.filter((m) => isChatVisible(m) || endedHere.has(m));
  // chat_send's word on why the lead didn't have a message holds until the lead writes after it: one held for an
  // offline machine goes in once it is back, and the hub's copy never says so.
  const lastLead = visible.findLastIndex((m) => authorOf(m.author) === "lead");
  return visible.map((m, i) => messageItem(m, chat, i < lastLead));
};

const streamBases = new WeakMap<Chat["messages"], { waiting: Chat["leadWaiting"]; items: ChatItem[]; positions: Map<string, number> }>();

const liveItems = (chat: Chat): ChatItem[] => {
  const streams = Object.entries(chat.streams);
  if (streams.length === 0) return storedItems(chat);
  let base = streamBases.get(chat.messages);
  if (base === undefined || base.waiting !== chat.leadWaiting) {
    const items = storedItems(chat);
    const positions = new Map(chat.messages.map((message) => [message.messageId, -1]));
    items.forEach((item, index) => positions.set(item.id, index));
    base = { waiting: chat.leadWaiting, items, positions };
    streamBases.set(chat.messages, base);
  }
  const items = base.items.slice();
  for (const [id, stream] of streams) {
    const position = base.positions.get(id);
    if (position === undefined) items.push({ id, author: "lead", kind: "message", text: stream.text, at: stream.at, attachments: noAttachments, state: "streaming" });
    else if (position >= 0) {
      const item = items[position];
      if (item !== undefined) items[position] = { ...item, text: stream.text };
    }
  }
  return items;
};

/**
 * The rows, oldest first: the hub's messages, a stream with no message yet as the lead's (deltas are pushed at once,
 * while its `chat.message` event can wait behind a burst of events or a reconnect's backlog), then the person's sends,
 * but for a resend after a failed turn (resendsOf).
 */
export const chatItems = (chat: Chat, sends: readonly ChatSend[], retrying = false): readonly ChatItem[] => {
  const items = liveItems(chat);
  if (sends.length === 0) return items;
  // A send the hub has (a failed row stays) is its message: one row, as the list keys rows by it.
  const sent = new Set(items.flatMap((i) => i.clientRequestId ?? []));
  const again = resendsOf(sends, chat.messages, retrying);
  return [...items, ...sends.filter((r) => !sent.has(r.clientRequestId) && !again.has(r.clientRequestId)).map(sendItem)];
};

// ——— Which messages of a chat enter with motion as they come in ———

/**
 * A message's row, the same from your send to the hub's copy of it: by the clientRequestId it went under, else its
 * id. Under a new key the row would mount again, and the list measure it again from a guess: a jump as it confirms.
 */
export const rowKeyOf = (item: ChatItem): string => item.clientRequestId ?? item.id;

/** How long after it came in a message still enters as its row mounts: its motion and the stagger, with room. */
export const ENTER_MS = 1000;

/** A message that came in while the chat was open: it enters once, `step` places after the others that came with it. */
export interface Arrival {
  /** When it came in (epoch ms). A bubble mounted much later (scrolled back to) shows still. */
  readonly at: number;
  readonly step: number;
}

/**
 * Which messages enter with motion, carried from one chat update to the next. Only what arrives while the chat is
 * open and current does: a lead reply, your send, a streamed reply as the lead starts writing (once: its text then
 * takes the dots' place without entering again, and the list glides to make room for it). What the chat opened
 * with, older pages loading above, and what a held chat (a drop, a reconnect not yet read back) and the page that
 * replaces it bring all show still.
 */
export interface Arrivals {
  readonly items: readonly ChatItem[];
  readonly live: boolean;
  /** Every message shown so far, by row key (rowKeyOf), and by `key~` while it streamed. */
  readonly known: ReadonlySet<string>;
  /** The newest hub seq shown so far: an unknown message older than it is from an older page. */
  readonly newest: number;
  /** By row key. */
  readonly entering: ReadonlyMap<string, Arrival>;
}

/** A message streaming is a different shape from the one it ends as: the typing dots, then its bubbles. */
const phaseKey = (i: ChatItem): string => (i.state === "streaming" ? `${rowKeyOf(i)}~` : rowKeyOf(i));
const enters = (i: ChatItem): boolean => i.kind !== "event" && i.message?.history === undefined;

export function arrivalsOf(prev: Arrivals | undefined, items: readonly ChatItem[], live: boolean, nowMs: number): Arrivals {
  // O(1) fast path for streaming deltas on an already-known tail message when no entrance animations are active.
  if (prev !== undefined && prev.live === live && prev.entering.size === 0 && items.length === prev.items.length && items.length > 0) {
    const tail = items[items.length - 1];
    const prevTail = prev.items[prev.items.length - 1];
    if (tail !== undefined && prevTail !== undefined && items[0] === prev.items[0] && tail.id === prevTail.id && prev.known.has(phaseKey(tail))) {
      return { ...prev, items };
    }
  }
  const known = new Set(prev?.known);
  const entering = new Map([...(prev?.entering ?? [])].filter(([, a]) => nowMs - a.at < ENTER_MS));
  // Only while it was current before and still is: the first view, a held one and the page after it come in still.
  const still = prev === undefined || !prev.live || !live;
  let newest = prev?.newest ?? -Infinity;
  let step = 0;
  for (const i of items) {
    // Your send, once the hub echoes it, is the bubble already shown: the same key.
    const key = phaseKey(i);
    const seq = i.message?.seq;
    const newer = seq === undefined || seq > (prev?.newest ?? -Infinity);
    // Its dots entered: written, it is the same message, growing.
    const written = key !== `${rowKeyOf(i)}~` && known.has(`${rowKeyOf(i)}~`);
    if (!still && !known.has(key) && !written && newer && enters(i)) entering.set(rowKeyOf(i), { at: nowMs, step: step++ });
    known.add(key);
    if (seq !== undefined && seq > newest) newest = seq;
  }
  return { items, live, known, newest, entering };
}
