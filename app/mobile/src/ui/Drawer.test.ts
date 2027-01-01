import { createElement, useEffect, useRef } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DrawerHandle } from "./Drawer";
import { useDrawerActions } from "./drawerGesture";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type PanCallbacks = {
  enabled?: boolean;
  onStart?: () => void;
  onUpdate?: (e: { translationX: number }) => void;
  onEnd?: (e: { velocityX: number }) => void;
  onFinalize?: () => void;
};
type TapCallbacks = { onEnd?: () => void };

const harness = {
  dismissCount: 0,
  pans: [] as PanCallbacks[],
  taps: [] as TapCallbacks[],
  sharedValues: [] as Array<{ value: unknown }>,
};

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  StyleSheet: {
    create: <T extends Record<string, unknown>>(s: T) => s,
    absoluteFill: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 },
    hairlineWidth: 0.5,
  },
  View: (props: Record<string, unknown>) => createElement("View", props, props.children as never),
  Keyboard: {
    dismiss: () => {
      harness.dismissCount += 1;
    },
  },
  BackHandler: {
    addEventListener: () => ({ remove: () => undefined }),
  },
  AccessibilityInfo: {
    isScreenReaderEnabled: async () => false,
    announceForAccessibility: () => undefined,
  },
  Dimensions: {
    get: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
    addEventListener: () => ({ remove: () => undefined }),
  },
  AppState: {
    addEventListener: () => ({ remove: () => undefined }),
  },
}));

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 47, right: 0, bottom: 34, left: 0 }),
}));

vi.mock("react-native-gesture-handler", () => ({
  GestureDetector: ({ children }: { children: unknown }) => children,
  Gesture: {
    Pan: () => {
      const cb: PanCallbacks = { enabled: true };
      harness.pans.push(cb);
      const chain = {
        withRef: () => chain,
        enabled: (v: boolean) => {
          cb.enabled = v;
          return chain;
        },
        activeOffsetX: () => chain,
        failOffsetX: () => chain,
        failOffsetY: () => chain,
        onTouchesMove: () => chain,
        onStart: (fn: () => void) => {
          cb.onStart = fn;
          return chain;
        },
        onUpdate: (fn: (e: { translationX: number }) => void) => {
          cb.onUpdate = fn;
          return chain;
        },
        onEnd: (fn: (e: { velocityX: number }) => void) => {
          cb.onEnd = fn;
          return chain;
        },
        onFinalize: (fn: () => void) => {
          cb.onFinalize = fn;
          return chain;
        },
      };
      return chain;
    },
    Tap: () => {
      const cb: TapCallbacks = {};
      harness.taps.push(cb);
      const chain = {
        onEnd: (fn: () => void) => {
          cb.onEnd = fn;
          return chain;
        },
      };
      return chain;
    },
    Manual: () => {
      const chain = { onTouchesDown: () => chain };
      return chain;
    },
    Native: () => {
      const chain = { simultaneousWithExternalGesture: () => chain };
      return chain;
    },
    Race: () => ({}),
    Simultaneous: () => ({}),
  },
}));

vi.mock("react-native-reanimated", () => ({
  default: {
    View: (props: Record<string, unknown>) => createElement("AnimatedView", props, props.children as never),
  },
  cancelAnimation: () => undefined,
  runOnJS:
    <T extends (...args: never[]) => unknown>(fn: T) =>
    (...args: Parameters<T>) =>
      fn(...args),
  useAnimatedStyle: (fn: () => Record<string, unknown>) => fn(),
  useSharedValue: <T,>(initial: T) => {
    const ref = useRef<{ value: T } | null>(null);
    if (ref.current === null) {
      ref.current = { value: initial };
      harness.sharedValues.push(ref.current);
    }
    return ref.current;
  },
  withSpring: (to: number, _cfg: unknown, cb?: (finished: boolean) => void) => {
    cb?.(true);
    return to;
  },
  withTiming: (to: number, _cfg: unknown, cb?: (finished: boolean) => void) => {
    cb?.(true);
    return to;
  },
}));

vi.mock("../theme", () => ({
  shape: { screen: 48 },
  useTheme: () => ({ dark: false, bg: "#ffffff", surface: "#f5f5f5", separator: "#e0e0e0" }),
}));

vi.mock("./beingLife", () => ({
  useAppShown: () => true,
}));

vi.mock("./haptics", () => ({
  haptics: { tap: () => undefined },
}));

vi.mock("./motion", () => ({
  ease: { snap: () => 0 },
  useReduceMotion: () => false,
}));

afterEach(() => {
  harness.dismissCount = 0;
  harness.pans = [];
  harness.taps = [];
  harness.sharedValues = [];
});

describe("DrawerLayout", () => {
  it("resets fullWidth and listVisible after close(true) from Home so the next swipe shows a chat strip", async () => {
    const { DrawerLayout } = await import("./Drawer");
    const handleRef: { current: DrawerHandle | null } = { current: null };
    const activeStates: boolean[] = [];

    function Probe() {
      const actions = useDrawerActions();
      useEffect(() => actions?.subscribeActive((a) => activeStates.push(a)), [actions]);
      return null;
    }

    let tree!: ReactTestRenderer;
    act(() => {
      tree = create(
        createElement(DrawerLayout, {
          split: undefined,
          canDrag: false,
          noChat: true,
          list: createElement("List"),
          handleRef,
          children: createElement(Probe),
        }),
      );
    });

    // Notification / link calls close(true) before React Navigation commits noChat=false.
    act(() => {
      handleRef.current?.close(true, true);
    });
    act(() => {
      tree.update(
        createElement(DrawerLayout, {
          split: undefined,
          canDrag: true,
          noChat: false,
          list: createElement("List"),
          handleRef,
          children: createElement(Probe),
        }),
      );
    });

    // Active must drop back to false so folded Duo restores the list button.
    expect(activeStates.at(-1)).toBe(false);

    // Run the opening pan gesture (translationX 220, velocityX 500) on 390 pt width.
    const openPan = harness.pans.filter((p) => p.enabled).at(-1);
    expect(openPan).toBeDefined();
    act(() => {
      openPan?.onStart?.();
      openPan?.onUpdate?.({ translationX: 220 });
      openPan?.onEnd?.({ velocityX: 500 });
    });

    // 80% of 390 pt = 312 pt (leaving a 78 pt chat strip), not full-width 390 pt.
    const openX = harness.sharedValues[0]?.value;
    const translateX = harness.sharedValues[1]?.value;
    expect(openX).toBe(312);
    expect(translateX).toBe(312);
  });

  it("passes leaving=true to subscribeOpen on switch/navigation closes and dismisses keyboard when closing via strip tap", async () => {
    const { DrawerLayout } = await import("./Drawer");
    const handleRef: { current: DrawerHandle | null } = { current: null };
    const events: Array<{ open: boolean; leaving: boolean }> = [];

    function Probe() {
      const actions = useDrawerActions();
      useEffect(() => actions?.subscribeOpen((open, leaving) => events.push({ open, leaving })), [actions]);
      return null;
    }

    act(() => {
      create(
        createElement(DrawerLayout, {
          split: undefined,
          canDrag: true,
          noChat: false,
          list: createElement("List"),
          handleRef,
          children: createElement(Probe),
        }),
      );
    });

    // Open drawer, then close with leaving=true (bot switch / pushFromList / go).
    act(() => {
      handleRef.current?.open(false);
    });
    act(() => {
      handleRef.current?.close(false, true);
    });
    expect(events).toEqual([
      { open: true, leaving: false },
      { open: false, leaving: true },
    ]);

    // Reopen drawer, clear keyboard dismiss counter, then tap the exposed strip to close.
    act(() => {
      handleRef.current?.open(false);
    });
    harness.dismissCount = 0;
    const stripTap = harness.taps.at(-1);
    expect(stripTap?.onEnd).toBeDefined();
    act(() => {
      stripTap?.onEnd?.();
    });
    expect(harness.dismissCount).toBeGreaterThanOrEqual(1);
    expect(events.at(-1)).toEqual({ open: false, leaving: false });

    // Reopen drawer and start dragging the exposed strip to close: dismisses keyboard on drag start too.
    act(() => {
      handleRef.current?.open(false);
    });
    harness.dismissCount = 0;
    const closePan = harness.pans.at(-1);
    expect(closePan?.onStart).toBeDefined();
    act(() => {
      closePan?.onStart?.();
    });
    expect(harness.dismissCount).toBeGreaterThanOrEqual(1);
  });
});
