import { QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { effectsOf, matches } from "./effects";
import { createDataLayer, type HubApi } from "./queries";
import { AT, card, event, live, project, snapshot } from "./fixtures.test-util";
import type { HubEvent } from "../../../shared/contracts";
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

  it("scopes bot-level invalidations by projectRef and skips artifacts_list on text-only chat messages", () => {
    const bot0 = { machineId: "devbox", projectId: "bot-00" };
    const bot1 = { machineId: "devbox", projectId: "bot-01" };
    const ev = (seq: number, type: string, data: Record<string, unknown>, p = bot1): HubEvent => ({
      seq,
      at: AT,
      type,
      summary: type,
      ...p,
      data,
    });

    const prEffects = effectsOf(ev(10, "change.state", { changeId: "C1" })).invalidate;
    const prListEffect = prEffects.find((e) => e.tool === "pr_list");
    expect(prListEffect).toBeDefined();
    if (prListEffect !== undefined) {
      expect(matches({ projectRef: bot1 }, prListEffect.where)).toBe(true);
      expect(matches({ projectRef: bot0 }, prListEffect.where)).toBe(false);
    }

    const textMsg = effectsOf(ev(11, "chat.message", { message: { messageId: "m1", text: "hello" } })).invalidate;
    expect(textMsg.some((e) => e.tool === "artifacts_list")).toBe(false);

    const fileMsg = effectsOf(
      ev(12, "chat.message", { message: { messageId: "m2", text: "see file", attachments: [{ attachmentId: "F1" }] } }),
    ).invalidate;
    const artEffect = fileMsg.find((e) => e.tool === "artifacts_list");
    expect(artEffect).toBeDefined();
    if (artEffect !== undefined) {
      expect(matches({ projectRef: bot1 }, artEffect.where)).toBe(true);
      expect(matches({ projectRef: bot0 }, artEffect.where)).toBe(false);
    }
  });

  it("reads a bot's AI picks again when its lead fails or answers after it started, that bot's only", () => {
    const bot0 = { machineId: "devbox", projectId: "bot-00" };
    const bot1 = { machineId: "devbox", projectId: "bot-01" };
    for (const type of ["thread.failed", "thread.completed"]) {
      const picks = effectsOf({ seq: 1, at: AT, type, summary: type, ...bot1, threadId: "t1", data: { status: "failed" } }).invalidate.find((e) => e.tool === "ai_picks_get");
      expect(picks).toBeDefined();
      expect(matches(bot1, picks?.where)).toBe(true);
      expect(matches(bot0, picks?.where)).toBe(false);
      // The workspace's picks (no bot) aren't read again for a bot's thread.
      expect(matches({}, picks?.where)).toBe(false);
    }
    expect(effectsOf({ seq: 2, at: AT, type: "thread.started", summary: "", ...bot1, threadId: "t1" }).invalidate.some((e) => e.tool === "ai_picks_get")).toBe(false);
  });

  it("reopening a moved bot's picker after a successful reply clears the cached failure", async () => {
    vi.useFakeTimers();
    const fake = fakeHub();
    const layer = createDataLayer(fake.hub);
    layer.start();
    fake.send(live());
    fake.send(snapshot(1));
    const picks = layer.toolQuery("ai_picks_get", project);
    const initial = layer.queryClient.query(picks);
    fake.answers[0]?.({ leadSwitchError: "temporary failure" });
    await initial;
    // The thread belongs to the new computer, the chat and the settings query to the original bot.
    fake.send({ t: "event", event: { type: "thread.completed", seq: 2, at: AT, machineId: "devbox-2", projectId: "checkout", threadId: "moved", summary: "" } });
    fake.send(event(3, "chat.message", { author: "lead", state: "final", messageId: "m3", projectRef: project }));
    await vi.advanceTimersByTimeAsync(150);
    const observer = new QueryObserver(layer.queryClient, picks);
    const off = observer.subscribe(() => undefined);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(fake.inputs).toEqual([project, project]);
      const running = { leadRunning: { model: "claude-sonnet-5-5" } };
      fake.answers[1]?.(running);
      await vi.advanceTimersByTimeAsync(0);
      expect(observer.getCurrentResult().data).toEqual(running);
    } finally {
      off();
      layer.queryClient.clear();
    }
  });

  it("fires the first live board refetch promptly and coalesces bursts under 30+ running agents", async () => {
    vi.useFakeTimers();
    const fake = fakeHub();
    const layer = createDataLayer(fake.hub);
    layer.start();
    fake.send(live());
    fake.send(snapshot(1));
    const stop = new QueryObserver(layer.queryClient, layer.toolQuery("orders_board", {})).subscribe(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    fake.answers[0]?.(board);
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.calls).toEqual(["orders_board"]);

    // First event after idle still flushes after the 100 ms debounce.
    fake.send(event(2, "task.started", { taskId: "T1" }));
    await vi.advanceTimersByTimeAsync(110);
    expect(fake.calls).toHaveLength(2);
    fake.answers[1]?.(board);
    await vi.advanceTimersByTimeAsync(0);

    // Burst of 10 events over 600 ms coalesces into one trailing refetch at the burst boundary.
    for (let i = 0; i < 10; i++) {
      fake.send(event(3 + i, "task.started", { taskId: `T${i + 2}` }));
      await vi.advanceTimersByTimeAsync(60);
    }
    expect(fake.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(500);
    expect(fake.calls).toHaveLength(3);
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
