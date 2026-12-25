// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { personalComputerMenuBarTitle } from "../../../shared/macPersonalScreen";
import { PersonalComputerScreenBanner } from "./PersonalComputerScreenBanner";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(async () => {
  if (root) {
    const r = root;
    await act(async () => {
      r.unmount();
      await Promise.resolve();
    });
    root = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
});

describe("PersonalComputerScreenBanner", () => {
  it("renders background screen control copy and invokes Stop", async () => {
    const onStop = vi.fn();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const r = root;

    await act(async () => {
      r.render(
        <PersonalComputerScreenBanner
          active={{
            bot: "Fleetd",
            summary: 'TextEdit: type in "Notes.rtf"',
            inputMode: "screen",
          }}
          onStop={onStop}
        />,
      );
      await Promise.resolve();
    });

    const banner = container.querySelector('[data-banner="personal-computer"]');
    expect(banner?.getAttribute("data-input-mode")).toBe("screen");
    expect(container.textContent).toContain("Fleetd is using this computer");
    expect(container.textContent).toContain('TextEdit: type in "Notes.rtf"');

    const btn = container.querySelector("button");
    expect(btn?.textContent.trim()).toBe("Stop");
    await act(async () => {
      btn?.click();
      await Promise.resolve();
    });
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(personalComputerMenuBarTitle("Fleetd", "screen")).toBe(" Fleetd");
  });

  it("distinguishes pointer and keyboard fallback mode and disables Stop while stopping", async () => {
    const onStop = vi.fn();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const r = root;

    await act(async () => {
      r.render(
        <PersonalComputerScreenBanner
          active={{
            bot: "Design",
            summary: "Click in Figma",
            inputMode: "pointer_keys",
          }}
          stopping
          onStop={onStop}
        />,
      );
      await Promise.resolve();
    });

    const banner = container.querySelector('[data-banner="personal-computer"]');
    expect(banner?.getAttribute("data-input-mode")).toBe("pointer_keys");
    expect(container.textContent).toContain("Design is using your pointer and keyboard");
    expect(container.textContent).toContain("Click in Figma");

    const btn = container.querySelector("button");
    expect(btn?.textContent.trim()).toBe("Stopping…");
    expect(btn?.disabled).toBe(true);
    expect(personalComputerMenuBarTitle("Design", "pointer_keys")).toBe(" Design · Pointer & keys");
  });
});
