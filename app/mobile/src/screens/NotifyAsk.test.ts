import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NavigationContainerRef } from "@react-navigation/native";
import type { RootParams } from "../hubContext";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = {
  permChecks: 0,
  routeName: "Chat" as string,
  navListeners: new Set<() => void>(),
};

vi.mock("react-native", () => ({
  StyleSheet: { create: <T extends Record<string, unknown>>(s: T) => s },
  Modal: (props: Record<string, unknown>) => createElement("Modal", props, props.children as never),
  Text: (props: Record<string, unknown>) => createElement("Text", props, props.children as never),
  View: (props: Record<string, unknown>) => createElement("View", props, props.children as never),
}));

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

vi.mock("expo-notifications", () => ({
  getPermissionsAsync: async () => {
    mocks.permChecks += 1;
    return { status: "undetermined" };
  },
}));

vi.mock("expo-file-system", () => ({
  Paths: { document: "/tmp" },
  File: class {
    exists = false;
    write() {}
  },
}));

vi.mock("../device", () => ({ DEVICE: "iPhone" }));
vi.mock("../notifications", () => ({ askNotifications: async () => false }));
vi.mock("../hubContext", () => ({
  useHubSelect: () => true,
  useSession: () => ({ registerPush: () => undefined }),
}));
vi.mock("../theme", () => ({
  space: { sm: 8, lg: 16, xl: 24 },
  type: { title1: {}, body: {} },
  useTheme: () => ({ bg: "#fff", label: "#000", secondary: "#666" }),
}));
vi.mock("../ui/Being", () => ({ Being: () => null }));
vi.mock("../ui/Button", () => ({ Button: () => null }));
vi.mock("../ui/StripRoom", () => ({ SheetRoom: (props: Record<string, unknown>) => createElement("View", props, props.children as never) }));

afterEach(() => {
  vi.useRealTimers();
  mocks.permChecks = 0;
  mocks.routeName = "Chat";
  mocks.navListeners.clear();
});

describe("NotifyAsk with swipe-aside drawer", () => {
  it("keeps place='left' and triggers the prompt when the drawer is open over a Chat route", async () => {
    vi.useFakeTimers();
    const { NotifyAsk } = await import("./NotifyAsk");

    let drawerOpen = true;
    const drawerListeners = new Set<(open: boolean) => void>();
    const setDrawerOpen = (next: boolean) => {
      drawerOpen = next;
      for (const fn of drawerListeners) fn(next);
    };

    const nav = {
      isReady: () => true,
      getRootState: () => ({ routes: [{ name: "Home" }, { name: mocks.routeName }] }),
      addListener: (_e: string, fn: () => void) => {
        mocks.navListeners.add(fn);
        return () => mocks.navListeners.delete(fn);
      },
    } as unknown as NavigationContainerRef<RootParams>;

    act(() => {
      create(
        createElement(NotifyAsk, {
          nav,
          initialPlace: "left",
          isDrawerOpen: () => drawerOpen,
          subscribeDrawerOpen: (fn) => {
            drawerListeners.add(fn);
            return () => drawerListeners.delete(fn);
          },
        }),
      );
    });

    // After 900 ms with drawer open over Chat, the permission check runs.
    await act(async () => {
      vi.advanceTimersByTime(900);
      await Promise.resolve();
    });
    expect(mocks.permChecks).toBe(1);

    // Closing the drawer switches place back to "chat"; reopening triggers again.
    act(() => setDrawerOpen(false));
    act(() => setDrawerOpen(true));
    await act(async () => {
      vi.advanceTimersByTime(900);
      await Promise.resolve();
    });
    expect(mocks.permChecks).toBe(2);
  });
});
