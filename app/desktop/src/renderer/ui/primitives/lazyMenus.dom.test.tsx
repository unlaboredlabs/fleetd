// @vitest-environment happy-dom
// Closed ContextMenu instances defer Radix Menu mounting into a portal sibling so hundreds of bubbles, links and
// sidebar rows keep zero idle document-level keydown listeners while the trigger subtree stays permanently mounted
// (preserving text selection for "Copy selection", trigger focus on close, and local state inside the trigger).
import { act, useEffect, useState, type ComponentProps } from "react";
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

  // Closing via Escape unmounts the portalled Radix root so document keydown listeners return to zero.
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await Promise.resolve();
  });
  expect(document.body.querySelector("[role=menu]")).toBeNull();
  expect(activeKeydown).toBe(0);
});

it("right-click on selected words offers Copy selection without remounting the child subtree or resetting state", async () => {
  let mounts = 0;
  function StatefulRow(props: ComponentProps<"div">) {
    const [count, setCount] = useState(0);
    useEffect(() => {
      mounts++;
    }, []);
    return (
      <div {...props}>
        <p>Some words to select</p>
        <button type="button" data-counter onClick={() => setCount((n) => n + 1)}>
          {`count ${String(count)}`}
        </button>
      </div>
    );
  }

  await act(async () => {
    root.render(
      <ContextMenu menu={() => <ContextMenuItem>Reply</ContextMenuItem>}>
        <StatefulRow />
      </ContextMenu>,
    );
    await Promise.resolve();
  });

  const counter = host.querySelector<HTMLButtonElement>("[data-counter]");
  const pBefore = host.querySelector("p");
  if (counter === null || pBefore === null) throw new Error("missing row nodes");
  await act(async () => {
    counter.click();
    await Promise.resolve();
  });
  expect(counter.textContent).toBe("count 1");
  expect(mounts).toBe(1);

  const range = document.createRange();
  range.selectNodeContents(pBefore);
  const sel = window.getSelection();
  sel?.removeAllRanges();
  sel?.addRange(range);

  await act(async () => {
    pBefore.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 16, clientY: 16 }));
    await Promise.resolve();
  });

  const menuText = document.body.querySelector("[role=menu]")?.textContent ?? "";
  expect(menuText).toContain("Copy selection");
  expect(menuText).toContain("Reply");
  expect(host.querySelector("p")).toBe(pBefore);
  expect(pBefore.isConnected).toBe(true);
  expect(mounts).toBe(1);
  expect(host.querySelector("[data-counter]")?.textContent).toBe("count 1");

  // Closing the menu must keep the same child DOM node and local state intact.
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await Promise.resolve();
  });
  expect(document.body.querySelector("[role=menu]")).toBeNull();
  expect(host.querySelector("p")).toBe(pBefore);
  expect(mounts).toBe(1);
  expect(host.querySelector("[data-counter]")?.textContent).toBe("count 1");
});

it("ContextMenu opens on Shift+F10, forwards trigger props through a Tooltip-wrapped row, and restores focus on close", async () => {
  let mounts = 0;
  function HintedButton(props: ComponentProps<"button">) {
    useEffect(() => {
      mounts++;
    }, []);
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
  act(() => btn.focus());
  expect(document.activeElement).toBe(btn);

  await act(async () => {
    btn.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
  expect(document.body.querySelector("[role=menu]")?.textContent).toContain("Inspect");

  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await Promise.resolve();
  });
  expect(document.body.querySelector("[role=menu]")).toBeNull();
  expect(host.querySelector("button")).toBe(btn);
  expect(mounts).toBe(1);
  expect(document.activeElement).toBe(btn);
});

it("ContextMenu does not spontaneously reopen when disabled toggles true while open and later back to false", async () => {
  const render = (disabled: boolean) =>
    act(async () => {
      root.render(
        <ContextMenu disabled={disabled} menu={() => <ContextMenuItem>Stop the lead</ContextMenuItem>}>
          <button type="button">Title pill</button>
        </ContextMenu>,
      );
      await Promise.resolve();
    });

  await render(false);
  const btn = host.querySelector("button");
  if (btn === null) throw new Error("missing trigger");

  await act(async () => {
    btn.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
    await Promise.resolve();
  });
  expect(document.body.querySelector("[role=menu]")?.textContent).toContain("Stop the lead");

  await render(true);
  expect(document.body.querySelector("[role=menu]")).toBeNull();

  await render(false);
  expect(document.body.querySelector("[role=menu]")).toBeNull();
});
