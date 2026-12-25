// A bot's ask for macOS's permissions reaches the app window's walkthrough: a window that doesn't show it, or a page
// still loading, leaves it with main.
import { afterEach, describe, expect, it, vi } from "vitest";
import { IPC } from "../shared/channels";
import type { MacPersonalPermissionPrompt } from "../shared/macPersonalScreen";
import type { FleetdApi } from "./api";

const prompt: MacPersonalPermissionPrompt = { missing: ["screen_recording"], botTitle: "Studio Bot", action: "screenshot" };

/** One window's page: its own preload, and main's single held prompt behind it. */
const openWindow = async (main: { held: MacPersonalPermissionPrompt | null }) => {
  const channels = new Map<string, (...args: Array<unknown>) => void>();
  let api: FleetdApi | undefined;
  vi.resetModules();
  vi.doMock("electron", () => ({
    contextBridge: { exposeInMainWorld: (_name: string, value: FleetdApi) => (api = value) },
    ipcRenderer: {
      on: (channel: string, listener: (...args: Array<unknown>) => void) => channels.set(channel, listener),
      send: () => undefined,
      sendSync: () => null,
      invoke: (channel: string) => {
        if (channel !== IPC.macPersonalTakePrompt) return Promise.resolve(null);
        const { held } = main;
        main.held = null;
        return Promise.resolve(held);
      },
    },
    webFrame: { setZoomFactor: () => undefined, getZoomFactor: () => 1 },
    webUtils: { getPathForFile: () => "" },
  }));
  await import("./index");
  if (api === undefined) throw new Error("the preload exposed nothing");
  return { api, told: () => channels.get(IPC.macPersonalPermissionNeeded)?.({}) };
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("a bot's ask for macOS permissions", () => {
  afterEach(() => {
    vi.doUnmock("electron");
    vi.resetModules();
  });

  it("passes a window with no walkthrough by and opens in the app window, once", async () => {
    const main = { held: null as MacPersonalPermissionPrompt | null };
    const session = await openWindow(main);
    const app = await openWindow(main);
    const shown: Array<MacPersonalPermissionPrompt> = [];
    app.api.macPersonal.onPermissionNeeded((p) => shown.push(p));
    await settle();

    main.held = prompt;
    session.told();
    await settle();
    expect(main.held).toBe(prompt);
    app.told();
    await settle();
    expect(shown).toEqual([prompt]);
    app.told();
    await settle();
    expect(shown).toHaveLength(1);
  });

  it("waits for the next app window when none was open", async () => {
    const main = { held: prompt as MacPersonalPermissionPrompt | null };
    const app = await openWindow(main);
    app.told();
    await settle();
    expect(main.held).toBe(prompt);
    const shown: Array<MacPersonalPermissionPrompt> = [];
    app.api.macPersonal.onPermissionNeeded((p) => shown.push(p));
    await settle();
    expect(shown).toEqual([prompt]);
  });
});
