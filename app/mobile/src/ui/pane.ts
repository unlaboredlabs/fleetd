// What a screen knows of the list beside the chat (../split.ts), where the window has room for both: the width of the
// pane it draws in, and, beside the list, the way a chat picked there opens in the other pane.
import { createContext, useContext, useSyncExternalStore } from "react";
import { AppState, Dimensions, Platform, type ScaledSize } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { ChatsParams } from "../hubContext";
import { paneStrip, sideStrip, type Strip } from "../split";
import type { Key } from "../store";

// One shared Dimensions subscription for the whole app instead of one per bubble/row via useWindowDimensions().
// Reads Dimensions live until the listener attaches (so a fold or rotation on the pairing screen never sticks at the
// import-time width) and re-checks on foreground (in case a fold happened while backgrounded).
let winMetrics = Dimensions.get("window");
const winListeners = new Set<() => void>();
let winWatching = false;
const syncWindow = (): void => {
  const next = Dimensions.get("window");
  if (next.width === winMetrics.width && next.height === winMetrics.height && next.fontScale === winMetrics.fontScale && next.scale === winMetrics.scale) return;
  winMetrics = next;
  for (const l of winListeners) l();
};
const readWindow = (): ScaledSize => (winWatching ? winMetrics : Dimensions.get("window"));
const subscribeWindow = (listener: () => void): (() => void) => {
  if (!winWatching) {
    winWatching = true;
    winMetrics = Dimensions.get("window");
    Dimensions.addEventListener("change", ({ window }: { window: ScaledSize }) => {
      winMetrics = window;
      for (const l of winListeners) l();
    });
    AppState.addEventListener("change", (state) => {
      if (state === "active") syncWindow();
    });
  }
  winListeners.add(listener);
  return () => {
    winListeners.delete(listener);
  };
};

export const useFontScale = (): number => useSyncExternalStore(subscribeWindow, () => readWindow().fontScale);
export const useWindowWidth = (): number => useSyncExternalStore(subscribeWindow, () => readWindow().width);

/** The width of the pane a screen draws in, where it's one of two; the window's otherwise. */
export const PaneWidth = createContext<number | undefined>(undefined);

/**
 * How wide a bubble, a picture or the pinned grid may draw: its pane's width, not the window's, beside the list, less
 * the iPhone Duo's side strip its screen keeps out of (useStrip).
 */
export const usePaneWidth = (): number => {
  const width = useWindowWidth();
  const strip = useStrip();
  return (useContext(PaneWidth) ?? width) - (strip === undefined ? 0 : strip.left + strip.right);
};

/** The Settings screens the chats list's first run opens: Billing and the providers' pages. */
export type SettingsAt = "Billing" | "ConnectModel";

/** The list beside the chat (side-by-side on wide windows, or swipe-aside drawer on narrow phones). */
export interface Beside {
  /** Shows the chat `key` in the chat's pane, in place of whatever was there; `messageId` a search hit in it. */
  readonly open: (key: Key, messageId?: string) => void;
  readonly settings: () => void;
  /** One of Settings' screens over it: the first run's Billing and providers. */
  readonly settingsAt: (screen: SettingsAt) => void;
  readonly newChat: () => void;
  /** A report the list's search found, over the chat's pane. */
  readonly report: (key: Key, name: string) => void;
  /** True when the list and chat stand side by side (iPad, unfolded Duo); false in swipe-aside drawer mode. */
  readonly wide: boolean;
  /** A link's filter for the list (Open Approvals: Needs You), as Chats' route params carry it where it's one screen. */
  readonly asked: ChatsParams["Chats"];
}

export const BesideContext = createContext<Beside | null>(null);

/** The list beside the chat, or null where they're one screen at a time. */
export const useBeside = (): Beside | null => useContext(BesideContext);

/** Separate context for the open chat's key so switching chats only updates the list, never re-rendering Chat screens. */
export const BesideOpenKeyContext = createContext<Key | undefined>(undefined);
export const useBesideOpenKey = (): Key | undefined => useContext(BesideOpenKeyContext);

/** Which pane a screen draws in where there are two: the list's on the window's left, the chat's on its right. */
export const PaneSide = createContext<"list" | "chat" | undefined>(undefined);

/**
 * The part of the iPhone Duo's side strip (../split.ts sideStrip) the pane a screen draws in touches, from the window's
 * safe-area insets: what its content keeps out of. None on a phone, on Android, or on a pane away from the strip.
 */
export const useStrip = (): Strip | undefined => {
  const insets = useSafeAreaInsets();
  const side = useContext(PaneSide);
  return Platform.OS === "ios" ? paneStrip(sideStrip(insets), side) : undefined;
};
