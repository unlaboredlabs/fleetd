// The bot in the reply's place in its chat (shared/wake.ts): what the chat knows of it, read from the store. Its lead
// asleep (the chat state's leadAsleep), at work, and what its live lane does now; whether your newest message has an
// answer, when the lead last stopped (the chat state's leadIdleAt, or a stop seen here: the store's chatTurnEnds), and
// what holds it up (chat_send's leadWaiting, the bot blocked); whether this turn began with a start and its reply hasn't
// landed yet is held here, one record for every chat and bot, so the row in the reply's place, the typing bubble, the
// island and the bot in every list agree.
import { useEffect, useMemo, useState } from "react";
import { activeTransientStatus, keptStop, latestLeadAt, pickTransientStatus, transientStatusExpiryMs, type TransientStatus } from "../../../shared/chatActivity";
import { leadLaneId } from "../../../shared/turnWords";
import { askedAt, chatWake, checkModelHold, ColdTurns, endedAt, followUpUntil, heldWords, idleWait, leadWaitingFor, replied, START_STALE_MS, waitEndedAtOf, waitingFor, wakeOf, type Wake, type WakeIn } from "../../../shared/wake";
import { useOwnTurn } from "../../../shared/wakeHold";
import { mineOf, resendsOf, retrying } from "../../src/data/chat";
import { useCloudTeam, useData, useNoOwnMachine, useToolQuery } from "../../src/data/react";
import { selectLeadAtWork, selectLeadParked } from "../../src/data/selectors";
import type { DataState, ProjectKey } from "../../src/data/store";

const cold = new ColdTurns();
/** Status's own query (the chat's data.ts reads the same, so one cached read): whether the bot is blocked, and why. */
const ALL = {} as const;

const refOf = (key: ProjectKey) => {
  const at = key.indexOf("/");
  return { machineId: key.slice(0, at), projectId: key.slice(at + 1) };
};

const activityOf = (s: DataState, key: ProjectKey) => s.live.lanes[leadLaneId(refOf(key))]?.activity?.activity;
/** Since when it does that, hub epoch ms. */
const activitySinceOf = (s: DataState, key: ProjectKey) => {
  const at = Date.parse(s.live.lanes[leadLaneId(refOf(key))]?.activity?.since ?? "");
  return Number.isNaN(at) ? undefined : at;
};

/** One of your messages is on its way to the hub (not one it refused, nor a resend after a failed turn: resendsOf). */
const sendingTo = (s: DataState, key: ProjectKey) => {
  const sends = mineOf(s.chatSends[key], s.me);
  const again = resendsOf(sends, s.chats[key]?.messages ?? [], retrying(s.chatStates[key]));
  return sends.some((r) => r.state.t !== "failed" && !again.has(r.clientRequestId));
};

/** The hub's word on why the lead doesn't have your newest message (leadWaitingFor), until the lead writes after it. */
const newestOf = (s: DataState, key: ProjectKey) => s.chats[key]?.messages.findLast((m) => m.author === "human" || m.author === "lead");

/** The wait in `key`'s chat now, for its bot in lists and the chat's title; `writing`: its lead's reply streams. */
export function useWake(key: ProjectKey, writing = false): Wake | undefined {
  const i = useWakeIn(key, writing);
  return useMemo(() => wakeOf(i), [i]);
}

/** The wait as `key`'s chat shows it (chatWake): only while your message waits on a reply. */
export function useChatWake(key: ProjectKey, writing = false): Wake | undefined {
  const i = useWakeIn(key, writing);
  return useMemo(() => chatWake(i), [i]);
}

/**
 * Whether the lead's turn in `key`'s chat is yours (shared/wakeHold.ts ownTurn): one your message waited on, until it
 * ends. Only then does the composer show Stop; the lead's own turns change nothing over the composer. Offline, a turn
 * last known to be on your newest message (the chat opened after the link dropped) is yours too.
 */
export function useOwnTurnIn(key: ProjectKey): boolean {
  const wake = chatWake({ ...useWakeIn(key, false), orderWait: undefined }) !== undefined;
  const held = useData((s) => selectLeadAtWork(key)(s) === "held" && waitingFor(s.chats[key]?.messages, false));
  const working = useData((s) => selectLeadAtWork(key)(s) !== undefined);
  return useOwnTurn(wake || held, working);
}

/** What the wait in `key`'s chat is read from. */
function useWakeIn(key: ProjectKey, writing: boolean): WakeIn {
  const asleep = useData((s) => s.chatStates[key]?.leadAsleep === true);
  const working = useData((s) => s.fresh && (s.chatStates[key]?.leadWorking === true || selectLeadParked(key)(s)));
  const activity = useData((s) => activityOf(s, key));
  const activitySince = useData((s) => activitySinceOf(s, key));
  // Its reply landed (none of yours still on its way): the wake is over, though the lead may work on.
  const landed = useData((s) => replied(s.chats[key]?.messages) && mineOf(s.chatSends[key], s.me).length === 0);
  const sending = useData((s) => sendingTo(s, key));
  // One of yours on its way was asked just now: its own time comes with the hub's copy.
  const asked = useData((s) => (sending ? undefined : askedAt(s.chats[key]?.messages)));
  // Offline, whether the lead started can't be known: only a start already seen shows.
  const waiting = useData((s) => s.fresh && waitingFor(s.chats[key]?.messages, sending));
  // When the lead last stopped: the hub's word, kept in every state it sends, or a stop seen here.
  const idleAt = useData((s) => s.chatStates[key]?.leadIdleAt);
  const ended = useData((s) => endedAt(s.chatStates[key]?.leadIdleAt, s.chatTurnEnds?.[key]));
  const waitEndedAt = useData((s) => waitEndedAtOf(s.chatStates[key]?.waitEndedAt, s.chatWaitEnds?.[key]));
  const newest = useData((s) => newestOf(s, key));
  const leadWaiting = useData((s) => (newest?.author === "human" ? leadWaitingFor(newest, s.chats[key]?.leadWaiting[newest.messageId]) : undefined));
  const payerWait = newest?.author === "human" ? newest.payerWait : undefined;
  const orderWait = useData((s) => idleWait(s.chats[key]?.messages, s.chatStates[key]?.orderWait));
  const skew = useData((s) => s.live.skewMs ?? 0);
  const noMachineOnline = useData((s) => {
    const eligible = Object.values(s.machines).filter((m) => m.agentsMac !== true);
    return eligible.length > 0 && eligible.every((m) => m.status === "offline");
  });
  const row = useToolQuery("status_get", ALL).data?.rows?.find((r) => `${r.projectRef.machineId}/${r.projectRef.projectId}` === key);
  // Leads move to any other online machine (or fleetd's computers): offline only when no eligible machine is online.
  const offline = noMachineOnline && row?.leadMoved !== true;
  const held = heldWords({ leadWaiting });
  const blockedWhy = row?.state === "blocked" ? (row.blockedReason ?? "") : undefined;
  const cloud = useCloudTeam();
  const ours = useNoOwnMachine();
  const checkModels = cloud && waiting && !working && blockedWhy !== undefined && leadWaiting === undefined && payerWait === undefined && checkModelHold(row?.blockedFix);
  const models = useToolQuery("ai_models_get", ALL, { enabled: checkModels });
  const blocked = heldWords({ blocked: blockedWhy, companies: checkModels ? models.data?.companies : undefined });
  // A wait for a start is over once it is stale (START_STALE_MS on the hub's clock): the message it went stale for.
  const [staleAt, setStaleAt] = useState<number>();
  useEffect(() => {
    if (!waiting || working || asked === undefined) return;
    const timer = setTimeout(() => setStaleAt(asked), Math.max(0, asked + START_STALE_MS - (Date.now() + skew)));
    return () => clearTimeout(timer);
  }, [waiting, working, asked, skew]);
  // A quiet turn on your message: the hub asks the lead again, due until FOLLOW_UP_MS on the hub's clock.
  const followUpBy = useData((s) => followUpUntil(s.chats[key]?.messages, asked, ended, waitEndedAt));
  const [followUpOver, setFollowUpOver] = useState<number>();
  useEffect(() => {
    if (followUpBy === undefined || working) return;
    const timer = setTimeout(() => setFollowUpOver(followUpBy), Math.max(0, followUpBy - (Date.now() + skew)));
    return () => clearTimeout(timer);
  }, [followUpBy, working, skew]);
  const followUp = followUpBy !== undefined && followUpOver !== followUpBy;
  const isCold = cold.see(key, working, activity, landed);
  const stale = asked !== undefined && staleAt === asked;
  return useMemo(
    (): WakeIn => ({ asleep, working, activity, activitySince, cold: isCold, writing, asked, waiting, endedAt: ended, waitEndedAt, followUp, idleKnown: idleAt !== undefined, held, payerWait, orderWait, blocked, blockedWhy, stale, offline, ours }),
    [asleep, working, activity, activitySince, isCold, writing, asked, waiting, ended, waitEndedAt, followUp, idleAt, held, payerWait, orderWait, blocked, blockedWhy, stale, offline, ours],
  );
}

/** The live transient `chat.activity` status (or persisted wait-ending failure notice) for `key` while active. */
export function useTransientStatus(key: ProjectKey): TransientStatus | undefined {
  const liveStatus = useData((s) => s.chatActivity?.[key]);
  const persistedNotice = useData((s) => s.chatStates[key]?.waitEndedNotice);
  const status = useMemo(() => pickTransientStatus(liveStatus, persistedNotice), [liveStatus, persistedNotice]);
  const working = useData((s) => s.fresh && s.chatStates[key]?.leadWorking === true);
  const sending = useData((s) => sendingTo(s, key));
  const askedMs = useData((s) => askedAt(s.chats[key]?.messages));
  const latestLeadMs = useData((s) => latestLeadAt(s.chats[key]?.messages));
  const kept = useData((s) => keptStop(s.chats[key]?.messages));
  const [expiredSeq, setExpiredSeq] = useState<number>();
  const expiry = transientStatusExpiryMs(status);
  useEffect(() => {
    if (status === undefined || expiry === undefined) return;
    const timer = setTimeout(() => setExpiredSeq(status.seq), Math.max(0, expiry - Date.now()));
    return () => clearTimeout(timer);
  }, [status, expiry]);
  if (status === undefined || (expiry !== undefined && expiredSeq === status.seq)) return undefined;
  return activeTransientStatus(status, { nowMs: status.receivedAtMs, working, sending, askedMs, latestLeadMs, kept });
}

/** The hub's clock, ticking each second while `on`: a slow start's count and Try again's countdown. */
export function useHubNow(on: boolean): number {
  const skew = useData((s) => s.live.skewMs ?? 0);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [on]);
  return now + skew;
}
