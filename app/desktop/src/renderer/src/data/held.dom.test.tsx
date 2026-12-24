// @vitest-environment happy-dom
// A connection that dropped and couldn't resume: what was on the screen stays, is read again behind it and swapped in
// place, and never passes for current or can be answered before it is.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HubFrame } from "../../../shared/hub";
import { card, live, snapshot } from "./fixtures.test-util";
import { createDataLayer, type HubApi } from "./queries";
import { DataProvider, useActable, useData, useNotLive, useToolQuery } from "./react";
import { selectProjectWork } from "./selectors";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BOARD = {} as const;
const REQUESTS = { limit: 100 } as const;
const away: HubFrame = { t: "state", state: { phase: "retrying", hub: "devbox:4710", reason: "closed", retryAt: 1 } };
const board = (id: string) => ({ at: "", orders: [card(id)], trains: [] });

const fakeHub = () => {
  let listener: (frame: HubFrame) => void = () => undefined;
  const calls: { readonly tool: string; readonly ok: (output: unknown) => void; readonly fail: (code: string) => void }[] = [];
  const hub: HubApi = {
    call: (tool) =>
      new Promise((resolve) => {
        calls.push({ tool, ok: (output) => resolve({ ok: true, output }), fail: (code) => resolve({ ok: false, error: { code, message: code } }) });
      }),
    subscribe: (l) => ((listener = l), () => undefined),
    resync: () => Promise.resolve(),
    chat: () => Promise.resolve(),
    focus: () => Promise.resolve(),
  };
  return { hub, calls, last: (tool: string) => calls.findLast((c) => c.tool === tool), send: (f: HubFrame) => listener(f) };
};

function Screen() {
  const read = useToolQuery("orders_board", BOARD);
  useToolQuery("requests_list", REQUESTS);
  const work = useData(selectProjectWork("devbox/storefront"));
  const notLive = useNotLive("orders_board", BOARD);
  const actable = useActable("requests_list", REQUESTS);
  return <p>{[work === undefined ? "grey" : work.orders.join(), notLive ? "not live" : "", actable ? "Approve" : "", read.isError ? "failed" : ""].filter(Boolean).join(" | ")}</p>;
}

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});
const after = (ms: number, what: () => void = () => undefined) =>
  act(async () => {
    what();
    await vi.advanceTimersByTimeAsync(ms);
  });

/** A window showing W1, live. */
const opened = async () => {
  const fake = fakeHub();
  const layer = createDataLayer(fake.hub);
  layer.start();
  await after(0, () => root.render(<DataProvider layer={layer}><Screen /></DataProvider>));
  await after(0, () => {
    fake.send(live());
    fake.send(snapshot(10));
  });
  expect(host.textContent).toBe("grey | Approve");
  await after(0, () => {
    fake.last("orders_board")?.ok(board("W1"));
    fake.last("requests_list")?.ok({ requests: [] });
  });
  expect(host.textContent).toBe("W1 | Approve");
  return { ...fake, layer, reads: (tool: string) => fake.calls.filter((c) => c.tool === tool).length };
};

it("keeps the board through a long drop, says it isn't live until it is read again, and swaps it in place", async () => {
  const hub = await opened();
  await after(60_000, () => hub.send(away));
  expect(host.textContent).toBe("W1 | not live");
  await after(0, () => {
    hub.send(live());
    hub.send(snapshot(900));
  });
  // Connected, but this is still what it held: it says so, and nothing can be approved on it.
  expect(host.textContent).toBe("W1 | not live");
  expect(hub.reads("orders_board")).toBe(2);
  await after(0, () => hub.last("orders_board")?.ok(board("W2")));
  expect(host.textContent).toBe("W2");
  await after(0, () => hub.last("requests_list")?.ok({ requests: [] }));
  expect(host.textContent).toBe("W2 | Approve");
});

it("says nothing through a restart it never called offline, and still lets nothing be approved until the requests are read again", async () => {
  const hub = await opened();
  await after(300, () => hub.send({ t: "state", state: { phase: "retrying", hub: "devbox:4710", reason: "closed", retryAt: 1, restarting: Date.now() } }));
  expect(host.textContent).toBe("W1");
  await after(0, () => {
    hub.send(live());
    hub.send(snapshot(900));
  });
  expect(host.textContent).toBe("W1");
  await after(0, () => hub.last("requests_list")?.ok({ requests: [] }));
  expect(host.textContent).toBe("W1 | Approve");
});

it("lets go of what the hub won't answer again, but not of what another drop cut off", async () => {
  const hub = await opened();
  const reconnect = (cursor: number) =>
    after(0, () => {
      hub.send(away);
      hub.send(live());
      hub.send(snapshot(cursor));
    });
  await reconnect(900);
  for (let i = 0; i < 3; i++) await after(5_000, () => hub.last("orders_board")?.fail("disconnected"));
  expect(host.textContent).toMatch(/^W1/u);
  await reconnect(1800);
  await after(5_000, () => hub.last("orders_board")?.fail("forbidden"));
  expect(host.textContent).toMatch(/^grey.*failed$/u);
});

it("asks again for the requests while the link is up when no read of them was answered, and lets nothing be approved until one is", async () => {
  const hub = await opened();
  await after(0, () => {
    hub.send(away);
    hub.send(live());
    hub.send(snapshot(900));
  });
  await after(0, () => hub.last("orders_board")?.ok(board("W1")));
  // The read again and its two retries, each given up on; no event comes.
  for (let i = 0; i < 3; i++) await after(4_000, () => hub.last("requests_list")?.fail("timeout"));
  expect(hub.reads("requests_list")).toBe(4);
  expect(host.textContent).toBe("W1");
  await after(5_000);
  expect(hub.reads("requests_list")).toBe(5);
  expect(host.textContent).toBe("W1");
  await after(0, () => hub.last("requests_list")?.ok({ requests: [] }));
  expect(host.textContent).toBe("W1 | Approve");
  await after(60_000);
  expect(hub.reads("requests_list")).toBe(5);
});

it("shows nothing of one hub after another is paired", async () => {
  const hub = await opened();
  await after(0, () => hub.send({ t: "state", state: { phase: "live", hub: "laptop:4710", protocol: 1 } }));
  expect(host.textContent).toMatch(/^grey/u);
  expect(hub.layer.queryClient.getQueryData(["call", "orders_board", BOARD])).toBeUndefined();
});
