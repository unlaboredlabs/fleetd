// @vitest-environment happy-dom
// Tests for "Let bots use this computer" in Settings › General and the quiet in-window line:
//  - hidden on web
//  - off by default, Linux window-close note, one-step confirmation sheet with one button
//  - one-click off (also offline), active run sign + Stop (also offline), error state
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MacPersonalPermissionPrompt, MacPersonalPermissionsStatus } from "../../../shared/macPersonalScreen";
import { personalComputerRuns, type PersonalComputerActive, type PersonalComputerSnapshot } from "../../../shared/personalComputer";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider, HubScope } from "../../src/data/react";
import type { HubView } from "../../src/data/hubs";
import { UiProvider } from "../../ui";
import { preloadDialog } from "../../ui/primitives/Dialog";
import { click, domRoot, settle } from "../dom.test-util";
import { PersonalComputerLine } from "../shell/PersonalComputerLine";
import { General } from "./General";
import { optionsFor } from "./search";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "darwin" };
});

const dom = domRoot();

function createMockPersonalComputer(
  initial: PersonalComputerSnapshot,
  platform: "darwin" | "linux" = "darwin",
  shell: "desktop" | "web" = "desktop",
  macPermissions: MacPersonalPermissionsStatus = { supported: platform === "darwin", accessibility: true, screenRecording: true },
) {
  let snapshot = initial;
  let active: PersonalComputerActive = { runs: personalComputerRuns(initial.status) };
  const snapListeners = new Set<(s: PersonalComputerSnapshot) => void>();
  const activeListeners = new Set<(a: PersonalComputerActive) => void>();
  const permissionListeners = new Set<(p: MacPersonalPermissionPrompt) => void>();
  const calls = { enable: 0, disable: 0, stop: [] as string[] };

  const pushSnapshot = (next: PersonalComputerSnapshot) => {
    snapshot = next;
    active = { runs: personalComputerRuns(next.status) };
    for (const l of snapListeners) l(snapshot);
    for (const l of activeListeners) l(active);
  };

  const emitPermissionNeeded = (prompt: MacPersonalPermissionPrompt) => {
    for (const l of permissionListeners) l(prompt);
  };

  vi.stubGlobal("fleetd", {
    shell,
    platform,
    fixture: null,
    version: "0.1.0",
    vibrancy: false,
    hours24: null,
    openExternal: vi.fn(),
    updates: { subscribe: () => () => undefined, state: () => new Promise(() => undefined) },
    app: { presence: () => Promise.resolve(true) },
    macPersonal: {
      permissions: () => Promise.resolve(macPermissions),
      request: () => Promise.resolve(macPermissions),
      onPermissionNeeded: (listener: (p: MacPersonalPermissionPrompt) => void) => {
        permissionListeners.add(listener);
        return () => permissionListeners.delete(listener);
      },
    },
    personalComputer: {
      state: () => Promise.resolve(snapshot),
      enable: () => {
        calls.enable += 1;
        pushSnapshot({ ...snapshot, status: { kind: "idle" } });
        return Promise.resolve({ ok: true as const, snapshot });
      },
      disable: () => {
        calls.disable += 1;
        pushSnapshot({ hub: snapshot.hub, computerName: snapshot.computerName, status: { kind: "off" } });
        return Promise.resolve({ ok: true as const, snapshot });
      },
      stop: (_hub: string, runId: string) => {
        calls.stop.push(runId);
        const run = personalComputerRuns(snapshot.status).find((r) => r.runId === runId);
        const runs = personalComputerRuns(snapshot.status).filter((r) => r !== run);
        pushSnapshot({
          ...snapshot,
          status: snapshot.status.kind === "offline" ? { kind: "offline", runs } : runs.length > 0 ? { kind: "in_use", runs } : { kind: "idle" },
          ...(run === undefined ? {} : { notice: { kind: "stopped", bot: run.bot, at: "2026-12-24T14:00:00.000Z" } }),
        });
        return Promise.resolve({ ok: true as const, snapshot });
      },
      active: () => Promise.resolve(active),
      subscribe: (_hub: string, listener: (s: PersonalComputerSnapshot) => void) => {
        snapListeners.add(listener);
        return () => snapListeners.delete(listener);
      },
      subscribeActive: (listener: (a: PersonalComputerActive) => void) => {
        activeListeners.add(listener);
        return () => activeListeners.delete(listener);
      },
    },
  });

  return { calls, pushSnapshot, emitPermissionNeeded };
}

function renderGeneral() {
  const hubApi: HubApi = {
    call: () => Promise.resolve({ ok: true, output: {} }),
    subscribe: () => () => undefined,
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  const layer = createDataLayer(hubApi);
  const hubView: HubView = { id: "h1", label: "Workspace", layer };
  return act(async () => {
    dom.root.render(
      <UiProvider>
        <DataProvider layer={layer}>
          <HubScope hub={hubView}>
            <PersonalComputerLine />
            <General />
          </HubScope>
        </DataProvider>
      </UiProvider>,
    );
    await settle();
  });
}

beforeEach(async () => {
  await preloadDialog();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("PersonalComputerSection & PersonalComputerLine", () => {
  it("hides the setting on web and omits it from web Settings search", async () => {
    createMockPersonalComputer({ hub: "h1", status: { kind: "off" }, computerName: "devbox" }, "darwin", "web");
    await renderGeneral();
    expect(document.body.textContent).not.toContain("Let bots use this computer");
    expect(optionsFor(true, true, false, false, false, false, false, false, false).some((o) => o.key === "general.personal-computer")).toBe(false);
    expect(optionsFor(true, true, false, false, false, false, false, false, true).some((o) => o.key === "general.personal-computer")).toBe(true);
  });

  it("opens one short confirmation sheet with one button before turning on, and turns off in one click", async () => {
    const { calls } = createMockPersonalComputer({ hub: "h1", status: { kind: "off" }, computerName: "devbox" }, "darwin");
    await renderGeneral();

    const toggle = document.querySelector<HTMLButtonElement>('button[role="switch"][aria-checked="false"]');
    expect(toggle).not.toBeNull();
    if (toggle === null) throw new Error("missing switch");
    expect(document.body.textContent).toContain("Let bots use this computer");
    expect(document.body.textContent).toContain("They run commands, work with your files, and can see your screen and use apps here, for things you ask.");

    // Flipping ON opens the sheet without immediately enabling.
    await click(toggle);
    await settle();
    expect(calls.enable).toBe(0);

    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("Your bots can run commands as you, read and change your files, see your screen, and use your apps.");
    expect(dialog?.textContent).toContain("They leave fleetd, password fields, and macOS sign-in prompts alone.");
    expect(dialog?.textContent).toContain("People who share a bot with you can steer what it does here and read what it finds. A bot misled by a web page or a mail could do harm.");
    // Confirm button is the single footer button.
    const confirm = document.querySelector<HTMLButtonElement>("[data-personal-computer-confirm]");
    expect(confirm?.textContent).toBe("Turn on");
    if (confirm === null) throw new Error("missing confirm button");

    await click(confirm);
    await settle();
    expect(calls.enable).toBe(1);
    expect(document.querySelector('[data-personal-computer-status="idle"]')).not.toBeNull();
    expect(document.body.textContent).toContain("On while fleetd is open.");
    expect(document.body.textContent).not.toContain("Recent activity");

    // Turning OFF is one click, no dialog.
    const onToggle = document.querySelector<HTMLButtonElement>('[data-personal-computer-status="idle"] button[role="switch"]');
    if (onToggle === null) throw new Error("missing on switch");
    await click(onToggle);
    await settle();
    expect(calls.disable).toBe(1);
    expect(document.querySelector('[data-personal-computer-status="off"]')).not.toBeNull();
  });

  it("explains Linux window-close behaviour plainly when on", async () => {
    createMockPersonalComputer({ hub: "h1", status: { kind: "idle" }, computerName: "devbox" }, "linux");
    await renderGeneral();
    expect(document.body.textContent).toContain("On until you close fleetd.");
  });

  it("shows only the active box (no duplicate In use now line and no Recent activity) while in use", async () => {
    createMockPersonalComputer(
      {
        hub: "h1",
        status: {
          kind: "in_use",
          runs: [{ runId: "r_busy", hub: "h1", bot: "Fleetd", command: "rg -n personal_computer app/desktop/src", startedAt: "2026-12-24T14:00:00.000Z" }],
        },
        computerName: "devbox",
      },
      "darwin",
    );
    await renderGeneral();

    const activeBox = document.querySelector("[data-personal-computer-active]");
    expect(activeBox?.textContent).toContain("Fleetd");
    expect(activeBox?.textContent).toContain("rg -n personal_computer app/desktop/src");
    expect(activeBox?.textContent).toContain("Stop");
    expect(document.body.textContent).not.toContain("In use now.");
    expect(document.body.textContent).not.toContain("Recent activity");
    expect(document.body.textContent).not.toContain("Kept on this computer");
  });

  it("shows active run in Settings and quiet in-window line, and Stop works offline", async () => {
    const { calls } = createMockPersonalComputer(
      {
        hub: "h1",
        status: {
          kind: "offline",
          runs: [{ runId: "r_live", hub: "h1", bot: "Fleetd", command: "git status -sb", startedAt: "2026-12-24T14:00:00.000Z" }],
        },
        computerName: "devbox",
      },
      "darwin",
    );
    await renderGeneral();

    // Both quiet in-window line and Settings active bar are visible.
    const banner = document.querySelector('[data-banner="personal-computer"]');
    expect(banner?.textContent).toContain("Fleetd");
    expect(banner?.textContent).toContain("git status -sb");
    expect(document.body.textContent).toContain("Turning off and Stop still work");

    const stopBtn = document.querySelector<HTMLButtonElement>("[data-banner-stop]");
    expect(stopBtn).not.toBeNull();
    if (stopBtn === null) throw new Error("missing banner stop button");
    await click(stopBtn);
    await settle();

    expect(calls.stop).toEqual(["r_live"]);
    expect(document.querySelector('[data-banner="personal-computer"]')).toBeNull();
    expect(document.body.textContent).toContain("Stopped");
  });

  it("says when something a stopped command started may still be running", async () => {
    const notice = { kind: "stopped", bot: "Fleetd", at: "2026-12-24T14:00:00.000Z" } as const;
    const { pushSnapshot } = createMockPersonalComputer({ hub: "h1", status: { kind: "idle" }, notice, computerName: "devbox" }, "darwin");
    await renderGeneral();
    expect(document.body.textContent).toContain("Stopped Fleetd. On while fleetd is open.");
    act(() => pushSnapshot({ hub: "h1", status: { kind: "idle" }, notice: { ...notice, mayRemain: true }, computerName: "devbox" }));
    await settle();
    expect(document.body.textContent).toContain("Stopped Fleetd. Something it started may still be running.");
    expect(document.body.textContent).not.toContain("On while fleetd is open.");
    // Also after Off, and while another command runs.
    const run = { runId: "r_b", hub: "h1", bot: "Beta", command: "make", startedAt: notice.at };
    for (const status of [{ kind: "off" }, { kind: "in_use", runs: [run] }, { kind: "error", on: true, message: "The helper stopped." }] as const) {
      act(() => pushSnapshot({ hub: "h1", status, notice: { ...notice, mayRemain: true }, computerName: "devbox" }));
      await settle();
      expect(document.body.textContent).toContain("Stopped Fleetd. Something it started may still be running.");
    }
    expect(document.body.textContent).toContain("The helper stopped.");
  });

  it("names every bot at work with its command, and Stop all stops exactly those", async () => {
    const startedAt = "2026-12-24T14:00:00.000Z";
    const { calls } = createMockPersonalComputer({
      hub: "h1",
      status: {
        kind: "in_use",
        runs: [
          { runId: "r_a", hub: "h1", bot: "Alpha", command: "make", startedAt },
          { runId: "r_b", hub: "h1", bot: "Beta", command: "git status", startedAt },
        ],
      },
      computerName: "devbox",
    });
    await renderGeneral();
    for (const sign of ["[data-banner=personal-computer]", "[data-personal-computer-active]"]) {
      const text = document.querySelector(sign)?.textContent;
      for (const part of ["Alpha", "make", "Beta", "git status", "Stop all"]) expect(text).toContain(part);
    }
    const stop = document.querySelector<HTMLButtonElement>("[data-personal-computer-stop]");
    if (stop === null) throw new Error("missing stop button");
    await click(stop);
    await settle();
    expect(calls.stop).toEqual(["r_a", "r_b"]);
    expect(document.querySelector("[data-personal-computer-active]")).toBeNull();
  });

  it("shows offline turn-on note as a quiet line without a red alert while keeping switch off", async () => {
    createMockPersonalComputer(
      {
        hub: "h1",
        status: { kind: "error", on: false, message: "You're offline. Connect to your workspace to turn this on.", quiet: true },
        computerName: "devbox",
      },
      "darwin",
    );
    await renderGeneral();

    expect(document.body.textContent).toContain("You're offline. Connect to your workspace to turn this on.");
    expect(document.querySelector('[role="alert"]')).toBeNull();
    const toggle = document.querySelector<HTMLButtonElement>('[data-personal-computer-status="error"] button[role="switch"]');
    expect(toggle?.getAttribute("aria-checked")).toBe("false");
  });

  it("keeps Linux turn-on sheet to commands and files without mentioning apps", async () => {
    createMockPersonalComputer({ hub: "h1", status: { kind: "off" }, computerName: "devbox" }, "linux");
    await renderGeneral();

    expect(document.body.textContent).toContain("They run commands and work with your files here, for things you ask.");
    const toggle = document.querySelector<HTMLButtonElement>('button[role="switch"][aria-checked="false"]');
    if (toggle === null) throw new Error("missing switch");
    await click(toggle);
    await settle();
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain("Your bots can run commands as you, and read and change your files.");
    expect(dialog?.textContent).not.toContain("apps");
  });

  it("distinguishes pointer & keyboard mode in both the in-window banner and Settings active bar", async () => {
    createMockPersonalComputer(
      {
        hub: "h1",
        status: {
          kind: "in_use",
          runs: [
            {
              runId: "r_ptr",
              hub: "h1",
              bot: "Studio",
              command: "Drag in Figma",
              startedAt: "2026-12-24T14:00:00.000Z",
              inputMode: "pointer_keys",
            },
          ],
        },
        computerName: "devbox",
      },
      "darwin",
    );
    await renderGeneral();

    const banner = document.querySelector('[data-banner="personal-computer"]');
    expect(banner?.getAttribute("data-input-mode")).toBe("pointer_keys");
    expect(banner?.textContent).toContain("Studio");
    expect(banner?.textContent).toContain("is using your pointer and keyboard");

    const activeBox = document.querySelector("[data-personal-computer-active]");
    expect(activeBox?.getAttribute("data-input-mode")).toBe("pointer_keys");
    expect(activeBox?.textContent).toContain("is using your pointer and keyboard");
  });

  it("opens the macOS permissions walkthrough on permission_needed and from Settings when a permission is missing", async () => {
    const { emitPermissionNeeded } = createMockPersonalComputer(
      { hub: "h1", status: { kind: "idle" }, computerName: "devbox" },
      "darwin",
      "desktop",
      { supported: true, accessibility: false, screenRecording: false },
    );
    await renderGeneral();

    // Settings shows a quiet button (no extra toggle) when macOS permissions are missing.
    expect(document.querySelectorAll('button[role="switch"]').length).toBeGreaterThanOrEqual(1);
    const openBtn = document.querySelector<HTMLButtonElement>("[data-personal-computer-mac-permissions-open]");
    expect(openBtn?.textContent).toContain("Allow screen & app access");
    if (openBtn === null) throw new Error("missing permissions button");
    await click(openBtn);
    await settle();
    expect(document.body.querySelector('[data-dialog="personal-computer-mac-permissions"]')).not.toBeNull();
    expect(document.body.textContent).toContain(
      "Commands run by bots on this Mac share the Screen Recording and Accessibility permissions you grant to fleetd.",
    );

    // Dismiss and verify main-process permission_needed also opens the walkthrough with bot context.
    const notNow = [...document.body.querySelectorAll("button")].find((b) => b.textContent.trim() === "Not now");
    if (notNow === undefined) throw new Error("missing Not now button");
    await click(notNow);
    await settle();
    expect(document.body.querySelector('[data-dialog="personal-computer-mac-permissions"]')).toBeNull();

    await act(async () => {
      emitPermissionNeeded({ missing: ["screen_recording"], botTitle: "Studio Bot", action: "screenshot" });
      await settle();
    });
    expect(document.body.querySelector('[data-dialog="personal-computer-mac-permissions"]')).not.toBeNull();
    expect(document.body.textContent).toContain("Studio Bot asked to see your screen");
  });

  it("names a missing permission as this macOS's System Settings does", async () => {
    createMockPersonalComputer({ hub: "h1", status: { kind: "idle" }, computerName: "devbox" }, "darwin", "desktop", {
      supported: true,
      accessibility: false,
      screenRecording: true,
      macOS: 27,
    });
    await renderGeneral();
    expect(document.querySelector("[data-personal-computer-mac-permissions]")?.textContent).toContain(
      "Device Control and Data Access is needed before bots can use apps.",
    );
  });

  it("drops the missing-permission line in open Settings once the walkthrough a bot's ask opened has it granted", async () => {
    const status = { supported: true, accessibility: false, screenRecording: true };
    const { emitPermissionNeeded } = createMockPersonalComputer({ hub: "h1", status: { kind: "idle" }, computerName: "devbox" }, "darwin");
    window.fleetd.macPersonal.permissions = () => Promise.resolve({ ...status });
    window.fleetd.macPersonal.request = () => {
      status.accessibility = true;
      return Promise.resolve({ ...status });
    };
    await renderGeneral();
    const line = () => document.querySelector("[data-personal-computer-mac-permissions]");
    expect(line()?.textContent).toContain("Accessibility is needed");

    await act(async () => {
      emitPermissionNeeded({ missing: ["accessibility"], botTitle: "Studio Bot", action: "screen_tree" });
      await settle();
    });
    const allow = [...document.body.querySelectorAll<HTMLButtonElement>('[data-dialog="personal-computer-mac-permissions"] button')].find((b) =>
      b.textContent.trim().startsWith("Allow"),
    );
    if (allow === undefined) throw new Error("missing Allow button");
    await click(allow);
    // Settings reads them again within a second.
    for (let i = 0; i < 40 && line() !== null; i++) await act(() => new Promise((r) => setTimeout(r, 100)));
    expect(line()).toBeNull();
  });
});
