// The chat's calls: history pages, single messages an event was too small to carry, and the person's sends with
// the steer resend rules (chat.ts). Answers for an older generation (a reconnect happened meanwhile) are dropped,
// and the reconnect reads every opened chat again.
import type { Call, RawCall } from "../../../shared/contracts";
import type { HubError } from "../../../shared/hub";
import {
  afterCall,
  applyHistory,
  CHAT_PAGE,
  holdSends,
  isBehind,
  mineOf,
  mergeOwn,
  ASK_AGAIN_MS,
  parked,
  queued,
  settleSends,
  toResend,
  uploadCut,
  upsertSend,
  holds as holdsMessage,
  joinWindow,
  openWindow,
  pageWindow,
  windowJoins,
  type CallResult,
  type ChatSend,
  type ChatWindow,
} from "./chat";
import type { AttachmentRef, ChatHistoryOutput, ChatMention, ChatMentionInput, ChatMessage, ChatReplyTo, ChatSendInput, ChatStopInput, ChatStopOutput } from "./chat-contract";
import { lacksTool } from "./errors";
import { chatOf, keyOf, withChatMessage, type DataState, type DataStore, type ProjectKey } from "./store";

/** "sent": the hub has it. "pending": queued, cut off or refused for the moment, it goes by itself. "failed": the hub refused
 *  it, its row says why. */
export type SendOutcome = "sent" | "pending" | "failed";

/** "stopped": the lead's turn is ending. "idle": it wasn't mid-turn. "unsupported": this hub can't stop a lead. */
export type StopOutcome = { readonly t: "stopped" | "idle" | "unsupported" } | { readonly t: "failed"; readonly error: HubError };

export interface ChatActions {
  /**
   * The chat on screen: reads its latest page once per connection and subscribes to its streamed text (one chat at
   * a time). Idempotent; call it on entering a project's chat.
   */
  open(key: ProjectKey): void;
  /**
   * The chat is about to open (its sidebar row is pointed at or pressed): reads its latest page now, once per
   * connection, so the chat has its messages when it opens. Nothing when it is read or being read.
   */
  prefetch(key: ProjectKey): void;
  /** No chat on screen: the streamed text stops. */
  close(): void;
  /** The page before the oldest message held; nothing while one is loading or when there is none. */
  loadOlder(key: ProjectKey): void;
  /**
   * Sends the person's message. `clientRequestId` is the composed message's own (one per message, reused on every
   * retry); minted when absent. Its row shows at once and settles on the hub's echo. With no link it is queued, and
   * goes under the same id when the link is back.
   */
  /**
   * `attachments`: what attachment_put stored, so the pending row shows them before the hub's copy. `now` (⌘Enter):
   * a working lead stops its running step for it.
   */
  send(
    key: ProjectKey,
    input: { text: string; attachments?: readonly AttachmentRef[]; now?: boolean; replyTo?: ChatReplyTo; skills?: readonly string[]; mentions?: readonly ChatMention[]; chips?: ChatSend["chips"] },
    clientRequestId?: string,
  ): Promise<SendOutcome>;
  /**
   * Shows the person's message as sending while a file of it still uploads, under `clientRequestId`, with the files up
   * so far; nothing is called. `names`: with no words, the files still to come, which the row shows. `release` sends it once all are up, `discard` takes it back.
   */
  hold(
    key: ProjectKey,
    input: Parameters<ChatActions["send"]>[1],
    clientRequestId: string,
    names?: readonly string[],
  ): void;
  /** A held message's files are all up: it goes with them, in its place. Undefined when it was taken back meanwhile. */
  release(key: ProjectKey, clientRequestId: string, attachments: readonly AttachmentRef[]): Promise<SendOutcome | undefined>;
  /** A held message whose writer's sign-in ended while its files uploaded: kept for them, as not sent. */
  cut(key: ProjectKey, clientRequestId: string): void;
  /** Sends a row again under its own id. */
  retry(key: ProjectKey, clientRequestId: string): Promise<SendOutcome | undefined>;
  discard(key: ProjectKey, clientRequestId: string): void;
  /** Asks once per connection whether the hub can stop a lead (DataState.chatStop). */
  probeStop(): void;
  /** Stops the lead's turn now; the chat's own events then say it stopped. */
  stop(key: ProjectKey): Promise<StopOutcome>;
  /**
   * Opens the chat at message `messageId` (a search hit, a pin): held already, nothing to read; else a window read
   * around it (chat.ts), which joins the chat once it reaches it. Resolves once it can be shown, or with why not.
   */
  jump(key: ProjectKey, messageId: string): Promise<HubError | undefined>;
  /** The page before or after a window's messages; one that reaches the chat joins it. */
  pageWindow(key: ProjectKey, older: boolean): void;
  /** Back to the latest: the window goes. */
  leaveWindow(key: ProjectKey): void;
}

/** The messages a window reads around its message. */
export const WINDOW_PAGE = 50;
/** The pages a window is read again in after a reconnect; one paged past that goes back to the chat's latest. */
const WINDOW_REREADS = 4;

const TRANSIENT = new Set(["timeout", "offline", "disconnected"]);

/** The app's IANA zone, for chat_send's `tz`; nothing when the runtime can't say. */
const zone = (): { tz?: string } => {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return tz ? { tz } : {};
};

const mentionInputs = (mentions: readonly ChatMention[]): ChatMentionInput[] =>
  mentions.map((m): ChatMentionInput => (m.kind === "bot" ? { kind: "bot", machineId: m.machineId, projectId: m.projectId } : { kind: "person", personId: m.personId }));

export const refOf = (key: ProjectKey) => {
  const at = key.indexOf("/");
  return { machineId: key.slice(0, at), projectId: key.slice(at + 1) };
};

export const createChatActions = (
  store: DataStore,
  call: Call,
  subscribe: (key: ProjectKey | null) => void,
  now: () => number = Date.now,
) => {
  const update = (f: (s: DataState) => Partial<DataState>) => store.setState((s) => ({ ...s, ...f(s) }));
  const opened = new Set<ProjectKey>();
  /** The generation each chat's latest-page read is for: a read for an older one doesn't hold up a newer one. */
  const loading = new Map<ProjectKey, number>();
  let focused: ProjectKey | null = null;

  const fold = (key: ProjectKey, out: ChatHistoryOutput, direction: "latest" | "older") =>
    update((s) => {
      const sends = s.chatSends[key];
      // A message whose event overtook the page keeps its seq: the page never takes back the sidebar's unread mark.
      const seen = s.chatStates[key]?.lastSeq ?? 0;
      return {
        chats: { ...s.chats, [key]: applyHistory(chatOf(s, key), out, direction) },
        chatStates: { ...s.chatStates, [key]: seen > out.state.lastSeq ? { ...out.state, lastSeq: seen } : out.state },
        chatSends: sends === undefined ? s.chatSends : { ...s.chatSends, [key]: settleSends(sends, out.messages) },
      };
    });

  const readLatest = async (key: ProjectKey) => {
    const { generation, deletedBy } = store.getState();
    // A deleted bot's page is empty: what was read stays on screen instead.
    if (deletedBy?.[key] !== undefined || loading.get(key) === generation) return;
    loading.set(key, generation);
    // The chat is there from now: what streams and lands while the page is out is kept, and the page merges with
    // it (newer copy wins), so a reply finished meanwhile never goes back to the page's older streaming copy. Asked
    // again (Retry): the last failure no longer stands while this read is out.
    const held = store.getState().chats[key];
    if (held === undefined || held.error !== undefined) update((s) => ({ chats: { ...s.chats, [key]: { ...chatOf(s, key), error: undefined } } }));
    const r = await call("chat_history", { projectRef: refOf(key), limit: CHAT_PAGE });
    if (loading.get(key) === generation) loading.delete(key);
    // An answer for a connection that's gone: the new one's own read replaces it (onState started it).
    if (store.getState().generation !== generation) return;
    if (r.ok) fold(key, r.output, "latest");
    // Not a gap any more either: the next one reads again.
    else update((s) => ({ chats: { ...s.chats, [key]: { ...chatOf(s, key), error: r.error, gap: false } } }));
  };

  /** One message an event named without carrying it. */
  const readOne = async (key: ProjectKey, seq: number) => {
    const generation = store.getState().generation;
    const r = await call("chat_history", { projectRef: refOf(key), after: seq - 1, limit: 1 });
    if (store.getState().generation !== generation || !r.ok) return;
    update((s) => {
      const chat = chatOf(s, key);
      const read = { ...s, chats: { ...s.chats, [key]: { ...chat, missing: chat.missing.filter((x) => x !== seq) } } };
      return r.output.messages.reduce<DataState>((state, message) => withChatMessage(state, key, message), read);
    });
  };

  /** Reads the latest page of a chat not read on this connection; not while a restart's held view waits for the link. */
  const readIfStale = (key: ProjectKey) => {
    opened.add(key);
    const s = store.getState();
    if (!s.fresh || s.hub.phase !== "live") return;
    if (!chatOf(s, key).loaded) void readLatest(key);
    if (s.chatWindows?.[key]?.held === true) void rereadWindow(key);
  };

  /** Releases deeply paged history from a chat the person switched away from, keeping its latest page instant on return. */
  const trimAway = (key: ProjectKey) => {
    const chat = store.getState().chats[key];
    if (chat === undefined || chat.loadingOlder || chat.messages.length <= CHAT_PAGE * 2) return;
    update((s) => {
      const cur = s.chats[key];
      if (cur === undefined || cur.loadingOlder || cur.messages.length <= CHAT_PAGE * 2) return {};
      return {
        chats: {
          ...s.chats,
          [key]: { ...cur, messages: cur.messages.slice(-CHAT_PAGE), hasOlder: true },
        },
      };
    });
  };

  const open: ChatActions["open"] = (key) => {
    if (focused !== key) {
      const prev = focused;
      focused = key;
      subscribe(key);
      if (prev !== null) trimAway(prev);
    }
    readIfStale(key);
  };

  const close: ChatActions["close"] = () => {
    if (focused === null) return;
    focused = null;
    subscribe(null);
  };

  const loadOlder: ChatActions["loadOlder"] = (key) => {
    const s = store.getState();
    const chat = chatOf(s, key);
    const oldest = chat.messages[0];
    if (!s.fresh || s.hub.phase !== "live" || !chat.loaded || !chat.hasOlder || chat.loadingOlder || oldest === undefined) return;
    update((st) => ({ chats: { ...st.chats, [key]: { ...chatOf(st, key), loadingOlder: true } } }));
    const generation = s.generation;
    void call("chat_history", { projectRef: refOf(key), before: oldest.seq, limit: CHAT_PAGE }).then((r) => {
      if (store.getState().generation !== generation) return;
      if (r.ok) fold(key, r.output, "older");
      else update((st) => ({ chats: { ...st.chats, [key]: { ...chatOf(st, key), loadingOlder: false, error: r.error } } }));
    });
  };

  const rowOf = (key: ProjectKey, id: string) => store.getState().chatSends[key]?.find((r) => r.clientRequestId === id);
  const putRow = (key: ProjectKey, row: ChatSend) =>
    update((s) => ({ chatSends: { ...s.chatSends, [key]: upsertSend(s.chatSends[key] ?? [], row) } }));
  const discard = (key: ProjectKey, id: string) => {
    update((s) => ({ chatSends: { ...s.chatSends, [key]: (s.chatSends[key] ?? []).filter((r) => r.clientRequestId !== id) } }));
    void held.next(key);
  };

  /** One chat_send for a row under its own id; a timeout is retried once before it is called unanswered. */
  const sendRow = async (key: ProjectKey, row: ChatSend): Promise<void> => {
    // No link to send it on: it waits, and the next snapshot sends it (onState).
    if (store.getState().hub.phase !== "live") return putRow(key, parked(row));
    putRow(key, row);
    let generation = store.getState().generation;
    const input: ChatSendInput = {
      projectRef: refOf(key),
      text: row.text,
      clientRequestId: row.clientRequestId,
      ...(row.attachments.length === 0 ? {} : { attachments: row.attachments.map((a) => a.attachmentId) }),
      ...(row.now === true ? { now: true } : {}),
      ...(row.replyTo === undefined ? {} : { replyTo: row.replyTo }),
      ...(row.skills !== undefined && row.skills.length > 0 ? { skills: [...row.skills] } : {}),
      ...(row.mentions !== undefined && row.mentions.length > 0 ? { mentions: mentionInputs(row.mentions) } : {}),
      ...(row.chips?.length ? { chips: [...row.chips] } : {}),
      ...(row.by === undefined ? {} : { by: row.by }),
      // The person's zone, so their lead reads when they wrote on their clock and schedules in it.
      ...zone(),
    };
    for (let attempt = 0; ; attempt++) {
      // Someone else signed in while it was tried: it waits for its writer.
      const now = rowOf(key, row.clientRequestId) ?? row;
      if (mineOf([now], store.getState().me).length === 0) return putRow(key, parked(now));
      const r = await call("chat_send", attempt > 0 || row.reached === true || row.restored === true ? { ...input, again: true } : input);
      if (!r.ok && r.error.code === "timeout" && attempt === 0) continue;
      // Cut off by a drop the link already came back from: that reconnect's resend has passed, so go again now.
      const st = store.getState();
      if (!r.ok && r.error.code === "disconnected" && st.hub.phase === "live" && st.generation !== generation) {
        generation = st.generation;
        continue;
      }
      if (r.ok) {
        const { message, leadWaiting } = r.output;
        update((s) => {
          const chat = s.chats[key];
          const next =
            chat !== undefined && (chat.loaded || chat.cached === true)
              ? mergeOwn(
                  leadWaiting === undefined ? chat : { ...chat, leadWaiting: { ...chat.leadWaiting, [message.messageId]: leadWaiting } },
                  message,
                )
              : undefined;
          return {
            chats: next === undefined ? s.chats : { ...s.chats, [key]: next },
            chatSends: { ...s.chatSends, [key]: (s.chatSends[key] ?? []).filter((x) => x.clientRequestId !== row.clientRequestId) },
          };
        });
        return;
      }
      const result: CallResult = { ok: false, error: r.error };
      const current = rowOf(key, row.clientRequestId);
      // The echo settled it while the call was out (or it was discarded): nothing left to say.
      if (current === undefined) return;
      const next = afterCall(current, result);
      if (next !== undefined) putRow(key, next);
      return;
    }
  };

  /** The snapshot under which an older workspace was asked who is signed in, and whether it has answered. */
  let asked: number | undefined;
  let told = false;
  const ask = (generation: number): void =>
    void call("hub_info", {}).then((r) => {
      // Another snapshot since, whose own question replaces this one: asked here if nothing has yet.
      if (store.getState().generation !== generation) return asked === generation ? resendAll() : undefined;
      if (r.ok) {
        told = true;
        update(() => ({ me: r.output.me?.personId }));
        return resendAll();
      }
      // A failure says nothing about who it is, so all stays as it is. The link went with it: the next snapshot asks.
      if (r.error.code !== "disconnected" && r.error.code !== "offline") setTimeout(ask, ASK_AGAIN_MS, generation);
    });
  const holds = (key: string, row: ChatSend): boolean => {
    const s = store.getState();
    if (s.me !== undefined || !isBehind(s.chatSends[key], row)) return false;
    if (!s.fresh || s.hub.phase !== "live") return true;
    if (asked !== s.generation) {
      asked = s.generation;
      told = false;
      ask(asked);
    }
    return !told;
  };
  const held = holdSends({ rows: (key) => mineOf(store.getState().chatSends[key], store.getState().me), put: putRow, send: sendRow, holds });
  /** What waits for whoever is signed in goes, each chat's in order. */
  const resendAll = (pick = toResend) => {
    const s = store.getState();
    if (s.fresh && s.hub.phase === "live") for (const [key, rows] of Object.entries(s.chatSends)) held.resend(key, pick(mineOf(rows, s.me)));
  };

  /** The message goes now, or after those of its chat before it. */
  const sendInOrder = async (key: ProjectKey, row: ChatSend): Promise<SendOutcome> => {
    await held.send(key, row, store.getState().hub.phase === "live");
    const left = rowOf(key, row.clientRequestId);
    return left === undefined ? "sent" : left.state.t === "failed" ? "failed" : "pending";
  };

  const rowFor = (id: string, input: Parameters<ChatActions["send"]>[1], by = store.getState().me): ChatSend => ({
    clientRequestId: id,
    text: input.text,
    attachments: input.attachments ?? [],
    at: new Date(now()).toISOString(),
    state: { t: "sending" },
    ...(input.now === true ? { now: true } : {}),
    ...(input.replyTo === undefined ? {} : { replyTo: input.replyTo }),
    ...(input.skills !== undefined && input.skills.length > 0 ? { skills: input.skills } : {}),
    ...(input.mentions !== undefined && input.mentions.length > 0 ? { mentions: input.mentions } : {}),
    ...(input.chips?.length ? { chips: input.chips } : {}),
    ...(by === undefined ? { unnamed: keyOf(store.getState().hub) } : { by }),
  });

  const hold: ChatActions["hold"] = (key, input, clientRequestId, names) =>
    putRow(key, { ...rowFor(clientRequestId, input), uploading: true, ...(names === undefined ? {} : { names }) });

  const release: ChatActions["release"] = async (key, id, attachments) => {
    const uploaded = rowOf(key, id);
    if (uploaded?.uploading !== true) return undefined;
    const { uploading: _, names: __, ...row } = uploaded;
    return sendInOrder(key, { ...row, attachments });
  };

  const cut: ChatActions["cut"] = (key, id) => {
    const row = rowOf(key, id);
    if (row?.uploading === true) putRow(key, uploadCut(row, "the sign-in ended"));
  };

  const send: ChatActions["send"] = async (key, input, clientRequestId) => {
    const id = clientRequestId ?? crypto.randomUUID();
    return sendInOrder(key, rowOf(key, id) ?? rowFor(id, input));
  };

  const retry: ChatActions["retry"] = async (key, id) => {
    const row = rowOf(key, id);
    return row !== undefined && row.state.t !== "sending" ? sendInOrder(key, row) : undefined;
  };

  // Every snapshot sends the queued rows; after a real loss (a phase other than live), the cut-off ones too, all
  // under their own ids. Every snapshot reads the chat on screen again (what it holds is the last connection's), but a
  // resumed one, whose chats stay loaded. The others opened before keep what they held, shown as last known, and read
  // again as they open: a reconnect is one read, not one per chat opened since the app started.
  // Gaps and messages too big for their event are read as they show up.
  let lost = false;
  const onState = (prev: DataState, next: DataState) => {
    if (next.hub.phase !== prev.hub.phase && next.hub.phase !== "live") lost = true;
    if (next.generation !== prev.generation) {
      // Forget, or another hub paired: nothing held is left, and nothing is read or sent until its snapshot.
      if (!next.fresh) return;
      // A resumed reconnect kept the chats loaded: the replayed events bring what they missed.
      if (focused !== null && next.chats[focused]?.loaded !== true) void readLatest(focused);
      if (focused !== null && next.chatWindows?.[focused]?.held === true) void rereadWindow(focused);
      resendAll(lost ? toResend : queued);
      lost = false;
      return;
    }
    // An older workspace says who a new key is only now (hub_info): what waited for them goes.
    if (next.me !== prev.me) resendAll();
    for (const key of opened) {
      const chat = next.chats[key];
      const before = prev.chats[key];
      if (chat === undefined || chat === before) continue;
      if (chat.gap === true && before?.gap !== true) void readLatest(key);
      for (const seq of chat.missing) if (before?.missing.includes(seq) !== true) void readOne(key, seq);
    }
  };

  /** The rows a copy brought back only after the snapshot (cache.ts) go now. */
  const resendRestored = () => resendAll(queued);

  // Untyped by name for the probe's empty input, which the hub refuses as invalid; the stop itself is typed.
  const stopCall = (input: ChatStopInput | Record<string, never>) =>
    (call as unknown as RawCall)("chat_stop", input) as Promise<{ readonly ok: true; readonly output: ChatStopOutput } | { readonly ok: false; readonly error: HubError }>;

  let probing: number | undefined;
  const probeStop: ChatActions["probeStop"] = () => {
    const s = store.getState();
    if (!s.fresh || s.chatStop !== undefined || probing === s.generation) return;
    const generation = s.generation;
    probing = generation;
    // An empty input runs nothing: a hub with the tool refuses it as invalid, one without says it has no such tool.
    void stopCall({}).then((r) => {
      if (store.getState().generation !== generation) return;
      // A key that may not stop leads (forbidden) has no Stop either. A link that dropped asks again on the next
      // connection, not before.
      if (r.ok || r.error.code === "invalid") update(() => ({ chatStop: true }));
      else if (!TRANSIENT.has(r.error.code)) update(() => ({ chatStop: false }));
    });
  };

  const stop: ChatActions["stop"] = async (key) => {
    const generation = store.getState().generation;
    const r = await stopCall({ projectRef: refOf(key), clientRequestId: crypto.randomUUID() });
    if (r.ok) {
      // Newer hubs emit `chat.activity` (`endsWait: true`) and omit `message`; older hubs still return a message.
      const { message } = r.output;
      const atMs = now() + (store.getState().live.skewMs ?? 0);
      update((st) => {
        if (st.generation !== generation) return {};
        const chat = st.chats[key];
        const nextWait = { chatWaitEnds: { ...st.chatWaitEnds, [key]: Math.max(st.chatWaitEnds?.[key] ?? 0, atMs) } };
        if (message !== undefined && message.seq > 0 && chat !== undefined && (chat.loaded || chat.cached === true)) {
          return { ...nextWait, chats: { ...st.chats, [key]: mergeOwn(chat, message) } };
        }
        return nextWait;
      });
      return { t: r.output.stopped ? "stopped" : "idle" };
    }
    if (lacksTool(r.error)) {
      if (store.getState().generation === generation) update(() => ({ chatStop: false }));
      return { t: "unsupported" };
    }
    // This key may not stop leads: Stop goes, and the composer says why once.
    if (r.error.code === "forbidden" && store.getState().generation === generation) update(() => ({ chatStop: false }));
    return { t: "failed", error: r.error };
  };

  const windows = (st: DataState) => st.chatWindows ?? {};
  /** `w` as `key`'s window, or joined to its chat when it reaches it. */
  const putWindow = (key: ProjectKey, w: ChatWindow | undefined) =>
    update((st) => {
      const rest = Object.fromEntries(Object.entries(windows(st)).filter(([k]) => k !== key));
      if (w === undefined) return { chatWindows: rest };
      const chat = chatOf(st, key);
      if (windowJoins(w, chat)) return { chatWindows: rest, chats: { ...st.chats, [key]: joinWindow(chat, w) } };
      return { chatWindows: { ...rest, [key]: w } };
    });

  /** Reads a window kept through a reconnect again, first message to last, in place; one that can't be goes. */
  const rereading = new Map<ProjectKey, number>();
  const rereadWindow = async (key: ProjectKey): Promise<void> => {
    const { generation } = store.getState();
    const w = windows(store.getState())[key];
    const first = w?.messages[0]?.seq;
    const last = w?.messages.at(-1)?.seq;
    if (first === undefined || last === undefined || rereading.get(key) === generation) return;
    rereading.set(key, generation);
    const got: ChatMessage[] = [];
    let after = first - 1;
    let moreAfter = true;
    for (let page = 0; page < WINDOW_REREADS && moreAfter && after < last; page++) {
      const r = await call("chat_history", { projectRef: refOf(key), after, limit: CHAT_PAGE });
      if (store.getState().generation !== generation) return;
      // Cut off again: it stays as last known, and the next connection reads it.
      if (!r.ok && (r.error.code === "disconnected" || r.error.code === "offline")) return;
      if (!r.ok || r.output.messages.length === 0) break;
      got.push(...r.output.messages);
      after = Math.max(...r.output.messages.map((m) => m.seq));
      moreAfter = r.output.moreAfter;
    }
    const now = windows(store.getState())[key];
    // Left meanwhile, or opened at another message, which read it on this connection.
    if (now?.held !== true) return;
    if (after < last && moreAfter) return putWindow(key, undefined);
    const { held: _, ...kept } = now;
    putWindow(key, pageWindow(kept, { messages: got, moreBefore: false, moreAfter }, false));
  };

  const jump: ChatActions["jump"] = async (key, messageId) => {
    const s = store.getState();
    if (holdsMessage(chatOf(s, key), messageId) || windows(s)[key]?.messages.some((m) => m.messageId === messageId) === true) {
      // Held already: a window elsewhere goes, so it shows in the chat.
      if (windows(s)[key] !== undefined && holdsMessage(chatOf(s, key), messageId)) putWindow(key, undefined);
      return undefined;
    }
    const generation = s.generation;
    const r = await call("chat_history", { projectRef: refOf(key), around: messageId, limit: WINDOW_PAGE });
    if (store.getState().generation !== generation) return undefined;
    if (!r.ok) return r.error;
    putWindow(key, openWindow(messageId, r.output));
    return undefined;
  };

  const pageWindowOf: ChatActions["pageWindow"] = (key, older) => {
    const s = store.getState();
    const w = windows(s)[key];
    const edge = older ? w?.messages[0] : w?.messages.at(-1);
    if (w === undefined || edge === undefined || (older ? !w.hasOlder || w.loadingOlder : !w.hasNewer || w.loadingNewer)) return;
    update((st) => {
      const now = windows(st)[key];
      return now === undefined ? {} : { chatWindows: { ...windows(st), [key]: older ? { ...now, loadingOlder: true } : { ...now, loadingNewer: true } } };
    });
    const generation = s.generation;
    void call("chat_history", { projectRef: refOf(key), ...(older ? { before: edge.seq } : { after: edge.seq }), limit: CHAT_PAGE }).then((r) => {
      const now = windows(store.getState())[key];
      if (store.getState().generation !== generation || now === undefined) return;
      if (r.ok) putWindow(key, pageWindow(now, r.output, older));
      else putWindow(key, { ...now, loadingOlder: false, loadingNewer: false });
    });
  };

  const actions: ChatActions = {
    open,
    prefetch: readIfStale,
    close,
    loadOlder,
    send,
    hold,
    release,
    cut,
    retry,
    discard,
    probeStop,
    stop,
    jump,
    pageWindow: pageWindowOf,
    leaveWindow: (key) => putWindow(key, undefined),
  };
  /** The chat on screen, which the disk cache keeps first. */
  const focus = (): ProjectKey | null => focused;
  return { actions, onState, focus, resendRestored };
};

