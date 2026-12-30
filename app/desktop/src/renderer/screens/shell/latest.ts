// Each chat's newest line for the sidebar's rows (W530): the newest message you or the lead wrote, as one line of plain
// words ("You: ship it", "Asks for your approval", "Pull request #12: …"), and when. fleetd's own lines (an agent
// started, a PR merged) and agents' notes to the lead are not what a chat said, so they neither show nor move a row.
// Read once per chat as the link comes up (its newest few messages, a few chats at a time, only those that moved
// since), then kept up by each chat.message event, which carries the message (one too big for its event is read
// again). The last lines are kept on this computer per hub, so a launch shows them before the hub answers, and
// offline.
import { useEffect, useSyncExternalStore } from "react";
import { eventData, type ChatBlock, type ChatItem, type ChatMessage, type HubEventOf } from "../../../shared/contracts";
import { isChatVisible, isPendingRequest } from "../../../shared/chatActivity";
import { changeLabel } from "../../../shared/gitHost";
import type { HubId } from "../../../shared/hubs";
import { questionParts } from "../../../shared/chatQuestions";
import { botLine, isBotCard, proposal } from "../../../shared/proposal";
import type { DataLayer } from "../../src/data/queries";
import { CHAT_EVENTS } from "../../src/data/chat-contract";
import type { ProjectRow } from "../../src/data/selectors";
import { useShownYet } from "../../ui";
import { replyOf } from "../chat/bubbles";
import { plainText } from "../../../shared/plain";
import { secretTitle } from "../inline/request";
import type { NotifyKind } from "./notifier";

export interface Latest {
  /** The line, without who wrote it; empty when none of its newest messages is one to show. */
  readonly text: string;
  /** A person wrote it (the row says "You:" or their first name); absent for the lead. An id of "" is from a hub before people: you. */
  readonly person?: { readonly id: string; readonly name: string } | undefined;
  /** When that message was written; empty with no line. */
  readonly at: string;
  /**
   * When you or the lead last wrote there: the chat's place in the list. It only ever grows, so a request that ends,
   * leaving the line to an older message, moves nothing. With no line it is the first time known for the chat, which
   * stays, whatever its agents do. Absent in a line kept by a build from before it: `at` then.
   */
  readonly moved?: string | undefined;
  /** The newest seq looked at, line or not: a chat whose lastSeq is past it is read again. */
  readonly seq: number;
  /** When the copy of the message it was made from last changed, so an older copy read late never replaces it. */
  readonly rev?: string | undefined;
  /** Its request had not ended: the line may be out of date after a time offline. */
  readonly pending?: true | undefined;
  /** What it asks you, when it does: its question, or what its card is for. A notification says this. */
  readonly asks?: string | undefined;
  /** The person its request waits on: anyone else's row names them. */
  readonly waitsOn?: { readonly id: string; readonly name: string } | undefined;
}

const KEPT = "fleetd.sidebarLatest";
/**
 * How many of a chat's newest messages a read looks through for its line: FIRST_LOOK, which nearly always holds it, and
 * LOOK only when none of those is one to show. Messages come whole (a lead's reply is kilobytes), so the first link up
 * on a hub with many chats would otherwise read ten each for a line of 160 characters.
 */
export const FIRST_LOOK = 2;
export const LOOK = 10;
/** Reads at once, as the link comes up. */
const AT_ONCE = 4;
/** The longest line kept: one sidebar row shows far less. */
const MAX = 160;

const BLOCK_WORDS: Record<ChatBlock["kind"], (b: ChatBlock) => string> = {
  pr: (b) => (b.kind === "pr" ? `${changeLabel(b.number)}${b.title === undefined ? "" : `: ${b.title}`}` : ""),
  ask: (b) => (b.kind === "ask" ? b.question : ""),
  checklist: (b) => (b.kind === "checklist" ? (b.title ?? "A checklist") : ""),
  table: (b) => (b.kind === "table" ? (b.title ?? "A table") : ""),
  chart: (b) => (b.kind === "chart" ? b.title : ""),
  diff: () => "A diff",
  agent: () => "An agent",
  image: (b) => (b.kind === "image" ? (b.caption ?? "Photo") : ""),
  clip: (b) => (b.kind === "clip" ? (b.caption ?? "Clip") : ""),
  file: (b) => (b.kind === "file" ? (b.caption ?? b.name ?? "File") : ""),
  preview: (b) => (b.kind === "preview" ? (b.label ?? "A preview") : ""),
};

/** A lead's block that didn't reach a part (a fence as written) says nothing in a preview. */
const withoutBlockFences = (text: string): string => text.replace(/^ {0,3}(`{3,}|~{3,})[ \t]*fleetd-block[^\n]*\n[\s\S]*?(?:^ {0,3}\1[ \t]*$|(?![\s\S]))/gmu, "");

/** A message's parts as one line: a block's title and the words after it set apart ("Receipts · Discounts changed"),
 * never run together as one sentence; after a part that ends a sentence, just a space. */
const joined = (words: readonly string[]): string =>
  words.filter((w) => w !== "").reduce((line, w) => (line === "" ? w : `${line}${/[.!?:…]$/u.test(line) ? " " : " · "}${w}`), "");

const flat = (text: string): string => {
  const one = text.replace(/\s+/gu, " ").trim();
  return one.length <= MAX ? one : `${one.slice(0, MAX - 1)}…`;
};

/** A message as its row's line, without who wrote it; null for one that isn't (fleetd's own, an agent's, one still
 * streaming, a request the chat no longer shows as it has been answered). */
export const lineOf = (m: ChatMessage): string | null => {
  if (m.author !== "human" && m.author !== "lead") return null;
  if (m.state === "streaming" || !isChatVisible(m)) return null;
  const mine = m.author === "human";
  const item = m.item?.kind;
  if (m.item?.kind === "command_approval") {
    // A proposed bot's card stays in the chat once answered, and the row says how it went, as the card does.
    const made = m.item.permission?.preview === undefined ? undefined : proposal(m.item.permission.preview);
    return made === undefined ? (m.item.state === "open" ? "Asks for your approval" : null) : flat(botLine(made, m.item));
  }
  if (item === "secret_request") return "Asks for a secret";
  const text = mine ? (replyOf(m.text)?.body ?? m.text) : m.text;
  const parts = m.parts ?? [];
  const words =
    parts.length === 0
      ? plainText(withoutBlockFences(text))
      : joined(parts.map((p) => flat(p.block !== undefined && p.block.kind in BLOCK_WORDS ? BLOCK_WORDS[p.block.kind](p.block) : plainText(withoutBlockFences(text.slice(p.start, p.end))))));
  const files = (m.attachments ?? []).map((a) => (a.mime.startsWith("image/") ? "Photo" : a.name)).join(", ");
  const line = flat(words === "" ? files : words);
  return line === "" ? null : line;
};

/** A bot's open card as a notification says it: what you would be saying yes to, or giving. */
const cardAsks = (item: ChatItem): string => {
  if (item.kind === "secret_request") return item.secureInput?.signIn === undefined ? `Asks for a secret: ${secretTitle(item)}` : `Asks you to sign in: ${secretTitle(item)}`;
  if (item.purchase !== undefined) return `Asks to pay ${item.purchase.shop.name}`;
  if (item.permission?.site !== undefined) return `Asks to open ${item.permission.site}`;
  const what = item.permission?.summary ?? item.taskGated?.reason ?? item.gated?.reason ?? item.secureInput?.why ?? "";
  return what === "" ? "Asks for your approval" : `Asks for your approval: ${plainText(what)}`;
};

/** What a message asks you, or undefined: its card, its choices' question, or its last line that ends in a question
 * (only the question itself where that line is a long one). */
export const asksOf = (m: ChatMessage): string | undefined => {
  if (m.author !== "lead" || m.state === "streaming") return undefined;
  if (m.item !== undefined) return m.item.state === "open" && !isBotCard(m.item) ? flat(cardAsks(m.item)) : undefined;
  const parts = m.parts?.length ? m.parts : [{ start: 0, end: m.text.length }];
  const last = questionParts(m.text, parts).at(-1);
  const part = last === undefined ? undefined : parts[last.part];
  if (part === undefined) return undefined;
  if (part.block?.kind === "ask") return flat(part.block.question);
  const line = plainText(withoutBlockFences(m.text.slice(part.start, part.end))).split("\n").findLast((l) => /\?[\s)"”]*$/u.test(l))?.trim();
  if (line === undefined) return undefined;
  return flat(line.length <= MAX ? line : (line.split(/(?<=[.!?…])\s+/u).at(-1) ?? line));
};

/** The chat looked at as far, with no line: its message is no longer one to show. */
const lineless = (l: Latest): Latest => ({ text: "", at: "", seq: l.seq, moved: placeOf(l) });

/** When you or the lead last wrote in the chat `l` is of (its `moved`). */
const placeOf = (l: Latest): string | undefined => l.moved ?? (l.at === "" ? undefined : l.at);
const later = (a: string | undefined, b: string): string => (a !== undefined && a > b ? a : b);

/** Whether a line may be out of date after a time offline: its request had not ended. One kept by a build from before
 * `pending` has only its words to know it by, which were "New bot: Garden" once answered, made or not. */
const waits = (l: Latest): boolean => l.pending === true || (l.rev === undefined && /^(?:Asks for (?:your approval|a secret)$|New bot: )/u.test(l.text));

/**
 * The newest line among `messages` (any order), and the newest seq among them that is settled. A reply still
 * streaming is not looked at yet: its final copy comes with the same seq, and it must still be one to read. The message
 * the line is of is read again when it comes again: a proposed bot's card says something else once it is answered, and
 * any other request says nothing, which leaves the line to the message before it (an older copy, read late, is left).
 */
export const latestOf = (messages: readonly ChatMessage[], kept?: Latest): Latest => {
  let before = kept;
  const newest = [...messages].sort((a, b) => b.seq - a.seq);
  const settled = newest.find((m) => m.state !== "streaming")?.seq ?? 0;
  const seq = Math.max(before?.seq ?? 0, settled);
  for (const m of newest) {
    if (before !== undefined && m.seq <= before.seq && before.text !== "" && m.createdAt < before.at) break;
    if (before?.rev !== undefined && m.seq <= before.seq && m.createdAt === before.at && (m.updatedAt ?? m.createdAt) < before.rev) break;
    const text = lineOf(m);
    if (text === null) {
      if (before !== undefined && m.createdAt === before.at && (m.item ?? m.vaultImport) !== undefined) before = lineless(before);
      continue;
    }
    const asks = asksOf(m);
    const person = m.author === "human" ? { id: m.person?.personId ?? "", name: m.person?.name ?? "" } : undefined;
    return {
      text,
      at: m.createdAt,
      seq,
      moved: later(before === undefined ? undefined : placeOf(before), m.createdAt),
      ...(person === undefined ? {} : { person }),
      ...(m.item === undefined && m.updatedAt === undefined ? {} : { rev: m.updatedAt ?? m.createdAt }),
      ...(isPendingRequest(m) ? { pending: true as const, ...(m.for === undefined ? {} : { waitsOn: { id: m.for.personId, name: m.for.name } }) } : {}),
      ...(asks === undefined ? {} : { asks }),
    };
  }
  if (before !== undefined) return { ...before, seq };
  // Nobody wrote in as many as were looked at, so not since the oldest of them.
  return { text: "", at: "", seq, moved: newest.at(-1)?.createdAt };
};

type Lines = Readonly<Record<string, Latest>>;

let lines: ReadonlyMap<HubId, Lines> = new Map();
const listeners = new Set<() => void>();
let saving = 0;
let notifyTimer = 0;
let notifyPending = false;

const flushNotify = () => {
  if (notifyTimer !== 0) {
    clearTimeout(notifyTimer);
    notifyTimer = 0;
  }
  if (!notifyPending) return;
  notifyPending = false;
  for (const l of listeners) l();
};

const scheduleNotify = () => {
  notifyPending = true;
  if (notifyTimer !== 0) return;
  notifyTimer = window.setTimeout(flushNotify, 60);
};

const readKept = (): ReadonlyMap<HubId, Lines> => {
  try {
    const all: unknown = JSON.parse(window.localStorage.getItem(KEPT) ?? "{}");
    if (typeof all !== "object" || all === null) return new Map();
    return new Map(Object.entries(all as Record<string, Lines>));
  } catch {
    return new Map();
  }
};
let loaded = false;

const keepSoon = () => {
  if (saving !== 0) return;
  saving = window.setTimeout(() => {
    saving = 0;
    try {
      window.localStorage.setItem(KEPT, JSON.stringify(Object.fromEntries(lines)));
    } catch {
      // Without storage a launch shows the rows without their lines until the hub answers.
    }
  }, 1000);
};

const put = (hub: HubId, key: string, next: Latest, batch = false) => {
  const was = lines.get(hub)?.[key];
  if (was !== undefined && was.text === next.text && was.at === next.at && was.seq === next.seq && was.rev === next.rev && was.moved === next.moved && was.asks === next.asks) return;
  lines = new Map(lines).set(hub, { ...lines.get(hub), [key]: next });
  if (batch) scheduleNotify();
  else {
    notifyPending = false;
    if (notifyTimer !== 0) {
      clearTimeout(notifyTimer);
      notifyTimer = 0;
    }
    for (const l of listeners) l();
  }
  keepSoon();
};

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

const none: Lines = {};

/** One hub's lines, by project key. */
export const useLatest = (hub: HubId): Lines =>
  useSyncExternalStore(subscribe, () => {
    if (!loaded) {
      loaded = true;
      lines = readKept();
    }
    return lines.get(hub) ?? none;
  });

/** The chats being read now, and whether one changed since its read began. */
const reading = new WeakMap<DataLayer, Map<string, boolean>>();

const refOf = (key: string) => {
  const at = key.indexOf("/");
  return { machineId: key.slice(0, at), projectId: key.slice(at + 1) };
};

/**
 * What a notification of `kind` about a chat says: what the bot asks you, or how its answer begins. Undefined when its
 * newest line isn't that: yours, or one not read yet.
 */
export const noticeWords = (latest: Latest | undefined, kind: NotifyKind): string | undefined => {
  if (latest === undefined || latest.text === "" || latest.person !== undefined) return undefined;
  if (kind === "approval") return latest.pending === true ? (latest.asks ?? latest.text) : undefined;
  if (kind === "reply") return latest.asks ?? latest.text;
  return kind === "done" ? latest.text : undefined;
};

/** One hub's lines as they stand. */
export const linesOf = (hub: HubId): Lines => lines.get(hub) ?? none;

/** Reads `keys`' newest messages, AT_ONCE at a time, each chat once while one is on its way; `changed`: once more after it. */
export const readAll = async (layer: DataLayer, keys: readonly string[], changed = false) => {
  const busy = reading.get(layer) ?? new Map<string, boolean>();
  reading.set(layer, busy);
  const queue = keys.filter((k) => !busy.has(k));
  if (changed) for (const k of keys) if (busy.has(k)) busy.set(k, true);
  for (const k of queue) busy.set(k, false);
  // What this computer holds of these may be from before the change, so the hub is asked as well.
  const moved = new Set(changed ? queue : []);
  const batch = queue.length > 1;
  const next = async (): Promise<void> => {
    const key = queue.shift();
    if (key === undefined) return;
    const before = lines.get(layer.hub)?.[key];
    // A chat whose newest messages are already loaded in the store (the open chat, or a prefetched one) needs no RPC.
    const state = layer.store.getState();
    const cached = state.chats[key];
    const targetSeq = state.chatStates[key]?.lastSeq ?? 0;
    if (cached !== undefined && cached.messages.length > 0) {
      const candidate = latestOf(cached.messages, before);
      const hasEnough = candidate.seq >= targetSeq && (candidate.text !== "" || !cached.hasOlder || cached.messages.length >= LOOK);
      if (hasEnough) {
        put(layer.hub, key, candidate, batch);
        if (!moved.has(key)) {
          busy.delete(key);
          return next();
        }
      }
    }
    const asked = lines.get(layer.hub)?.[key];
    let out = await layer.call("chat_history", { projectRef: refOf(key), limit: FIRST_LOOK });
    // None of them a line, and older ones not looked at yet since the kept line (or its own message is wanted): the rest of the LOOK.
    const more = (m: readonly ChatMessage[]) => m.length >= FIRST_LOOK && m.every((x) => lineOf(x) === null) && (moved.has(key) || Math.min(...m.map((x) => x.seq)) > (before?.seq ?? 0) + 1);
    if (out.ok && more(out.output.messages)) {
      out = await layer.call("chat_history", { projectRef: refOf(key), limit: LOOK });
    }
    if (out.ok && busy.get(key) === true) {
      busy.set(key, false);
      moved.add(key);
      queue.push(key);
    } else busy.delete(key);
    if (out.ok) {
      const { messages, moreBefore } = out.output;
      const now = lines.get(layer.hub)?.[key];
      // The hub leaves an answered request out, so a line of one the page should hold and doesn't is over.
      const over = now !== undefined && now === asked && waits(now) && !messages.some((m) => m.createdAt === now.at) && (!moreBefore || messages.some((m) => m.createdAt < now.at));
      put(layer.hub, key, latestOf(messages, over ? lineless(now) : now), batch);
    }
    return next();
  };
  await Promise.all(Array.from({ length: AT_ONCE }, next));
  flushNotify();
};

/**
 * Keeps one hub's lines current while it is live: reads the chats that moved since their line was made, and follows
 * each new message. In the hub's always-mounted watcher (HubWatch).
 */
export const useFollowLatest = (layer: DataLayer, rows: ReadonlyArray<ProjectRow> | undefined, live: boolean): void => {
  const known = useLatest(layer.hub);
  // Let the first chat finish painting before reading up to dozens of sidebar previews over the wire.
  const shown = useShownYet(2_000);
  // The chats whose newest message is past their line's, newest activity first so visible rows fill first.
  const stale =
    live && shown && rows !== undefined
      ? rows
          .filter((r) => r.lastSeq !== undefined && r.lastSeq > 0 && r.lastSeq > (known[r.key]?.seq ?? 0))
          .sort((a, b) => b.project.lastActivityAt.localeCompare(a.project.lastActivityAt))
          .map((r) => r.key)
      : [];
  const want = stale.join("\n");
  const ready = live && shown && rows !== undefined;
  // A request answered while this computer was away keeps its place in the chat, so no newer seq tells: its line is read
  // again as the link comes up.
  useEffect(() => {
    if (!ready) return;
    const { chatStates } = layer.store.getState();
    const waiting = Object.entries(lines.get(layer.hub) ?? none).filter(([key, l]) => chatStates[key] !== undefined && waits(l));
    if (waiting.length > 0) void readAll(layer, waiting.map(([key]) => key), true);
  }, [layer, ready]);
  // A chat nobody has written in yet keeps the place it has now, while its bot sets up or works.
  useEffect(() => {
    if (!live) return;
    for (const r of rows ?? []) {
      if (r.lastSeq === 0 && known[r.key] === undefined) put(layer.hub, r.key, { text: "", at: "", seq: 0, moved: r.project.lastActivityAt }, true);
    }
  }, [layer, live, rows, known]);
  useEffect(() => {
    if (want !== "") void readAll(layer, want.split("\n"));
  }, [layer, want]);

  useEffect(() => {
    const { store } = layer;
    let last = store.getState().events.at(-1)?.seq ?? -1;
    return store.subscribe((s) => {
      for (const event of s.events) {
        if (event.seq <= last) continue;
        last = event.seq;
        if (event.type !== CHAT_EVENTS.message) continue;
        const data = eventData<"chat.message">(event as HubEventOf<"chat.message">);
        if (data === undefined) continue;
        const key = `${data.projectRef.machineId}/${data.projectRef.projectId}`;
        const before = lines.get(layer.hub)?.[key];
        const next = data.message === undefined || before === undefined ? undefined : latestOf([data.message], before);
        if (next !== undefined && (next.text !== "" || before?.text === "")) put(layer.hub, key, next);
        // Too big for its event, a chat without a line yet, or one whose line's request was just answered: its newest
        // are read, once the message is final.
        else if (data.state !== "streaming") void readAll(layer, [key], true);
      }
    });
  }, [layer]);
};
