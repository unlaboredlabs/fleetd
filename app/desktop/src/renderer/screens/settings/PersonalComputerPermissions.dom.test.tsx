// @vitest-environment happy-dom
// Tests the macOS permissions walkthrough dialog (Accessibility + Screen Recording) and the active sign
// distinguishing background app control from pointer & keyboard fallback.
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  MacPersonalPermissionKind,
  MacPersonalPermissionsStatus,
} from "../../../shared/macPersonalScreen";
import { UiProvider } from "../../ui";
import { preloadDialog } from "../../ui/primitives/Dialog";
import { click, domRoot, settle } from "../dom.test-util";
import { PersonalComputerScreenBanner } from "../shell/PersonalComputerScreenBanner";
import { PersonalComputerPermissions } from "./PersonalComputerPermissions";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const dom = domRoot();

function requireElement<T extends Element>(el: T | null | undefined, label: string): T {
  if (el === null || el === undefined) throw new Error(`Expected ${label}`);
  return el;
}

beforeEach(async () => {
  await preloadDialog();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("PersonalComputerPermissions", () => {
  it("shows both missing permissions, requests on click, and updates live to Done when both are granted", async () => {
    let current: MacPersonalPermissionsStatus = {
      supported: true,
      accessibility: false,
      screenRecording: false,
    };
    const requested: MacPersonalPermissionKind[] = [];
    const onClose = vi.fn();

    await act(async () => {
      dom.root.render(
        <UiProvider>
          <PersonalComputerPermissions
            open={true}
            prompt={{ missing: ["screen_recording", "accessibility"], botTitle: "Studio Bot", action: "screenshot" }}
            readStatus={() => Promise.resolve(current)}
            requestPermission={(kind) => {
              requested.push(kind);
              if (kind === "screen_recording") current = { ...current, screenRecording: true };
              if (kind === "accessibility") current = { ...current, accessibility: true };
              return Promise.resolve(current);
            }}
            onClose={onClose}
          />
        </UiProvider>,
      );
      await settle();
    });

    const dialog = requireElement(
      document.body.querySelector('[data-dialog="personal-computer-mac-permissions"]'),
      "permissions dialog",
    );
    expect(document.body.textContent).toContain("Studio Bot asked to see your screen");
    expect(document.body.textContent).toContain("Lets bots see your screen and the windows on it.");
    expect(document.body.textContent).toContain("Commands and files keep working without these.");
    expect(document.body.textContent).toContain(
      "Commands run by bots on this Mac share the Screen Recording and Accessibility permissions you grant to fleetd.",
    );
    expect(document.body.textContent).toContain("Not now");

    const screenRow = requireElement(dialog.querySelector('[data-permission="screen_recording"]'), "screen row");
    const axRow = requireElement(dialog.querySelector('[data-permission="accessibility"]'), "accessibility row");
    expect(screenRow.getAttribute("data-state")).toBe("missing");
    expect(axRow.getAttribute("data-state")).toBe("missing");

    // Focus opens on the primary Allow button, not on the Close (×) button.
    const screenAllowBtn = requireElement(screenRow.querySelector("button"), "screen Allow button");
    expect(document.activeElement).toBe(screenAllowBtn);

    // Allow Screen Recording first.
    await click(screenAllowBtn);
    await settle();
    expect(requested).toEqual(["screen_recording"]);
    expect(screenRow.getAttribute("data-state")).toBe("allowed");
    expect(screenRow.textContent).toContain("Allowed");
    expect(axRow.getAttribute("data-state")).toBe("missing");

    // Allow Accessibility second — dialog transitions cleanly to Done.
    await click(requireElement(axRow.querySelector("button"), "accessibility Allow button"));
    await settle();
    expect(requested).toEqual(["screen_recording", "accessibility"]);
    expect(axRow.getAttribute("data-state")).toBe("allowed");
    expect(document.body.textContent).toContain("Both permissions are on.");

    const doneBtn = requireElement(
      [...document.body.querySelectorAll("button")].find((b) => b.textContent.trim() === "Done"),
      "Done button",
    );
    await click(doneBtn);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("calls the two permissions what this macOS's System Settings calls them", async () => {
    const show = async (macOS: number) => {
      await act(async () => {
        dom.root.render(
          <UiProvider>
            <PersonalComputerPermissions
              key={macOS}
              open={true}
              prompt={null}
              readStatus={() => Promise.resolve({ supported: true, accessibility: false, screenRecording: false, macOS })}
              requestPermission={() => Promise.resolve({ supported: true, accessibility: false, screenRecording: false, macOS })}
              onClose={() => undefined}
            />
          </UiProvider>,
        );
        await settle();
      });
      const row = (kind: MacPersonalPermissionKind) => requireElement(document.body.querySelector(`[data-permission="${kind}"]`), kind);
      return [row("screen_recording").textContent, row("accessibility").textContent, document.body.textContent];
    };
    const [screen27, apps27, all27] = await show(27);
    expect(screen27).toContain("Screen & System Audio Recording");
    expect(apps27).toContain("Device Control and Data Access");
    expect(all27).toContain("share the Screen & System Audio Recording and Device Control and Data Access permissions you grant to fleetd.");
    const [screen26, apps26] = await show(26);
    expect(screen26).toContain("Screen & System Audio Recording");
    expect(apps26).toContain("Accessibility");
    const [screen14, apps14] = await show(14);
    expect(screen14).toContain("Screen Recording");
    expect(apps14).toContain("Accessibility");
  });
});

describe("PersonalComputerScreenBanner", () => {
  it("distinguishes background app control from pointer & keyboard fallback and triggers Stop", async () => {
    const onStop = vi.fn();

    await act(async () => {
      dom.root.render(
        <UiProvider>
          <PersonalComputerScreenBanner
            active={{ bot: "Studio Bot", summary: "Use app: press e4", inputMode: "screen" }}
            onStop={onStop}
          />
        </UiProvider>,
      );
      await settle();
    });

    const banner = requireElement(dom.host.querySelector('[data-banner="personal-computer"]'), "banner");
    expect(banner.getAttribute("data-input-mode")).toBe("screen");
    expect(banner.textContent).toContain("Studio Bot is using this computer");
    expect(banner.textContent).toContain("Use app: press e4");

    await act(async () => {
      dom.root.render(
        <UiProvider>
          <PersonalComputerScreenBanner
            active={{ bot: "Studio Bot", summary: "Drag in Figma", inputMode: "pointer_keys" }}
            onStop={onStop}
          />
        </UiProvider>,
      );
      await settle();
    });

    expect(banner.getAttribute("data-input-mode")).toBe("pointer_keys");
    expect(banner.textContent).toContain("Studio Bot is using your pointer and keyboard");
    expect(banner.textContent).toContain("Drag in Figma");

    await click(requireElement(banner.querySelector("button"), "Stop button"));
    expect(onStop).toHaveBeenCalledTimes(1);
  });
});
