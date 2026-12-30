// The phone's swipe-aside chats drawer: pure layout, gesture settle math, visual curves, and the chat bar's unread/waiting
// dot. Pure so every branch is unit-tested; ui/Drawer.tsx runs the worklets on the UI thread.
import { isArchived } from "./desktop";
import { needsMe } from "./lists";
import { unreadCount, type Prefs } from "./prefs";
import type { Strip } from "./split";
import type { Key, State } from "./store";

/** On the folded iPhone Duo (where iOS puts controls in a side strip), the open list takes ~70% of the window. */
const DUO_SHARE = 0.7;
const DUO_MAX = 360;

/**
 * On an ordinary iPhone (375–440 pt wide), 80% gives rows ~300–340 pt (matching Apple's sidebar width so names, status
 * lines, and times read cleanly) while keeping at least 76 pt of the chat visible as a strip to tap or swipe closed.
 */
const PHONE_SHARE = 0.8;
const PHONE_MAX = 340;
const MIN_STRIP = 76;
const MIN_LIST = 240;

/** How wide the open bot list is in points for a narrow window (`splitOf(width) === undefined`). */
export const drawerWidth = (windowWidth: number, strip: Strip | undefined): number => {
  if (windowWidth <= 0) return 0;
  if (strip !== undefined) {
    const share = Math.round(windowWidth * DUO_SHARE);
    return Math.min(windowWidth, Math.max(Math.min(MIN_LIST, windowWidth), Math.min(DUO_MAX, share)));
  }
  const maxForStrip = Math.max(0, windowWidth - MIN_STRIP);
  const target = Math.min(PHONE_MAX, Math.round(windowWidth * PHONE_SHARE), maxForStrip);
  return Math.min(windowWidth, Math.max(Math.min(MIN_LIST, maxForStrip), target));
};

/** Velocity threshold (pt/s) above which a flick opens or closes the drawer regardless of distance. */
export const FLICK_VELOCITY = 350;
/** Distance share needed to open from closed, or to stay open from open, when released slowly. */
export const OPEN_THRESHOLD = 0.3;
export const CLOSE_THRESHOLD = 0.75;

/** Whether the drawer should settle open given its current offset, horizontal release velocity, open width, and prior state. */
export const shouldOpenDrawer = (translateX: number, velocityX: number, openWidth: number, wasOpen: boolean): boolean => {
  "worklet";
  if (openWidth <= 0) return false;
  if (velocityX > FLICK_VELOCITY) return true;
  if (velocityX < -FLICK_VELOCITY) return false;
  return wasOpen ? translateX > openWidth * CLOSE_THRESHOLD : translateX > openWidth * OPEN_THRESHOLD;
};

/** Clamps a raw horizontal drag position: hard stop at 0, subtle iOS rubber-band past `openWidth`. */
export const clampDrawerX = (raw: number, openWidth: number): number => {
  "worklet";
  if (raw <= 0 || openWidth <= 0) return 0;
  if (raw <= openWidth) return raw;
  const over = raw - openWidth;
  return openWidth + Math.min(20, over * 0.14);
};

/** Continuous corner radius of the sliding chat sheet: 0 at rest, smoothly reaching `maxRadius` as it lifts off the edge. */
export const drawerRadius = (progress: number, maxRadius: number): number => {
  "worklet";
  if (progress <= 0) return 0;
  const t = progress >= 0.15 ? 1 : progress / 0.15;
  return maxRadius * t;
};

/** Soft drop-shadow opacity along the sliding chat's leading edge: none at rest, stronger in dark mode to separate black on black. */
export const drawerShadowOpacity = (progress: number, dark: boolean): number => {
  "worklet";
  const p = progress <= 0 ? 0 : progress >= 1 ? 1 : progress;
  return p * (dark ? 0.45 : 0.18);
};

/**
 * Translucent ground-tinted veil over the exposed chat strip as the drawer opens: softens the strip's text and bubbles
 * on the UI thread without putting ancestor opacity on Liquid Glass controls, returning to 0 on close.
 */
export const drawerVeilOpacity = (progress: number, dark: boolean): number => {
  "worklet";
  const p = progress <= 0 ? 0 : progress >= 1 ? 1 : progress;
  return p * (dark ? 0.4 : 0.38);
};

/**
 * Initial height of an empty single-line composer (44 pt field + 8 pt top padding + max(bottomInset, 8 pt)), so a newly
 * mounted chat reserves the exact composer clearance on frame 1 instead of jumping after Composer's first layout pass.
 */
export const initialComposerHeight = (bottomInset: number): number => 44 + 8 + Math.max(bottomInset, 8);

/**
 * Whether Chat's inverted list should attach `itemLayoutAnimation` (rowsGlide): only once the live page is loaded and
 * initial mount/drawer-close layout has settled, so switching chats never slides rows vertically while the sheet closes.
 */
export const shouldGlideRows = (opts: {
  readonly reduce: boolean;
  readonly held: boolean;
  readonly loaded: boolean;
  readonly settled: boolean;
}): boolean => !opts.reduce && !opts.held && opts.loaded && opts.settled;

export type OtherBotDot = "warning" | "accent" | undefined;

type DotState = Pick<State, "projects" | "chatStates" | "requests" | "blocks" | "chats" | "latest" | "me" | "admin" | "machines">;

/**
 * The chat header's list-button dot: "warning" (orange) when any other active bot waits on you (approval, question,
 * sign-in, secret, or blocked), "accent" when any other active bot has unread messages (and isn't muted) or is marked
 * unread, else undefined. Matches Chats.tsx's exact unread and waiting semantics.
 */
export const otherBotDot = (state: DotState, prefs: Prefs, currentKey: Key): OtherBotDot => {
  const projects = state.projects;
  if (projects === undefined) return undefined;
  let hasUnread = false;
  for (const key of Object.keys(projects)) {
    if (key === currentKey) continue;
    const project = projects[key];
    if (project === undefined || isArchived(project)) continue;
    if (needsMe(state, key)) return "warning";
    if (!hasUnread) {
      if (prefs.unread.includes(key)) {
        hasUnread = true;
      } else if (!prefs.muted.includes(key)) {
        const held = state.chats[key]?.messages ?? state.latest[key] ?? [];
        if (unreadCount(prefs, key, state.chatStates[key]?.lastSeq, held, state.me) > 0) hasUnread = true;
      }
    }
  }
  return hasUnread ? "accent" : undefined;
};

/** VoiceOver label for the chat's list button. */
export const listButtonLabel = (dot: OtherBotDot): string =>
  dot === "warning" ? "Chats, needs your attention" : dot === "accent" ? "Chats, unread" : "Chats";
