import { QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDataLayer, type HubApi } from "./queries";
import { AT, card, event, lane, live, snapshot } from "./fixtures.test-util";
import { effectsOf } from "./effects";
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
  it.each(["steer.queued", "steer.delivered", "steer.acknowledged", "steer.unacknowledged", "steer.failed", "steer.withdrawn"] as const)("refreshes a finished agent's wait on %s", (type) => {
    const { invalidate } = effectsOf({ seq: 3, at: AT, type, summary: "Reply", data: { taskId: "T1", workstreamId: "W1" } });
    expect(invalidate).toEqual(expect.arrayContaining([{ tool: "orders_board" }, { tool: "agents_list" }]));
  });

  it("refreshes both sources of waiting agents when closing an order drops its merge watches", () => {
    const { invalidate } = effectsOf({ seq: 3, at: AT, type: "workstream.done", summary: "Done", data: { workstreamId: "W1" } });
    expect(invalidate).toEqual(expect.arrayContaining([{ tool: "orders_board" }, { tool: "agents_list" }]));
  });

  it("reads Settings › AI's models again when a pick changes, as their rows name whose picks still use them", () => {
    const { invalidate } = effectsOf({ seq: 3, at: AT, type: "ai_picks.changed", summary: "Picks", data: {} });
    expect(invalidate).toEqual(expect.arrayContaining([{ tool: "ai_models_get" }, { tool: "ai_picks_get" }, { tool: "ai_connections_get" }, { tool: "ai_connection_models_get" }]));
  });

  it.each(["machine.online", "machine.offline"] as const)("reads what the pickers offer again on %s, as an endpoint's models need a machine that runs them", (type) => {
    const { invalidate, resync } = effectsOf({ seq: 3, at: AT, type, summary: "Machine", machineId: "devbox", data: {} }, { devbox: {} });
    expect(resync).toBe(false);
    expect(invalidate).toEqual(expect.arrayContaining([{ tool: "ai_picks_get" }, { tool: "ai_chip_catalog" }]));
  });

  it("reads an endpoint's pages, and every list that offers its models, anew when one changes", () => {
    const { invalidate } = effectsOf({ seq: 3, at: AT, type: "ai_connections.changed", summary: "Endpoint", data: { connectionId: "a1b2c3d4" } });
    expect(invalidate).toEqual(expect.arrayContaining(["ai_connections_get", "ai_connection_models_get", "ai_picks_get", "ai_models_get", "ai_chip_catalog"].map((tool) => ({ tool }))));
  });

  it.each(["ai_connections.changed", "machine.online", "machine.degraded", "machine.offline", "machine.claude_login"])("reads what Get started's model step goes by again on %s", (type) => {
    const { invalidate } = effectsOf({ seq: 3, at: AT, type, summary: "Changed", ...(type.startsWith("machine.") ? { machineId: "devbox" } : {}) }, { devbox: {} });
    expect(invalidate).toEqual(expect.arrayContaining([{ tool: "ai_chip_catalog" }, { tool: "ai_models_get" }, { tool: "setup_list" }]));
  });

  it("takes a fresh snapshot when a card opens in a bot that isn't in the list, so what the icon counts can be found", () => {
    const waiting = (projectId: string, openItems: object[]) =>
      effectsOf({ seq: 3, at: AT, type: "chat.waiting", summary: "Waits", machineId: "devbox", projectId, data: { openItems } }, {}, { "devbox/shop": {} }).resync;
    expect(waiting("old", [{ messageId: "m1", kind: "command_approval" }])).toBe(true);
    expect(waiting("old", [])).toBe(false);
    expect(waiting("shop", [{ messageId: "m1", kind: "command_approval" }])).toBe(false);
  });

  it.each(["time_breakdown", "time_insights"] as const)("shows the first %s timeout and retries only on request", async (tool) => {
    vi.useFakeTimers();
    const fake = fakeHub();
    const layer = createDataLayer(fake.hub);
    layer.start();
    fake.send(live());
    fake.send(snapshot(1));
    const input = { scope: { kind: "project", projectRef: { machineId: "devbox", projectId: "storefront" } }, since: "2026-10-12T10:00:00Z" } as const;
    const observer = new QueryObserver(layer.queryClient, layer.toolQuery(tool, input));
    const stop = observer.subscribe(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    fake.fails[0]?.("timeout");
    await vi.advanceTimersByTimeAsync(0);
    expect(observer.getCurrentResult().status).toBe("error");
    const retry = observer.refetch();
    expect(fake.calls).toEqual([tool, tool]);
    expect(fake.inputs).toEqual([input, input]);
    fake.answers[1]?.({});
    expect((await retry).status).toBe("success");
    stop();
  });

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

  it("reads the board again each minute while an agent waits on its PR's checks, not while it waits only on merges", () => {
    const layer = createDataLayer(fakeHub().hub);
    // The interval the board's query reads again at, given what it last answered (react-query runs no timers without a
    // window, so this asks the query's own option rather than waiting on one).
    const every = (statusReason: string): unknown => {
      const data = { ...board, orders: [card("W1", { lanes: [{ ...lane("T1", "idle"), statusReason }] })] };
      const interval = layer.queryClient.getQueryDefaults(["call", "orders_board", {}]).refetchInterval;
      return typeof interval === "function" ? interval({ state: { data } } as never) : interval;
    };
    expect(every("waiting on wait_ci for https://github.com/o/r/pull/7 (until it merges), https://github.com/o/r/pull/8 (3 of 9 checks done)")).toBe(60_000);
    expect(every("waiting on wait_ci for https://github.com/o/r/pull/8")).toBe(60_000);
    expect(every("waiting on wait_ci for https://github.com/o/r/pull/7 (until it merges)")).toBe(false);
    expect(every("waiting on its lead's answer")).toBe(false);
  });

  it("reads the agents list again each minute too while one of its agents waits on checks: the card's rows a trimmed board leaves off", () => {
    const layer = createDataLayer(fakeHub().hub);
    const every = (statusReason: string): unknown => {
      const data = { agents: [{ ...lane("T1", "idle"), statusReason, projectRef: { machineId: "m", projectId: "p" }, projectTitle: "" }], at: "" };
      const interval = layer.queryClient.getQueryDefaults(["call", "agents_list", {}]).refetchInterval;
      return typeof interval === "function" ? interval({ state: { data } } as never) : interval;
    };
    expect(every("waiting on wait_ci for https://github.com/o/r/pull/42 (1 of 5 checks done)")).toBe(60_000);
    expect(every("waiting on wait_ci for 4 waits (3 merges, 1 on checks)")).toBe(60_000);
    expect(every("waiting on wait_ci for https://github.com/o/r/pull/7 (until it merges)")).toBe(false);
  });
});
