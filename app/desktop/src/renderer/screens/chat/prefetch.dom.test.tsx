// @vitest-environment happy-dom
// A bot's row reads its chat ahead of the click: once the pointer rests on it, at once when pressed, never as the
// pointer only passes over it.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDataLayer, type DataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { PREFETCH_REST_MS, useChatPrefetch } from "./prefetch";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const hub: HubApi = {
  call: () => Promise.resolve({ ok: true, output: {} }),
  subscribe: () => () => undefined,
  resync: () => Promise.resolve(),
  focus: () => Promise.resolve(),
  chat: () => Promise.resolve(),
};

let host: HTMLDivElement;
let root: Root;
let layer: DataLayer;
let read: ReturnType<typeof vi.fn>;

function Row() {
  const prefetch = useChatPrefetch();
  return <button {...prefetch("devbox/p1")}>storefront</button>;
}

beforeEach(() => {
  vi.useFakeTimers();
  layer = createDataLayer(hub);
  read = vi.spyOn(layer.chat, "prefetch").mockImplementation(() => undefined);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() =>
    root.render(
      <DataProvider layer={layer}>
        <Row />
      </DataProvider>,
    ),
  );
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

const button = (): HTMLButtonElement => host.querySelector("button") ?? document.createElement("button");
// React makes its pointerenter and pointerleave of pointerover and pointerout.
const fire = (type: "pointerover" | "pointerout" | "pointerdown") => act(() => void button().dispatchEvent(new PointerEvent(type, { bubbles: true })));

it("reads the chat once the pointer rests on its row", () => {
  fire("pointerover");
  act(() => {
    vi.advanceTimersByTime(PREFETCH_REST_MS - 1);
  });
  expect(read).not.toHaveBeenCalled();
  act(() => {
    vi.advanceTimersByTime(1);
  });
  expect(read).toHaveBeenCalledExactlyOnceWith("devbox/p1");
});

it("reads nothing for a pointer passing over the row", () => {
  fire("pointerover");
  act(() => {
    vi.advanceTimersByTime(PREFETCH_REST_MS / 2);
  });
  fire("pointerout");
  act(() => {
    vi.advanceTimersByTime(PREFETCH_REST_MS * 10);
  });
  expect(read).not.toHaveBeenCalled();
});

it("reads at once when the row is pressed, and not again when the rest ends", () => {
  fire("pointerover");
  fire("pointerdown");
  expect(read).toHaveBeenCalledExactlyOnceWith("devbox/p1");
  act(() => {
    vi.advanceTimersByTime(PREFETCH_REST_MS * 10);
  });
  expect(read).toHaveBeenCalledTimes(1);
});
