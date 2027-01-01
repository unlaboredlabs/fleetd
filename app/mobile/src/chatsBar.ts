// What the chats list's bars say, as Messages' on iOS 26: at the top, the person's avatar, which opens Settings (in the
// iPhone Duo's side strip, one of iOS's buttons there), and the link's word in the title's place; at the bottom, a
// round button whose menu picks a filter, beside the search field (screens/Chats.tsx, ui/Toolbar.tsx).
import type { SFSymbol } from "expo-symbols";
import type { HubState, HubUpdateData, UpdateRun } from "./desktop";
import type { Restart } from "./store";
import type { HubWord } from "./hubWord";
import type { Filter } from "./lists";

export interface FilterChoice {
  readonly id: Filter;
  readonly title: string;
  readonly symbol: SFSymbol;
  /** How many chats it holds that want you, when any do. */
  readonly subtitle?: string;
}

const CHOICES: ReadonlyArray<Omit<FilterChoice, "subtitle">> = [
  { id: "all", title: "All Chats", symbol: "bubble.left.and.bubble.right" },
  { id: "unread", title: "Unread", symbol: "message.badge" },
  { id: "needsYou", title: "Needs You", symbol: "hand.raised" },
  { id: "pinned", title: "Pinned", symbol: "pin" },
  { id: "archived", title: "Archived", symbol: "archivebox" },
];

/** The filters menu, in its order: Unread counts its chats, Needs You the chats that wait on you. */
export const filterChoices = (counts: { readonly unread: number; readonly needsYou: number }): readonly FilterChoice[] =>
  CHOICES.map((c) => {
    const n = c.id === "unread" ? counts.unread : c.id === "needsYou" ? counts.needsYou : 0;
    return n > 0 ? { ...c, subtitle: n === 1 ? "1 chat" : `${String(n)} chats` } : c;
  });

/** A filter's symbol in the list's own menu beside the chat (screens/BesideBars.tsx), the one that's on a checkmark. */
const FILTER_ICON = { all: "chats", unread: "unread", needsYou: "hand", pinned: "pin", archived: "archive" } as const satisfies Record<Filter, string>;

/**
 * The filters as the menu of the list's own bar beside the chat: iOS's menu there takes a title and a symbol, so the
 * count rides in the title ("Unread · 3 chats") and the filter that's on has a checkmark for its symbol.
 */
export const filterItems = (choices: readonly FilterChoice[], selected: Filter): ReadonlyArray<{ readonly id: Filter; readonly label: string; readonly icon: (typeof FILTER_ICON)[Filter] | "done" }> =>
  choices.map((c) => ({ id: c.id, label: c.subtitle === undefined ? c.title : `${c.title}, ${c.subtitle}`, icon: c.id === selected ? "done" : FILTER_ICON[c.id] }));

/** The filter button's name for VoiceOver, with the filter that's on once it isn't All. */
export const filterLabel = (filter: Filter): string => (filter === "all" ? "Filter Chats" : `Filter Chats, ${CHOICES.find((c) => c.id === filter)?.title ?? ""}`);

export type LinkTone = "live" | "busy" | "down";

/** How the link to the hub is, in Settings' Status row's dot: green live, orange while it dials, grey once it can't. */
export const linkTone = (phase: HubState["phase"]): LinkTone => (phase === "live" ? "live" : phase === "connecting" || phase === "retrying" ? "busy" : "down");

export const linkWords = (phase: HubState["phase"]): string =>
  phase === "live" ? "Connected" : phase === "connecting" ? "Connecting…" : phase === "retrying" ? "Reconnecting…" : phase === "refused" ? "Key refused" : "Not connected";

/**
 * The avatar at the top left: the person's first initial (the hub's before it says who they are, and on a hub before
 * people), and VoiceOver's words for it, which say it opens Settings and how the link is. It carries no mark: the
 * bar's title already says "Connecting…" or "Updating…" while the link is wrong, as iOS's account buttons carry none.
 * `restarting`: the bar's word for a planned restart (hubWord.ts).
 */
export const meAvatar = (meName: string | undefined, hubName: string, phase: HubState["phase"], restarting?: string): { readonly initial: string; readonly label: string } => {
  const name = (meName ?? "").trim() === "" ? hubName : (meName ?? "");
  const initial = [...name.trim()][0]?.toLocaleUpperCase() ?? "";
  return { initial, label: `Settings, ${restarting ?? linkWords(phase)}` };
};

/**
 * The avatar's symbol where it is one of iOS's bar buttons (the iPhone Duo's side strip): the initial on a disc, for a
 * letter SF Symbols draws (A to Z), else a person on one.
 */
export const meSymbol = (initial: string): SFSymbol => (/^[A-Z]$/u.test(initial) ? (`${initial.toLowerCase()}.circle.fill` as SFSymbol) : "person.crop.circle.fill");

/**
 * What the folded iPhone Duo's list shows of the bar's word (hubWord.ts), where its bar has no title to hold it: a ring
 * round the avatar that turns while the hub is dialled or updates; a still one, in the word's tone, while something
 * stays wrong (Not Connected, Not Updated), as long as it lasts; and the words themselves, for a moment, in a capsule
 * over the list, for Not Updated and Updated (Not Connected has its own alert). Undefined parts show nothing.
 */
export const stripSays = (word: HubWord | undefined): { readonly ring?: "turning" | "still"; readonly words?: string } => {
  if (word === undefined) return {};
  if (word.busy || word.text === "Updating…") return { ring: "turning" };
  if (word.text === "Updated") return { words: word.text };
  // A refused key has its own alert (Pair This Phone Again), which says it: the ring alone stays after it.
  if (word.text === "Not Connected") return { ring: "still" };
  return { ring: "still", words: word.text };
};

/**
 * Which hub state the folded Duo's capsule says (stripSays' words), so it says each once: the same words of the same
 * update, the hub's own record of it first, as hubWord.ts reads them (the hub's run, else an admin's, else the restart
 * the phone saw), are the same state at every fold and launch; a new update is a new one.
 */
export const capsuleKey = (words: string, { update, run, restart }: { readonly update?: HubUpdateData | undefined; readonly run: UpdateRun | null; readonly restart: Restart | null }): string => {
  if (update?.finishedAt !== undefined) return `${words}|hub|${update.runId}|${update.finishedAt}`;
  if (run?.finishedAt !== undefined) return `${words}|run|${run.id}`;
  if (restart?.t === "updated") return `${words}|restart|${restart.to}|${String(restart.at)}`;
  return words;
};

/** The gap between the list's own bars beside the chat (screens/BesideBars.tsx) and the rows. */
export const BAR_GAP = 8;
/** The gap between those bars and the window's edge where nothing is there (the Duo's status sits in its side strip). */
const BAR_EDGE = 24;

/** How far the list's own top bar sits from the window's top: aligned with ChatBar's center under the status bar, else BAR_EDGE. */
export const topPad = (insetTop: number): number => (insetTop > 0 ? Math.max(0, insetTop - 2) : BAR_EDGE);
/** How far its bottom bar sits from the window's bottom: over the home indicator, never closer than BAR_EDGE. */
export const bottomPad = (insetBottom: number): number => Math.max(insetBottom, BAR_EDGE);

/** The side of the list's own bars' buttons and the search field's height, as iOS 26's glass bar buttons. */
export const BAR_BUTTON = 48;

/** How tall the list's own top bar is, from the window's top: topPad, the buttons, and its gap under them. */
export const besideTopBar = (insetTop: number): number => topPad(insetTop) + BAR_BUTTON + BAR_GAP;

/** How tall the list's own bottom bar is, from the window's bottom: its gap over the buttons, the buttons, and bottomPad. */
export const besideBottomBar = (insetBottom: number): number => BAR_GAP + BAR_BUTTON + bottomPad(insetBottom);
