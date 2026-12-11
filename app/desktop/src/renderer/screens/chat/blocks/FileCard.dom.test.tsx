// @vitest-environment happy-dom
// A file card while its file comes: how much of how much over a bar along its foot, Cancel in place of Open and Save,
// and back as it was when it ends; a cancel says nothing more.
import { act } from "react";
import { expect, it, vi } from "vitest";
import { createDataLayer, type HubApi } from "../../../src/data/queries";
import { DataProvider } from "../../../src/data/react";
import { UiProvider } from "../../../ui";
import { domRoot } from "../../dom.test-util";
import { FileCard } from "./FileCard";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const files = vi.hoisted(() => {
  const state: {
    listeners: Map<string, (done: number, total: number) => void>;
    asked: Array<{ what: string; transfer: string | undefined }>;
    cancelled: string[];
    finish: (out: unknown) => void;
  } = {
    listeners: new Map<string, (done: number, total: number) => void>(),
    asked: [],
    cancelled: [],
    finish: () => undefined,
  };
  const run = (what: string) => (_hub: unknown, request: { transfer?: string }) => {
    state.asked.push({ what, transfer: request.transfer });
    return new Promise((resolve) => {
      state.finish = resolve;
    });
  };
  (globalThis as { fleetd?: unknown }).fleetd = {
    platform: "linux",
    files: {
      open: run("open"),
      save: run("save"),
      progress: (transfer: string, listener: (done: number, total: number) => void) => {
        state.listeners.set(transfer, listener);
        return () => state.listeners.delete(transfer);
      },
      cancel: (transfer: string) => {
        state.cancelled.push(transfer);
        return Promise.resolve();
      },
    },
  };
  return state;
});

const dom = domRoot();
const MB = 1_048_576;
const file = { attachmentId: "F1", name: "fleetd-launch-16x9.zip", mime: "application/zip", bytes: Math.round(20.3 * MB) };

const render = async () => {
  const hub: HubApi = {
    call: () => Promise.resolve({ ok: true, output: {} }),
    subscribe: () => () => undefined,
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  await act(async () => {
    dom.root.render(
      <UiProvider>
        <DataProvider layer={createDataLayer(hub)}>
          <FileCard project={{ machineId: "devbox", projectId: "app" }} file={file} />
        </DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
};
const settle = () => act(async () => new Promise((r) => setTimeout(r, 0)));
const click = async (el: Element | null | undefined) => {
  if (!(el instanceof HTMLElement)) throw new Error("nothing to click");
  await act(async () => {
    el.click();
    await new Promise((r) => setTimeout(r, 0));
  });
};
const button = (text: string) => [...dom.host.querySelectorAll("button")].find((b) => b.textContent.trim() === text || b.getAttribute("aria-label") === text);
const bar = () => dom.host.querySelector("[role='progressbar']");

it("says how much has come over a bar, with Cancel, then is as it was", async () => {
  await render();
  expect(dom.host.textContent).toContain("Zip archive · 20.3 MB");
  await click(button(`Save ${file.name}`));
  const transfer = files.asked[0]?.transfer;
  expect(files.asked).toEqual([{ what: "save", transfer: expect.stringMatching(/^[A-Za-z0-9_-]{1,64}$/u) as unknown }]);
  // While Save asks where: the card as it was, with Cancel; no bar yet.
  expect(button("Open")).toBeUndefined();
  expect(button("Cancel")).toBeDefined();
  expect(bar()).toBeNull();

  await act(async () => {
    files.listeners.get(transfer ?? "")?.(Math.round(4.1 * MB), file.bytes);
    await Promise.resolve();
  });
  expect(dom.host.textContent).toContain("4.1 of 20.3 MB");
  expect(bar()?.getAttribute("aria-valuenow")).toBe("20");
  expect(bar()?.getAttribute("aria-label")).toBe(`Saving ${file.name}`);

  // A second click while it comes starts nothing.
  await click(dom.host.querySelector("[data-block='file'] > div"));
  expect(files.asked).toHaveLength(1);

  await act(async () => {
    files.finish({ ok: true });
    await Promise.resolve();
  });
  await settle();
  expect(bar()).toBeNull();
  expect(button("Open")).toBeDefined();
  expect(dom.host.textContent).toContain("Zip archive · 20.3 MB");
});

it("cancels, and says nothing more", async () => {
  await render();
  await click(button("Open"));
  const transfer = files.asked.at(-1)?.transfer ?? "";
  expect(dom.host.textContent).toContain("Opening…");
  await click(button("Cancel"));
  expect(files.cancelled).toEqual([transfer]);
  await act(async () => {
    files.finish({ ok: false, message: "Cancelled.", cancelled: true });
    await Promise.resolve();
  });
  await settle();
  expect(button("Open")).toBeDefined();
  expect(document.body.textContent).not.toContain("Couldn’t open");
});
