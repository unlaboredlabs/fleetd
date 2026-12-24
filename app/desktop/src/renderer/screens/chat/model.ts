// The chat as rows: day dividers, a quiet time where the conversation picked up again after a pause, messages as
// bubbles grouped by author (a run from one author within a few minutes draws as one stack; an agent's names it once),
// event one-liners (fleetd's own messages among them), inline items, where you stopped reading, and the top of the
// history. The live strip isn't a row: it floats over the composer (live/LiveStrip.tsx), and neither is what the lead
// is doing, a line beside it (TurnLine.tsx), so nothing in the list moves for either.
import type { ChatItem } from "../../src/data/chat";
import type { ChatMentionOrigin, ChatMessage } from "../../src/data/chat-contract";
import { askAnswer, bubblesOf, quoted, replyOf } from "./bubbles";
import { shortClock } from "./format";
import { turnStamp } from "../../../shared/stamp";
import { workedFor } from "../../../shared/turnWords";
import { nameNow, type PersonNames } from "../admin/names";

export type Row =
  /**
   * `held`: older messages exist, but the chat shown is from before this connection, so none load yet: offline, or
   * `reread` once connected, until this connection's latest page lands.
   */
  | { readonly kind: "top"; readonly key: "top"; readonly state: TopState }
  /** Over the first message of a day: its day and time, "Today 10:27 AM", one quiet centred line. */
  | { readonly kind: "day"; readonly key: string; readonly label: string }
  /** The bot in the reply's place while your message waits on it (WakeRow.tsx), after the rows; `writing`: the reply
   * streams; `shown`: the bot is drawn, else its slot is kept empty (shared/wakeHold.ts). */
  | { readonly kind: "wake"; readonly key: "wake"; readonly writing: boolean; readonly shown: boolean }
  /** Over a message that comes after a long pause on the same day: the day and time, "Today 2:05 PM", as a day's line. */
  | { readonly kind: "time"; readonly key: string; readonly label: string }
  /**
   * `history`: written before the chat existed (an old order, a note, a steer), shown as the conversation it was.
   * `run`: it starts a run (the space above it); `end`: it ends one (the stack's last bubble); `head`: its author
   * could show, which yours never do. `by`: another person's, by their name: it draws as theirs, under that name.
   */
  | {
      readonly kind: "message";
      readonly key: string;
      readonly item: ChatItem;
      readonly run: boolean;
      readonly end: boolean;
      readonly head: boolean;
      readonly history: boolean;
      readonly by?: string | undefined;
      readonly direct?: ChatMentionOrigin;
      /** Another person's (or lead's) message that explicitly `@mentioned` `me`: subtly marked on the bubble. */
      readonly mentionedMe?: boolean | undefined;
      /** Yours, answering a bubble: its quote, your words, and the message it is in when that is loaded. */
      readonly reply?: { readonly quote: string; readonly body: string; readonly target: string | undefined } | undefined;
      /** The lead's asks in it that you answered: the button's words, by bubble key. */
      readonly answered?: Readonly<Record<string, string>> | undefined;
      /**
       * The reply a turn ended with: how long the turn took ("Worked for 4s"), a quiet stamp beside it. The reply whose
       * run closed an order, whenever it was: the order's whole time and agents ("Done in 3m 10s · 3 agents"), as stored.
       */
      readonly worked?: string | undefined;
    }
  /** Above the first message from before the chat existed. */
  | { readonly kind: "history"; readonly key: string }
  | { readonly kind: "event"; readonly key: string; readonly item: ChatItem }
  | { readonly kind: "inline"; readonly key: string; readonly item: ChatItem }
  /** A screen of the bot's asking for you, where it asked: its card (ScreenCard.tsx, screenRows.ts). */
  | { readonly kind: "screen"; readonly key: string; readonly sessionId: string }
  /** Above the first message you hadn't seen when the chat opened. */
  | { readonly kind: "new"; readonly key: "new" }
  /** Under the bot's hello until you write: the starters (EmptyChat.tsx). */
  | { readonly kind: "starters"; readonly key: "starters" }
  /** A window opened far back (a search hit, a pin) with more after it: reaching it reads the next page. */
  | { readonly kind: "bottom"; readonly key: "bottom"; readonly loading: boolean }
  /** A run of lines that aren't messages, folded into one line of labels (systemLines.ts foldRuns). */
  | { readonly kind: "fold"; readonly key: string; readonly rows: readonly Row[] };

export type TopState = "more" | "loading" | "start" | "held" | "reread";

/** The header's chip on a held chat: it is never shown as current, connected or not. fleetd cloud (`cloud`) is only reconnecting. */
export const heldLabel = (offline: boolean, asOf: string | undefined, cloud = false): string => {
  const state = offline ? (cloud ? "Reconnecting" : "Offline") : "Last known";
  return asOf === undefined ? state : `${state}, ${asOf}`;
};

/** Messages from one author this close together read as one turn: the name and time show once. */
const GROUP_MS = 5 * 60_000;
/** A pause this long on one day puts the day and time over the message that ends it, as a messaging app does. */
const PAUSE_MS = 60 * 60_000;
/** A turn's reply is written just before it ends; the hub may stamp the two a moment apart either way. */
const REPLY_SLACK_MS = 2_000;

/**
 * Another person's message, in a project chat the team shares: the person who wrote it, when the hub names one and
 * it isn't `me`, the person this app acts as, under the name they go by now (`names`; the message's own, the one they
 * had then, when the hub no longer lists them). Undefined for yours, and on a hub from before people.
 */
export const otherPerson = (item: ChatItem, me: string | undefined, names?: PersonNames): string | undefined => {
  const person = item.author === "human" ? item.message?.person : undefined;
  return person !== undefined && me !== undefined && person.personId !== me ? nameNow(person, names) : undefined;
};

/** Yours: a human message no other person wrote. On a hub from before people, every human message. */
export const isMine = (item: ChatItem, me: string | undefined): boolean => item.author === "human" && otherPerson(item, me) === undefined;

/** A row of yours: a message row isMine says is yours (its `by` is otherPerson's). */
export const isMineRow = (r: Row): boolean => r.kind === "message" && r.item.author === "human" && r.by === undefined;

/** Whether a chat row is a lead-to-lead text (`project_message`) rather than an agent or integration message. */
export const isBotRelay = (item: Pick<ChatItem, "author" | "message">, history = false): boolean =>
  !history && item.author === "agent" && item.message?.lead !== undefined;

/**
 * Who an agent message is from: another bot's lead texting this one ("Lead of Shop"), this bot's lead texting
 * another's ("Lead to Shop"), a mirrored reply to a cross-bot `@mention`, or an agent by the key that wrote it.
 */
export const agentLabel = (m: ChatMessage | undefined): string =>
  m?.lead !== undefined
    ? m.lead.to !== undefined
      ? `Lead to ${m.lead.to}`
      : `Lead of ${m.by ?? "another bot"}`
    : m?.mentionFrom !== undefined
      ? `Lead of ${m.mentionFrom.title}`
      : `Agent · ${m?.by ?? "unnamed"}`;

/** Whether `item` is from someone else and explicitly `@mentions` `me`. */
export const mentionsMe = (item: ChatItem, me: string | undefined): boolean =>
  me !== undefined &&
  !isMine(item, me) &&
  item.mentions?.some((m) => m.kind === "person" && m.personId === me) === true;

/** Who a message's header names: another person by their name, an agent by the key that wrote it. */
export const authorLabel = (item: ChatItem, me?: string, names?: PersonNames): string =>
  item.author === "human"
    ? (otherPerson(item, me, names) ?? "You")
    : item.author === "agent"
      ? agentLabel(item.message)
      : item.author === "lead"
        ? "Lead"
        : "fleetd";

/**
 * `iso` in ms, or `nowMs` when it doesn't parse. Intl throws a RangeError on an invalid date, and one row without a
 * time (a reply streaming ahead of its message once had "") took the whole window down; the newest row is the likeliest.
 */
const msOf = (iso: string, nowMs: number): number => {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? nowMs : ms;
};

/**
 * One formatter per kind and time zone, made once (as format.ts's shortClock does): making one costs ~45 times what
 * formatting with it does, and chatRows asks for a day twice per message each time the chat changes, a streamed
 * delta included. In a chat of 500 messages, a reply streaming in took the renderer to 100% and GBs of memory.
 */
const formatters = new Map<string, Intl.DateTimeFormat>();
const formatter = (kind: "day" | "label" | "labelYear", timeZone: string | undefined): Intl.DateTimeFormat => {
  const key = `${kind} ${timeZone ?? ""}`;
  let f = formatters.get(key);
  if (f === undefined) {
    const zone = timeZone ? { timeZone } : {};
    f =
      kind === "day"
        ? new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", ...zone })
        : // The person's own date order: "Fri, Nov 27" on a US computer, "Fri 27 Nov" on a British one.
          new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric", month: "short", ...(kind === "labelYear" ? { year: "numeric" } : {}), ...zone });
    formatters.set(key, f);
  }
  return f;
};

/** A message's time in ms, its day and its clock. */
interface Stamp {
  readonly ms: number;
  readonly day: string;
  readonly clock: string;
}

/**
 * Stamps by time zone and time, kept: chatRows reads every message's on each change to the chat, an arrival or a
 * streamed delta, and formatting them anew was most of its cost. 1,500 messages arriving into a long chat kept the
 * renderer busy past perf's streaming round on a slow runner. More than a few long chats' worth, then dropped.
 */
const stamps = new Map<string, Stamp>();
const STAMPS_KEPT = 10_000;
const stampOf = (iso: string, nowMs: number, timeZone?: string): Stamp => {
  const key = timeZone === undefined ? iso : `${timeZone} ${iso}`;
  const kept = stamps.get(key);
  if (kept !== undefined) return kept;
  const ms = msOf(iso, nowMs);
  const stamp = { ms, day: formatter("day", timeZone).format(ms), clock: shortClock(iso, timeZone) };
  // Unparseable: its day is now's, which moves.
  if (Number.isNaN(Date.parse(iso))) return stamp;
  if (stamps.size >= STAMPS_KEPT) stamps.clear();
  stamps.set(key, stamp);
  return stamp;
};

/** Cached today/yesterday keys by minute bucket and time zone so dayLabel avoids repeated Date/Intl allocations. */
interface DayRef {
  readonly minute: number;
  readonly tz: string;
  readonly today: string;
  readonly yesterday: string;
  readonly year: string;
}
let lastDayRef: DayRef | undefined;
const dayRefOf = (nowMs: number, timeZone?: string): DayRef => {
  const minute = Math.floor(nowMs / 60_000);
  const tz = timeZone ?? "";
  if (lastDayRef !== undefined && lastDayRef.minute === minute && lastDayRef.tz === tz) return lastDayRef;
  const fmt = formatter("day", timeZone);
  const today = fmt.format(nowMs);
  const yesterday = fmt.format(nowMs - 86_400_000);
  const ref: DayRef = { minute, tz, today, yesterday, year: today.slice(0, 4) };
  lastDayRef = ref;
  return ref;
};

/** Bounded cache of formatted day labels ("Mon 19 Oct" / "Mon 19 Oct 2025") keyed by timeZone + dayKey + sameYear. */
const dayLabels = new Map<string, string>();
const DAY_LABELS_KEPT = 2_000;

/** "Today", "Yesterday", or "Mon 19 Oct" (with the year when it isn't this year's). */
export function dayLabel(iso: string, nowMs: number, timeZone?: string): string {
  return labelOf(stampOf(iso, nowMs, timeZone), dayRefOf(nowMs, timeZone), timeZone);
}

function labelOf(stamp: Stamp, ref: DayRef, timeZone?: string): string {
  if (stamp.day === ref.today) return "Today";
  if (stamp.day === ref.yesterday) return "Yesterday";
  const sameYear = stamp.day.slice(0, 4) === ref.year;
  const cacheKey = `${ref.tz}|${stamp.day}|${sameYear ? "1" : "0"}`;
  const cached = dayLabels.get(cacheKey);
  if (cached !== undefined) return cached;
  const label = formatter(sameYear ? "label" : "labelYear", timeZone)
    .format(stamp.ms)
    .replace(",", "");
  if (dayLabels.size >= DAY_LABELS_KEPT) dayLabels.clear();
  dayLabels.set(cacheKey, label);
  return label;
}

export interface RowsInput {
  readonly items: readonly ChatItem[];
  readonly hasOlder: boolean;
  readonly loadingOlder: boolean;
  /** The chat is held from before this connection (ChatView.held). */
  readonly held?: boolean;
  /** No fresh connection (ChatView.offline). */
  readonly offline?: boolean;
  /**
   * The lead's latest finished turn, epoch ms at each end: "Worked for" goes beside its reply, the lead's newest
   * message written during it, and stays there while the next turn runs. `ms`: how long it worked toward that reply,
   * the runs before it that ended without one included (activity.ts leadLastTurnWorkedMs); else the turn's own length.
   */
  readonly worked?: { readonly since: number; readonly until: number; readonly ms?: number } | undefined;
  /** The newest seq you had seen when the chat opened, when there was more since (data/seen.ts). */
  readonly seenSeq?: number | undefined;
  /** The person this app acts as (hub_info's me): someone else's messages show their name. */
  readonly me?: string | undefined;
  /** The names the hub's people go by now (admin/names.ts): a message someone wrote under an older name shows this one. */
  readonly names?: PersonNames | undefined;
  readonly nowMs: number;
  readonly timeZone?: string;
  /** A window far back with more after it (ChatView.window): its last row reads on. */
  readonly newer?: { readonly loading: boolean } | undefined;
}

/**
 * A message's row, the same from your send to the hub's copy of it: by the clientRequestId it went under, else its
 * id. Under a new key the row would mount again, and the list measure it again from a guess: a jump as it confirms.
 */
export const rowKeyOf = (item: ChatItem): string => item.clientRequestId ?? item.id;

/** From before the chat existed: the layer shows these as one-liners, this view as the conversation they were. */
const isHistory = (item: ChatItem): boolean => item.message?.history !== undefined;

function senderKey(item: ChatItem, by: string | undefined, direct: ChatMentionOrigin | undefined): string {
  if (direct !== undefined) return `direct:${direct.machineId}/${direct.projectId}`;
  if (item.author === "human") return by === undefined ? "mine" : `person:${item.message?.person?.personId}`;
  return item.author === "agent" ? agentLabel(item.message) : item.author;
}

export function chatRows(i: RowsInput): Row[] {
  const top: TopState = i.loadingOlder ? "loading" : !i.hasOlder ? "start" : i.held !== true ? "more" : i.offline === false ? "reread" : "held";
  const out: Row[] = [{ kind: "top", key: "top", state: top }];
  let lastDay: string | undefined;
  let prev: ChatItem | undefined;
  let prevMs = 0;
  let prevSender = "";
  let inHistory = false;
  const turn = i.worked;
  const inTurn = (item: ChatItem) => {
    const at = stampOf(item.at, i.nowMs, i.timeZone).ms;
    return turn !== undefined && at >= turn.since && at <= turn.until + REPLY_SLACK_MS;
  };
  const reply = turn === undefined ? -1 : i.items.findLastIndex((item) => item.author === "lead" && item.kind === "message" && item.state !== "streaming" && inTurn(item));
  const worked = turn === undefined ? undefined : `Worked for ${workedFor(turn.ms ?? turn.until - turn.since)}`;
  // Compute today/yesterday keys once per call instead of per day divider.
  const ref = dayRefOf(i.nowMs, i.timeZone);
  // A day's line and a pause's say the same: the day and the time ("Today 10:27 AM"), never a day and then a time.
  const stampLabel = (at: Stamp) => {
    const label = labelOf(at, ref, i.timeZone);
    return at.clock === "" ? label : `${label} ${at.clock}`;
  };
  const day = (at: Stamp) => {
    const d = at.day;
    if (d === lastDay) return;
    out.push({ kind: "day", key: `day:${d}`, label: stampLabel(at) });
    lastDay = d;
    prev = undefined;
  };
  let before: Stamp | undefined;
  // The first message from someone else after what you'd seen; only when the loaded pages reach back to what you saw.
  const seen = i.seenSeq;
  const unseen =
    seen === undefined || (i.hasOlder && !i.items.some((item) => (item.message?.seq ?? Infinity) <= seen))
      ? -1
      : i.items.findIndex((item) => !isMine(item, i.me) && (item.message?.seq ?? -Infinity) > seen);
  for (let n = 0; n < i.items.length; n++) {
    const item = i.items[n];
    if (item === undefined) continue;
    const history = isHistory(item);
    if (history && !inHistory) out.push({ kind: "history", key: `history:${item.id}` });
    inHistory = history;
    const at = stampOf(item.at, i.nowMs, i.timeZone);
    day(at);
    if (before !== undefined && at.clock !== "" && lastDay === before.day && at.ms - before.ms > PAUSE_MS) {
      out.push({ kind: "time", key: `time:${rowKeyOf(item)}`, label: stampLabel(at) });
      prev = undefined;
    }
    before = at;
    if (n === unseen) {
      out.push({ kind: "new", key: "new" });
      prev = undefined;
    }
    const by = otherPerson(item, i.me, i.names);
    const theirs = !isMine(item, i.me);
    const direct = !history && item.author === "agent" && item.message?.lead === undefined ? item.message?.mentionFrom : undefined;
    const sender = senderKey(item, by, direct);
    const run = prev === undefined || (!history && prev.kind !== "message") || prevSender !== sender || at.ms - prevMs > GROUP_MS;
    if (history && item.author !== "system") {
      out.push({ kind: "message", key: item.id, item, run, end: true, head: run && theirs, history: true, ...(by === undefined ? {} : { by }) });
    } else if (item.kind === "event") out.push({ kind: "event", key: item.id, item });
    else if (item.kind === "secret" || item.kind === "gated") out.push({ kind: "inline", key: item.id, item });
    else {
      const closed = item.message?.closed;
      const mentioned = mentionsMe(item, i.me);
      out.push({
        kind: "message",
        key: rowKeyOf(item),
        item,
        run,
        end: true,
        head: run && theirs,
        history: false,
        ...(direct === undefined ? {} : { direct }),
        ...(by === undefined ? {} : { by }),
        ...(mentioned ? { mentionedMe: true } : {}),
        ...extras(i.items, n),
        ...(closed !== undefined ? { worked: turnStamp({ ms: 0, order: closed }) } : n === reply ? { worked } : {}),
      });
    }
    prev = item;
    prevMs = at.ms;
    prevSender = sender;
  }
  // A bubble ends its stack unless the next row is the next bubble of the same run.
  for (let n = 0; n < out.length - 1; n++) {
    const r = out[n];
    const next = out[n + 1];
    if (r?.kind === "message" && next?.kind === "message" && !next.run) out[n] = { ...r, end: false };
  }
  if (i.newer !== undefined) out.push({ kind: "bottom", key: "bottom", loading: i.newer.loading });
  return out;
}

/** The same values, key by key; one level of plain objects (a row's item, reply or answers) compared the same way. */
const same = (a: unknown, b: unknown, depth = 1): boolean => {
  if (Object.is(a, b)) return true;
  if (depth === 0 || typeof a !== "object" || typeof b !== "object" || a === null || b === null || Array.isArray(a) || Array.isArray(b)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => same((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], depth - 1));
};

export interface PreparedRows {
  readonly from: RowsInput & { readonly display?: (rows: readonly Row[]) => readonly Row[] };
  readonly rows: readonly Row[];
  readonly streaming: boolean;
}

export function prepareRows(prev: PreparedRows | undefined, input: PreparedRows["from"]): PreparedRows {
  const { items, nowMs } = input;
  const tail = items.at(-1);
  const index = prev?.rows.findLastIndex((row) => row.kind !== "screen") ?? -1;
  const last = prev?.rows[index];
  if (
    prev?.streaming && last?.kind === "message" && tail !== undefined &&
    Math.floor(nowMs / 60_000) === Math.floor(prev.from.nowMs / 60_000) &&
    same(input, { ...prev.from, items, nowMs }) && same(tail, { ...last.item, text: tail.text }) &&
    items.length === prev.from.items.length && items.every((item, index) => index === items.length - 1 || item === prev.from.items[index])
  ) {
    const rows = prev.rows.slice();
    rows[index] = { ...last, item: tail };
    return { from: input, rows, streaming: true };
  }
  const raw = chatRows(input);
  const rows = keepRows(prev?.rows, input.display?.(raw) ?? raw);
  const streaming = tail?.state === "streaming" && tail.author === "lead" && tail.kind === "message" &&
    !tail.message?.parts?.length && items.every((item) => !Number.isNaN(Date.parse(item.at)));
  return { from: input, rows, streaming };
}

/**
 * `next`, with each row that says what it said in `prev` kept as that same object. The chat's items are made anew
 * on every streamed word, so without this each row would be new, and every bubble in the list drawn again for one
 * word of the reply streaming at its end.
 */
export function keepRows(prev: readonly Row[] | undefined, next: readonly Row[]): readonly Row[] {
  if (prev === undefined) return next;
  if (prev.length === next.length) {
    // Fast path for streaming / tail edits: rows stay aligned by index, avoiding Map allocation for thousands of rows.
    let aligned = true;
    const out = new Array<Row>(next.length);
    for (let i = 0; i < next.length; i++) {
      const a = prev[i];
      const b = next[i];
      if (a === undefined || b === undefined || a.key !== b.key) {
        aligned = false;
        break;
      }
      out[i] = same(a, b, 2) ? a : b;
    }
    if (aligned) return out;
  }
  const before = new Map<string, Row>();
  for (const r of prev) before.set(r.key, r);
  const out = new Array<Row>(next.length);
  for (let i = 0; i < next.length; i++) {
    const r = next[i];
    if (r === undefined) continue;
    const old = before.get(r.key);
    out[i] = old !== undefined && same(old, r, 2) ? old : r;
  }
  return out;
}

/** A message's reply (yours) or answered asks (the lead's). */
function extras(items: readonly ChatItem[], n: number): Pick<Extract<Row, { kind: "message" }>, "reply" | "answered"> {
  const item = items[n];
  if (item === undefined) return {};
  if (item.author === "human") {
    // Fast skip: replies always begin with "> ".
    if (!item.text.startsWith("> ")) return {};
    const r = replyOf(item.text);
    // The bubble the hub was told it answers; an older app's reply is found by its quote.
    return r === undefined ? {} : { reply: { ...r, target: item.message?.replyTo?.messageId ?? item.replyTo?.messageId ?? quoted(items, n, r.quote) } };
  }
  if (item.author !== "lead") return {};
  // Fast skip: only lead messages with structured `parts` can hold an `ask` block.
  const parts = item.message?.parts;
  if (parts === undefined || parts.length === 0) return {};
  const answered: Record<string, string> = {};
  for (const b of bubblesOf(item)) {
    if (b.kind !== "block" || b.block.kind !== "ask") continue;
    const a = askAnswer(items, n, Number(b.key), b.block.options);
    if (a !== undefined) answered[b.key] = a;
  }
  return Object.keys(answered).length === 0 ? {} : { answered };
}

const hasItem = (r: Row): r is Extract<Row, { item: ChatItem }> => r.kind === "message" || r.kind === "event" || r.kind === "inline";

/** A row's messages: its own, or a folded run's (systemLines.ts foldRuns). */
export const rowItems = (r: Row): ReadonlyArray<Extract<Row, { item: ChatItem }>> => (r.kind === "fold" ? r.rows.filter(hasItem) : hasItem(r) ? [r] : []);

/**
 * The row to open at for a message id (a notification's ?message=), or undefined when it isn't loaded. A line folded
 * into a run opens at the run's row.
 */
export const rowIndexOf = (rows: readonly Row[], messageId: string): number | undefined => {
  const i = rows.findIndex((r) => rowItems(r).some((m) => m.item.id === messageId));
  return i === -1 ? undefined : i;
};

/** The newest row with a message in it: where "new below" counts from once the reader scrolls up. */
export const newestKey = (rows: readonly Row[]): string => rows.findLast((r) => rowItems(r).length > 0)?.key ?? "top";

/**
 * The way back to the newest message while scrolled up from `from` (newestKey then): how many arrived below since,
 * yours aside. Undefined at the end. Older pages loading above don't count. `sentFrom`: your reply went in below when
 * this was the newest row (newestKey then), and it says so until something arrives after it, whatever came before.
 */
export function latestLabel(rows: readonly Row[], from: string | undefined, sentFrom?: string): string | undefined {
  if (from === undefined) return undefined;
  const since = (key: string): number => {
    const at = rows.findIndex((r) => r.key === key);
    return at === -1 ? 0 : rows.slice(at + 1).flatMap(rowItems).filter((r) => !isMineRow(r)).length;
  };
  if (sentFrom !== undefined && since(sentFrom) === 0) return "Sent";
  const n = since(from);
  return n === 0 ? "Latest" : `${String(n)} new`;
}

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
const enters = (i: ChatItem): boolean => i.kind !== "event" && !isHistory(i);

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

/** Where a person's message came from when it wasn't typed in an app or the CLI, as its line says it. */
const VIA: Partial<Record<string, string>> = { share: "the Share Sheet", shortcuts: "Shortcuts" };

/**
 * Where a person's message was written, when not here: "via Shortcuts" (a shortcut or one of their phone's automations)
 * or "via the Share Sheet".
 */
export const viaOf = (item: ChatItem): string | undefined => {
  const m = item.message;
  if (m === undefined || item.author !== "human" || m.client === undefined) return undefined;
  const via = VIA[m.client];
  return via === undefined ? undefined : `via ${via}`;
};
