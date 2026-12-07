import { describe, expect, it } from "vitest";
import { IPC } from "../shared/channels";
import { Opener, type OpenerWindow } from "./opener";

const fakeWindow = () => {
  const sent: Array<unknown> = [];
  let closed: (() => void) | undefined;
  let destroyed = false;
  const shown = { count: 0 };
  const win: OpenerWindow = {
    isDestroyed: () => destroyed,
    isMinimized: () => false,
    restore: () => undefined,
    show: () => (shown.count += 1),
    focus: () => undefined,
    once: (_event, listener) => (closed = listener),
    webContents: {
      send: (channel, ...args) => sent.push([channel, ...args]),
      on: () => undefined,
    },
  };
  const close = () => {
    destroyed = true;
    closed?.();
  };
  return { win, sent, close, shown };
};

const LINK = "fleetd://pair?hub=http%3A%2F%2F100.64.0.1%3A4790&code=ABCD-2345";
const PAIR = { kind: "pair", hub: "http://100.64.0.1:4790", code: "ABCD-2345" };

describe("Opener", () => {
  it("holds a launch link until the page listens", () => {
    const opener = new Opener();
    opener.openLink(LINK);
    const first = fakeWindow();
    opener.attach(first.win);
    expect(first.sent).toEqual([]);
    opener.ready();
    expect(first.sent).toEqual([[IPC.appOpen, PAIR]]);
  });

  it("opens a new window for a link or a notification click when the window was closed (macOS)", () => {
    const opener = new Opener();
    const windows: Array<ReturnType<typeof fakeWindow>> = [];
    opener.setHooks({
      create: () => {
        const w = fakeWindow();
        windows.push(w);
        opener.attach(w.win);
      },
    });
    opener.focus();
    opener.ready();
    windows[0]?.close();

    opener.open({ kind: "chat", machineId: "devbox", projectId: "storefront", messageId: "m-1" });
    expect(windows).toHaveLength(2);
    const second = windows[1];
    expect(second?.sent).toEqual([]);
    opener.ready();
    expect(second?.sent).toEqual([[IPC.appOpen, { kind: "chat", machineId: "devbox", projectId: "storefront", messageId: "m-1" }]]);
  });
});
