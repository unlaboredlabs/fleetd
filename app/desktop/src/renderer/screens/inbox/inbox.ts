// One bot's inbox in this window: what waits for this person there, their answers on the way, and what of it is open.
// An answer is drawn at once and goes to the hub, which holds it a few seconds so it can be undone and then sends it.
// One that couldn't go (no connection, the app closed) waits on this device under the id it was given, so it reaches
// the bot once however often it is tried.
import type { InboxItem, PersonRef, ProjectRef } from "../../../shared/contracts";
import {
  asksBack,
  INBOX_ARM_MS,
  INBOX_LAST_MS,
  INBOX_NEXT_MS,
  inboxCount,
  inboxHeld,
  inboxList,
  inboxNext,
  inboxStep,
  type InboxLike,
} from "../../../shared/inbox";
import type { ChatItem } from "../../src/data/chat";
import type { DataLayer } from "../../src/data/queries";
import { holdOnReload } from "../../src/held";
import { toast } from "../../ui";
import { quoteOf } from "../chat/bubbles";
import { draftsOf } from "../chat/drafts";
import { headOf } from "./head";
import { inboxView, type ComposerAim, type Files } from "./on";

/** What was said to an item. */
export interface Said {
  readonly text?: string | undefined;
  readonly files?: Files | undefined;
  readonly dismiss?: true | undefined;
  /** Typed, not a button's label: Undo puts the words back in the box. */
  readonly own?: boolean | undefined;
  /** Someone else gave it. */
  readonly by?: PersonRef | undefined;
}

/** An item as the inbox shows it. */
export interface Entry extends InboxLike {
  readonly item: InboxItem;
  readonly said?: Said | undefined;
}

interface Want extends Said {
  readonly crid: string;
}

/** What this person did to an item here. */
interface Op {
  readonly item: InboxItem;
  /** The answer they want given; undefined: undone. */
  want: Want | undefined;
  /** The answer the hub has, or may have when the link went before it said. */
  at: Want | undefined;
  /** The hub took `want`. */
  acked: boolean;
  /** It went to the bot: no way back. */
  sent: boolean;
  /** When it goes, this device's clock. */
  until: number | undefined;
  /** The layer's read mark at the hub's last word: only a list read after it says more. */
  mark: number | undefined;
  pushing: boolean;
}

interface Kept {
  readonly item: InboxItem;
  readonly want: Want | undefined;
  readonly at: Want | undefined;
}

export interface Snapshot {
  /** The hub's list is there. */
  readonly loaded: boolean;
  /** Every item this window knows, by its id. */
  readonly entries: ReadonlyMap<string, Entry>;
  /** The list as it is shown. */
  readonly rows: readonly Entry[];
  readonly count: number;
  /** The pointer is over the list: what is in it keeps its place. */
  readonly over: boolean;
}

const KEPT = "fleetd.inbox.v1";
const CUT_OFF = new Set(["disconnected", "offline", "timeout"]);
const AGAIN_MS = 500;

export const askKey = (messageId: string, part: number | undefined): string => `${messageId}:${String(part ?? 0)}`;

const readKept = (): Record<string, readonly Kept[]> => {
  try {
    const raw: unknown = JSON.parse(window.localStorage.getItem(KEPT) ?? "{}");
    return typeof raw === "object" && raw !== null ? (raw as Record<string, readonly Kept[]>) : {};
  } catch {
    return {};
  }
};

export class Inbox {
  private readonly ops = new Map<string, Op>();
  private items: readonly InboxItem[] | undefined;
  private readNo: number | undefined;
  /** The last word on each item, for one still open after it left the list. */
  private readonly seen = new Map<string, Entry>();
  private replies: ReadonlyMap<string, ChatItem> = new Map();
  private restored = false;
  private over = false;
  private shownAt = 0;
  private lastOp: string | undefined;
  private readonly watchers = new Set<() => void>();
  private expiry: ReturnType<typeof setTimeout> | undefined;
  private advance: ReturnType<typeof setTimeout> | undefined;
  private snap: Snapshot = { loaded: false, entries: new Map(), rows: [], count: 0, over: false };
  /** Where the focus was when it was opened. */
  private from: Element | null = null;

  constructor(
    readonly layer: DataLayer,
    readonly key: string,
    readonly projectRef: ProjectRef,
  ) {
    this.settle();
  }

  /** What an earlier start left unsent, once it is known whose it is. */
  private restore(): void {
    if (this.restored || this.layer.store.getState().me === undefined) return;
    this.restored = true;
    for (const k of readKept()[this.keptUnder()] ?? []) {
      if (this.ops.has(k.item.id)) continue;
      this.ops.set(k.item.id, { item: k.item, want: k.want, at: k.at, acked: false, sent: false, until: undefined, mark: undefined, pushing: false });
      void this.push(k.item.id);
    }
  }

  readonly watch = (onChange: () => void): (() => void) => {
    this.watchers.add(onChange);
    return () => void this.watchers.delete(onChange);
  };
  readonly now = (): Snapshot => this.snap;
  /** Your answer to a bubble as the chat has it, once it went. */
  readonly replyTo = (key: string): ChatItem | undefined => this.replies.get(key);
  readonly entry = (id: string): Entry | undefined => this.snap.entries.get(id) ?? this.seen.get(id);
  readonly entryOf = (messageId: string, part: number | undefined): Entry | undefined => {
    for (const e of this.snap.entries.values()) if (e.item.messageId === messageId && (e.item.part ?? 0) === (part ?? 0)) return e;
    return undefined;
  };

  /** The hub's list, and the number of the read it came with. */
  feed(items: readonly InboxItem[] | undefined, readNo: number | undefined): void {
    if (items === this.items && readNo === this.readNo) return;
    this.items = items;
    this.readNo = readNo;
    this.restore();
    this.settle();
  }

  /** The chat's messages: the answers among them. */
  feedReplies(items: readonly ChatItem[]): void {
    const next = new Map<string, ChatItem>();
    for (const i of items) if (i.message?.inbox === true && i.message.replyTo !== undefined) next.set(askKey(i.message.replyTo.messageId, i.message.replyTo.part), i);
    if (next.size === this.replies.size && [...next].every(([k, i]) => this.replies.get(k) === i)) return;
    this.replies = next;
    this.tell();
  }

  private tell(): void {
    for (const w of this.watchers) w();
  }

  private local(iso: string): number {
    return Date.parse(iso) - (this.layer.store.getState().live.skewMs ?? 0);
  }

  /** What each item is now: the hub's list, and over it what this person did that the list doesn't know yet. */
  private settle(): void {
    const now = Date.now();
    const entries = new Map<string, Entry>();
    let soonest = Infinity;
    const put = (item: InboxItem, state: Entry["state"], said?: Said) =>
      void entries.set(item.id, { id: item.id, at: item.at, failed: item.failed === true || item.kind === "failure", state, item, said });
    const mine = (op: Op) => {
      if (op.want === undefined) return put(op.item, "waiting");
      if (op.until !== undefined && op.until <= now) op.sent = true;
      if (!op.sent && op.until !== undefined) soonest = Math.min(soonest, op.until);
      put(op.item, op.sent ? (op.want.dismiss === true ? "dismissed" : "answered") : "held", op.want);
    };
    const newer = (op: Op) => !op.pushing && op.mark !== undefined && this.readNo !== undefined && this.readNo > op.mark;
    const listed = new Set<string>();
    for (const item of this.items ?? []) {
      listed.add(item.id);
      const op = this.ops.get(item.id);
      // The hub still had it held after it went here: it is on its way.
      if (op !== undefined && !(newer(op) && !(op.sent && item.held !== undefined))) {
        mine(op);
        continue;
      }
      if (op !== undefined && item.held === undefined) this.ops.delete(item.id);
      if (item.held === undefined) {
        put(item, "waiting");
        continue;
      }
      const { text, attachments, dismiss, by } = item.held;
      const until = this.local(item.held.until);
      const said: Said = { text, files: attachments, dismiss, own: op?.want?.own ?? !(item.options ?? []).includes(text ?? ""), by: by?.personId === this.layer.store.getState().me ? undefined : by };
      if (until > now) soonest = Math.min(soonest, until);
      put(item, until > now ? "held" : dismiss === true ? "dismissed" : "answered", said);
    }
    for (const [id, op] of this.ops) {
      if (listed.has(id)) continue;
      if (newer(op)) {
        if (op.want === undefined) {
          this.ops.delete(id);
          continue;
        }
        op.sent = true;
      }
      mine(op);
    }
    // One that left the list without this window: answered elsewhere, or taken back.
    if (this.items !== undefined) {
      for (const [id, e] of this.snap.entries) if (!entries.has(id) && (e.state === "waiting" || e.state === "held")) this.seen.set(id, { ...e, state: "answered", said: undefined });
    }
    for (const [id, e] of entries) this.seen.set(id, e);
    const all = [...entries.values()];
    const gone = (e: Entry): Entry => (entries.has(e.id) ? e : { ...e, state: "answered", said: undefined });
    const rows = this.over ? inboxHeld(this.snap.rows, all).map(gone) : inboxList(all);
    this.snap = { loaded: this.items !== undefined, entries, rows, count: inboxCount(all), over: this.over };
    clearTimeout(this.expiry);
    if (soonest !== Infinity) this.expiry = setTimeout(() => this.settle(), Math.max(0, soonest - now) + 20);
    this.follow();
    this.tell();
  }

  // ── What is open ─────────────────────────────────────────────────────────

  private get view() {
    const { view } = inboxView.getState();
    return view?.inbox === this ? view : undefined;
  }

  get open(): boolean {
    return this.view !== undefined;
  }
  /** Going through what waits, its list beside. */
  get running(): boolean {
    return this.view?.run === true;
  }
  /** A click just after a question took another's place was meant for the one before. */
  get armed(): boolean {
    return Date.now() - this.shownAt > INBOX_ARM_MS;
  }

  draftKey(id: string): string {
    return `${this.key}#${id}`;
  }
  private get typed(): boolean {
    const view = this.view;
    if (view === undefined) return false;
    const d = draftsOf(this.layer).get(view.aim.draftKey);
    return d.text.trim() !== "" || d.attached.length > 0;
  }

  /** The button: the first that waits, or away with it all. */
  toggle(): void {
    if (this.running) return this.close();
    const first = inboxNext(this.snap.rows, undefined);
    if (first !== undefined) this.show(first.id, true);
  }

  /** Opens an item. One the list doesn't have any more brings what it was. */
  show(id: string, run: boolean, was?: InboxItem): void {
    if (was !== undefined && this.entry(id) === undefined) this.seen.set(id, { id, at: was.at, state: "answered", item: was });
    const entry = this.entry(id);
    if (entry === undefined) return;
    this.stay();
    if (!this.open) this.from = document.activeElement?.matches(":focus-visible") === true ? document.activeElement : null;
    this.shownAt = Date.now();
    inboxView.setState({ view: { inbox: this, run, id, head: headOf(this, entry.item.job?.title), aim: this.aim(entry) } });
  }

  close(): void {
    if (this.view === undefined) return;
    this.stay();
    this.over = false;
    inboxView.setState({ view: undefined });
    const from = this.from;
    this.from = null;
    this.settle();
    // The box of the chat takes the focus as it comes back; anything else that had it gets it again.
    if (from instanceof HTMLElement && !from.matches("textarea,[data-tray]")) requestAnimationFrame(() => from.isConnected && from.focus());
  }

  /** The next one no longer opens by itself: the person is typing, or went to one themselves. */
  stay(): void {
    clearTimeout(this.advance);
    this.advance = undefined;
  }

  step(by: 1 | -1): void {
    const view = this.view;
    if (view === undefined) return;
    this.stay();
    const to = inboxStep(this.snap.rows, view.id, by);
    if (to !== undefined && to.id !== view.id) this.show(to.id, true);
  }

  /** The pointer over the list keeps its rows where they are. */
  hover(over: boolean): void {
    if (over === this.over) return;
    this.over = over;
    this.settle();
  }

  private go(): void {
    const view = this.view;
    if (view?.run !== true) return;
    clearTimeout(this.advance);
    const next = () => inboxNext(this.snap.rows, view.id);
    this.advance = setTimeout(
      () => {
        const to = next();
        if (to === undefined) this.close();
        else this.show(to.id, true);
      },
      next() === undefined ? INBOX_LAST_MS : INBOX_NEXT_MS,
    );
  }

  /** The open one was answered elsewhere or taken back, or nothing is left. */
  private follow(): void {
    const view = this.view;
    if (view?.run !== true || this.advance !== undefined || this.typed) return;
    const live = this.snap.entries.get(view.id)?.state;
    if ((live === undefined || this.snap.rows.length === 0) && this.snap.loaded) this.go();
  }

  private aim(entry: Entry): ComposerAim {
    const { id, item } = entry;
    return {
      draftKey: this.draftKey(id),
      quote: quoteOf(item.text),
      answers: (text) => {
        this.stay();
        if (item.kind !== "question" || this.snap.entries.get(id)?.state !== "waiting" || asksBack(text)) return undefined;
        return (said) => this.answer(id, { text: said.text, files: said.files, own: true });
      },
    };
  }

  // ── Answers ──────────────────────────────────────────────────────────────

  answer(id: string, said: Said): void {
    const item = this.snap.entries.get(id)?.item;
    if (item === undefined || this.snap.entries.get(id)?.state !== "waiting") return;
    const before = this.ops.get(id);
    this.ops.set(id, { item, want: { ...said, crid: crypto.randomUUID() }, at: before?.at, acked: false, sent: false, until: undefined, mark: undefined, pushing: before?.pushing ?? false });
    this.lastOp = id;
    this.stay();
    const view = this.view;
    this.settle();
    if (view?.run === true && (view.id === id || inboxNext(this.snap.rows, view.id) === undefined)) this.go();
    this.keep();
    void this.push(id);
  }

  dismiss(id: string): void {
    this.answer(id, { dismiss: true });
  }

  undo(id: string): void {
    const entry = this.snap.entries.get(id);
    if (entry?.state !== "held" || entry.said?.by !== undefined) return;
    this.stay();
    const op = this.ops.get(id);
    if (op === undefined) {
      // Given on another device, or before this window: the hub has it, under an id only it knows.
      const said = entry.said ?? {};
      this.ops.set(id, { item: entry.item, want: undefined, at: { ...said, crid: "" }, acked: false, sent: false, until: undefined, mark: undefined, pushing: false });
      this.back(id, said);
    } else {
      this.back(id, op.want);
      op.want = undefined;
      op.acked = false;
      op.until = undefined;
    }
    if (this.lastOp === id) this.lastOp = undefined;
    if (this.view !== undefined && this.view.id !== id) this.show(id, this.running);
    this.settle();
    this.keep();
    void this.push(id);
  }

  /** The newest answer that can still be taken back. */
  undoLast(): boolean {
    const id = this.lastOp;
    if (id === undefined || this.snap.entries.get(id)?.state !== "held") return false;
    this.undo(id);
    return true;
  }

  /** Words of one's own go back in the box they were typed in. */
  private back(id: string, said: Said | undefined): void {
    if (said?.own !== true) return;
    const drafts = draftsOf(this.layer);
    const key = this.draftKey(id);
    if (said.text !== undefined && drafts.get(key).text.trim() === "") drafts.set(key, (d) => ({ ...d, text: said.text ?? "" }));
    void Promise.resolve(said.files).then((files) => {
      if (files !== undefined && files !== "left" && files.length > 0) drafts.restore(key, "", files);
    });
  }

  /** Brings the hub to what the person wants for an item, one call at a time. */
  private async push(id: string): Promise<void> {
    const op = this.ops.get(id);
    if (op === undefined || op.pushing) return;
    op.pushing = true;
    const { layer, projectRef } = this;
    for (let cur = this.ops.get(id); cur !== undefined; cur = this.ops.get(id)) {
      cur.pushing = true;
      const want = cur.want;
      const at = cur.at;
      if (at !== undefined && at.crid !== want?.crid) {
        const out = await layer.call("inbox_undo", { projectRef, id });
        if (!out.ok && CUT_OFF.has(out.error.code)) {
          await this.live();
          continue;
        }
        if (!out.ok && out.error.reason === "sent") {
          // Too late: the bot has it.
          toast({ title: "Already sent", key: `inbox-${id}` });
          Object.assign(cur, { want: at, at, acked: true, sent: true });
          break;
        }
        cur.at = undefined;
        this.keep();
        continue;
      }
      if (want === undefined || cur.acked) break;
      const files = await want.files;
      if (this.ops.get(id)?.want !== want) continue;
      if (files === "left" || (files === undefined && want.files !== undefined)) {
        // A file didn't upload: the words are back in the box, which says which.
        this.ops.delete(id);
        if (this.open && this.view?.id !== id) this.show(id, this.running);
        break;
      }
      const sending: Want = { ...want, files };
      if (cur.want === want) cur.want = sending;
      cur.at = sending;
      this.keep();
      const out = await layer.call("inbox_answer", {
        projectRef,
        id,
        clientRequestId: want.crid,
        tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
        ...(want.dismiss === true ? { dismiss: true as const } : { text: want.text ?? "" }),
        ...(files !== undefined && files.length > 0 ? { attachments: files.map((f) => f.attachmentId) } : {}),
      });
      const now = this.ops.get(id);
      if (now === undefined) break;
      if (!out.ok && CUT_OFF.has(out.error.code)) {
        await this.live();
        continue;
      }
      if (now.want !== sending) {
        now.at = out.ok ? sending : undefined;
        continue;
      }
      if (out.ok) {
        Object.assign(now, { acked: true, sent: out.output.held === undefined, until: out.output.held === undefined ? undefined : this.local(out.output.held.until) });
        break;
      }
      this.ops.delete(id);
      if (out.error.reason === "answered") toast({ title: "Already answered", key: `inbox-${id}` });
      else {
        this.back(id, sending);
        toast({ title: "Couldn’t send your answer", description: out.error.message, tone: "danger", key: `inbox-${id}` });
      }
      void layer.queryClient.invalidateQueries({ queryKey: ["inbox_list"] });
      break;
    }
    const last = this.ops.get(id);
    if (last !== undefined) {
      last.pushing = false;
      last.mark = layer.readsStarted();
      // Undone, and the hub never had it or has let it go.
      if (last.want === undefined && this.items?.some((i) => i.id === id && i.held === undefined) === true) this.ops.delete(id);
    }
    this.settle();
    this.keep();
  }

  /** Once there is a connection again; never at once, so a link that keeps going isn't asked without end. */
  private async live(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, AGAIN_MS));
    const { store } = this.layer;
    const there = () => {
      const s = store.getState();
      return s.fresh && s.hub.phase === "live";
    };
    if (there()) return;
    await new Promise<void>((resolve) => {
      const stop = store.subscribe(() => {
        if (!there()) return;
        stop();
        resolve();
      });
    });
  }

  get sending(): boolean {
    return [...this.ops.values()].some((op) => op.want?.files instanceof Promise);
  }

  private keptUnder(): string {
    return `${this.layer.hub}:${this.key}:${this.layer.store.getState().me ?? ""}`;
  }

  /** What the hub hasn't taken yet, for the next start. */
  private keep(): void {
    this.restore();
    if (!this.restored) return;
    const mine = [...this.ops.values()]
      .filter((op) => !op.acked && !op.sent && (op.want !== undefined || op.at !== undefined) && !(op.want?.files instanceof Promise))
      .map((op): Kept => ({ item: op.item, want: op.want, at: op.at }));
    try {
      const all = readKept();
      const { [this.keptUnder()]: _, ...rest } = all;
      if (_ === undefined && mine.length === 0) return;
      window.localStorage.setItem(KEPT, JSON.stringify(mine.length === 0 ? rest : { ...rest, [this.keptUnder()]: mine }));
    } catch {
      // Without storage they go while the window is open.
    }
  }
}

const inboxes = new WeakMap<DataLayer, Map<string, Inbox>>();
const live = new Set<Inbox>();
holdOnReload(() => [...live].some((i) => i.sending));

export const inboxOf = (layer: DataLayer, key: string, projectRef: ProjectRef): Inbox => {
  const all = inboxes.get(layer) ?? new Map<string, Inbox>();
  inboxes.set(layer, all);
  let inbox = all.get(key);
  if (inbox === undefined) {
    inbox = new Inbox(layer, key, projectRef);
    all.set(key, inbox);
    live.add(inbox);
  }
  return inbox;
};
