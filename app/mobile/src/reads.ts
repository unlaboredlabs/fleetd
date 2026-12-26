// How far this person has read each chat, kept with their other devices: the hub holds the newest message seen in each
// (chat_reads_get / _set), which only moves forward. This phone keeps its own marks too (prefs.ts read), so a chat
// opened here is read at once and stays read offline. The two meet here: the hub's newer marks are taken over, on each
// snapshot and when another device moved one (chat.reads), and this phone's newer ones go up, a moment after the first
// of them and many in one call. What this person wrote on another device is read here as well. A chat neither has a
// mark for starts read, not as a backlog of unread, once the hub has said it has none. A chat marked unread by hand goes
// the same way: here at once, and on every device of theirs until it is opened on one. A hub from before the marks, or
// a key with no person, keeps none, and this phone's own do, as before.
import { sha256 } from "@noble/hashes/sha2.js";
import { utf8Encode } from "./bytes";
import { CHAT_UNREAD, wroteHere, type HubEvent, type ChatMessageEventData, type ToolInput } from "./desktop";
import type { Typed } from "./hub/client";
import { keyOf, refOf, type Key } from "./store";

type Marks = Readonly<Record<Key, number>>;

/**
 * Whose marks a sign-in's are, kept apart on this phone from another person's or workspace's: its hub and its key,
 * which is one person's. Only a digest of the key is kept outside the keychain. A person who pairs again starts from
 * what the hub holds.
 */
export const readOwner = (hub: string, key: string): string => `${hub}#${[...sha256(utf8Encode(key)).slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;

/** This phone's own marks (prefsStore.ts readStoreFor). */
export interface ReadStore {
  read(): Marks;
  /** Moves marks forward, never back. `unread`: the chats the hub keeps marked unread by hand; without it, those here stay so. */
  forward(marks: Marks, unread?: readonly Key[]): void;
  /** Whether a chat is marked unread by hand. */
  unread(key: Key): boolean;
  /** Marked unread by hand here, or read again since, and not on the hub yet. */
  pending(): readonly Key[];
  /** The hub took these: whether each is marked unread. */
  sent(marks: Readonly<Record<Key, boolean>>): void;
  /** Where the chats without a mark start. */
  begin(marks: Marks): void;
  /** Calls back when a mark moved; returns the unsubscribe. */
  onChange(listener: () => void): () => void;
}

export type ReadCall = <T extends "chat_reads_get" | "chat_reads_set">(tool: T, input: ToolInput<T>) => Promise<Typed<T>>;

/** Marks in memory: a session made without a store (tests, a screen's own). None is made by hand there. */
export const memoryReads = (start: Marks = {}): ReadStore => {
  let marks = start;
  const listeners = new Set<() => void>();
  const set = (next: Marks) => {
    marks = next;
    for (const l of listeners) l();
  };
  return {
    read: () => marks,
    forward: (m) => set({ ...marks, ...Object.fromEntries(Object.entries(m).filter(([k, seq]) => seq > (marks[k] ?? -1))) }),
    unread: () => false,
    pending: () => [],
    sent: () => undefined,
    begin: (m) => set({ ...m, ...marks }),
    onChange: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
};

/** Chats read one after another go up together, this long after the first. */
const SEND_AFTER_MS = 1_000;
/** The most marks one call takes (chat_reads_set). */
const READS_MAX = 2_000;

export class Reads {
  readonly #call: ReadCall;
  readonly #store: ReadStore;
  /** This hub's chats with their newest seq: only those are marked, and only their marks go up. */
  readonly #chats: () => Marks;
  /** What the hub says it serves. */
  readonly #features: () => readonly string[] | undefined;
  /** What the hub is known to hold: what it answered, and what it took from here since. */
  readonly #held = new Map<Key, number>();
  /** Whether the hub keeps them: unknown until it answers. */
  #onHub: boolean | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #off: (() => void) | undefined;

  constructor(call: ReadCall, store: ReadStore, chats: () => Marks, features: () => readonly string[] | undefined) {
    this.#call = call;
    this.#store = store;
    this.#chats = chats;
    this.#features = features;
  }

  start(): void {
    this.#off ??= this.#store.onChange(() => this.#soon());
  }

  stop(): void {
    this.#off?.();
    this.#off = undefined;
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  /** On each snapshot, and when another of this person's devices moved a mark. */
  async read(): Promise<void> {
    const r = await this.#call("chat_reads_get", {});
    if (this.#off === undefined) return;
    if (r.ok) {
      this.#onHub = true;
      const marks: Record<Key, number> = {};
      for (const { projectRef, seq } of r.output.reads) {
        const key = keyOf(projectRef);
        marks[key] = seq;
        this.#hold(key, seq);
      }
      this.#store.forward(marks, this.#byHand() ? r.output.reads.flatMap(({ projectRef, unread }) => (unread === true ? [keyOf(projectRef)] : [])) : undefined);
    } else if (r.error.code === "not_found" || r.error.code === "forbidden") this.#onHub = false;
    // Not reached: the next live link asks again.
    else return;
    this.known();
    this.#soon();
  }

  /** This hub's chats changed: one with no mark on any device starts read, once the hub has said so. */
  known(): void {
    if (this.#onHub === undefined) return;
    const marks = this.#store.read();
    const fresh = Object.entries(this.#chats()).filter(([key]) => marks[key] === undefined);
    if (fresh.length > 0) this.#store.begin(Object.fromEntries(fresh));
  }

  /** A message someone wrote: this person's own, on any device of theirs, is read here up to it. */
  event(event: HubEvent, me: string | undefined): void {
    if (event.type !== "chat.message") return;
    const data = event.data as ChatMessageEventData | undefined;
    if (data?.author !== "human") return;
    // Too big for the event to say who wrote it: the hub's own mark does.
    if (data.message === undefined) return void (this.#onHub === true && this.read());
    if (me === undefined || !wroteHere(data.message, me)) return;
    const key = keyOf(data.projectRef);
    this.#store.forward({ [key]: data.seq });
    // Written in elsewhere, one marked unread by hand is read: the hub says so.
    if (this.#byHand() && this.#store.unread(key)) void this.read();
  }

  /** Whether the hub keeps the chats marked unread by hand. */
  #byHand(): boolean {
    return this.#onHub === true && this.#features()?.includes(CHAT_UNREAD) === true;
  }

  /** This phone's newer marks, and those made by hand, to the hub now, over `call` when the app's own link may be gone. */
  async send(call: ReadCall = this.#call): Promise<void> {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (this.#onHub !== true) return;
    const newer = this.#newer();
    if (newer.length === 0) return;
    const hand = new Set(this.#byHand() ? this.#store.pending() : []);
    const reads = newer.slice(0, READS_MAX).map(([key, seq]) => ({ projectRef: refOf(key), seq, ...(hand.has(key) ? { unread: this.#store.unread(key) } : {}) }));
    const r = await call("chat_reads_set", { reads });
    // One it didn't take goes with the next, or on the next live link.
    if (!r.ok) return;
    this.#store.sent(Object.fromEntries(reads.flatMap(({ projectRef, unread }) => (unread === undefined ? [] : [[keyOf(projectRef), unread]]))));
    // A chat it no longer has isn't in its answer, and isn't sent again as it is.
    for (const [key, seq] of newer.slice(0, READS_MAX)) this.#hold(key, seq);
    for (const { projectRef, seq } of r.output.reads) this.#hold(keyOf(projectRef), seq);
    if (newer.length > READS_MAX) return this.send(call);
  }

  #hold(key: Key, seq: number): void {
    this.#held.set(key, Math.max(seq, this.#held.get(key) ?? -1));
  }

  #newer(): ReadonlyArray<readonly [Key, number]> {
    const marks = this.#store.read();
    const hand = new Set(this.#byHand() ? this.#store.pending() : []);
    return Object.keys(this.#chats()).flatMap((key) => {
      const seq = marks[key];
      return seq === undefined || (seq <= (this.#held.get(key) ?? -1) && !hand.has(key)) ? [] : [[key, seq] as const];
    });
  }

  #soon(): void {
    if (this.#onHub !== true || this.#timer !== undefined || this.#off === undefined || this.#newer().length === 0) return;
    this.#timer = setTimeout(() => void this.send(), SEND_AFTER_MS);
  }
}
