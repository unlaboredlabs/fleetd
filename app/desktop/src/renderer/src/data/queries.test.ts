import { QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDataLayer, type HubApi } from "./queries";
import { card, event, live, snapshot } from "./fixtures.test-util";
import type { HubFrame } from "../../../shared/hub";

const fakeHub = () => {
  let listener: (frame: HubFrame) => void = () => undefined;
  const answers: ((output: unknown) => void)[] = [];
  const fails: ((code: string) => void)[] = [];
  const calls: string[] = [];
  const inputs: unknown[] = [];
  const resyncs = vi.fn(() => Promise.resolve());
  const hub: HubApi = {
    call: (tool, input) => {
      calls.push(tool);
      inputs.push(input);
      return new Promise((resolve) => {
        answers.push((output) => resolve({ ok: true, output }));
        fails.push((code) => resolve({ ok: false, error: { code, message: code } }));
      });
    },
    subscribe: (l) => ((listener = l), () => undefined),
    resync: resyncs,
    chat: () => Promise.resolve(),
    focus: () => Promise.resolve(),
  };
  return { hub, send: (f: HubFrame) => listener(f), answers, fails, calls, inputs, resyncs };
};

const board = { at: "2026-10-19T10:00:00.000Z", orders: [card("W1")], trains: [] };

afterEach(() => vi.useRealTimers());

describe("data layer", () => {
  it("drops a board answer meant for the store before a resync, and marks the board to read again", async () => {
    const fake = fakeHub();
    const layer = createDataLayer(fake.hub);
    layer.start();
    fake.send(live());
    fake.send(snapshot(1));
    const query = layer.queryClient.query(layer.toolQuery("orders_board", {}));
    fake.send(snapshot(2));
    fake.answers[0]?.(board);
    await query;
    expect(layer.store.getState().orders).toBeUndefined();
    expect(layer.queryClient.getQueryState(["call", "orders_board", {}])?.isInvalidated).toBe(true);
  });

  it("never lets an answer older than an event overwrite what the event changed", async () => {
    vi.useFakeTimers();
    const fake = fakeHub();
    const layer = createDataLayer(fake.hub);
    layer.start();
    fake.send(live());
    fake.send(snapshot(1));
    const stop = new QueryObserver(layer.queryClient, layer.toolQuery("orders_board", {})).subscribe(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    // The order stops while the first board is on its way; that board still has it running.
    fake.send(event(2, "workstream.state", { workstreamId: "W1", state: "stopped" }));
    await vi.advanceTimersByTimeAsync(150);
    expect(fake.calls).toEqual(["orders_board"]);
    fake.answers[0]?.(board);
    await vi.advanceTimersByTimeAsync(0);
    expect(layer.store.getState().orders).toBeUndefined();
    expect(layer.queryClient.getQueryState(["call", "orders_board", {}])?.isInvalidated).toBe(true);
    fake.answers[1]?.({ ...board, orders: [card("W1", { state: "stopped" })] });
    await vi.advanceTimersByTimeAsync(0);
    expect(layer.store.getState().orders?.["W1"]?.state).toBe("stopped");
    stop();
  });
});

describe("read numbers", () => {
  it("say which read the cache holds, and a read that went out before a reset never wins over a newer one", async () => {
    const fake = fakeHub();
    const layer = createDataLayer(fake.hub);
    layer.start();
    fake.send(live());
    fake.send(snapshot(1));
    const input = { limit: 100 } as const;
    const first = layer.queryClient.query(layer.toolQuery("requests_list", input));
    const mark = layer.readsStarted();
    fake.answers[0]?.({ requests: [] });
    await first;
    expect(layer.readOf("requests_list", input)).toBe(mark);

    // Two reads out at once (one a reset made moot): the newer answers first, then the older lands.
    void layer.queryClient.query({ ...layer.toolQuery("requests_list", input), staleTime: 0 }).catch(() => undefined);
    await layer.queryClient.resetQueries();
    const newer = layer.queryClient.query({ ...layer.toolQuery("requests_list", input), staleTime: 0 });
    expect(layer.readsStarted()).toBe(mark + 2);
    fake.answers[2]?.({ requests: [] });
    await newer;
    fake.answers[1]?.({ requests: [] });
    await Promise.resolve();
    expect(layer.readOf("requests_list", input)).toBe(mark + 2);
  });
});
