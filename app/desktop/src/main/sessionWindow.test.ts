import type { BrowserWindow } from "electron";
import { describe, expect, it } from "vitest";
import { SessionWindowRequest } from "../shared/ipc";
import { SessionWindows } from "./sessionWindow";

/** A window as SessionWindows uses one, that closes when asked. */
const fakeWindow = (visible = true, minimized = false) => {
  const closed: (() => void)[] = [];
  let destroyed = false;
  const w = {
    isDestroyed: () => destroyed,
    isVisible: () => visible,
    isMinimized: () => minimized,
    once: (_event: "closed", listener: () => void) => void closed.push(listener),
    close: () => {
      destroyed = true;
      for (const l of closed) l();
    },
  };
  return w as typeof w & BrowserWindow;
};

describe("a session's own window", () => {

  it("takes ids only, never a path or a URL", () => {
    const ok = { machineId: "devbox", projectId: "p1", session: "bs-1" };
    expect(SessionWindowRequest.safeParse(ok).success).toBe(true);
    for (const bad of [{ ...ok, session: "../settings" }, { ...ok, machineId: "https://example.com" }, { ...ok, projectId: "" }, { ...ok, extra: 1 }]) {
      expect(SessionWindowRequest.safeParse(bad).success).toBe(false);
    }
  });

  it("keeps each open one for a quiet restart, and reopens them as they were, once each", () => {
    const made: { hash: string; back: string | undefined }[] = [];
    const windows = new SessionWindows((hash, back) => {
      made.push({ hash, back });
      return fakeWindow(back !== "minimized", back === "minimized");
    });
    windows.show({ machineId: "devbox", projectId: "p1", session: "bs-1" });
    expect(windows.kept()).toEqual([{ hash: "#/session/devbox/p1/bs-1", window: "shown" }]);
    windows.windows()[0]?.close();
    expect(windows.kept()).toEqual([]);

    const back = [
      { hash: "#/session/devbox/p1/bs-1", window: "shown" as const },
      { hash: "#/session/devbox/p1/bs-2", window: "minimized" as const },
    ];
    windows.reopen(back);
    windows.reopen(back);
    expect(made.slice(1)).toEqual([
      { hash: "#/session/devbox/p1/bs-1", back: "shown" },
      { hash: "#/session/devbox/p1/bs-2", back: "minimized" },
    ]);
    expect(windows.kept()).toEqual(back);
  });
});
