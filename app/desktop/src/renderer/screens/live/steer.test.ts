import { QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Steer } from "../../../shared/contracts";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { card, event, live, snapshot } from "../../src/data/fixtures.test-util";
import type { HubFrame } from "../../../shared/hub";
import { steerModeOn, steersFor, steerTooLong } from "./steerModel";

const key = (k: Partial<Parameters<typeof steerModeOn>[0]> = {}) => ({ key: "Enter", shiftKey: false, altKey: false, metaKey: false, ctrlKey: false, isComposing: false, ...k });

const steer = (n: number, stage: Steer["stage"], more: Partial<Steer> = {}): Steer => ({
  id: `S${String(n)}`,
  target: { taskId: "T1" },
  workstreamId: "W1",
  thread: { machineId: "devbox", threadId: "t1" },
  runId: `r${String(n)}`,
  by: { kind: "human", keyName: "laptop" },
  mode: "queue",
  text: "use the store's zone",
  stage,
  queuedAt: "2026-10-19T10:00:00.000Z",
  ...more,
});

afterEach(() => vi.useRealTimers());

describe("steering keys", () => {
  it("sends ⌘Enter (Ctrl+Enter) now and Enter at the next step; Shift+Enter and an IME's Enter never send", () => {
    expect(steerModeOn(key({ metaKey: true }))).toBe("now");
    expect(steerModeOn(key({ ctrlKey: true }))).toBe("now");
    expect(steerModeOn(key())).toBe("queue");
    expect(steerModeOn(key({ shiftKey: true }))).toBeUndefined();
    expect(steerModeOn(key({ metaKey: true, isComposing: true }))).toBeUndefined();
    expect(steerModeOn(key({ key: "a", metaKey: true }))).toBeUndefined();
  });

  it("refuses a steer over steer_send's limit before it goes", () => {
    expect(steerTooLong("x".repeat(20_000))).toBeUndefined();
    expect(steerTooLong("x".repeat(20_001))).toMatch(/at most 20,000 characters; this is 20,001/);
  });
});

describe("steer receipts", () => {
  it("shows an agent only its own steers from its order's", () => {
    const order = [steer(3, "queued", { target: { workstreamId: "W1" } }), steer(2, "queued", { target: { taskId: "T2" } }), steer(1, "queued")];
    expect(steersFor(order, "T1")?.map((x) => x.id)).toEqual(["S1"]);
  });
});

describe("the steer calls", () => {
  const fakeHub = () => {
    let listener: (frame: HubFrame) => void = () => undefined;
    const calls: { tool: string; input: unknown }[] = [];
    const answers: ((output: unknown) => void)[] = [];
    const hub: HubApi = {
      call: (tool, input) => {
        calls.push({ tool, input });
        return new Promise((resolve) => answers.push((output) => resolve({ ok: true, output })));
      },
      subscribe: (l) => ((listener = l), () => undefined),
      resync: () => Promise.resolve(),
      chat: () => Promise.resolve(),
      focus: () => Promise.resolve(),
    };
    return { hub, send: (f: HubFrame) => listener(f), calls, answers };
  };

  it("sends an agent's steer to that task, and reads its receipt again on each of its steer events", async () => {
    vi.useFakeTimers();
    const fake = fakeHub();
    const layer = createDataLayer(fake.hub);
    layer.start();
    fake.send(live());
    fake.send(snapshot(1));
    const target = { taskId: "T1" };
    const read = { workstreamId: "W1" };
    const answer = (stage: Steer["stage"]) => ({ order: card("W1"), doneLanes: [], requests: [], steers: [steer(7, stage)] });
    const stop = new QueryObserver(layer.queryClient, layer.toolQuery("order_get", read)).subscribe(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    fake.answers.shift()?.({ order: card("W1"), doneLanes: [], requests: [], steers: [] });

    const sending = layer.call("steer_send", { target, text: "use the store's zone", mode: "now", clientRequestId: "c1" });
    expect(fake.calls.at(-1)).toEqual({ tool: "steer_send", input: { target: { taskId: "T1" }, text: "use the store's zone", mode: "now", clientRequestId: "c1" } });
    fake.answers.shift()?.(steer(7, "queued", { mode: "now" }));
    await sending;

    for (const [seq, type] of [
      [2, "steer.delivered"],
      [3, "steer.acknowledged"],
    ] as const) {
      const before = fake.calls.length;
      fake.send(event(seq, type, { steerId: "S7", workstreamId: "W1", taskId: "T1", stage: type.slice(6) }));
      await vi.advanceTimersByTimeAsync(150);
      expect(fake.calls.slice(before).filter((c) => c.tool === "order_get")).toEqual([{ tool: "order_get", input: read }]);
      const stage = type === "steer.delivered" ? "delivered" : "acknowledged";
      fake.answers.splice(0).forEach((reply, i) => reply(fake.calls[before + i]?.tool === "order_get" ? answer(stage) : {}));
      await vi.advanceTimersByTimeAsync(0);
      expect(steersFor(layer.queryClient.getQueryData<{ steers: Steer[] }>(["call", "order_get", read])?.steers, "T1")?.[0]?.stage).toBe(stage);
    }
    stop();
  });
});
