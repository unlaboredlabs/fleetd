// What this phone keeps about its chats, each sign-in's apart: which are muted, as chat apps do per device, which the
// hub only counts by on this phone's icon (push.ts); how far each was read and which were marked unread by hand, which it shares with the
// person's other devices through the hub (reads.ts); and its copy of the person's pinned chats on each hub,
// which the hub keeps (pins.ts), and of their sections of chats (sections.ts), with which of those are folded here.
// Pure, so it is unit-tested; prefsStore.ts keeps it on disk.
import { wroteHere, type ChatMessage } from "./desktop";
import type { PinStore } from "./pins";
import type { ReadStore } from "./reads";
import type { Section, SectionStore } from "./sections";
import type { Key } from "./store";

/** A hub, by the origin the phone connects to (Paired.hub). */
export type HubOrigin = string;

/** What one sign-in keeps here of its chats. */
export interface Own {
  readonly muted: readonly Key[];
  /** The newest seq read, by chat. A chat with none yet counts as read up to what it held when first seen. */
  readonly read: Readonly<Record<Key, number>>;
  /** Marked unread by hand: a dot, until the chat is opened. */
  readonly unread: readonly Key[];
  /** Those marked so here, or read again since, that the hub hasn't taken yet: all of them on a hub from before it kept them. */
  readonly unreadPending: readonly Key[];
}

/** The chats in it are those of the sign-in shown (`readOwner`). */
export interface Prefs extends Own {
  /** Pinned chats by hub, in the person's order: this phone's copy of each hub's (pins.ts). */
  readonly pins: Readonly<Record<HubOrigin, readonly Key[]>>;
  /** Hubs whose pins changed here and haven't been taken by the hub yet: sent on its next live link. */
  readonly pinsPending: readonly HubOrigin[];
  /**
   * Pinned before the hubs kept them, by an older build, for whichever hub it was paired with: a hub without pins of
   * its own shows these, and claims those of its own chats once (pins.ts).
   */
  readonly legacyPinned: readonly Key[];
  /** The person's sections of chats by hub, in their order: this phone's copy of each hub's (sections.ts). */
  readonly sections: Readonly<Record<HubOrigin, readonly Section[]>>;
  /** Hubs whose sections changed here and haven't been taken by the hub yet: sent on its next live link. */
  readonly sectionsPending: readonly HubOrigin[];
  /** The sections folded to their label on this phone, each by its hub and id (foldKey), as the desktop keeps them:
   * every hub has a Bots. A bare id is one folded before folds were kept by hub, and holds for each hub. */
  readonly folded: readonly string[];
  /** Whose `read`, `muted` and `unread` are: the sign-in shown (reads.ts readOwner). "": from an older build, the next one shown's. */
  readonly readOwner: string;
  /** Those of the other sign-ins this phone had: another person's, or another workspace's. */
  readonly kept: Readonly<Record<string, Own>>;
  /** What an older build muted and marked unread, in one list for every workspace, until each one saved here has it (`share`). */
  readonly old: Pick<Own, "muted" | "unread"> | null;
  /** By hub, the last hub state the folded Duo's capsule said (chatsBar.ts capsuleKey): said once, not at each fold or launch. */
  readonly told: Readonly<Record<HubOrigin, string>>;
  /** The runtime version of the newer build the chats list said waits (appBuild.ts), once tapped: not said again for it. */
  readonly newBuild: string;
}

export const noPrefs: Prefs = { pins: {}, pinsPending: [], legacyPinned: [], sections: {}, sectionsPending: [], folded: [], muted: [], read: {}, readOwner: "", kept: {}, old: null, unread: [], unreadPending: [], told: {}, newBuild: "" };

const NOTHING_OWN: Own = { muted: [], read: {}, unread: [], unreadPending: [] };

/** A folded section's key in `folded`: its hub's, then its id. A hub is an origin, with no "#" in it. */
export const foldKey = (hub: HubOrigin, id: string): string => `${hub}#${id}`;

/** The ids of `hub`'s sections folded on this phone: its own, and those folded before folds were kept by hub. */
export const foldedOn = (folded: Prefs["folded"], hub: HubOrigin): readonly string[] => {
  const mine = `${hub}#`;
  return folded.flatMap((k) => (k.startsWith(mine) ? [k.slice(mine.length)] : k.includes("#") ? [] : [k]));
};

/** The pins this phone shows for `hub`: its own, else the ones from before the hubs kept them. */
export const pinsOf = (p: Prefs, hub: HubOrigin): readonly Key[] => p.pins[hub] ?? p.legacyPinned;

/** One hub's pins in the phone's prefs, as its session keeps them (pins.ts PinStore): nothing of another hub's. */
export const hubPinStore = (get: () => Prefs, dispatch: (a: PrefsAction) => void, hub: HubOrigin): PinStore => ({
  saved: () => pinsOf(get(), hub),
  save: (keys) => dispatch({ t: "pins", hub, keys }),
  pending: () => get().pinsPending.includes(hub),
  setPending: (on) => dispatch({ t: "pinsPending", hub, on }),
});

const NO_SECTIONS: readonly Section[] = [];

/** The sections this phone shows for `hub`. */
export const sectionsOf = (p: Prefs, hub: HubOrigin): readonly Section[] => p.sections[hub] ?? NO_SECTIONS;

/** One hub's sections in the phone's prefs, as its session keeps them (sections.ts SectionStore). */
export const hubSectionStore = (get: () => Prefs, dispatch: (a: PrefsAction) => void, hub: HubOrigin): SectionStore => ({
  saved: () => sectionsOf(get(), hub),
  save: (sections) => dispatch({ t: "sections", hub, sections }),
  pending: () => get().sectionsPending.includes(hub),
  setPending: (on) => dispatch({ t: "sectionsPending", hub, on }),
});

/**
 * One sign-in's marks in the phone's prefs, as its session keeps them (reads.ts ReadStore): nothing while another
 * sign-in is the one shown, whose they are then.
 */
export const ownReadStore = (get: () => Prefs, dispatch: (a: PrefsAction) => void, onPrefs: (listener: (now: Prefs, was: Prefs) => void) => () => void, owner: string): ReadStore => {
  const shown = () => get().readOwner === owner;
  return {
    read: () => (shown() ? get().read : {}),
    forward: (marks, unread) => void (shown() && dispatch({ t: "reads", marks, ...(unread === undefined ? {} : { unread }) })),
    unread: (key) => shown() && get().unread.includes(key),
    pending: () => (shown() ? get().unreadPending : []),
    sent: (marks) => void (shown() && dispatch({ t: "unreadSent", marks })),
    begin: (lastSeqs) => void (shown() && dispatch({ t: "seen", lastSeqs })),
    onChange: (listener) => onPrefs((now, was) => void ((now.read !== was.read || now.unreadPending !== was.unreadPending) && now.readOwner === owner && listener())),
  };
};

/** The most chats pinned, as Messages allows: the hub's CHAT_PINS_MAX. */
export const MAX_PINNED = 9;

/** The pins with `key` pinned (last) or unpinned; null when it can't be pinned, as the most are. */
export const togglePin = (pinned: readonly Key[], key: Key, on: boolean): readonly Key[] | null =>
  on && !pinned.includes(key) && pinned.length >= MAX_PINNED ? null : toggle(pinned, key, on);

const toggle = (keys: readonly Key[], key: Key, on: boolean): readonly Key[] => (keys.includes(key) === on ? keys : on ? [...keys, key] : keys.filter((k) => k !== key));

export type PrefsAction =
  /** A hub's pins as they are now: pinned or moved here, or read from the hub. */
  | { readonly t: "pins"; readonly hub: HubOrigin; readonly keys: readonly Key[] }
  /** A hub's pins changed here and wait to be sent (on), or the hub took them (off). */
  | { readonly t: "pinsPending"; readonly hub: HubOrigin; readonly on: boolean }
  /** A hub's sections as they are now: changed here, or read from the hub. */
  | { readonly t: "sections"; readonly hub: HubOrigin; readonly sections: readonly Section[] }
  /** A hub's sections changed here and wait to be sent (on), or the hub took them (off). */
  | { readonly t: "sectionsPending"; readonly hub: HubOrigin; readonly on: boolean }
  /** A section folded to its label (on) or opened again, on this phone. */
  | { readonly t: "fold"; readonly hub: HubOrigin; readonly id: string; readonly on: boolean }
  | { readonly t: "mute"; readonly key: Key; readonly on: boolean }
  /** Read up to `seq`: the chat was open with it on screen. */
  | { readonly t: "read"; readonly key: Key; readonly seq: number }
  | { readonly t: "unread"; readonly key: Key }
  /** The sign-in shown is `owner`'s from here on: its own marks, mutes and unread marks come back, and the last one's are put away. */
  | { readonly t: "readAs"; readonly owner: string }
  /** The sign-ins saved on this phone: each has what an older build muted and marked unread for all of them. */
  | { readonly t: "share"; readonly owners: readonly string[] }
  /**
   * Read on another device up to these, or written there. `unread`: the chats the hub keeps marked unread by hand, all
   * but for those changed here and not sent yet; without it, those here stay so.
   */
  | { readonly t: "reads"; readonly marks: Readonly<Record<Key, number>>; readonly unread?: readonly Key[] }
  /** The hub took these chats' marks by hand, each as unread or read. */
  | { readonly t: "unreadSent"; readonly marks: Readonly<Record<Key, boolean>> }
  /** Chats seen for the first time count as read up to what they hold. */
  | { readonly t: "seen"; readonly lastSeqs: Readonly<Record<Key, number>> }
  /** The folded Duo's capsule said this hub state (`key`). */
  | { readonly t: "told"; readonly hub: HubOrigin; readonly key: string }
  /** The list's word for the newer build of `runtime` was tapped. */
  | { readonly t: "newBuild"; readonly runtime: string };

export const reducePrefs = (p: Prefs, a: PrefsAction): Prefs => {
  switch (a.t) {
    case "pins": {
      const keys = [...new Set(a.keys)].slice(0, MAX_PINNED);
      const was = p.pins[a.hub];
      return was !== undefined && keys.length === was.length && keys.every((k, i) => was[i] === k) ? p : { ...p, pins: { ...p.pins, [a.hub]: keys } };
    }
    case "pinsPending": {
      const pending = toggle(p.pinsPending, a.hub, a.on);
      return pending === p.pinsPending ? p : { ...p, pinsPending: pending };
    }
    case "sections": {
      const was = p.sections[a.hub];
      return was !== undefined && sameSections(was, a.sections) ? p : { ...p, sections: { ...p.sections, [a.hub]: a.sections } };
    }
    case "sectionsPending": {
      const pending = toggle(p.sectionsPending, a.hub, a.on);
      return pending === p.sectionsPending ? p : { ...p, sectionsPending: pending };
    }
    case "fold": {
      // Kept by hub from now on; one folded before then, by its id alone, goes as it opens.
      const folded = toggle(a.on ? p.folded : toggle(p.folded, a.id, false), foldKey(a.hub, a.id), a.on);
      return folded === p.folded ? p : { ...p, folded };
    }
    case "mute":
      return { ...p, muted: toggle(p.muted, a.key, a.on) };
    case "read": {
      const unread = toggle(p.unread, a.key, false);
      if ((p.read[a.key] ?? -1) >= a.seq && unread === p.unread) return p;
      const unreadPending = unread === p.unread ? p.unreadPending : toggle(p.unreadPending, a.key, true);
      return { ...p, read: { ...p.read, [a.key]: Math.max(a.seq, p.read[a.key] ?? 0) }, unread, unreadPending };
    }
    case "unread":
      return { ...p, unread: toggle(p.unread, a.key, true), unreadPending: toggle(p.unreadPending, a.key, true) };
    case "unreadSent": {
      const unreadPending = p.unreadPending.filter((k) => a.marks[k] !== p.unread.includes(k));
      return unreadPending.length === p.unreadPending.length ? p : { ...p, unreadPending };
    }
    case "readAs": {
      if (p.readOwner === a.owner) return p;
      const { [a.owner]: own = NOTHING_OWN, ...others } = p.kept;
      if (p.readOwner === "") return { ...p, readOwner: a.owner, kept: others };
      const { muted, read, unread, unreadPending } = p;
      const empty = muted.length === 0 && unread.length === 0 && Object.keys(read).length === 0;
      return { ...p, ...own, readOwner: a.owner, kept: empty ? others : { ...others, [p.readOwner]: { muted, read, unread, unreadPending } } };
    }
    case "share": {
      const { old } = p;
      if (old === null) return p;
      const others = a.owners.filter((o) => o !== p.readOwner && p.kept[o] === undefined);
      return { ...p, old: null, kept: { ...p.kept, ...Object.fromEntries(others.map((o) => [o, { ...NOTHING_OWN, ...old, unreadPending: old.unread }])) } };
    }
    case "reads": {
      const newer = Object.entries(a.marks).filter(([k, seq]) => seq > (p.read[k] ?? -1));
      const read = newer.length === 0 ? p.read : { ...p.read, ...Object.fromEntries(newer) };
      if (a.unread === undefined) return read === p.read ? p : { ...p, read };
      // One read further on elsewhere since it was marked here goes by the hub's word too.
      const unreadPending = p.unreadPending.filter((k) => !newer.some(([key]) => key === k));
      const unread = [...p.unread.filter((k) => unreadPending.includes(k)), ...a.unread.filter((k) => !unreadPending.includes(k))];
      const same = unreadPending.length === p.unreadPending.length && unread.length === p.unread.length && unread.every((k) => p.unread.includes(k));
      return same ? (read === p.read ? p : { ...p, read }) : { ...p, read, unread, unreadPending };
    }
    case "seen": {
      const fresh = Object.entries(a.lastSeqs).filter(([k]) => p.read[k] === undefined);
      return fresh.length === 0 ? p : { ...p, read: { ...p.read, ...Object.fromEntries(fresh) } };
    }
    case "told":
      return p.told[a.hub] === a.key ? p : { ...p, told: { ...p.told, [a.hub]: a.key } };
    case "newBuild":
      return p.newBuild === a.runtime ? p : { ...p, newBuild: a.runtime };
  }
};

const sameSections = (a: readonly Section[], b: readonly Section[]): boolean =>
  a.length === b.length &&
  a.every((s, i) => {
    const o = b[i];
    return o !== undefined && s.id === o.id && s.name === o.name && s.chats.length === o.chats.length && s.chats.every((k, j) => k === o.chats[j]);
  });

/** Read back from disk: anything that isn't a Prefs' shape is dropped, field by field. */
export const parsePrefs = (raw: unknown): Prefs => {
  const o = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const keys = (v: unknown): Key[] => (Array.isArray(v) ? v.filter((k): k is string => typeof k === "string") : []);
  const marks = (v: unknown): Record<Key, number> => (typeof v === "object" && v !== null ? Object.fromEntries(Object.entries(v).filter((e): e is [string, number] => typeof e[1] === "number")) : {});
  const own = (v: unknown): Own => {
    const s = typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
    // From before the hub kept them, all are still to send.
    return { muted: keys(s.muted), read: marks(s.read), unread: keys(s.unread), unreadPending: keys(s.unreadPending ?? s.unread) };
  };
  const kept = typeof o.kept === "object" && o.kept !== null && !Array.isArray(o.kept) ? Object.entries(o.kept).map(([owner, v]) => [owner, own(v)] as const) : [];
  // An older build's: whose they are wasn't kept.
  const shown = own(o);
  const old = typeof o.readOwner !== "string" ? shown : typeof o.old === "object" && o.old !== null ? own(o.old) : null;
  const pins = typeof o.pins === "object" && o.pins !== null && !Array.isArray(o.pins) ? Object.entries(o.pins).map(([hub, k]) => [hub, keys(k).slice(0, MAX_PINNED)] as const) : [];
  const section = (v: unknown): Section[] => {
    const s = typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
    return typeof s.id === "string" && typeof s.name === "string" ? [{ id: s.id, name: s.name, chats: keys(s.chats) }] : [];
  };
  const told = typeof o.told === "object" && o.told !== null && !Array.isArray(o.told) ? Object.entries(o.told).filter((e): e is [string, string] => typeof e[1] === "string") : [];
  const sections = typeof o.sections === "object" && o.sections !== null && !Array.isArray(o.sections) ? Object.entries(o.sections).map(([hub, v]) => [hub, Array.isArray(v) ? v.flatMap(section) : []] as const) : [];
  return {
    pins: Object.fromEntries(pins),
    pinsPending: keys(o.pinsPending),
    // An older build's `pinned`: one list, for the hub it was paired with.
    legacyPinned: keys(o.legacyPinned ?? o.pinned).slice(0, MAX_PINNED),
    sections: Object.fromEntries(sections),
    sectionsPending: keys(o.sectionsPending),
    folded: keys(o.folded),
    ...shown,
    readOwner: typeof o.readOwner === "string" ? o.readOwner : "",
    kept: Object.fromEntries(kept),
    old: old === null || (old.muted.length === 0 && old.unread.length === 0) ? null : { muted: old.muted, unread: old.unread },
    told: Object.fromEntries(told),
    newBuild: typeof o.newBuild === "string" ? o.newBuild : "",
  };
};

/**
 * How many messages from the other side came after what was read: those the phone holds, plus every newer one it
 * doesn't hold (the hub's seq counts every message, so the seqs between are counted as they may be the lead's), before
 * and after what it holds. Your own (`me`, on any device) don't count, nor what came before your newest (you'd read it
 * to answer), nor anything when the chat is unknown here. A teammate's do, as on the desktop and on the app's icon.
 */
export const unreadCount = (p: Prefs, key: Key, lastSeq: number | undefined, messages: readonly Pick<ChatMessage, "seq" | "author" | "person" | "mentionFrom" | "history">[], me?: string): number => {
  const read = p.read[key];
  if (read === undefined || lastSeq === undefined || lastSeq <= read) return 0;
  const after = messages.filter((m) => m.seq > read);
  const from = after.findLast((m) => (me === undefined ? m.author === "human" : wroteHere(m, me)))?.seq ?? read;
  const held = after.filter((m) => m.seq > from);
  const unheld = Math.max(0, lastSeq - from - held.filter((m) => m.seq <= lastSeq).length);
  return held.length + unheld;
};
