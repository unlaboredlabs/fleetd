// The renderer's hub state: what main forwards (state, snapshot, events, live frames) and what calls returned,
// keyed by entity. Every change goes through the pure reducers here, so they are unit-tested without a hub.
//
// Freshness: what a window showed stays on screen through a drop and a reconnect, marked offline (as of `asOf`) while
// there is no link. A resumed snapshot (a reconnect that replays the events missed meanwhile) keeps it as current:
// those events patch and make stale what they touch. After any other, every read runs again behind what is shown and
// its answer takes the old one's place; until it lands, `held` says the answer is from before (react.tsx's
// `useNotLive`). Only another pairing starts from nothing.
import { createStore } from "zustand/vanilla";
import {
  dataField,
  eventData,
  type HubEventOf,
  type AgentLane,
  type HubEvent,
  type LaneStatus,
  type LiveFrame,
  type LiveLane,
  type Machine,
  type MachineLive,
  type HubUpdateData,
  type OrderCard,
  type ProjectRef,
  type ProjectSummary,
  type RequestKind,
  type SlotState,
  type ToolInput,
  type ToolName,
  type ToolOutput,
} from "../../../shared/contracts";
import { WAKE_QUIET_MS, type HubFrame, type HubState, type BrowserFrame } from "../../../shared/hub";
import { isChatVisible, type TransientStatus } from "../../../shared/chatActivity";
import { compareVersions } from "../../../shared/pairing";
import { applyDelta, emptyChat, heldChat, heldWindow, mergeChatUpdate, settleSends, underKey, type Chat, type ChatSend, type ChatWindow } from "./chat";
import { deleterOf, type Deleter } from "../../screens/projects/model";
import type { AgentRow, ScreenThumb } from "../../../shared/contracts";
import { CHAT_EVENTS, type ChatDelta, type ChatMessage, type ProjectChatState } from "./chat-contract";
import { ordersNamed } from "../../../shared/bots";

/** The H.264 frames kept for the decoder between two renders: a second's worth at 60 fps, far more than one render's. */
export const VIDEO_KEPT = 64;

/** "machineId/projectId". */
export type ProjectKey = string;
export const projectKey = (r: { readonly machineId: string; readonly projectId: string }): ProjectKey =>
  `${r.machineId}/${r.projectId}`;

export const settled = (status: LaneStatus): boolean => status === "done" || status === "failed" || status === "cancelled";

/** An order's detail from order_get. */
export interface OrderDetail {
  readonly lead?: AgentLane | undefined;
  /** Newest first. */
  readonly doneLanes: readonly AgentLane[];
}

export interface LiveState {
  readonly lanes: Readonly<Record<string, LiveLane>>;
  /**
   * When the feed first said each lane finished (the frame's hub time). A board card still lists a lane the feed
   * just finished, without an end time; this is its end time until the hub's own arrives, so its clock stops and its
   * check can hold for a moment before it leaves.
   */
  readonly ended: Readonly<Record<string, string>>;
  /** The tail of the message each lane is writing (the agents view's open agent). */
  readonly text: Readonly<Record<string, { readonly messageId: string; readonly text: string }>>;
  readonly machines: Readonly<Record<string, MachineLive>>;
  readonly slots?: SlotState | undefined;
  /** Hub clock minus local clock, in ms; see `applyLive`. */
  readonly skewMs?: number | undefined;
  /** The feed dropped: values stay, the UI greys them, until the next frame. */
  readonly stale: boolean;
}

export interface DataState {
  /** Which store this state is of, kept by every change: selectors memoize per store (selectors.ts). */
  readonly owner?: object;
  readonly hub: HubState;
  /**
   * What newer the paired hub serves, as its last live state said: kept while the link retries, so a view it serves
   * doesn't vanish mid-reconnect, and dropped with the pairing.
   */
  readonly features: readonly string[];
  /** The watched browser session's newest page (hub.watch): shown while it is the newest, never kept on disk. */
  readonly browserFrame?: BrowserFrame | undefined;
  /**
   * The watched session's H.264 frames since its last keyframe, in order (VIDEO_KEPT at most): the decoder takes every
   * one, where the picture takes only the newest. `dropped` is the newest seq let go past VIDEO_KEPT: a loss if the
   * decoder hadn't had it.
   */
  readonly browserVideo?: { readonly sessionId: string; readonly link?: number; readonly frames: readonly BrowserFrame[]; readonly dropped: number } | undefined;
  /** The session whose frames come on the window's own peer now (screens/sessions/rtc.ts): main's of it are dropped. */
  readonly browserRtc?: string | undefined;
  /** The watched session whose machine isn't linked this moment, and that machine: shown over its last picture until
   * its next frame. */
  readonly browserWaiting?: { readonly sessionId: string; readonly machineId: string } | undefined;
  /** Each live screen's newest picture for the Screens page (hub.thumbs), by session; never kept on disk. */
  readonly screenThumbs?: Readonly<Record<string, ScreenThumb>> | undefined;
  /**
   * A snapshot arrived since the link last went down: what the store holds is current. A hub that closed to restart
   * keeps it for RESTART_HOLD_MS, so the screens keep what they show through the few hundred ms it is away; a link
   * dialled again after a wake for WAKE_QUIET_MS, as a tailnet comes back.
   */
  readonly fresh: boolean;
  /**
   * The window's first connect is in its quiet seconds (CONNECT_QUIET_MS, from the layer's start): nothing has failed
   * and no snapshot has come, so what the cache held shows without its offline word. Over at the first snapshot, at a
   * failure, and when the seconds are up.
   */
  readonly starting: boolean;
  /** The fleetd the hub ran on its last live link (its ready frame), kept through drops. */
  readonly version?: string | undefined;
  /** The last time a link came back on a newer fleetd than the one before it, in this window: epoch ms. */
  readonly updated?: { readonly from: string; readonly to: string; readonly at: number } | undefined;
  /**
   * The hub's update going on, or its last one, as the snapshot and each `hub.update` event say it (the hub row's
   * word); undefined from a hub that never updated itself, or one from before it said.
   */
  readonly update?: HubUpdateData | undefined;
  /** Bumped by every snapshot; call results from an older generation are dropped. */
  readonly generation: number;
  /**
   * When the projects and chats held were last current (epoch ms, this computer's clock): when the link dropped, or
   * the disk cache's time. Meaningless while fresh.
   */
  readonly asOf?: number | undefined;
  /** The last event applied; older or repeated ones are ignored. */
  readonly cursor?: number | undefined;
  readonly lastEventGap?: number | undefined;
  readonly machines: Readonly<Record<string, Machine>>;
  readonly projects: Readonly<Record<ProjectKey, ProjectSummary>>;
  /** Who deleted each bot deleted since this window opened, for its chat if it is still open. */
  readonly deletedBy?: Readonly<Record<ProjectKey, Deleter>>;
  readonly slots?: SlotState | undefined;
  /**
   * Set by a reconnect that couldn't resume: every read numbered up to `reads` (DataLayer.readsStarted) answered before
   * it, so what it says may have changed since. `said`: the window had said it was offline, so its lists go on saying
   * they aren't live until each is read again; a restart too short to say so stays silent.
   */
  readonly held?: { readonly reads: number; readonly said: boolean } | undefined;
  /** Every open order the board lists, by workstreamId, as last read; undefined until a board of this pairing landed. */
  readonly orders?: Readonly<Record<string, OrderCard>> | undefined;
  readonly details: Readonly<Record<string, OrderDetail>>;
  /** Every agent across the projects (agents_list), as last read; undefined until a read of this pairing landed. */
  readonly agents?: readonly AgentRow[] | undefined;
  /** The latest events, oldest first. */
  readonly events: readonly HubEvent[];
  /** The latest events naming each order, oldest first: the time view's. */
  readonly orderEvents: Readonly<Record<string, readonly HubEvent[]>>;
  readonly live: LiveState;
  /** Each opened project's lead chat; a snapshot keeps what it showed (`cached`) until it is reread. */
  readonly chats: Readonly<Record<ProjectKey, Chat>>;
  /** The person's messages not yet settled by the hub. Theirs, not the hub's: kept across reconnects. */
  readonly chatSends: Readonly<Record<ProjectKey, readonly ChatSend[]>>;
  /** A chat opened far back (a search hit, a pin), until it joins the chat or the person goes back to the latest. */
  readonly chatWindows?: Readonly<Record<ProjectKey, ChatWindow>> | undefined;
  /** Per project: whether its lead waits on the person, and whether it works. */
  readonly chatStates: Readonly<Record<ProjectKey, ProjectChatState>>;
  /**
   * Per project: when its lead was last seen to stop working (hub epoch ms, the event's time), so a turn that ended
   * without a reply ends the bot's wait in the reply's place too (shared/wake.ts waitingFor). Kept across reconnects.
   */
  readonly chatTurnEnds?: Readonly<Record<ProjectKey, number>> | undefined;
  /**
   * Per project: when a wait-ending activity (`chat.activity` with `endsWait: true`, or Stop) last ended a wait
   * (hub epoch ms), so the bot leaves the reply's place even before the next `chat.waiting` arrives.
   */
  readonly chatWaitEnds?: Readonly<Record<ProjectKey, number>> | undefined;
  /** Per project: the latest live `chat.activity` event, shown transiently under the lead's bubble. */
  readonly chatActivity?: Readonly<Record<ProjectKey, TransientStatus>> | undefined;
  /** Whether this hub can stop a lead mid-turn (chat_stop); undefined until asked, again on each connection. */
  readonly chatStop?: boolean | undefined;
  /**
   * The open requests as last read (the whole fleet's requests_list), only what the sidebar's marks count. Kept
   * across drops, reconnects and in the disk cache, like the projects: held rows show their marks as last known.
   */
  readonly openRequests?: readonly OpenRequest[] | undefined;
  /** Who you are on this hub (HubState's `me`, or hub_info's on an older one): what waits on someone else marks nothing here. Undefined until known. */
  readonly me?: string | undefined;
}

export interface OpenRequest {
  readonly projectRef: ProjectRef;
  readonly kind: RequestKind;
  readonly state: "open";
  /** The person it waits on; absent from an older hub, or a cache from before it said. */
  readonly for?: { readonly personId: string } | undefined;
}

/** How long what the screens show counts as current after the hub closed to restart: a hub is back within a second, a
 * slow one past this is shown as offline. */
export const RESTART_HOLD_MS = 10_000;

const RECENT_EVENTS = 200;
const ORDER_EVENTS = 100;
/** Orders whose event lines are kept; the least recently active goes first. */
const ORDERS_WITH_EVENTS = 100;
const TEXT_TAIL = 2000;

/** The pictures the page can show at once, newest kept: more than a page of screens, never more. */
const THUMBS_KEPT = 48;

/** `thumb` in place of its screen's last picture; past THUMBS_KEPT, the oldest go. */
export const withThumb = (thumbs: Readonly<Record<string, ScreenThumb>> | undefined, thumb: ScreenThumb): Readonly<Record<string, ScreenThumb>> => {
  const next = { ...thumbs, [thumb.sessionId]: thumb };
  const all = Object.values(next);
  if (all.length <= THUMBS_KEPT) return next;
  const kept = all.sort((a, b) => b.at.localeCompare(a.at)).slice(0, THUMBS_KEPT);
  return Object.fromEntries(kept.map((t) => [t.sessionId, t]));
};

const emptyLive: LiveState = { lanes: {}, ended: {}, text: {}, machines: {}, stale: true };

export const initialState = (): DataState => ({
  owner: {},
  hub: { phase: "connecting", hub: "", attempt: 0 },
  features: [],
  fresh: false,
  starting: false,
  generation: 0,
  machines: {},
  projects: {},
  details: {},
  events: [],
  orderEvents: {},
  live: emptyLive,
  chats: {},
  chatSends: {},
  chatStates: {},
});

/** A snapshot of this pairing came in this window: what the store holds is this hub's, current or last known. */
export const known = (s: Pick<DataState, "fresh" | "cursor">): boolean => s.fresh || s.cursor !== undefined;

/** What a frame asks of the query layer besides the state change. */
export interface Effects {
  /** A new snapshot: refetch everything. */
  readonly refetchAll?: boolean;
  /** A reconnect resumed after the last event applied: only reads that failed or never landed go out again. */
  readonly resumed?: boolean;
}

const byId = <T>(items: readonly T[], id: (item: T) => string): Record<string, T> =>
  Object.fromEntries(items.map((item) => [id(item), item]));

const pushCapped = <T>(list: readonly T[], item: T, cap: number): readonly T[] =>
  list.length < cap ? [...list, item] : [...list.slice(list.length - cap + 1), item];

/** The last `max` UTF-16 units, never splitting a surrogate pair. */
const tail = (text: string, max: number): string => {
  if (text.length <= max) return text;
  let from = text.length - max;
  const code = text.charCodeAt(from);
  if (code >= 0xdc00 && code <= 0xdfff) from += 1;
  return text.slice(from);
};

/** The app was unpaired, or now dials another hub; the window's first state (no hub yet) changes nothing. */
export const pairingChanged = (before: HubState, after: HubState): boolean =>
  after.phase === "unpaired" || (before.phase !== "unpaired" && before.hub !== "" && before.hub !== after.hub);

/** HubState's `me` and `key`. */
export const whoOf = (hub: HubState): string | undefined => (hub.phase === "unpaired" ? undefined : hub.me);
export const keyOf = (hub: HubState): string | undefined => (hub.phase === "unpaired" ? undefined : hub.key);

export const applyFrame = (s: DataState, frame: HubFrame, nowMs: number): [DataState, Effects] => {
  switch (frame.t) {
    case "state": {
      // Forget, or another hub paired: everything held was the old pairing's, the person's queued messages included.
      // None of it may show beside, be written as, or be sent to another hub (a new generation drops calls in flight).
      if (pairingChanged(s.hub, frame.state)) return [{ ...initialState(), hub: frame.state, generation: s.generation + 1 }, {}];
      const live = frame.state.phase === "live";
      // The hub closed to restart, or the computer woke: what is held stays current for a while, and only then is marked
      // as of the close or the wake.
      const away = frame.state.phase === "connecting" || frame.state.phase === "retrying" ? frame.state : undefined;
      const restarting = away?.restarting;
      const waking = away?.waking;
      const fresh =
        s.fresh &&
        (live || (restarting !== undefined && nowMs - restarting < RESTART_HOLD_MS) || (waking !== undefined && nowMs - waking < WAKE_QUIET_MS));
      // Whose key it is: the messages waiting here are their writer's alone (chat.ts mineOf).
      const who = whoOf(frame.state);
      const key = keyOf(frame.state);
      const version = frame.state.phase === "live" ? (frame.state.version ?? s.version) : s.version;
      // Back on a newer build: an update went in (by this window, another, or the hub's own automatic one).
      const updated = s.version !== undefined && version !== undefined && compareVersions(version, s.version) === 1 ? { from: s.version, to: version, at: nowMs } : s.updated;
      return [
        {
          ...s,
          hub: frame.state,
          me: who ?? (keyOf(s.hub) === key ? s.me : undefined),
          chatSends: underKey(s.chatSends, key, who),
          features: frame.state.phase === "live" ? (frame.state.features ?? []) : s.features,
          fresh,
          // Up but not yet read (live, its snapshot on the way) is still the first connect: only a failure ends it here.
          starting: s.starting && (frame.state.phase === "connecting" || frame.state.phase === "live"),
          asOf: s.fresh && !fresh ? (restarting ?? waking ?? nowMs) : s.asOf,
          version,
          updated,
          live: live ? s.live : { ...s.live, stale: true },
        },
        {},
      ];
    }
    case "snapshot": {
      const snap = frame.snapshot;
      // Resumed onto what this window already had: the events after its cursor come next and bring the rest.
      if (frame.resumed === true && s.cursor !== undefined) {
        return [
          {
            ...s,
            fresh: true,
            starting: false,
            generation: s.generation + 1,
            machines: byId(snap.machines, (m) => m.machineId),
            projects: byId(snap.projects, projectKey),
            slots: snap.slots,
            chatStates: byId(snap.chats ?? [], (c) => projectKey(c.projectRef)),
            // A hub sends null for none.
            update: snap.update ?? undefined,
          },
          { resumed: true },
        ];
      }
      return [
        {
          ...s,
          fresh: true,
          starting: false,
          generation: s.generation + 1,
          cursor: snap.cursor,
          lastEventGap: s.cursor === snap.cursor ? s.lastEventGap : snap.cursor,
          machines: byId(snap.machines, (m) => m.machineId),
          projects: byId(snap.projects, projectKey),
          slots: snap.slots,
          // The orders, the agents and the details stay as last read until their reads land again.
          chats: heldChats(s.chats),
          chatWindows: heldWindows(s.chatWindows),
          chatStates: byId(snap.chats ?? [], (c) => projectKey(c.projectRef)),
          chatActivity: undefined,
          // A hub that can stop a lead still can (one that can't any more says so to the stop itself); one that couldn't
          // may have been updated.
          chatStop: s.chatStop === true ? true : undefined,
          update: snap.update ?? undefined,
        },
        { refetchAll: true },
      ];
    }
    case "event":
      return [applyEvent(s, frame.event, nowMs), {}];
    case "chat_delta":
      return [applyChatDelta(s, frame.delta, nowMs + (s.live.skewMs ?? 0)), {}];
    case "browser_frame": {
      const f = frame.frame;
      // A frame of the session it waited for: its machine is back.
      if (s.browserWaiting?.sessionId === f.sessionId) s = { ...s, browserWaiting: undefined };
      // On the window's peer, the frames main still had on their way are dropped; the first of the peer's says so.
      if (frame.rtc !== true && s.browserRtc === f.sessionId) return [s, {}];
      if (frame.rtc === true && s.browserRtc !== f.sessionId) s = { ...s, browserRtc: f.sessionId };
      // A frame older than one already shown on the same link (a slow link's) is dropped. One on another link is a node
      // that linked again (restarted, or the next server that took the screen over), counting from the start: shown.
      const shown = s.browserFrame;
      if (shown !== undefined && shown.sessionId === f.sessionId && shown.link === f.link && shown.seq >= f.seq) return [s, {}];
      if (f.h264B64 === undefined) return [{ ...s, browserFrame: f }, {}];
      const video = s.browserVideo;
      const before = video !== undefined && video.sessionId === f.sessionId && video.link === f.link ? video : { sessionId: f.sessionId, frames: [], dropped: -1 };
      // A keyframe makes those before it no longer needed.
      const frames = f.key === true ? [f] : [...before.frames, f];
      const over = Math.max(0, frames.length - VIDEO_KEPT);
      const dropped = frames[over - 1]?.seq ?? before.dropped;
      return [{ ...s, browserFrame: f, browserVideo: { sessionId: f.sessionId, ...(f.link === undefined ? {} : { link: f.link }), frames: frames.slice(over), dropped } }, {}];
    }
    case "browser_waiting":
      return [{ ...s, browserWaiting: { sessionId: frame.sessionId, machineId: frame.machineId } }, {}];
    case "screen_thumb":
      return [{ ...s, screenThumbs: withThumb(s.screenThumbs, frame.thumb) }, {}];
    // The peer's, not the store's (screens/sessions/rtc.ts).
    case "browser_rtc":
      return [s, {}];
    case "live":
      return [{ ...s, live: applyLive(s.live, frame.frame, nowMs) }, {}];
    case "error":
      return [s, {}];
  }
};

/** The chat states with `key`'s newest seq raised to `seq`; the same object when it is not newer or unknown. */
const newerSeq = (states: DataState["chatStates"], key: ProjectKey, seq: number): DataState["chatStates"] => {
  const state = states[key];
  return state === undefined || seq <= state.lastSeq ? states : { ...states, [key]: { ...state, lastSeq: seq } };
};

const heldChats = (chats: DataState["chats"]): DataState["chats"] => {
  const out: Record<ProjectKey, Chat> = {};
  for (const [key, chat] of Object.entries(chats)) {
    const held = heldChat(chat);
    if (held !== undefined) out[key] = held;
  }
  return out;
};

const heldWindows = (windows: DataState["chatWindows"]): DataState["chatWindows"] =>
  windows === undefined ? undefined : Object.fromEntries(Object.entries(windows).map(([key, w]) => [key, heldWindow(w)]));

export function withChatMessage(state: DataState, key: ProjectKey, message: ChatMessage): DataState {
  const chat = state.chats[key];
  const window = state.chatWindows?.[key];
  const updated = chat && mergeChatUpdate(chat, window, message);
  const sends = state.chatSends[key];
  const settled = sends === undefined ? undefined : settleSends(sends, [message]);
  return {
    ...state,
    chats: updated && updated.chat !== chat ? { ...state.chats, [key]: updated.chat } : state.chats,
    chatWindows: updated?.window && updated.window !== window ? { ...state.chatWindows, [key]: updated.window } : state.chatWindows,
    chatSends: settled === undefined || settled === sends ? state.chatSends : { ...state.chatSends, [key]: settled },
  };
}

/** The chat events: messages into an opened chat, the person's sends settled, the lead's waiting/working state, and transient activity status. */
const applyChatEvent = (s: DataState, event: HubEvent, nowMs: number): DataState => {
  switch (event.type) {
    case CHAT_EVENTS.message: {
      const data = eventData<"chat.message">(event as HubEventOf<"chat.message">);
      if (data === undefined) return s;
      const key = projectKey(data.projectRef);
      const message = data.message;
      // Every project's newest seq follows its visible messages, opened or not: hidden system rows and settled cards
      // never light up unread marks.
      const states = message === undefined || isChatVisible(message) ? newerSeq(s.chatStates, key, data.seq) : s.chatStates;
      const base = states === s.chatStates ? s : { ...s, chatStates: states };
      const chat = base.chats[key];
      if (message === undefined) {
        // Too big for the event: read it by seq, unless the chat already has this copy or a newer one. A card is always
        // read: its answer changes the card, not the message's state.
        const held = chat?.messages.find((m) => m.messageId === data.messageId);
        if (chat === undefined || (held !== undefined && held.state === data.state && held.item === undefined && !held.parts?.some((part) => part.block?.kind === "ask" && !part.dismissed))) return base;
        return chat.missing.includes(data.seq) ? base : { ...base, chats: { ...base.chats, [key]: { ...chat, missing: [...chat.missing, data.seq] } } };
      }
      return withChatMessage(base, key, message);
    }
    case CHAT_EVENTS.waiting: {
      const state = eventData<"chat.waiting">(event as HubEventOf<"chat.waiting">);
      if (state === undefined) return s;
      const key = projectKey(state.projectRef);
      const at = Date.parse(event.at);
      const ended = s.chatStates[key]?.leadWorking === true && !state.leadWorking && !Number.isNaN(at);
      return {
        ...s,
        chatStates: { ...s.chatStates, [key]: state },
        ...(ended ? { chatTurnEnds: { ...s.chatTurnEnds, [key]: at } } : {}),
      };
    }
    case CHAT_EVENTS.activity: {
      const data = eventData<"chat.activity">(event as HubEventOf<"chat.activity">);
      if (data === undefined) return s;
      const key = projectKey(data.projectRef);
      const parsed = Date.parse(event.at);
      const hubNow = nowMs + (s.live.skewMs ?? 0);
      const eventMs = Number.isNaN(parsed) ? hubNow : parsed;
      const status: TransientStatus = {
        seq: event.seq,
        label: data.label,
        ...(data.detail !== undefined ? { detail: data.detail } : {}),
        ...(data.kind !== undefined ? { kind: data.kind } : {}),
        ...(data.tone !== undefined ? { tone: data.tone } : {}),
        ...(data.endsWait === true ? { endsWait: true as const } : {}),
        ...(data.stop === undefined ? {} : { stop: data.stop }),
        eventMs,
        receivedAtMs: nowMs,
      };
      // Skip stale replayed quiet events (older than 30 s) so a reconnect never flashes old activity lines;
      // keep wait-ending warnings/dangers and always record waitEndedAt.
      const staleReplay = hubNow - eventMs > 30_000 && !(data.endsWait === true && (data.tone === "warning" || data.tone === "danger"));
      return {
        ...s,
        ...(staleReplay ? {} : { chatActivity: { ...s.chatActivity, [key]: status } }),
        ...(data.endsWait === true ? { chatWaitEnds: { ...s.chatWaitEnds, [key]: Math.max(s.chatWaitEnds?.[key] ?? 0, eventMs) } } : {}),
      };
    }
    default:
      return s;
  }
};

/** A streamed frame of the subscribed chat. */
export const applyChatDelta = (s: DataState, d: ChatDelta, hubNowMs: number): DataState => {
  const key = projectKey(d.projectRef);
  const chat = s.chats[key];
  if (chat === undefined) return s;
  const next = applyDelta(chat, d, hubNowMs);
  return next === chat ? s : { ...s, chats: { ...s.chats, [key]: next } };
};

/** A chat's state, created on first touch. */
export const chatOf = (s: DataState, key: ProjectKey): Chat => s.chats[key] ?? emptyChat;

const patchOrder = (s: DataState, workstreamId: string | undefined, patch: Partial<OrderCard>): DataState => {
  const card = workstreamId === undefined ? undefined : s.orders?.[workstreamId];
  if (card === undefined || workstreamId === undefined) return s;
  return { ...s, orders: { ...s.orders, [workstreamId]: { ...card, ...patch } } };
};

const withOrderEvent = (
  rings: DataState["orderEvents"],
  workstreamId: string,
  event: HubEvent,
): DataState["orderEvents"] => {
  const next = { ...rings, [workstreamId]: pushCapped(rings[workstreamId] ?? [], event, ORDER_EVENTS) };
  const keys = Object.keys(next);
  if (keys.length <= ORDERS_WITH_EVENTS) return next;
  const lastSeq = (k: string) => next[k]?.at(-1)?.seq ?? 0;
  const oldest = keys.reduce((a, b) => (lastSeq(b) < lastSeq(a) ? b : a));
  return Object.fromEntries(Object.entries(next).filter(([k]) => k !== oldest));
};

/**
 * One hub event: kept for the event lines, and patched straight into the entities it changes, so what counts open
 * asks or shows an order's state is right at once. The refetches it triggers (see `effectsOf`) then bring the rest.
 */
export const applyEvent = (s: DataState, event: HubEvent, nowMs: number = Date.now()): DataState => {
  if (s.cursor !== undefined && event.seq <= s.cursor) return s;
  const workstreamId = dataField(event, "workstreamId");
  let next: DataState = {
    ...s,
    cursor: event.seq,
    events: pushCapped(s.events, event, RECENT_EVENTS),
    // Every order the event names: a lead woken for several orders lists them in data.workstreamIds.
    orderEvents: ordersNamed(event).reduce((rings, id) => withOrderEvent(rings, id, event), s.orderEvents),
  };
  switch (event.type) {
    case "hub.update": {
      const update = eventData<"hub.update">(event as HubEventOf<"hub.update">);
      if (update !== undefined) next = { ...next, update };
      break;
    }
    case "workstream.state": {
      const state = dataField(event, "state");
      if (state !== undefined) next = patchOrder(next, workstreamId, { state: state as OrderCard["state"] });
      break;
    }
    case "workstream.done":
      next = patchOrder(next, workstreamId, { state: "done" });
      break;
    case "machine.online":
    case "machine.offline":
    case "machine.degraded":
    case "machine.linked": {
      const id = event.machineId;
      const machine = id === undefined ? undefined : next.machines[id];
      if (id !== undefined && machine !== undefined) {
        const status = event.type === "machine.online" ? "online" : event.type === "machine.offline" ? "offline" : event.type === "machine.degraded" ? "degraded" : machine.status;
        // The version its node linked on: a node an update restarted links again on the new build, after the snapshot.
        const nodeVersion = dataField(event, "nodeVersion") ?? machine.nodeVersion;
        const { degradedReason: _reason, degradedCause: _cause, ...rest } = machine;
        // Why it is degraded, as the event says it (a runner check that answered after the snapshot); none otherwise.
        const reason = status === "degraded" ? (dataField(event, "degradedReason") ?? machine.degradedReason) : undefined;
        const cause = status !== "degraded" ? undefined : event.type === "machine.degraded" ? dataField(event, "degradedCause") : machine.degradedCause;
        const why = { ...(reason === undefined ? {} : { degradedReason: reason }), ...(cause === "claude_login" ? { degradedCause: "claude_login" as const } : {}) };
        // Offline since its last heartbeat, which the event says (S5 of the Nov 26 sweep), not when this app read it.
        const lastSeenAt = (event.type === "machine.offline" ? dataField(event, "lastSeenAt") : undefined) ?? machine.lastSeenAt;
        next = { ...next, machines: { ...next.machines, [id]: { ...rest, status, nodeVersion, lastSeenAt, ...why } } };
      }
      break;
    }
    case "project.removed": {
      const by = deleterOf(event);
      if (by !== undefined && event.machineId !== undefined && event.projectId !== undefined) {
        next = { ...next, deletedBy: { ...next.deletedBy, [projectKey({ machineId: event.machineId, projectId: event.projectId })]: by } };
      }
      break;
    }
    case "machine.claude_login": {
      const id = event.machineId;
      const machine = id === undefined ? undefined : next.machines[id];
      const data = eventData<"machine.claude_login">(event as HubEventOf<"machine.claude_login">);
      if (id !== undefined && machine !== undefined && data !== undefined) next = { ...next, machines: { ...next.machines, [id]: { ...machine, claudeLogin: data.claudeLogin } } };
      break;
    }
    default:
      break;
  }
  return applyChatEvent(next, event, nowMs);
};

/**
 * One live frame. A full frame replaces every lane (lanes it leaves out are gone); a delta upserts the lanes that
 * changed, keeping a lane's sparkline when the frame omits it (absent means unchanged) but not its activity
 * (absent means nothing to say). The clock skew is the largest `at - received` since the last full frame: every
 * frame is late by its trip, so the largest is the closest to the true offset and elapsed times never run back.
 */
export const applyLive = (live: LiveState, frame: LiveFrame, nowMs: number): LiveState => {
  const at = Date.parse(frame.at);
  const seen = Number.isNaN(at) ? undefined : at - nowMs;
  const skewMs =
    seen === undefined ? live.skewMs : !frame.full && live.skewMs !== undefined ? Math.max(live.skewMs, seen) : seen;
  // A delta that names no lane (streamed text, a machine) leaves the lanes as they were, identity included, so
  // nothing that reads only lanes recomputes.
  const keepLanes = !frame.full && frame.lanes.length === 0;
  const lanes: Record<string, LiveLane> = keepLanes ? live.lanes : frame.full ? {} : { ...live.lanes };
  if (!keepLanes) {
    for (const lane of frame.lanes) {
      const spark = lane.spark ?? live.lanes[lane.laneId]?.spark;
      lanes[lane.laneId] = spark === undefined ? lane : { ...lane, spark };
    }
  }
  // Kept for lanes still in scope; a lane's first finished frame sets it. Unchanged entries keep the old object.
  let ended = live.ended;
  if (!keepLanes) {
    const next: Record<string, string> = {};
    for (const [id, lane] of Object.entries(lanes)) {
      const at = live.ended[id] ?? (settled(lane.status) ? frame.at : undefined);
      if (at !== undefined) next[id] = at;
    }
    const was = Object.keys(live.ended);
    const same = was.length === Object.keys(next).length && was.every((id) => next[id] === live.ended[id]);
    if (!same) ended = next;
  }
  const text: Record<string, { messageId: string; text: string }> = frame.full ? {} : { ...live.text };
  for (const t of frame.text ?? []) {
    const prev = text[t.laneId];
    const base = prev !== undefined && prev.messageId === t.messageId ? prev.text : "";
    text[t.laneId] = { messageId: t.messageId, text: tail(base + t.append, TEXT_TAIL) };
  }
  return {
    lanes,
    ended,
    text,
    machines: frame.machines === undefined ? live.machines : byId(frame.machines, (m) => m.machineId),
    slots: frame.slots ?? live.slots,
    skewMs,
    stale: false,
  };
};

type Ingest = {
  [T in ToolName]: { readonly tool: T; readonly input: ToolInput<T>; readonly output: ToolOutput<T> };
}[ToolName];


/**
 * cap_set's answer: the hub's slot state with the new cap or max agents, applied at once. It replaces the live
 * frame's copy too, which would otherwise keep showing the old value until the next frame.
 */
export const applySlots = (s: DataState, slots: SlotState): DataState => ({
  ...s,
  slots,
  live: s.live.slots === undefined ? s.live : { ...s.live, slots },
});

/** A call's result, folded into the entities it covers. Tools the store doesn't hold stay in the query cache. */
export const ingest = (s: DataState, call: Ingest): DataState => {
  switch (call.tool) {
    case "orders_board": {
      // The open orders only: a read that adds finished ones (Time's) keeps its own answer.
      if (call.input.includeDoneSince !== undefined) return s;
      const scope = call.input.projectRef;
      const kept = Object.values(s.orders ?? {}).filter(
        (o) => scope !== undefined && projectKey(o.projectRef) !== projectKey(scope),
      );
      return { ...s, orders: byId([...kept, ...call.output.orders], (o) => o.workstreamId) };
    }
    case "order_get": {
      const { order, lead, doneLanes } = call.output;
      const id = order.workstreamId;
      return {
        ...s,
        // Refreshes a card the board holds, never adds one: the board is open orders only, and a finished order's
        // read (Time's, the chat's for your steers) or one landing after the board dropped it must not reopen it.
        orders: s.orders === undefined || !(id in s.orders) ? s.orders : { ...s.orders, [id]: order },
        details: { ...s.details, [id]: { lead, doneLanes } },
      };
    }
    case "requests_list": {
      if (call.input.state !== "open" || call.input.projectRef !== undefined) return s;
      const openRequests = call.output.requests.map(
        (r): OpenRequest => ({ projectRef: r.projectRef, kind: r.kind, state: "open", ...(r.for ? { for: { personId: r.for.personId } } : {}) }),
      );
      return { ...s, openRequests };
    }
    case "hub_info":
      // The workspace said it on connecting, for the key in use.
      if (whoOf(s.hub) !== undefined) return s;
      return call.output.me?.personId === s.me ? s : { ...s, me: call.output.me?.personId };
    case "agents_list":
      // Whole-fleet reads only: a project's own list would drop every other project's agents.
      return call.input.projectRef === undefined ? { ...s, agents: call.output.agents } : s;
    default:
      return s;
  }
};

export const createDataStore = () => createStore<DataState>()(initialState);
export type DataStore = ReturnType<typeof createDataStore>;
