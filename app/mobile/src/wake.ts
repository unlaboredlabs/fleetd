// The bot in the reply's place on the phone, as the desktop draws it (its shared/wake.ts): from your send until the
// reply's first words show, or its lead's turn ends without one, and a cloud bot asleep with its computer, waking there
// while the computer starts. Read from the hub's state: the chat state's leadAsleep, leadWorking and leadIdleAt, the
// lead's live lane, whether your newest message has an answer, and what holds the lead up (chat_send's leadWaiting,
// Status's blocked reason); whether this turn began with a start and has no reply yet is held
// here, one record for the app, so the thread's row, the turn line and every list's bot agree. Pure, so it is
// unit-tested.
import {
  activeTransientStatus,
  askedAt,
  chatWake,
  ColdTurns,
  endedAt,
  followUpUntil,
  heldWords,
  idleWait,
  keptStop,
  latestLeadAt,
  leadWaitingFor,
  needsModel,
  pickTransientStatus,
  replied,
  START_STALE_MS,
  startOf,
  waitEndedAtOf,
  waitingFor,
  wakeOf,
  type TransientStatus,
  type Wake,
  type WakeIn,
  mineOf,
} from "./desktop";
import { oursOnly } from "./machines";
import type { Key, State } from "./store";
import { leadActivityOf, leadActivitySinceOf } from "./turn";

const cold = new ColdTurns();

/**
 * The wait in `key`'s chat now; `writing`: its lead's reply streams. Over once its reply lands (`chats`, `sends`), or
 * a turn of its lead ends after your message (`turnEnded`). `nowMs`, this device's clock: a wait for a start long past
 * shows nothing.
 */
export const wakeIn = (s: WaitState, key: Key, writing = false, nowMs = Date.now()): Wake | undefined => wakeOf(waitIn(s, key, writing, nowMs));

/**
 * The wait as the thread shows it, the bot in the reply's place (shared/wake.ts chatWake): only while your message waits
 * on a reply, never on the lead's own turns.
 */
export const chatWakeIn = (s: WaitState, key: Key, writing = false, nowMs = Date.now()): Wake | undefined => chatWake(waitIn(s, key, writing, nowMs));

type WaitState = Pick<State, "chatStates" | "leadActivity"> & Partial<Pick<State, "chats" | "sends" | "me" | "turnEnded" | "waitEnded" | "chatActivity" | "skewMs" | "hub" | "blocked" | "moved" | "leadActivitySince" | "machines">>;

/**
 * Whether `key`'s bot waits because no eligible machine is online: not while its lead moved elsewhere (Status's
 * leadMoved), and not while any eligible machine is online.
 */
export const machineOfflineFor = (s: Partial<Pick<State, "machines" | "moved">>, key: Key): boolean => {
  if (s.moved?.[key] === true) return false;
  const eligible = (s.machines ?? []).filter((m) => m.agentsMac !== true);
  return eligible.length > 0 && eligible.every((m) => m.status === "offline");
};

const waitIn = (s: WaitState, key: Key, writing: boolean, nowMs: number): WakeIn => {
  const chat = s.chatStates[key];
  const working = chat?.leadWorking === true;
  const activity = leadActivityOf(s, key);
  const messages = s.chats?.[key]?.messages;
  const landed = replied(messages) && mineOf(s.sends?.[key], s.me).length === 0;
  // One of yours on its way was asked just now: its own time comes with the hub's copy.
  const sending = mineOf(s.sends?.[key], s.me).some((r) => r.state.t !== "failed");
  const asked = sending ? undefined : askedAt(messages);
  // Off the hub, whether the lead started can't be known: only a start already seen shows.
  const waiting = s.hub?.phase === "live" && waitingFor(messages, sending);
  const newest = messages?.findLast((m) => m.author === "human" || m.author === "lead");
  const leadWaiting = newest?.author === "human" ? leadWaitingFor(newest, s.chats?.[key]?.leadWaiting?.[newest.messageId]) : undefined;
  const stale = asked !== undefined && nowMs + (s.skewMs ?? 0) - asked >= START_STALE_MS;
  const ended = endedAt(chat?.leadIdleAt, s.turnEnded?.[key]);
  const waitEndedAt = waitEndedAtOf(chat?.waitEndedAt, s.waitEnded?.[key]);
  // A quiet turn on your message: the hub asks the lead again, due until FOLLOW_UP_MS on the hub's clock.
  const followUpBy = followUpUntil(messages, asked, ended, waitEndedAt);
  return {
    asleep: chat?.leadAsleep === true,
    working,
    activity,
    activitySince: leadActivitySinceOf(s, key),
    cold: cold.see(key, working, activity, landed),
    writing,
    asked,
    waiting,
    // When the lead last stopped: the hub's word (the chat state's leadIdleAt, which a snapshot and the cache keep), or a
    // stop seen here.
    endedAt: ended,
    waitEndedAt,
    followUp: followUpBy !== undefined && nowMs + (s.skewMs ?? 0) < followUpBy,
    idleKnown: chat?.leadIdleAt !== undefined,
    held: (working || writing) && needsModel(leadWaiting) ? undefined : heldWords({ leadWaiting }),
    payerWait: newest?.author === "human" ? newest.payerWait : undefined,
    orderWait: idleWait(messages, chat?.orderWait),
    blocked: heldWords({ blocked: s.blocked?.[key] }),
    blockedWhy: s.blocked?.[key],
    stale,
    // Its machine offline, its lead waiting for it: "Machine offline" in one line, not dots that keep moving (S9).
    offline: machineOfflineFor(s, key),
    ours: oursOnly(s.machines ?? []),
  };
};

/**
 * When the wait in `key`'s chat for its lead to start goes stale (this device's epoch ms): the parent that draws the
 * thread draws again then, as nothing else may change. Undefined when no such wait runs.
 */
export const staleAt = (s: Pick<State, "chatStates"> & Partial<Pick<State, "chats" | "sends" | "me" | "skewMs" | "turnEnded" | "waitEnded">>, key: Key, nowMs = Date.now()): number | undefined => {
  const chat = s.chatStates[key];
  if (chat?.leadWorking === true || mineOf(s.sends?.[key], s.me).length > 0) return undefined;
  const messages = s.chats?.[key]?.messages;
  const asked = askedAt(messages);
  if (asked === undefined || !waitingFor(messages, false)) return undefined;
  const skew = s.skewMs ?? 0;
  // The hub's ask again after a quiet turn on it stops being due first (FOLLOW_UP_MS): drawn again then too.
  const waitEndedAt = waitEndedAtOf(chat?.waitEndedAt, s.waitEnded?.[key]);
  const followUpBy = followUpUntil(messages, asked, endedAt(chat?.leadIdleAt, s.turnEnded?.[key]), waitEndedAt);
  const stale = asked + START_STALE_MS - skew;
  return followUpBy !== undefined && followUpBy - skew > nowMs ? Math.min(followUpBy - skew, stale) : stale;
};

/** The active transient `chat.activity` status (or persisted wait-ending failure notice) for `key` at `nowMs`. */
export const transientStatusIn = (s: Partial<Pick<State, "chatStates" | "chats" | "sends" | "me" | "chatActivity">>, key: Key, nowMs = Date.now()): TransientStatus | undefined => {
  const status = pickTransientStatus(s.chatActivity?.[key], s.chatStates?.[key]?.waitEndedNotice);
  if (status === undefined) return undefined;
  const messages = s.chats?.[key]?.messages;
  const sending = mineOf(s.sends?.[key], s.me).some((r) => r.state.t !== "failed");
  return activeTransientStatus(status, {
    nowMs,
    working: s.chatStates?.[key]?.leadWorking === true,
    sending,
    askedMs: askedAt(messages),
    latestLeadMs: latestLeadAt(messages),
    kept: keptStop(messages),
  });
};

/** What a bot in a list shows of it (botStateOf's `asleep` and `start`). */
export const botWake = (w: Wake | undefined): { asleep: boolean; start: "waking" | "failed" | "held" | undefined } => ({
  asleep: w?.phase === "asleep",
  start: startOf(w),
});
