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
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode, type RefObject } from "react";
import { AccessibilityInfo, BackHandler, Keyboard, Platform, StyleSheet, View } from "react-native";
import { Gesture, GestureDetector, type GestureType } from "react-native-gesture-handler";
import Animated, { cancelAnimation, runOnJS, useAnimatedStyle, useSharedValue, withSpring, withTiming, type SharedValue } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { clampDrawerX, drawerRadius, drawerShadowOpacity, drawerVeilOpacity, drawerWidth, shouldOpenDrawer } from "../drawer";
import { HubStoreContext, type HubStore } from "../hubContext";
import { sideStrip, type Split } from "../split";
import type { State } from "../store";
import { shape, useTheme } from "../theme";
import { useAppShown } from "./beingLife";
import { DrawerActionsContext, DrawerActiveContext, DrawerListGroundContext, DrawerOpenContext, type DrawerActions } from "./drawerGesture";
import { haptics } from "./haptics";
import { ease, useReduceMotion } from "./motion";
import { PaneSide, PaneWidth, useWindowWidth } from "./pane";

const SPRING = { damping: 32, stiffness: 360, mass: 0.9, overshootClamping: true, restDisplacementThreshold: 0.5, restSpeedThreshold: 10 } as const;
const REDUCE_MS = 150;

interface GuardContextValue {
  readonly blockedTouch: SharedValue<number>;
  readonly openPanRef: RefObject<GestureType | undefined>;
}

const BlockedTouchContext = createContext<GuardContextValue | null>(null);

function DrawerGuard({ active, nativeScroll = false, children }: { active: boolean; nativeScroll?: boolean; children: ReactNode }) {
  const ctx = useContext(BlockedTouchContext);
  const blockedTouch = ctx?.blockedTouch;
  const openPanRef = ctx?.openPanRef;
  const guard = useMemo(() => {
    const manual = Gesture.Manual().onTouchesDown((e, manager) => {
      "worklet";
      if (blockedTouch !== undefined && active) {
        const id = e.changedTouches[0]?.id;
        if (id !== undefined) blockedTouch.value = id;
      }
      manager.fail();
    });
    if (!nativeScroll || active || openPanRef === undefined) return manual;
    return Gesture.Simultaneous(manual, Gesture.Native().simultaneousWithExternalGesture(openPanRef));
  }, [blockedTouch, openPanRef, active, nativeScroll]);
  if (ctx === null) return <>{children}</>;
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
  readonly close: (instant?: boolean, leaving?: boolean) => void;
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
  const animatingClose = useRef(false);
  const openListeners = useRef(new Set<(next: boolean, leaving: boolean) => void>());
  const activeRef = useRef(!wide && listVisible);
  const activeListeners = useRef(new Set<(next: boolean) => void>());
  useEffect(() => {
    const next = !wide && listVisible;
    if (activeRef.current === next) return;
    activeRef.current = next;
    for (const listener of activeListeners.current) listener(next);
  }, [wide, listVisible]);
  const noChatRef = useRef(noChat);
  noChatRef.current = noChat;
  const reduceRef = useRef(reduce);
  reduceRef.current = reduce;

  const openX = useSharedValue(wide ? 0 : noChat ? windowWidth : targetListWidth);
  const translateX = useSharedValue(wide ? 0 : noChat ? windowWidth : 0);
  const startX = useSharedValue(0);
  const openDragging = useSharedValue(false);
  const closeDragging = useSharedValue(false);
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
      animatingClose.current = false;
      cancelAnimation(translateX);
      translateX.value = 0;
      if (openRef.current) {
        openRef.current = false;
        onOpenChange?.(false);
      }
      setOpen(false);
      setFullWidth(false);
      setListVisible(true);
      return;
    }
    if (openRef.current) {
      translateX.value = desiredOpenX;
    } else if (!noChatRef.current && !animatingClose.current) {
      // Coming back from wide mode with a chat open: the sheet sits closed at translateX = 0.
      setListVisible(false);
    }
  }, [wide, desiredOpenX, openX, translateX, onOpenChange]);

  const finishClose = useCallback(() => {
    animatingClose.current = false;
    if (!openRef.current && !noChatRef.current) {
      setListVisible(false);
      setFullWidth(false);
    }
  }, []);

  const commitOpen = useCallback(
    (next: boolean, haptic: boolean, leaving = false) => {
      const changed = next !== openRef.current;
      openRef.current = next;
      setOpen(next);
      if (next) setListVisible(true);
      if (changed) {
        if (!next) Keyboard.dismiss();
        if (haptic) haptics.tap();
        onOpenChange?.(next);
        for (const listener of openListeners.current) listener(next, leaving);
        if (Platform.OS === "ios" && !noChatRef.current) {
          void AccessibilityInfo.isScreenReaderEnabled().then((on) => {
            if (on) AccessibilityInfo.announceForAccessibility(next ? "Chats list open" : "Chats list closed");
          });
        }
      }
    },
    [onOpenChange],
  );

  const dismissKeyboard = useCallback(() => {
    Keyboard.dismiss();
  }, []);

  const onDragStart = useCallback(() => {
    animatingClose.current = false;
    Keyboard.dismiss();
    setListVisible(true);
  }, []);

  const animateTo = useCallback(
    (next: boolean, velocity = 0, instant = false, haptic = true, leaving = false) => {
      if (wide) return;
      const to = next ? (noChatRef.current ? windowWidth : targetListWidth) : 0;
      if (next) {
        animatingClose.current = false;
        Keyboard.dismiss();
        setListVisible(true);
        if (noChatRef.current) setFullWidth(true);
      } else {
        animatingClose.current = !instant;
      }
      commitOpen(next, haptic, leaving);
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
  const closeDrawer = useCallback((instant = false, leaving = false) => animateTo(false, 0, instant, !instant, leaving), [animateTo]);
  const subscribeOpen = useCallback((listener: (next: boolean, leaving: boolean) => void) => {
    openListeners.current.add(listener);
    return () => {
      openListeners.current.delete(listener);
    };
  }, []);
  const subscribeActive = useCallback((listener: (next: boolean) => void) => {
    activeListeners.current.add(listener);
    return () => {
      activeListeners.current.delete(listener);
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
      animatingClose.current = false;
      setFullWidth(true);
      setListVisible(true);
      openRef.current = true;
      setOpen(true);
      openX.value = windowWidth;
      translateX.value = windowWidth;
    } else if (!noChat && prevNoChat.current && !animatingClose.current) {
      // Left full-width Home (e.g. a notification or link called close(true) before noChat flipped false).
      setFullWidth(false);
      openX.value = targetListWidth;
      if (!openRef.current) setListVisible(false);
    }
    prevWide.current = false;
    prevNoChat.current = noChat;
  }, [wide, noChat, windowWidth, targetListWidth, openX, translateX]);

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
  const openPanRef = useRef<GestureType | undefined>(undefined);
  const openPan = useMemo(
    () =>
      Gesture.Pan()
        .withRef(openPanRef)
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
          openDragging.value = true;
          startX.value = translateX.value;
          runOnJS(onDragStart)();
        })
        .onUpdate((e) => {
          "worklet";
          translateX.value = clampDrawerX(startX.value + e.translationX, openX.value);
        })
        .onEnd((e) => {
          "worklet";
          openDragging.value = false;
          const next = shouldOpenDrawer(translateX.value, e.velocityX, openX.value, false);
          settleOnUi(next, e.velocityX, false);
        })
        .onFinalize(() => {
          "worklet";
          blockedTouch.value = -1;
          if (openDragging.value) {
            openDragging.value = false;
            settleOnUi(false, 0, false);
          }
        }),
    [wide, canDrag, open, blockedTouch, openDragging, startX, translateX, onDragStart, openX, settleOnUi],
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
        closeDragging.value = true;
        startX.value = translateX.value;
        runOnJS(dismissKeyboard)();
      })
      .onUpdate((e) => {
        "worklet";
        translateX.value = clampDrawerX(startX.value + e.translationX, openX.value);
      })
      .onEnd((e) => {
        "worklet";
        closeDragging.value = false;
        const next = shouldOpenDrawer(translateX.value, e.velocityX, openX.value, true);
        settleOnUi(next, e.velocityX, true);
      })
      .onFinalize(() => {
        "worklet";
        if (closeDragging.value) {
          closeDragging.value = false;
          settleOnUi(true, 0, true);
        }
      });
    return Gesture.Race(closePan, closeTap);
  }, [closeDragging, startX, translateX, openX, settleOnUi, dismissKeyboard]);

  const sheetShadowStyle = useAnimatedStyle(() => {
    if (wide) {
      return { transform: [{ translateX: 0 }], shadowOpacity: 0 };
    }
    const max = openX.value > 0 ? openX.value : 1;
    const progress = translateX.value / max;
    // When no chat is open the sheet sits fully offscreen at windowWidth; drop its shadow so none bleeds onto the list.
    const offscreen = translateX.value >= windowWidth - 1;
    return {
      transform: [{ translateX: translateX.value }],
      shadowOpacity: offscreen ? 0 : drawerShadowOpacity(progress, isDark.value),
    };
  }, [wide, windowWidth]);

  const sheetClipStyle = useAnimatedStyle(() => {
    if (wide) {
      return { borderRadius: 0, borderWidth: 0, borderColor: "transparent" };
    }
    const max = openX.value > 0 ? openX.value : 1;
    const progress = translateX.value / max;
    const radius = drawerRadius(progress, shape.screen);
    // In dark mode the pure-black sheet sits over the quiet charcoal drawer ground; a faint rim keeps its rounded edge crisp.
    const lifted = progress > 0.01 && translateX.value < windowWidth - 1;
    return {
      borderRadius: radius,
      borderWidth: isDark.value && lifted ? StyleSheet.hairlineWidth : 0,
      borderColor: isDark.value && lifted ? "rgba(255,255,255,0.1)" : "transparent",
    };
  }, [wide, windowWidth]);

  const sheetVeilStyle = useAnimatedStyle(() => {
    if (wide) return { opacity: 0 };
    const max = openX.value > 0 ? openX.value : 1;
    const progress = translateX.value / max;
    const offscreen = translateX.value >= windowWidth - 1;
    return {
      opacity: offscreen ? 0 : drawerVeilOpacity(progress, isDark.value),
    };
  }, [wide, windowWidth]);

  const actions = useMemo(
    (): DrawerActions | null =>
      wide
        ? null
        : {
            open: () => openDrawer(false),
            close: () => closeDrawer(false),
            isOpen: () => openRef.current,
            isActive: () => activeRef.current,
            subscribeOpen,
            subscribeActive,
            Block: DrawerGuard,
          },
    [wide, openDrawer, closeDrawer, subscribeOpen, subscribeActive],
  );

  const guardContext = useMemo<GuardContextValue | null>(
    () => (wide ? null : { blockedTouch, openPanRef }),
    [wide, blockedTouch],
  );

  const renderedListWidth = wide ? split.list : fullWidth ? windowWidth : targetListWidth;
  const listSide = wide ? "list" : fullWidth ? undefined : "list";
  const chatSide = wide ? "chat" : undefined;
  // Give the list behind the sliding sheet its own quiet tone from our theme; full-width and side-by-side stay on t.bg.
  const listGround = !wide && !fullWidth ? t.surface : undefined;
  const rootBg = listGround ?? t.bg;

  return (
    <BlockedTouchContext.Provider value={guardContext}>
    <DrawerActionsContext.Provider value={actions}>
      <DrawerOpenContext.Provider value={!wide && open}>
        <DrawerActiveContext.Provider value={!wide && listVisible}>
        <View style={[styles.root, wide ? styles.row : null, { backgroundColor: rootBg }]}>
          {/* The bot list: left pane in wide mode, static background sheet in narrow drawer mode. */}
          <View
            style={wide ? [styles.wideList, { width: split.list, borderRightColor: t.separator }] : [styles.drawerList, { width: renderedListWidth, backgroundColor: rootBg }]}
            accessibilityElementsHidden={!wide && !open}
            importantForAccessibility={!wide && !open ? "no-hide-descendants" : "auto"}
          >
            <DrawerListGroundContext.Provider value={listGround}>
              <PaneWidth.Provider value={renderedListWidth}>
                <PaneSide.Provider value={listSide}>
                  {wide ? list : <FrozenList visible={listVisible}>{list}</FrozenList>}
                </PaneSide.Provider>
              </PaneWidth.Provider>
            </DrawerListGroundContext.Provider>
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

                {/* Subtle ground-tinted veil fading the exposed chat strip on the UI thread as the list opens. */}
                {!wide ? <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: t.bg }, sheetVeilStyle]} /> : null}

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
        </DrawerActiveContext.Provider>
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
