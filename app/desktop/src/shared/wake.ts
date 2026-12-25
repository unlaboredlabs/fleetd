// The bot in the reply's place (W792, W852, W949): from the moment you send, and for as long as its lead works, the bot
// itself stands at the chat's end with one quiet line beside it: what the lead does now in plain words
// ("Editing index.html", workingLine), never anonymous dots, and a clock only past a minute of nothing but thinking. It goes when the lead's turn ends,
// or when the lead is idle after a turn that ended since your message (a quiet turn; the hub's chat state says when,
// leadIdleAt), and comes back as soon as the lead works again. While
// the lead can't take your message it says why in one plain line instead (its machine offline, its usage paused, not
// sent yet); past START_STALE_MS with no reported start, what to do if it's stuck.
// A cloud bot whose computer is asleep wakes there: asleep before you write (ProjectChatState.leadAsleep), it stirs
// and keeps heavy lids while its computer starts, opens its eyes for its files, then takes the lead's looks. One quiet
// word beside it while it wakes; past SLOW_MS the time so far, never an estimate; once its quick tries failed
// (startFailed) it slumps, with the whole reason, the clock time of the start's own retry and a Try again.
// Pure, so both apps draw the same states (app/mobile through its src/desktop.ts).
import type { BotState } from "./bot";
import type { Activity, ChatMessage, StartFailed, StartStep } from "./contracts";
import { clockAt } from "./startsAgain";

export type Wake =
  /** Its computer sleeps, and nothing runs: the next message starts it. */
  | { readonly phase: "asleep" }
  /** Its computer starts: the step, and when the start began (hub epoch ms; absent from a hub that doesn't say). */
  | { readonly phase: "waking"; readonly step: StartStep | undefined; readonly since: number | undefined }
  /** Its tries failed: why, and when it is tried again by itself; `freeAt`, when fleetd's computers start again after
   * their account's limit refused it. */
  | { readonly phase: "failed"; readonly reason: string; readonly retryAt: number | undefined; readonly freeAt?: number }
  /** Started, its lead thinks, or works before it writes; since when it does nothing else, hub epoch ms. */
  | { readonly phase: "thinking"; readonly since?: number }
  /** At work; `retry`: Claude isn't serving its calls, and its claude has retried since then (hub epoch ms), why in
   * the tracker's words ("overloaded", a status, an error), and when the node tries again (`at`, hub epoch ms) while it
   * waits to. */
  | { readonly phase: "working"; readonly retry?: { readonly reason: string; readonly since: number; readonly at?: number } }
  /** Its first words stream: the bot stays in the reply's place until the reply is whole. */
  | { readonly phase: "writing"; readonly words?: number }
  /** Your message is in and the hub hasn't reported a start yet. */
  | { readonly phase: "received" }
  /** The lead can't take your message now, or (`start`) its start waits on something no try fixes, the team's billing:
   * why, in plain words. */
  | { readonly phase: "held"; readonly reason: string; readonly start?: true }
  /** Past START_STALE_MS no start or reply was reported on your message (a start that wasn't published looks the same). */
  | { readonly phase: "unstarted" };

export interface WakeIn {
  /** The chat state's leadAsleep. */
  readonly asleep: boolean;
  /** The chat state's leadWorking. */
  readonly working: boolean;
  /** The lead's live lane's activity now. */
  readonly activity: Activity | undefined;
  /** Since when it does that (hub epoch ms): a run of retries, from the first. */
  readonly activitySince?: number | undefined;
  /** This turn began with a start (ColdTurns). */
  readonly cold: boolean;
  /** The lead's reply streams now. */
  readonly writing: boolean;
  /** When the person's newest message came (hub epoch ms, `askedAt`): a wake counts from there at the earliest. */
  readonly asked?: number | undefined;
  /** The person's newest message has no answer yet (`waitingFor`): the bot stands in the reply's place while the lead
   * works, on any turn, the hub's follow-up after a quiet one included. */
  readonly waiting?: boolean | undefined;
  /**
   * When the lead was last seen to stop (hub epoch ms): the hub's leadIdleAt, or a stop this app saw. Idle since
   * `asked` or later, its turn had your message and ended (a quiet turn): the bot leaves the reply's place.
   */
  readonly endedAt?: number | undefined;
  /**
   * When an activity explicitly ended the wait (Stop, lead_failed, lead_auth, unanswered): hub epoch ms from
   * `ProjectChatState.waitEndedAt` or a live `chat.activity` with `endsWait: true`.
   */
  readonly waitEndedAt?: number | undefined;
  /** The hub says when the lead's turns end (leadIdleAt): a start that never came is one it can name. */
  readonly idleKnown?: boolean | undefined;
  /** A turn ended quietly on your message (no reply, or only `(quiet)`) under FOLLOW_UP_MS ago, and no line of the hub's
   * ended the wait since (ChatMessage.endsWait): the hub asks the lead again (its chat/unanswered.ts), so your message
   * still waits. */
  readonly followUp?: boolean | undefined;
  /** The hub's word that the lead doesn't have it (`heldWords` of chat_send's leadWaiting): said even while it works. */
  readonly held?: string | undefined;
  readonly payerWait?: string | undefined;
  readonly orderWait?: string | undefined;
  /** Why the bot can't start (`heldWords` of Status's blocked reason): said only while its lead isn't at work. */
  readonly blocked?: string | undefined;
  /** That message came longer than START_STALE_MS ago on the hub's clock: a lead that hasn't started on it never will. */
  readonly stale?: boolean | undefined;
  /** The bot's machine is offline: nothing runs there until it is back, whatever the lead's last state said. */
  readonly offline?: boolean | undefined;
  /** The team has no machine of its own: the bot runs on fleetd's computers alone, so no words send for a machine. */
  readonly ours?: boolean | undefined;
  /** Status's blocked reason as it reads, before `heldWords` (`blocked` is that): a lead mid-turn says it its own way. */
  readonly blockedWhy?: string | undefined;
}

/**
 * How long after a quiet turn on your message the hub's ask again is still due (WakeIn.followUp): the hub asks the lead
 * once more about a message a turn left unanswered (its chat/unanswered.ts), a wake its lead_wakes.ts gathers for up to
 * WAKE_COALESCE_MS before it starts. Past this with no new turn, the wait is over.
 */
export const FOLLOW_UP_MS = 15_000;

/** The bot's words while no eligible machine is online and the hub gave no reason of its own. */
export const MACHINE_OFFLINE_LINE = "No machine is online.";

/** The same where the team has no machine of its own (`WakeIn.ours`). */
const OURS_OFFLINE_LINE = "fleetd's computers aren't answering.";

/**
 * The hub's words when what stops the lead is that no model is connected (its machine is online; placement.ts
 * CONNECT_MODEL): its held reply, chat_send's word and Status's reason all start with them, and Connect goes beside.
 */
export const CONNECT_MODEL_LINE = "Connect a model to start";

/** The hub's words when an endpoint is added but none of its models is on (placement.ts NO_MODEL_ON). */
const NO_MODEL_ON_LINE = "No model is switched on";

/** Whether a held reason is the hub's no-model one, which Connect answers. */
export const needsModel = (reason: string | undefined): boolean => reason?.trim().startsWith(CONNECT_MODEL_LINE) === true;

export const accountAtLimit = (reason: string): boolean =>
  reason.startsWith("Waiting for ") && /: (?:at (?:its|their) limit until |all are at their usage limit\.)/.test(reason);

/** Past this, a start is slow: its word says so, with the time so far. */
export const SLOW_MS = 30_000;
/** How long the bot shows still asleep in the reply's place before it stirs, so the wake is seen and not skipped. */
export const STIR_MS = 900;
/** Past this of Claude's retries, the bot says in a plain line that Claude isn't answering and the lead retries. */
export const RETRY_SAID_MS = 20_000;
/** Past this of nothing but thinking, the line says for how long: a slow model at work doesn't read as a stuck one. */
export const THINKING_SAID_MS = 60_000;
/** Past this, a lead idle since before your message never started on it: the bot says so, and what to do. */
export const START_STALE_MS = 10 * 60_000;

const ms = (at: string | undefined): number | undefined => {
  const t = at === undefined ? NaN : Date.parse(at);
  return Number.isNaN(t) ? undefined : t;
};

export const messagePlaceholder = (title: string | undefined, working = false, away?: string): string => {
  const to = `Message ${title || "the bot"}`;
  return away !== undefined ? `${to} · sends when ${away} is back` : working ? `${to}. It reads this at its next step.` : to;
};

/**
 * How long a start's quick tries go on (fleetd-cloud's start.ts: 10, 30 and 60 seconds apart). A try that fails
 * meanwhile, a computer that couldn't be reached, mostly passes with the next one: the bot still starts, and says so.
 */
export const START_TRIES_MS = 3 * 60_000;

/** Why a start couldn't, once its quick tries are used up; undefined while one goes again soon. One that says when
 * fleetd's computers start again (`freeAt`), or that no try of its own fixes (no `retryAt`), says so at once. */
export const startFailed = (activity: Activity | undefined): StartFailed | undefined => {
  if (activity?.kind !== "starting" || activity.failed === undefined) return undefined;
  const { retryAt, freeAt } = activity.failed;
  const began = ms(activity.startedAt);
  const next = ms(retryAt);
  return freeAt === undefined && began !== undefined && next !== undefined && next - began <= START_TRIES_MS ? undefined : activity.failed;
};

const heldStartReason = (activity: Activity | undefined): string | undefined =>
  activity?.kind === "starting" && activity.failed?.retryAt === undefined ? activity.failed?.reason : undefined;

/** The list's and the title's word for a lead whose start is held; none while a model is what's missing: the chat says that. */
export const blockedStatus = (activity: Activity | undefined): string | undefined => {
  const reason = heldStartReason(activity);
  return reason === undefined || needsModel(reason) ? undefined : "Blocked";
};

export const leadRun = (working: boolean, activity: Activity | undefined): "idle" | "working" | "blocked" =>
  !working ? "idle" : heldStartReason(activity) === undefined ? "working" : "blocked";

/** A lead in line for one of fleetd's computers: it starts by itself. */
export const WAITS_FOR_COMPUTER = "Waiting for a computer";

/** Where a lead's start stands; "waiting": in line until fleetd's computers start more (`freeAt`), nothing failed. */
export type LeadStart = "starting" | "waiting" | "failed";

/** Where the start of a lead at work (`working`) stands, for its line in the list and under its chat's name; undefined
 * when it runs, or something holds it (leadRun's "blocked"). */
export const leadStart = (working: boolean, activity: Activity | undefined): LeadStart | undefined => {
  if (activity?.kind !== "starting" || leadRun(working, activity) !== "working") return undefined;
  const failed = startFailed(activity);
  return failed === undefined ? "starting" : failed.freeAt === undefined ? "failed" : "waiting";
};

/** The wait now, or undefined: a lead that is neither asleep nor at work, with nothing of yours to answer. */
export const wakeOf = (i: WakeIn): Wake | undefined => {
  const a = i.activity;
  if (i.working && a?.kind === "starting") {
    // A start that waits on something no try fixes (no retry of its own: the team's billing) is held, not failed: it
    // goes on by itself once that is settled, so nothing offers Try again.
    const failed = startFailed(a);
    if (failed !== undefined) {
      const blocked = heldStartReason(a);
      if (blocked !== undefined) return { phase: "held", reason: heldWords({ blocked }) ?? "The bot can’t start now.", start: true };
      const freeAt = ms(failed.freeAt);
      return { phase: "failed", reason: failed.reason, retryAt: ms(failed.retryAt), ...(freeAt === undefined ? {} : { freeAt }) };
    }
    // A start older than the person's message (one it joined, or a hub that kept an old start's time) counts from
    // the message: the wait they see is this one.
    const since = ms(a.startedAt);
    return { phase: "waking", step: a.step, since: since === undefined || i.asked === undefined ? since : Math.max(since, i.asked) };
  }
  const waiting = personWaits(i);
  // The hub said your message hasn't reached the lead: whatever it works on, it isn't this.
  if (waiting && i.held !== undefined && !(needsModel(i.held) && (i.working || i.writing))) return { phase: "held", reason: i.held };
  // Its machine went offline: the lead's last state ("working") is stale, so no step that keeps counting (S9). Mid-turn,
  // the lead carries on once it is back, so it never says it can't start; with nothing running, it can't.
  if (i.offline === true && !i.asleep && i.working) return { phase: "held", reason: carriesOnWords(i.blockedWhy, i.ours) };
  if (i.offline === true && !i.asleep && waiting) return { phase: "held", reason: i.blocked ?? (i.ours === true ? OURS_OFFLINE_LINE : MACHINE_OFFLINE_LINE) };
  // The bot stays in the reply's place for the whole of its lead's turn (W949): after its first words too, and on a
  // turn of its own (an agent's news, an automation), its step beside it in plain words. A reply streaming has it too.
  if (i.working || i.writing) {
    if (i.writing || a?.kind === "writing") return a?.kind === "writing" && a.words !== undefined && a.words > 0 ? { phase: "writing", words: a.words } : { phase: "writing" };
    if (a?.kind === "retrying") {
      const at = ms(a.retryAt);
      return { phase: "working", ...(i.activitySince === undefined ? {} : { retry: { reason: a.reason, since: i.activitySince, ...(at === undefined ? {} : { at }) } }) };
    }
    return a === undefined || a.kind === "thinking" || a.kind === "planning" ? { phase: "thinking", ...(a === undefined || i.activitySince === undefined ? {} : { since: i.activitySince }) } : { phase: "working" };
  }
  if (waiting) {
    if (i.blocked !== undefined) return { phase: "held", reason: i.blocked };
    // A quiet turn on it ended and the hub asks the lead again: the bot thinks on through the gap.
    if (i.followUp === true && quietEnd(i)) return { phase: "thinking" };
    // Its computer starts on your message: it stirs at once, before the hub's first step says so.
    if (i.stale !== true) return i.asleep ? { phase: "waking", step: undefined, since: i.asked } : { phase: "received" };
    // An older hub doesn't say when turns end: one that ended while this app was away can't be told from none.
    if (i.idleKnown === true) return { phase: "unstarted" };
  }
  return i.asleep ? { phase: "asleep" } : undefined;
};

/** The lead is idle after a turn that ended since your message: a quiet one, as that turn had it. */
const quietEnd = (i: WakeIn): boolean => !i.working && i.endedAt !== undefined && i.asked !== undefined && i.endedAt >= i.asked;

export const idleWait = (messages: readonly ChatMessage[] | undefined, orderWait: string | undefined): string | undefined =>
  messages?.findLast((message) => message.author === "human" && message.delivery === "queued" && message.payerWait)?.payerWait ?? orderWait;

/** Your newest message waits on a reply: none has come, no wait-ending activity fired after it, and no turn has ended
 * quietly on it since (or one did and the hub's ask again is still due). */
const personWaits = (i: WakeIn): boolean => {
  if (i.waiting !== true) return false;
  if (!i.working && i.waitEndedAt !== undefined && i.asked !== undefined && i.waitEndedAt >= i.asked) return false;
  return !quietEnd(i) || i.followUp === true;
};

/**
 * The wait as the chat shows it, the bot in the reply's place: only while your message waits on a reply. The lead's
 * own turns (an agent's news, an automation), most of which end quietly, show nothing in the chat: drawn, the bot came
 * and went many times an hour, and moved the messages each time. The bot in lists and the chat's title still say them
 * (wakeOf), as the island over the composer does.
 */
export const chatWake = (i: WakeIn): Wake | undefined => {
  if (i.payerWait && i.waiting) return { phase: "held", reason: i.payerWait };
  if (i.orderWait && !i.working && !i.writing && !personWaits(i)) return { phase: "held", reason: i.orderWait };
  if (!personWaits(i)) return undefined;
  const w = wakeOf(i);
  return wakeShown(w) ? w : undefined;
};

/**
 * What the line's words are, for the swap between them (the old rise out as the new rise in): the step it is on, or
 * "Writing" through the whole reply, whose count of words changes in place many times a second and never swaps.
 */
export const lineKey = (w: Wake, words: string): string => (w.phase === "writing" ? "Writing" : words);

/** What the bot shows of its lead's start (botStateOf's `start`): starting, a failed try, or held by the team's billing or
 * in line for a computer. */
export const startOf = (w: Wake | undefined): "waking" | "failed" | "held" | undefined =>
  w?.phase === "waking" ? "waking" : w?.phase === "failed" ? (w.freeAt === undefined ? "failed" : "held") : w?.phase === "held" && w.start === true ? "held" : undefined;

/** The wait shows in the reply's place: from the start until the lead's reply lands, its first words included. */
export const wakeShown = (w: Wake | undefined): boolean => w !== undefined && w.phase !== "asleep";

/** The lead is at its turn (thinking, working or writing): the row says its step (workingLine). */
export const atWork = (w: Wake): boolean => w.phase === "thinking" || w.phase === "working" || w.phase === "writing";

/** "0:42", "3:10", "1:02:05": a turn's time so far, as a clock counts it. */
export const turnClock = (ms: number): string => {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h > 0 ? `${String(h)}:${String(m).padStart(2, "0")}:${ss}` : `${String(m)}:${ss}`;
};

/**
 * The working row's words while the lead is at its turn: its step in plain words (`doing`, shared/steps.ts
 * activityLabel), else "Thinking" (with `count`, the time so far, past THINKING_SAID_MS), "Writing" or "Working".
 * Undefined in any other phase: wakeWords says those.
 */
export const workingLine = (w: Wake, doing: string | undefined, nowMs: number): { readonly words: string; readonly count?: string } | undefined => {
  if (!atWork(w)) return undefined;
  if (w.phase === "thinking" && (doing === undefined || doing === "Thinking") && w.since !== undefined && nowMs - w.since >= THINKING_SAID_MS) {
    return { words: "Thinking", count: waited(nowMs - w.since) };
  }
  return { words: w.phase === "writing" ? writingWords(w.words) : (doing ?? (w.phase === "thinking" ? "Thinking" : "Working")) };
};

/** While the lead's reply streams (decision J, until the words themselves stream): "Writing… 120 words", so a long
 * reply reads as on its way, not stuck; "Writing" before its first word, and from a hub that doesn't count them. */
export const writingWords = (words: number | undefined): string =>
  words === undefined || words <= 0 ? "Writing" : `Writing… ${words.toLocaleString("en-US")} ${words === 1 ? "word" : "words"}`;

/** The bot's pose in the reply's place: still asleep until it stirs, heavy-lidded while its computer starts, eyes open
 * for its files, then the lead's own looks. */
export const wakePose = (w: Wake, stirred: boolean): BotState => {
  if (w.phase === "asleep" || (!stirred && w.phase === "waking")) return "asleep";
  switch (w.phase) {
    case "waking":
      return w.step === "files" || w.step === "session" || w.step === "message" ? "idle" : "waking";
    case "failed":
      return w.freeAt === undefined ? "error" : "idle";
    case "held":
    case "unstarted":
      return "idle";
    case "received":
    case "thinking":
      return "thinking";
    case "working":
    case "writing":
      return "working";
  }
};

/** The model's retries in one plain line, by why: overloaded, rate-limited, at its usage limit (a turn the workspace parked
 * until the limit resets: usage_limit, rate_limit), or not answering; with when the next try goes (`at`, in `timeZone`)
 * while one waits for it, never a "retrying…" with no end. Used up (pool_exhausted) waits for more, not a retry. */
export const retryWords = (reason: string, at?: number, timeZone?: string): string => {
  if (reason === "pool_exhausted") return "Paused until an account is available";
  const why =
    reason === "overloaded"
      ? "Claude is overloaded"
      : reason === "429" || reason === "rate_limit"
        ? "Rate limit reached"
        : reason === "usage_limit"
          ? "Usage limit reached"
          : "Claude isn’t answering";
  return at === undefined ? `${why}, retrying…` : `${why}, retrying at ${clockAt(at, timeZone)}`;
};

/** The word beside the bot (`nowMs` on the hub's clock): the step while its computer starts, "Still starting" past
 * SLOW_MS (with `count`, the time so far), the reason after a failed try (with when it tries again) or while something holds the lead,
 * that there's still no word past START_STALE_MS, that Claude isn't serving
 * it past RETRY_SAID_MS of retries; nothing once it thinks. */
export const wakeWords = (w: Wake, nowMs: number, timeZone?: string): { readonly words: string; readonly count?: string } | undefined => {
  switch (w.phase) {
    case "waking": {
      if (w.since !== undefined && nowMs - w.since >= SLOW_MS) return { words: "Still starting", count: waited(nowMs - w.since) };
      return { words: w.step === "files" ? "Getting its files" : w.step === "session" || w.step === "message" ? "Getting ready" : "Starting…" };
    }
    case "failed": {
      const reason = w.reason.trim().replace(/[.\s]+$/u, "");
      // fleetd's own name keeps its lower case at a sentence's start, as everywhere.
      const said = reason.startsWith("fleetd") ? reason : `${reason.charAt(0).toUpperCase()}${reason.slice(1)}`;
      const why = reason === "" ? "" : ` ${said}.`;
      // In line for a computer, nothing failed: it goes on by itself. The time is the earliest: others in line go first.
      if (w.freeAt !== undefined) return { words: `${WAITS_FOR_COMPUTER}.${why} It starts by itself once one is free${w.freeAt > nowMs ? `, at ${clockAt(w.freeAt, timeZone)} at the earliest` : ""}.` };
      const again = w.retryAt === undefined ? "" : ` It tries again by itself ${w.retryAt - nowMs > 60_000 ? `at ${clockAt(w.retryAt, timeZone)}` : "in a moment"}.`;
      return { words: `Couldn’t start.${why}${again}` };
    }
    case "held":
      return { words: w.reason === `${CONNECT_MODEL_LINE}.` ? `${w.reason} Your message will send automatically.` : w.reason };
    case "unstarted":
      // Only time has passed: a start the hub didn't publish looks the same, so the words don't say it never started.
      return { words: "No word from the bot on this. If it’s stuck, restart it and send your message again." };
    case "working":
      if (w.retry === undefined || nowMs - w.retry.since < RETRY_SAID_MS) return undefined;
      // A try time already past: the try is on its way, and the words don't name a time behind the clock.
      return { words: retryWords(w.retry.reason, w.retry.at !== undefined && w.retry.at > nowMs ? w.retry.at : undefined, timeZone) };
    default:
      return undefined;
  }
};

/**
 * What Try again's press came to, said in the row when it didn't start anything: the hub's own word on why (its
 * `next`, such as the team's billing), "Nothing to retry" when no start was waiting, or why the call failed. Undefined
 * when the start went again: its own steps say so from there.
 */
export const tryAgainNote = (outcome: { readonly ok: true; readonly output: unknown } | { readonly ok: false; readonly error: { readonly message: string } }): string | undefined => {
  if (!outcome.ok) {
    const why = outcome.error.message.trim().replace(/[.\s]+$/u, "");
    return why === "" ? "Couldn’t try again" : `Couldn’t try again: ${why}`;
  }
  const out = outcome.output as { readonly started?: unknown; readonly next?: unknown } | undefined;
  if (out?.started === true) return undefined;
  return typeof out?.next === "string" && out.next.trim() !== "" ? out.next.trim() : "Nothing to retry";
};

/** Try again's press: the call, and what it came to as tryAgainNote says it; a call that throws says why too. */
export const tryAgainNow = (call: () => Promise<{ readonly ok: true; readonly output: unknown } | { readonly ok: false; readonly error: { readonly message: string } }>): Promise<string | undefined> =>
  call().then(tryAgainNote, (error: unknown) => tryAgainNote({ ok: false, error: { message: error instanceof Error ? error.message : String(error) } }));

/**
 * What the row's Restart lead came to (project_set leadRestart): it restarts, and the person sends again once it is
 * back; or why it couldn't, in the hub's words.
 */
export const restartNote = (outcome: { readonly ok: true } | { readonly ok: false; readonly error: { readonly message: string } }): string => {
  if (outcome.ok) return "Restarting the bot. Send your message again in a moment.";
  const why = outcome.error.message.trim().replace(/[.\s]+$/u, "");
  return why === "" ? "Couldn’t restart the bot" : `Couldn’t restart the bot: ${why}`;
};

/** "34s", "1m 05s": how long it has waited. */
export const waited = (ms: number): string => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60 ? `${String(s)}s` : `${String(Math.floor(s / 60))}m ${String(s % 60).padStart(2, "0")}s`;
};

/**
 * Which bots' current turns began with a start and have no reply yet: a turn is cold from the first `starting` activity
 * seen while its lead works until its reply lands (`replied`), or the lead stops. A lead that goes on working after its
 * reply (reading, briefing agents) is no longer waking: the island and the turn line say what it does, as on any turn.
 * One per app; `see` is told each bot's state as it changes and answers whether its turn is cold.
 */
export class ColdTurns {
  private readonly cold = new Set<string>();
  see(key: string, working: boolean, activity: Activity | undefined, replied = false): boolean {
    if (!working) this.cold.delete(key);
    else if (activity?.kind === "starting") this.cold.add(key);
    else if (replied) this.cold.delete(key);
    return this.cold.has(key);
  }
}

/** When the person's newest message in the chat came (hub epoch ms); undefined before any. Oldest first. */
export const askedAt = (messages: readonly { readonly author: string; readonly createdAt: string }[] | undefined): number | undefined => {
  for (let i = (messages?.length ?? 0) - 1; i >= 0; i--) {
    const m = messages?.[i];
    if (m?.author === "human") return ms(m.createdAt);
  }
  return undefined;
};

/** The lead's reply has landed: the chat's newest message of the person's or the lead's is the lead's, whole. Oldest
 * first, as the chat holds them. */
export const replied = (messages: readonly { readonly author: string; readonly state: string }[] | undefined): boolean => {
  const last = messages?.findLast((m) => m.author === "human" || m.author === "lead");
  return last !== undefined && last.author === "lead" && last.state === "final";
};

/**
 * Whether the person's newest message has no answer yet, for the bot in the reply's place: one of theirs is on its way
 * (`sending`), or the chat's newest message of the person's or the lead's is theirs, or the lead's reply still
 * streaming after it. Only a lead's whole reply answers it, as the hub's own rule has it (leads/recap.ts `answers`): a
 * line of fleetd's own says something beside it ("The lead restarted on …", a server connected), and a turn that ended
 * on it (a stop, a quiet turn) is wakeOf's (`endedAt`). Oldest first, as the chat holds them.
 */
export const waitingFor = (messages: readonly { readonly author: string; readonly state: string }[] | undefined, sending: boolean): boolean => {
  if (sending) return true;
  for (let i = (messages?.length ?? 0) - 1; i >= 0; i--) {
    const m = messages?.[i];
    if (m === undefined || (m.author !== "human" && m.author !== "lead")) continue;
    if (m.author === "lead" && m.state === "streaming") continue;
    return m.author === "human";
  }
  return false;
};

/** When the lead was last seen to stop (hub epoch ms): the later of the hub's leadIdleAt and a stop this app saw live. */
export const endedAt = (leadIdleAt: string | undefined, seen: number | undefined): number | undefined => {
  const hub = ms(leadIdleAt);
  return hub === undefined ? seen : seen === undefined ? hub : Math.max(hub, seen);
};

/** When a wait-ending activity last ended a wait (hub epoch ms): the later of ProjectChatState.waitEndedAt and a live event. */
export const waitEndedAtOf = (waitEndedAt: string | undefined, seen: number | undefined): number | undefined => {
  const hub = ms(waitEndedAt);
  return hub === undefined ? seen : seen === undefined ? hub : Math.max(hub, seen);
};

/**
 * Until when (hub epoch ms) the hub's ask again after a quiet turn on your message is due (WakeIn.followUp), or
 * undefined when none is: no turn ended since your message (`asked`), or a wait-ending activity / legacy line ended it.
 */
export const followUpUntil = (
  messages: readonly { readonly author: string; readonly endsWait?: true | undefined }[] | undefined,
  asked: number | undefined,
  ended: number | undefined,
  waitEndedAt?: number,
): number | undefined => {
  if (asked === undefined || ended === undefined || ended < asked) return undefined;
  if (waitEndedAt !== undefined && waitEndedAt >= asked) return undefined;
  for (let i = (messages?.length ?? 0) - 1; i >= 0; i--) {
    const m = messages?.[i];
    if (m?.author === "human") break;
    // Legacy hubs set ChatMessage.endsWait on a chat row.
    if (m?.endsWait === true) return undefined;
  }
  return ended + FOLLOW_UP_MS;
};

/** What holds the lead up, in one short line: the hub's word on why it doesn't have your message (its first sentence),
 * or why the bot is blocked (its machine offline, its usage paused). Undefined when there is none. */
/** A lead whose machine went offline mid-turn, in one line: why (Status's reason), and that it carries on. */
export const carriesOnWords = (why: string | undefined, ours = false): string => {
  const reason = why?.trim().replace(/[.\s]+$/u, "") ?? "";
  // Its words as they come: they start with the machine's name, "No machine is online" or "Connect a model to start".
  if (needsModel(reason)) return `${reason}. The bot carries on once one is connected.`;
  if (ours) return `${reason === "" ? OURS_OFFLINE_LINE.slice(0, -1) : reason}. The bot carries on when they're back.`;
  return `${reason === "" ? "No machine is online" : reason}. The bot carries on when a machine is back.`;
};

/**
 * Why the lead doesn't have your newest message, as the hub last said: one its machine may already have, a day on,
 * waits for that machine to come back online (`ChatMessage.waitingOn`); else chat_send's word (`said`), if any.
 */
export const leadWaitingFor = (newest: { readonly waitingOn?: string | undefined }, said: string | undefined): string | undefined =>
  newest.waitingOn !== undefined ? `Waiting for ${newest.waitingOn} to come back online.` : said;

export const checkModelHold = (blockedFix: string | undefined) => blockedFix === undefined || blockedFix === "billing";

export const heldWords = (why: {
  readonly leadWaiting?: string | undefined;
  readonly blocked?: string | undefined;
  readonly companies?: readonly { connected: boolean }[] | undefined;
}): string | undefined => {
  if (needsModel(why.leadWaiting ?? why.blocked)) return `${CONNECT_MODEL_LINE}.`;
  // Whole, with where to switch one on: the phone has nothing else that says it.
  const off = why.leadWaiting ?? why.blocked;
  if (off?.startsWith(NO_MODEL_ON_LINE) === true) return off.match(/^.+?\. .+?[.](?=\s|$)/u)?.[0] ?? off;
  if (why.leadWaiting !== undefined) {
    const said = why.leadWaiting.trim();
    return said === "" ? undefined : (said.match(/^.+?[.!?](?=\s|$)/u)?.[0] ?? said);
  }
  const reason = why.blocked?.trim().replace(/[.\s]+$/u, "");
  if (reason === undefined) return undefined;
  if (why.companies?.length && !why.companies.some((company) => company.connected)) return `${CONNECT_MODEL_LINE}.`;
  if (reason === "") return "The bot can’t start now.";
  // Lowered only where it is a sentence's first word ("No machine…", "This team…"), never a name or an acronym ("GitHub", "API").
  const lowered = /^[A-Z][a-z]*(?=[\s,.:;]|$)/u.test(reason) ? `${reason.charAt(0).toLowerCase()}${reason.slice(1)}` : reason;
  return `The bot can’t start now: ${lowered}.`;
};
