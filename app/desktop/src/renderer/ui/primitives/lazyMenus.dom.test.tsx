// @vitest-environment happy-dom
// Closed ContextMenu instances defer Radix Menu mounting so hundreds of bubbles, links and sidebar rows keep zero
// idle document-level keydown listeners while still opening on the first right-click or Shift+F10.
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ContextMenu, ContextMenuItem } from "./ContextMenu";
import { Tooltip } from "./Tooltip";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

it("ContextMenu attaches zero document keydown listeners while closed, opens on right-click, and disarms on close", async () => {
  let activeKeydown = 0;
  const origAdd = document.addEventListener.bind(document);
  const origRemove = document.removeEventListener.bind(document);
  vi.spyOn(document, "addEventListener").mockImplementation((type, listener, options) => {
    if (type === "keydown") activeKeydown++;
    return origAdd(type, listener, options);
  });
  vi.spyOn(document, "removeEventListener").mockImplementation((type, listener, options) => {
    if (type === "keydown") activeKeydown = Math.max(0, activeKeydown - 1);
    return origRemove(type, listener, options);
  });

  const onSelect = vi.fn();
  await act(async () => {
    root.render(
      <ContextMenu menu={() => <ContextMenuItem onSelect={onSelect}>Copy</ContextMenuItem>}>
        <button type="button">Row</button>
      </ContextMenu>,
    );
    await Promise.resolve();
  });
  expect(activeKeydown).toBe(0);

  const btn = host.querySelector("button");
  if (btn === null) throw new Error("missing trigger");

  await act(async () => {
    btn.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
    await Promise.resolve();
  });
  expect(document.body.querySelector("[role=menu]")?.textContent).toContain("Copy");

  // Closing via Escape disarms the menu so document keydown listeners return to zero.
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await Promise.resolve();
  });
  expect(document.body.querySelector("[role=menu]")).toBeNull();
  expect(activeKeydown).toBe(0);
});

it("ContextMenu opens on Shift+F10 and forwards trigger props through a Tooltip-wrapped row", async () => {
  function HintedButton(props: ComponentProps<"button">) {
    return (
      <Tooltip content="Helpful hint">
        <button type="button" {...props}>
          Target
        </button>
      </Tooltip>
    );
  }

  await act(async () => {
    root.render(
      <ContextMenu menu={() => <ContextMenuItem>Inspect</ContextMenuItem>}>
        <HintedButton />
      </ContextMenu>,
    );
    await Promise.resolve();
  });

  const btn = host.querySelector("button");
  if (btn === null) throw new Error("missing target");
  await act(async () => {
    btn.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
  expect(document.body.querySelector("[role=menu]")?.textContent).toContain("Inspect");
});
