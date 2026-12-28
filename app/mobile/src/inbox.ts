// The inbox (an experiment a person switches on in Settings, Experimental): what waits for them in each bot's chat, as
// the hub lists it (inbox_list), and what they answered here. The hub holds an answer some seconds, in which Undo takes
// it back (inbox_answer, inbox_undo); an answer given with no link waits on the phone under its own id, on disk too, and
// goes with the next live link, so it reaches the bot once. The rules both apps share (the order, what opens next, how
// long things stay) are the desktop's (shared/inbox.ts). Pure over the calls it is given, so it is unit-tested; the
// session holds one and keeps its state among the rest (store.ts). Nothing here runs while the switch is off.
import { INBOX_UNDO_MS, inboxDated, inboxFailed, inboxList, inboxWaits, type AttachmentRef, type ChatMessage, type HubEvent, type InboxItem, type InboxLike, type ProjectRef, type ToolInput } from "./desktop";
import type { Typed } from "./hub/client";
import { keyOf, refOf, type Key } from "./projectKey";

/** The hub reads and answers inboxes: Settings offers the switch. */
export const INBOX = "inbox";

/** An answer or a dismissal given here, from the tap until the bot has it. */
export interface InboxOp {
  readonly id: string;
  /** The same one each time it is sent: the bot gets it once. */
  readonly requestId: string;
  readonly text?: string | undefined;
  readonly attachments?: readonly AttachmentRef[] | undefined;
  readonly dismiss?: true | undefined;
  /**
   * `waiting` for a link, `sending` on its way to the hub, `held` there and still undoable, `undoing` taken back while
   * on its way, `sent` to the bot.
   */
  readonly state: "waiting" | "sending" | "held" | "undoing" | "sent";
  /** What it answers, for the question on screen once the hub's list has left it out. */
  readonly item: InboxItem;
}

export interface BotInbox {
  /** The hub's list, oldest first. */
  readonly items: readonly InboxItem[];
  readonly ops: readonly InboxOp[];
  /** The messages up to each question, by its item's id: what its page shows from the first frame. */
  readonly before: Readonly<Record<string, readonly ChatMessage[]>>;
}

export interface InboxState {
  /** The hub can do it, as last heard. */
  readonly offered: boolean;
  /** The person's switch, as last heard or set here. */
  readonly on: boolean;
  readonly bots: Readonly<Record<Key, BotInbox>>;
}

export const noInbox: InboxState = { offered: false, on: false, bots: {} };
const emptyBot: BotInbox = { items: [], ops: [], before: {} };

/** One thing in the list, as it is drawn: the hub's item with what was answered here laid over it. */
export interface InboxEntry extends InboxLike {
  readonly item: InboxItem;
  /** The answer, while held or once given: its words, and how many files went with it. */
  readonly answer?: { readonly text: string; readonly files: number } | undefined;
  readonly dismissed: boolean;
}

const entry = (item: InboxItem, state: InboxEntry["state"], a?: Pick<InboxOp, "text" | "dismiss"> & { readonly attachments?: readonly unknown[] | undefined }): InboxEntry => ({
  id: item.id,
  at: item.at,
  ...(item.failed === true || item.kind === "failure" ? { failed: true } : {}),
  state,
  item,
  dismissed: a?.dismiss === true,
  ...(a === undefined || a.dismiss === true ? {} : { answer: { text: a.text ?? "", files: a.attachments?.length ?? 0 } }),
});

const NONE: readonly InboxEntry[] = [];
const kept = new WeakMap<BotInbox, readonly InboxEntry[]>();

/** One bot's entries: what waits, what is still undoable, and those answered here a moment ago. The same list until it changes. */
export const inboxEntries = (bot: BotInbox | undefined): readonly InboxEntry[] => {
  if (bot === undefined) return NONE;
  const known = kept.get(bot);
  if (known !== undefined) return known;
  const ops = new Map(bot.ops.map((op) => [op.id, op]));
  const there = new Set(bot.items.map((i) => i.id));
  const of = (item: InboxItem): InboxEntry => {
    const op = ops.get(item.id);
    if (op !== undefined && op.state !== "undoing") return entry(item, op.state === "sent" ? (op.dismiss === true ? "dismissed" : "answered") : "held", op);
    return item.held === undefined || op?.state === "undoing" ? entry(item, "waiting") : entry(item, "held", item.held);
  };
  const made = [...bot.items.map(of), ...bot.ops.filter((op) => !there.has(op.id) && op.state !== "undoing").map((op) => of(op.item))];
  kept.set(bot, made);
  return made;
};

/** The bot's entries of a state whose person has the inbox on; none while it is off. */
export const inboxOf = (inbox: InboxState | undefined, key: Key): readonly InboxEntry[] => (inbox?.on === true ? inboxEntries(inbox.bots[key]) : NONE);

/** The list as the phone shows it: failures first, then the newest. */
export const inboxRows = (entries: readonly InboxEntry[]): readonly InboxEntry[] => inboxList(entries);

export { inboxFailed, inboxWaits };

/** A row's date, only once a day has passed: "Yesterday", then "21 Dec". */
export const inboxDay = (at: string, now: Date, locale?: string): string | undefined => {
  if (!inboxDated(at, now)) return undefined;
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  return inboxDated(at, yesterday) ? new Date(at).toLocaleDateString(locale, { day: "numeric", month: "short" }) : "Yesterday";
};

/** A question's bubble in the chat, as the inbox knows it: by its message and part. */
export const inboxAt = (entries: readonly InboxEntry[], messageId: string, part: number): InboxEntry | undefined =>
  entries.find((e) => e.item.kind === "question" && e.item.messageId === messageId && (e.item.part ?? 0) === part);

/** What a message that asks something back looks like in the chat: the question on its first line, then the words. */
export const asBack = (question: string, words: string): string => `> ${question.replace(/\s+/g, " ").trim()}\n\n${words}`;

/** How many messages a question's page shows before the one that asks. */
export const BEFORE = 6;
/** One read around the question: as many before as shown, twice that and itself (chat_history `around`). */
const AROUND = BEFORE * 2 + 1;
/** Answers given and gone to the bot, kept a while for the question still on screen. */
const SENT_KEPT = 30;
/** After the hub's hold is over: its list is read again if no event said the answer went. */
const AFTER_HOLD_MS = 1_000;

/** Messages that show something to read: fleetd's own notes and empty ones say nothing about a question. */
const shows = (m: ChatMessage): boolean => m.inbox !== true && (m.text.trim() !== "" || (m.attachments?.length ?? 0) > 0);

/** The messages up to and with the one that asks, the last few of them. */
export const beforeOf = (messages: readonly ChatMessage[], messageId: string): readonly ChatMessage[] | undefined => {
  const at = messages.findIndex((m) => m.messageId === messageId);
  return at < 0 ? undefined : [...messages.slice(0, at).filter(shows).slice(-BEFORE), messages[at]!];
};

/**
 * What was asked back from a question's page, and what the bot said to it: your messages that quote the question, each
 * with the bot's right after it.
 */
export const backOf = (messages: readonly ChatMessage[], question: string): readonly ChatMessage[] => {
  const quote = asBack(question, "").trim();
  const out: ChatMessage[] = [];
  let on = false;
  for (const m of messages) {
    if (m.author === "human") on = m.text.startsWith(quote);
    if (on && shows(m)) out.push(m);
  }
  return out;
};

type InboxTool = "inbox_answer" | "inbox_list" | "inbox_set" | "inbox_undo" | "chat_history";
export interface InboxDeps {
  readonly call: <T extends InboxTool>(tool: T, input: ToolInput<T>) => Promise<Typed<T>>;
  readonly get: () => InboxState;
  readonly set: (next: InboxState) => void;
  /** The link is up: a call goes now. */
  readonly live: () => boolean;
  /** The messages of a chat held already. */
  readonly messages: (key: Key) => readonly ChatMessage[];
  readonly newId: () => string;
  readonly zone: () => { readonly tz?: string };
  /** An answer the hub refused, or Undo that came too late: said to the person. */
  readonly onRefused: (key: Key, what: InboxRefusal) => void;
}
export type InboxRefusal =
  /** The answer didn't go, for good: its words are the person's again. */
  | { readonly t: "answer"; readonly op: InboxOp; readonly message: string }
  /** Someone's answer from another device stands. */
  | { readonly t: "answered"; readonly op: InboxOp }
  /** Undo came after the answer went. */
  | { readonly t: "sent"; readonly id: string }
  | { readonly t: "undo"; readonly id: string; readonly message: string };

/** The link ended the call, not the hub: it may have arrived, and goes again with the same id. */
const cutOff = (code: string): boolean => code === "offline" || code === "disconnected" || code === "timeout";

export class Inbox {
  readonly #d: InboxDeps;
  /** Changes made here to a bot's list: a read asked before the newest one is stale. */
  readonly #edits = new Map<Key, number>();
  readonly #reading = new Set<Key>();
  readonly #again = new Set<Key>();
  readonly #flushing = new Set<Key>();
  readonly #timers = new Set<ReturnType<typeof setTimeout>>();
  /** Questions whose messages are being read, or couldn't be this session. */
  readonly #asked = new Set<string>();
  #contexts: Array<{ readonly key: Key; readonly item: InboxItem }> = [];
  #contexting = false;
  /** A switch tapped here and not yet taken by the hub: hub_info from before it says nothing. */
  #setting = 0;

  constructor(deps: InboxDeps) {
    this.#d = deps;
  }

  stop(): void {
    for (const timer of this.#timers) clearTimeout(timer);
    this.#timers.clear();
  }

  #bot(key: Key): BotInbox {
    return this.#d.get().bots[key] ?? emptyBot;
  }

  #put(key: Key, change: (bot: BotInbox) => BotInbox): void {
    const now = this.#d.get();
    const bot = now.bots[key] ?? emptyBot;
    const next = change(bot);
    if (next !== bot) this.#d.set({ ...now, bots: { ...now.bots, [key]: next } });
  }

  #edited(key: Key): void {
    this.#edits.set(key, (this.#edits.get(key) ?? 0) + 1);
  }

  /** The hub said on connecting what it can do, and in hub_info what the person chose; the open chat's list is read once it's on. */
  said(what: { readonly offered: boolean } | { readonly on: boolean }, open: Key | null): void {
    const now = this.#d.get();
    if ("on" in what && this.#setting > 0) return;
    const next: InboxState = "on" in what ? { ...now, on: what.on } : what.offered ? { ...now, offered: true } : noInbox;
    if (next.on !== now.on || next.offered !== now.offered) this.#d.set(next.on ? next : { ...next, bots: {} });
    if (next.on && !now.on && open !== null) void this.read(open);
  }

  /** The switch, here at once; put back when the hub didn't take it (its words then). */
  async switchTo(on: boolean, open: Key | null): Promise<string | undefined> {
    const was = this.#d.get();
    this.#setting += 1;
    this.#d.set({ ...was, on, ...(on ? {} : { bots: {} }) });
    const r = await this.#d.call("inbox_set", { on });
    this.#setting -= 1;
    if (!r.ok) {
      const now = this.#d.get();
      this.#d.set({ ...now, on: was.on, bots: was.on ? was.bots : {} });
      return r.error.message;
    }
    if (on && open !== null) void this.read(open);
    return undefined;
  }

  /** The link is live again: what waited goes, and the lists a person may look at are read. */
  live(keys: readonly Key[]): void {
    if (!this.#d.get().on) return;
    this.#asked.clear();
    const pending = Object.entries(this.#d.get().bots).flatMap(([key, bot]) => (bot.ops.some((op) => op.state !== "sent") ? [key] : []));
    for (const key of pending) void this.#flush(key);
    for (const key of new Set([...keys, ...pending])) void this.read(key);
  }

  /** An event may have changed what waits: its bot's list, where it is one on screen or with an answer on its way. */
  event(event: HubEvent, open: Key | null): void {
    if (!this.#d.get().on) return;
    const data = event.data as { readonly projectRef?: ProjectRef; readonly state?: string } | undefined;
    if (data?.projectRef === undefined) return;
    if (event.type === "chat.message" ? data.state === "streaming" : event.type !== "chat.waiting" && event.type !== "browser.session" && event.type !== "inbox.changed") return;
    const key = keyOf(data.projectRef);
    if (key === open || this.#bot(key).ops.some((op) => op.state !== "sent")) void this.read(key);
  }

  /** One bot's list, read again: one read at a time, and once more for what changed meanwhile. */
  async read(key: Key): Promise<void> {
    if (!this.#d.get().on || !this.#d.live()) return;
    if (this.#reading.has(key)) return void this.#again.add(key);
    this.#reading.add(key);
    try {
      do {
        this.#again.delete(key);
        const edits = this.#edits.get(key);
        const r = await this.#d.call("inbox_list", { projectRef: refOf(key) });
        if (!r.ok || !this.#d.get().on) return;
        // Answered or taken back here since it was asked: only a later answer counts.
        if (edits !== this.#edits.get(key)) this.#again.add(key);
        else this.#listed(key, r.output.items);
      } while (this.#again.has(key));
    } finally {
      this.#reading.delete(key);
    }
  }

  #listed(key: Key, items: readonly InboxItem[]): void {
    const there = new Map(items.map((i) => [i.id, i]));
    this.#put(key, (bot) => {
      const ops = bot.ops.flatMap((op): InboxOp[] => {
        const item = there.get(op.id);
        if (op.state === "held") return item === undefined ? [{ ...op, state: "sent" }] : item.held === undefined ? [] : [op];
        // Asked again, or its answer refused later by the hub: it waits.
        if (op.state === "sent") return item === undefined ? [op] : [];
        return [op];
      });
      const sent = ops.filter((op) => op.state === "sent");
      const old = new Set(sent.slice(0, Math.max(0, sent.length - SENT_KEPT)));
      const left = ops.filter((op) => !old.has(op));
      const wanted = new Set([...there.keys(), ...left.map((op) => op.id)]);
      const before = Object.fromEntries(Object.entries(bot.before).filter(([id]) => wanted.has(id)));
      return { items, ops: left, before };
    });
    this.#contexts = [...[...items].reverse().map((item) => ({ key, item })), ...this.#contexts.filter((c) => c.key !== key)];
    void this.#readContexts();
  }

  /** The messages before each question, one read at a time, the newest question's first: its page opens on them. */
  async #readContexts(): Promise<void> {
    if (this.#contexting) return;
    this.#contexting = true;
    try {
      for (let next = this.#contexts.shift(); next !== undefined; next = this.#contexts.shift()) {
        const { key, item } = next;
        const messageId = item.messageId;
        if (messageId === undefined || this.#bot(key).before[item.id] !== undefined || this.#asked.has(item.id)) continue;
        const held = this.#d.messages(key);
        const near = beforeOf(held, messageId);
        // Held with enough before it, or with all there is.
        if (near !== undefined && (near.length > BEFORE || held[0]?.seq === 1)) {
          this.#put(key, (bot) => ({ ...bot, before: { ...bot.before, [item.id]: near } }));
          continue;
        }
        if (!this.#d.live()) return;
        this.#asked.add(item.id);
        const r = await this.#d.call("chat_history", { projectRef: refOf(key), around: messageId, limit: AROUND });
        if (!this.#d.get().on) return;
        const read = r.ok ? beforeOf(r.output.messages, messageId) : undefined;
        if (read !== undefined) this.#put(key, (bot) => ({ ...bot, before: { ...bot.before, [item.id]: read } }));
      }
    } finally {
      this.#contexting = false;
    }
  }

  /** An answer, or a dismissal: shown in its question at once, then the hub's to hold. */
  answer(key: Key, id: string, what: { readonly text: string; readonly attachments?: readonly AttachmentRef[] } | { readonly dismiss: true }): void {
    const e = inboxEntries(this.#bot(key)).find((x) => x.id === id);
    if (e === undefined || !inboxWaits(e)) return;
    this.#edited(key);
    const op: InboxOp = { id, requestId: this.#d.newId(), state: "waiting", item: e.item, ...("dismiss" in what ? { dismiss: true } : { text: what.text, ...(what.attachments?.length ? { attachments: what.attachments } : {}) }) };
    this.#put(key, (bot) => ({ ...bot, ops: [...bot.ops.filter((o) => o.id !== id), op] }));
    void this.#flush(key);
  }

  /** Takes an answer back while it still can be: the question waits again, and the words come back for its field. */
  undo(key: Key, id: string): string | undefined {
    const bot = this.#bot(key);
    const op = bot.ops.find((o) => o.id === id);
    const e = inboxEntries(bot).find((x) => x.id === id);
    if (e?.state !== "held") return undefined;
    this.#edited(key);
    // Never left the phone: gone, and the hub never hears of it.
    if (op?.state === "waiting") this.#put(key, (b) => ({ ...b, ops: b.ops.filter((o) => o.id !== id) }));
    else {
      const taken: InboxOp = { ...(op ?? { id, requestId: "", item: e.item, text: e.item.held?.text, dismiss: e.item.held?.dismiss }), state: "undoing" };
      this.#put(key, (b) => ({ ...b, ops: [...b.ops.filter((o) => o.id !== id), taken] }));
      // On its way there: taken back once the hub has it (#send).
      if (op?.state !== "sending") void this.#takeBack(key, taken);
    }
    return e.answer?.text;
  }

  async #takeBack(key: Key, op: InboxOp): Promise<void> {
    const r = await this.#d.call("inbox_undo", { projectRef: refOf(key), id: op.id });
    this.#edited(key);
    if (r.ok) {
      this.#put(key, (bot) => ({ ...bot, items: bot.items.map((i) => (i.id === op.id && i.held !== undefined ? unheld(i) : i)), ops: bot.ops.filter((o) => o.id !== op.id) }));
      return void this.read(key);
    }
    const sent = r.error.reason === "sent" || r.error.code === "not_found";
    this.#put(key, (bot) => ({ ...bot, ops: bot.ops.map((o) => (o.id === op.id && o.state === "undoing" ? { ...op, state: sent ? "sent" : "held" } : o)) }));
    this.#d.onRefused(key, sent ? { t: "sent", id: op.id } : { t: "undo", id: op.id, message: r.error.message });
    void this.read(key);
  }

  /** What waits goes, in the order it was given. */
  async #flush(key: Key): Promise<void> {
    if (this.#flushing.has(key)) return;
    this.#flushing.add(key);
    try {
      for (;;) {
        if (!this.#d.live()) return;
        const op = this.#bot(key).ops.find((o) => o.state === "waiting");
        if (op === undefined) return;
        if (!(await this.#send(key, op))) return;
      }
    } finally {
      this.#flushing.delete(key);
    }
  }

  /** One answer to the hub; false when the link went, with it waiting for the next. */
  async #send(key: Key, op: InboxOp): Promise<boolean> {
    const mark = (state: InboxOp["state"]) => this.#put(key, (bot) => ({ ...bot, ops: bot.ops.map((o) => (o.requestId === op.requestId ? { ...o, state } : o)) }));
    mark("sending");
    const r = await this.#d.call("inbox_answer", {
      projectRef: refOf(key),
      id: op.id,
      clientRequestId: op.requestId,
      ...(op.dismiss === true ? { dismiss: true as const } : { ...(op.text === undefined || op.text === "" ? {} : { text: op.text }), ...(op.attachments === undefined ? {} : { attachments: op.attachments.map((a) => a.attachmentId) }) }),
      ...this.#d.zone(),
    });
    this.#edited(key);
    const now = this.#bot(key).ops.find((o) => o.requestId === op.requestId);
    if (now === undefined) return true;
    if (r.ok) {
      const held = r.output.held;
      // Taken back while it was on its way.
      if (now.state === "undoing") void this.#takeBack(key, now);
      else {
        mark(held === undefined ? "sent" : "held");
        this.#later(INBOX_UNDO_MS + AFTER_HOLD_MS, () => void this.read(key));
      }
      return true;
    }
    if (cutOff(r.error.code)) {
      if (now.state === "sending") mark("waiting");
      return false;
    }
    this.#put(key, (bot) => ({ ...bot, ops: bot.ops.filter((o) => o.requestId !== op.requestId) }));
    if (now.state !== "undoing") this.#d.onRefused(key, r.error.reason === "answered" ? { t: "answered", op: now } : { t: "answer", op: now, message: r.error.message });
    void this.read(key);
    return true;
  }

  #later(ms: number, then: () => void): void {
    const timer = setTimeout(() => {
      this.#timers.delete(timer);
      then();
    }, ms);
    this.#timers.add(timer);
  }
}

const unheld = ({ held: _, ...item }: InboxItem): InboxItem => item;

/** Kept on disk: the lists with their questions' messages, and the answers not yet known to have arrived, which go again. */
export const keptInbox = (s: InboxState | undefined): InboxState | undefined =>
  s === undefined || !s.offered
    ? undefined
    : {
        ...s,
        bots: Object.fromEntries(
          Object.entries(s.bots).map(([key, bot]) => [key, { ...bot, ops: bot.ops.flatMap((op): InboxOp[] => (op.state === "sent" ? [] : op.state === "sending" ? [{ ...op, state: "waiting" }] : op.state === "undoing" ? [] : [op])) }]),
        ),
      };

/** Read back from disk: only what has this shape. */
export const parseInbox = (raw: unknown): InboxState | undefined => {
  const o = raw as Partial<InboxState> | null | undefined;
  if (typeof o !== "object" || o === null || typeof o.on !== "boolean" || o.offered !== true || typeof o.bots !== "object" || o.bots === null) return undefined;
  const bots = Object.fromEntries(Object.entries(o.bots).filter(([, b]) => Array.isArray(b?.items) && Array.isArray(b.ops) && typeof b.before === "object" && b.before !== null));
  return { offered: true, on: o.on, bots };
};
