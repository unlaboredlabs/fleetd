// @vitest-environment happy-dom
// The sidebar's top chats are read ahead once the app has shown its first chat and the hub is live, so opening one
// draws its messages in the click's first frame; with their screens, whose cards stand among the messages.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDataLayer, type DataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { live, snapshot } from "../../src/data/fixtures.test-util";
import { markShown } from "../../ui";
import { useWarmChats, WARM_CHATS } from "./prefetch";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let calls: { tool: string; input: unknown }[];
let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;
const hub: HubApi = {
  call: (tool, input) => {
    calls.push({ tool, input });
    return Promise.resolve({ ok: true, output: { sessions: [] } });
  },
  subscribe: (l) => ((send = l), () => undefined),
  resync: () => Promise.resolve(),
  focus: () => Promise.resolve(),
  chat: () => Promise.resolve(),
};

const keys = Array.from({ length: WARM_CHATS + 3 }, (_, i) => `devbox/p${String(i)}`);
let host: HTMLDivElement;
let root: Root;
let layer: DataLayer;
let read: ReturnType<typeof vi.fn>;

function Sidebar() {
  useWarmChats(keys);
  return null;
}

beforeEach(() => {
  calls = [];
  layer = createDataLayer(hub);
  read = vi.spyOn(layer.chat, "prefetch").mockImplementation(() => undefined);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  markShown();
  act(() =>
    root.render(
      <DataProvider layer={layer}>
        <Sidebar />
      </DataProvider>,
    ),
  );
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const idle = () => act(() => new Promise((done) => setTimeout(done, 50)));

it("reads nothing until the hub is live", async () => {
  await idle();
  expect(read).not.toHaveBeenCalled();
});

it("reads the sidebar's top chats in its order, and no more", async () => {
  act(() => {
    send(live());
    send(snapshot(1));
  });
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(WARM_CHATS));
  await idle();
  expect(read.mock.calls.map(([k]) => k as string)).toEqual(keys.slice(0, WARM_CHATS));
  expect(calls.filter((c) => c.tool === "browser_sessions")).toEqual([]);
});

it("reads their screens too, when the hub has them", async () => {
  act(() => {
    send(live(["browser_sessions"]));
    send(snapshot(1));
  });
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(WARM_CHATS));
  await idle();
  expect(calls.filter((c) => c.tool === "browser_sessions").map((c) => c.input)).toEqual(keys.slice(0, WARM_CHATS).map((k) => ({ projectRef: { machineId: "devbox", projectId: k.split("/")[1] } })));
});
