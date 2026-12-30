// The phone's swipe-aside chats drawer, unified with the side-by-side layout on wide windows (unfolded iPhone Duo, iPad).
// Both panes stay mounted in the same tree across wide <-> narrow fold transitions so folding or unfolding never drops
// the open chat, its draft, or its scroll position.
//
// In narrow mode (normal iPhones, folded Duo, Android phones):
// - The bot list lies still at the left behind the chat, frozen while covered (as ui/Covered.tsx freezes covered screens)
//   and unfrozen the instant a drag starts or the list button is tapped, without re-rendering the foreground chat.
// - A rightward pan anywhere in the chat slides the chat aside on the UI thread, giving it the device's continuous
//   rounded corners and a soft leading-edge shadow, dismissing the keyboard on drag start, and settling by distance and
//   velocity on an iOS-like spring with one light haptic.
// - Tapping or swiping the exposed chat strip closes the list; touches on the open list belong to the list's rows.
// - When no chat is open (first launch with no last chat, empty workspace, or a deleted chat), the list fills the window
//   until a chat opens, avoiding an empty strip.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from "react";
import { AccessibilityInfo, BackHandler, Keyboard, Platform, StyleSheet, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, { cancelAnimation, runOnJS, useAnimatedStyle, useSharedValue, withSpring, withTiming, type SharedValue } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { clampDrawerX, drawerRadius, drawerShadowOpacity, drawerWidth, shouldOpenDrawer } from "../drawer";
import { HubStoreContext, type HubStore } from "../hubContext";
import { sideStrip, type Split } from "../split";
import type { State } from "../store";
import { shape, useTheme } from "../theme";
import { useAppShown } from "./beingLife";
import { DrawerActionsContext, DrawerOpenContext, type DrawerActions } from "./drawerGesture";
import { haptics } from "./haptics";
import { ease, useReduceMotion } from "./motion";
import { PaneSide, PaneWidth, useWindowWidth } from "./pane";

const SPRING = { damping: 32, stiffness: 360, mass: 0.9, overshootClamping: true } as const;
const REDUCE_MS = 150;

const BlockedTouchContext = createContext<SharedValue<number> | null>(null);

function DrawerGuard({ active, children }: { active: boolean; children: ReactNode }) {
  const blockedTouch = useContext(BlockedTouchContext);
  const guard = useMemo(
    () =>
      Gesture.Manual().onTouchesDown((e, manager) => {
        "worklet";
        if (blockedTouch !== null && active) {
          const id = e.changedTouches[0]?.id;
          if (id !== undefined) blockedTouch.value = id;
        }
        manager.fail();
      }),
    [blockedTouch, active],
  );
  if (blockedTouch === null) return <>{children}</>;
  return <GestureDetector gesture={guard}>{children}</GestureDetector>;
}

const still = (state: State): HubStore => ({ subscribe: () => () => undefined, getState: () => state });

/** Freezes HubStoreContext while the drawer list is completely hidden behind the chat, matching ui/Covered.tsx. */
function FrozenList({ visible, children }: { visible: boolean; children: ReactElement }) {
  const liveStore = useContext(HubStoreContext);
  const appUp = useAppShown();
  const [mounted, setMounted] = useState(() => visible);
  useEffect(() => {
    if (mounted) return;
    if (visible) {
      setMounted(true);
      return;
    }
    if (!appUp) return;
    let raf = 0;
    const timer = setTimeout(() => {
      raf = requestAnimationFrame(() => setMounted(true));
    }, 120);
    return () => {
      clearTimeout(timer);
      if (raf !== 0) cancelAnimationFrame(raf);
    };
  }, [mounted, visible, appUp]);
  const frozenRef = useRef<HubStore | null>(null);
  const store = useMemo(() => {
    if (visible || liveStore === null) {
      frozenRef.current = null;
      return liveStore;
    }
    frozenRef.current ??= still(liveStore.getState());
    return frozenRef.current;
  }, [visible, liveStore, mounted]);
  if (!mounted) return null;
  return <HubStoreContext.Provider value={store}>{children}</HubStoreContext.Provider>;
}

export interface DrawerHandle {
  readonly open: (instant?: boolean) => void;
  readonly close: (instant?: boolean) => void;
  readonly isOpen: () => boolean;
}

export function DrawerLayout({
  split,
  canDrag,
  noChat,
  list,
  children,
  onOpenChange,
  handleRef,
}: {
  readonly split: Split | undefined;
  /** True when the foreground screen is a single Chat on Home (so right-swipe opens the list; false on pushed screens). */
  readonly canDrag: boolean;
  /** True when the root stack is on Home with no Chat open (first launch / empty workspace / deleted chat). */
  readonly noChat: boolean;
  readonly list: ReactElement;
  readonly children: ReactNode;
  readonly onOpenChange?: (open: boolean) => void;
  readonly handleRef?: { current: DrawerHandle | null };
}) {
  const t = useTheme();
  const reduce = useReduceMotion();
  const windowWidth = useWindowWidth();
  const insets = useSafeAreaInsets();
  const strip = Platform.OS === "ios" ? sideStrip(insets) : undefined;
  const wide = split !== undefined;
  const targetListWidth = drawerWidth(windowWidth, strip);

  // Logical open state (for accessibility, close overlay, Android back, and list unfreezing).
  const [open, setOpen] = useState(() => !wide && noChat);
  // True while the list is open, being dragged, or animating closed — keeps HubStore live without re-rendering Chat.
  const [listVisible, setListVisible] = useState(() => wide || noChat);
  // True when the list fills the full width (no chat behind it). Frozen during close animation so picking a first chat
  // doesn't snap the list width before the chat slides in over it.
  const [fullWidth, setFullWidth] = useState(() => !wide && noChat);
  const openRef = useRef(open);
  openRef.current = open;
  const openListeners = useRef(new Set<(next: boolean) => void>());
  const noChatRef = useRef(noChat);
  noChatRef.current = noChat;
  const reduceRef = useRef(reduce);
  reduceRef.current = reduce;

  const openX = useSharedValue(wide ? 0 : noChat ? windowWidth : targetListWidth);
  const translateX = useSharedValue(wide ? 0 : noChat ? windowWidth : 0);
  const startX = useSharedValue(0);
  const blockedTouch = useSharedValue(-1);
  const isDark = useSharedValue(t.dark);
  const reduceShared = useSharedValue(reduce);
  isDark.value = t.dark;
  reduceShared.value = reduce;

  // Keep openX aligned with current geometry & mode.
  const desiredOpenX = wide ? 0 : fullWidth ? windowWidth : targetListWidth;
  useEffect(() => {
    openX.value = desiredOpenX;
    if (wide) {
      cancelAnimation(translateX);
      translateX.value = 0;
      setOpen(false);
      setFullWidth(false);
      setListVisible(true);
      return;
    }
    if (openRef.current) {
      translateX.value = desiredOpenX;
    }
  }, [wide, desiredOpenX, openX, translateX]);

  const finishClose = useCallback(() => {
    if (!openRef.current && !noChatRef.current) {
      setListVisible(false);
      setFullWidth(false);
    }
  }, []);

  const commitOpen = useCallback(
    (next: boolean, haptic: boolean) => {
      const changed = next !== openRef.current;
      openRef.current = next;
      setOpen(next);
      if (next) setListVisible(true);
      if (changed) {
        if (haptic) haptics.tap();
        onOpenChange?.(next);
        for (const listener of openListeners.current) listener(next);
        if (Platform.OS === "ios" && !noChatRef.current) {
          void AccessibilityInfo.isScreenReaderEnabled().then((on) => {
            if (on) AccessibilityInfo.announceForAccessibility(next ? "Chats list open" : "Chats list closed");
          });
        }
      }
    },
    [onOpenChange],
  );

  const onDragStart = useCallback(() => {
    Keyboard.dismiss();
    setListVisible(true);
  }, []);

  const animateTo = useCallback(
    (next: boolean, velocity = 0, instant = false, haptic = true) => {
      if (wide) return;
      const to = next ? (noChatRef.current ? windowWidth : targetListWidth) : 0;
      if (next) {
        Keyboard.dismiss();
        setListVisible(true);
        if (noChatRef.current) setFullWidth(true);
      }
      commitOpen(next, haptic);
      if (instant) {
        cancelAnimation(translateX);
        translateX.value = to;
        if (!next) finishClose();
        return;
      }
      if (reduceRef.current) {
        translateX.value = withTiming(to, { duration: REDUCE_MS, easing: ease.snap }, (finished) => {
          if (finished && !next) runOnJS(finishClose)();
        });
      } else {
        translateX.value = withSpring(to, { ...SPRING, velocity }, (finished) => {
          if (finished && !next) runOnJS(finishClose)();
        });
      }
    },
    [wide, windowWidth, targetListWidth, commitOpen, translateX, finishClose],
  );

  const openDrawer = useCallback((instant = false) => animateTo(true, 0, instant, !instant), [animateTo]);
  const closeDrawer = useCallback((instant = false) => animateTo(false, 0, instant, !instant), [animateTo]);
  const subscribeOpen = useCallback((listener: (next: boolean) => void) => {
    openListeners.current.add(listener);
    return () => {
      openListeners.current.delete(listener);
    };
  }, []);

  useEffect(() => {
    if (handleRef === undefined) return;
    handleRef.current = { open: openDrawer, close: closeDrawer, isOpen: () => openRef.current };
    return () => {
      handleRef.current = null;
    };
  }, [handleRef, openDrawer, closeDrawer]);

  // When transitioning into noChat (e.g. open chat deleted, or folding from wide with NoChatOpen), show full-width list.
  const prevWide = useRef(wide);
  const prevNoChat = useRef(noChat);
  useEffect(() => {
    if (wide) {
      prevWide.current = true;
      prevNoChat.current = noChat;
      return;
    }
    if (noChat && (!prevNoChat.current || prevWide.current)) {
      setFullWidth(true);
      setListVisible(true);
      openRef.current = true;
      setOpen(true);
      openX.value = windowWidth;
      translateX.value = windowWidth;
    }
    prevWide.current = false;
    prevNoChat.current = noChat;
  }, [wide, noChat, windowWidth, openX, translateX]);

  // Android hardware Back button closes the open drawer first before exiting the app.
  useEffect(() => {
    if (Platform.OS !== "android" || wide || !open || noChat) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      closeDrawer(false);
      return true;
    });
    return () => sub.remove();
  }, [wide, open, noChat, closeDrawer]);

  const settleOnUi = useCallback(
    (next: boolean, velocity: number, wasOpen: boolean) => {
      "worklet";
      const to = next ? openX.value : 0;
      const changed = next !== wasOpen;
      runOnJS(commitOpen)(next, changed);
      if (reduceShared.value) {
        translateX.value = withTiming(to, { duration: REDUCE_MS, easing: ease.snap }, (finished) => {
          if (finished && !next) runOnJS(finishClose)();
        });
      } else {
        translateX.value = withSpring(to, { ...SPRING, velocity }, (finished) => {
          if (finished && !next) runOnJS(finishClose)();
        });
      }
    },
    [openX, commitOpen, reduceShared, translateX, finishClose],
  );

  // Rightward drag anywhere in the chat (except Composer and scrolled horizontal tables) slides the chat aside.
  const openPan = useMemo(
    () =>
      Gesture.Pan()
        .enabled(!wide && canDrag && !open)
        .activeOffsetX(14)
        .failOffsetX(-10)
        .failOffsetY([-12, 12])
        .onTouchesMove((e, manager) => {
          "worklet";
          const id = e.changedTouches[0]?.id;
          if (id !== undefined && blockedTouch.value === id) manager.fail();
        })
        .onStart(() => {
          "worklet";
          startX.value = translateX.value;
          runOnJS(onDragStart)();
        })
        .onUpdate((e) => {
          "worklet";
          translateX.value = clampDrawerX(startX.value + e.translationX, openX.value);
        })
        .onEnd((e) => {
          "worklet";
          const next = shouldOpenDrawer(translateX.value, e.velocityX, openX.value, false);
          settleOnUi(next, e.velocityX, false);
        })
        .onFinalize((_, success) => {
          "worklet";
          blockedTouch.value = -1;
          if (!success && translateX.value > 0) settleOnUi(false, 0, false);
        }),
    [wide, canDrag, open, blockedTouch, startX, translateX, onDragStart, openX, settleOnUi],
  );

  // On the exposed chat strip when open: tap or drag left closes the list.
  const stripGesture = useMemo(() => {
    const closeTap = Gesture.Tap().onEnd(() => {
      "worklet";
      settleOnUi(false, 0, true);
    });
    const closePan = Gesture.Pan()
      .activeOffsetX([-10, 10])
      .failOffsetY([-16, 16])
      .onStart(() => {
        "worklet";
        startX.value = translateX.value;
      })
      .onUpdate((e) => {
        "worklet";
        translateX.value = clampDrawerX(startX.value + e.translationX, openX.value);
      })
      .onEnd((e) => {
        "worklet";
        const next = shouldOpenDrawer(translateX.value, e.velocityX, openX.value, true);
        settleOnUi(next, e.velocityX, true);
      })
      .onFinalize((_, success) => {
        "worklet";
        if (!success) settleOnUi(true, 0, true);
      });
    return Gesture.Race(closePan, closeTap);
  }, [startX, translateX, openX, settleOnUi]);

  const sheetShadowStyle = useAnimatedStyle(() => {
    if (wide) {
      return { transform: [{ translateX: 0 }], shadowOpacity: 0 };
    }
    const max = openX.value > 0 ? openX.value : 1;
    const progress = translateX.value / max;
    return {
      transform: [{ translateX: translateX.value }],
      shadowOpacity: drawerShadowOpacity(progress, isDark.value),
    };
  }, [wide]);

  const sheetClipStyle = useAnimatedStyle(() => {
    if (wide) {
      return { borderRadius: 0, borderWidth: 0, borderColor: "transparent" };
    }
    const max = openX.value > 0 ? openX.value : 1;
    const progress = translateX.value / max;
    const radius = drawerRadius(progress, shape.screen);
    // In dark mode both panes are pure black (#000): a subtle rim along the lifted rounded sheet gives crisp separation
    // where a dark drop shadow alone would vanish into black.
    const lifted = progress > 0.01;
    return {
      borderRadius: radius,
      borderWidth: isDark.value && lifted ? StyleSheet.hairlineWidth : 0,
      borderColor: isDark.value && lifted ? "rgba(255,255,255,0.14)" : "transparent",
    };
  }, [wide]);

  const actions = useMemo(
    (): DrawerActions | null =>
      wide
        ? null
        : {
            open: () => openDrawer(false),
            close: () => closeDrawer(false),
            isOpen: () => openRef.current,
            subscribeOpen,
            Block: DrawerGuard,
          },
    [wide, openDrawer, closeDrawer, subscribeOpen],
  );

  const renderedListWidth = wide ? split.list : fullWidth ? windowWidth : targetListWidth;
  const listSide = wide ? "list" : fullWidth ? undefined : "list";
  const chatSide = wide ? "chat" : undefined;

  return (
    <BlockedTouchContext.Provider value={wide ? null : blockedTouch}>
    <DrawerActionsContext.Provider value={actions}>
      <DrawerOpenContext.Provider value={!wide && open}>
        <View style={[styles.root, wide ? styles.row : null, { backgroundColor: t.bg }]}>
          {/* The bot list: left pane in wide mode, static background sheet in narrow drawer mode. */}
          <View
            style={wide ? [styles.wideList, { width: split.list, borderRightColor: t.separator }] : [styles.drawerList, { width: renderedListWidth, backgroundColor: t.bg }]}
            accessibilityElementsHidden={!wide && !open}
            importantForAccessibility={!wide && !open ? "no-hide-descendants" : "auto"}
          >
            <PaneWidth.Provider value={renderedListWidth}>
              <PaneSide.Provider value={listSide}>
                {wide ? list : <FrozenList visible={listVisible}>{list}</FrozenList>}
              </PaneSide.Provider>
            </PaneWidth.Provider>
          </View>

          {/* The foreground chat stack: flex right pane in wide mode, animated sliding sheet in narrow drawer mode. */}
          <GestureDetector gesture={openPan}>
            <Animated.View style={[styles.fill, !wide && styles.shadow, sheetShadowStyle]}>
              <Animated.View
                style={[styles.fill, !wide && styles.clip, { backgroundColor: t.bg }, sheetClipStyle]}
              >
                <View
                  style={styles.fill}
                  accessibilityElementsHidden={!wide && open}
                  importantForAccessibility={!wide && open ? "no-hide-descendants" : "auto"}
                >
                  <PaneWidth.Provider value={split?.chat}>
                    <PaneSide.Provider value={chatSide}>{children}</PaneSide.Provider>
                  </PaneWidth.Provider>
                </View>

                {/* Exposed chat strip when the list is open: absorbs taps and swipes to close the list cleanly. */}
                {!wide && open && !noChat ? (
                  <GestureDetector gesture={stripGesture}>
                    <View
                      style={styles.stripCatcher}
                      accessible
                      accessibilityRole="button"
                      accessibilityLabel="Close chats list"
                      accessibilityHint="Returns to the chat"
                      accessibilityActions={[{ name: "activate", label: "Close chats list" }]}
                      onAccessibilityAction={() => closeDrawer(false)}
                      onAccessibilityEscape={() => closeDrawer(false)}
                    />
                  </GestureDetector>
                ) : null}
              </Animated.View>
            </Animated.View>
          </GestureDetector>
        </View>
      </DrawerOpenContext.Provider>
    </DrawerActionsContext.Provider>
    </BlockedTouchContext.Provider>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  row: { flexDirection: "row" },
  fill: { flex: 1 },
  wideList: { borderRightWidth: StyleSheet.hairlineWidth },
  drawerList: { position: "absolute", top: 0, bottom: 0, left: 0 },
  shadow: {
    shadowColor: "#000000",
    shadowOffset: { width: -6, height: 0 },
    shadowRadius: 24,
    elevation: 16,
  },
  clip: { overflow: "hidden", borderCurve: "continuous" },
  stripCatcher: StyleSheet.absoluteFill,
});
