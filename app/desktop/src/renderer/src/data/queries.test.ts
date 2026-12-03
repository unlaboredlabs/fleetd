import { QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { atOnce, ATTACHMENT_GC_MS, createDataLayer, PREVIEW_GC_MS, SCREEN_GC_MS, type HubApi } from "./queries";
import { createPreviews } from "./previews";
import { mapDisk } from "./previews.test-util";
import { card, event, live, project, snapshot } from "./fixtures.test-util";
import { FIRST_HUB } from "../../../shared/hubs";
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

  it("keeps every cached answer through a resync on a link that stayed up, and reads each again", async () => {
    const fake = fakeHub();
    const layer = createDataLayer(fake.hub);
    layer.start();
    fake.send(live());
    fake.send(snapshot(1));
    const key = ["call", "status_get", { projectRef: { machineId: "devbox", projectId: "p1" } }];
    const stop = new QueryObserver(layer.queryClient, layer.toolQuery("status_get", { projectRef: { machineId: "devbox", projectId: "p1" } })).subscribe(() => undefined);
    await vi.waitFor(() => expect(fake.answers).toHaveLength(1));
    fake.answers[0]?.({ doc: { v: 1 } });
    await vi.waitFor(() => expect(layer.queryClient.getQueryData(key)).toEqual({ doc: { v: 1 } }));
    // A saved setting's project.settings event: the app asks for a snapshot, which comes on the same link.
    fake.send(event(2, "project.settings"));
    expect(fake.resyncs).toHaveBeenCalledTimes(1);
    fake.send(snapshot(2));
    await vi.waitFor(() => expect(fake.calls).toEqual(["status_get", "status_get"]));
    expect(layer.queryClient.getQueryData(key)).toEqual({ doc: { v: 1 } });
    fake.answers[1]?.({ doc: { v: 2 } });
    await vi.waitFor(() => expect(layer.queryClient.getQueryData(key)).toEqual({ doc: { v: 2 } }));
    stop();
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

  it("keeps every cached answer through a drop, and drops them at a reconnect that couldn't resume", async () => {
    const fake = fakeHub();
    const layer = createDataLayer(fake.hub);
    layer.start();
    fake.send(live());
    fake.send(snapshot(1));
    const key = ["call", "status_get", { projectRef: { machineId: "devbox", projectId: "p1" } }];
    const query = layer.queryClient.query(layer.toolQuery("status_get", { projectRef: { machineId: "devbox", projectId: "p1" } }));
    fake.answers[0]?.({ doc: {} });
    await query;
    fake.send({ t: "state", state: { phase: "retrying", hub: "devbox:4710", reason: "closed", retryAt: 1 } });
    // Shown under the offline banner meanwhile, for a resumed reconnect to keep.
    expect(layer.queryClient.getQueryData(key)).toEqual({ doc: {} });
    fake.send(live());
    fake.send(snapshot(500));
    expect(layer.queryClient.getQueryData(key)).toBeUndefined();
  });

  it("keeps a file's bytes through a reconnect that couldn't resume: a picture in the chat doesn't go back to its chip", async () => {
    const fake = fakeHub();
    const layer = createDataLayer(fake.hub);
    layer.start();
    fake.send(live());
    fake.send(snapshot(1));
    const input = { projectRef: { machineId: "devbox", projectId: "p1" }, attachmentId: "F1" };
    const query = layer.queryClient.query(layer.toolQuery("attachment_get", input));
    fake.answers[0]?.({ attachmentId: "F1", dataB64: "AAAA" });
    await query;
    fake.send({ t: "state", state: { phase: "retrying", hub: "devbox:4710", reason: "closed", retryAt: 1 } });
    fake.send(live());
    fake.send(snapshot(500));
    expect(layer.queryClient.getQueryData(["call", "attachment_get", input])).toEqual({ attachmentId: "F1", dataB64: "AAAA" });
  });

  it("keeps what it read through a resumed reconnect: the missed events refetch what they touch, and failed reads go again", async () => {
    vi.useFakeTimers();
    const fake = fakeHub();
    const layer = createDataLayer(fake.hub);
    layer.start();
    fake.send(live());
    fake.send(snapshot(1));
    const boardStop = new QueryObserver(layer.queryClient, layer.toolQuery("orders_board", {})).subscribe(() => undefined);
    const statusInput = { projectRef: { machineId: "devbox", projectId: "p1" } };
    const statusStop = new QueryObserver(layer.queryClient, { ...layer.toolQuery("status_get", statusInput), retry: false }).subscribe(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.calls).toEqual(["orders_board", "status_get"]);
    fake.answers[0]?.(board);
    await vi.advanceTimersByTimeAsync(0);
    fake.send({ t: "state", state: { phase: "retrying", hub: "devbox:4710", reason: "closed", retryAt: 1 } });
    // The status read was cut off by the drop.
    fake.fails[1]?.("disconnected");
    await vi.advanceTimersByTimeAsync(0);
    fake.send(live());
    fake.send({ ...(snapshot(1) as Extract<HubFrame, { t: "snapshot" }>), resumed: true });
    await vi.advanceTimersByTimeAsync(0);
    // Nothing that landed goes out again: only the read that failed.
    expect(fake.calls).toEqual(["orders_board", "status_get", "status_get"]);
    expect(layer.store.getState().orders?.["W1"]).toBeDefined();
    expect(layer.store.getState().fresh).toBe(true);
    // An event the old link missed makes the board stale, as on a live link.
    fake.send(event(2, "task.completed", { workstreamId: "W1" }));
    await vi.advanceTimersByTimeAsync(150);
    expect(fake.calls).toEqual(["orders_board", "status_get", "status_get", "orders_board"]);
    boardStop();
    statusStop();
  });

  it("lets a file's bytes go soon after nothing shows them, while other answers stay", async () => {
    vi.useFakeTimers();
    const fake = fakeHub();
    const layer = createDataLayer(fake.hub);
    layer.start();
    fake.send(live());
    fake.send(snapshot(1));
    const file = ["call", "attachment_get", { projectRef: { machineId: "devbox", projectId: "p1" }, attachmentId: "F1" }];
    const status = ["call", "status_get", { projectRef: { machineId: "devbox", projectId: "p1" } }];
    const shown = [new QueryObserver(layer.queryClient, { queryKey: file, queryFn: () => ({ dataB64: "AAAA" }) }), new QueryObserver(layer.queryClient, { queryKey: status, queryFn: () => ({ doc: {} }) })];
    const stop = shown.map((o) => o.subscribe(() => undefined));
    await vi.advanceTimersByTimeAsync(0);
    for (const s of stop) s();
    await vi.advanceTimersByTimeAsync(ATTACHMENT_GC_MS + 1);
    expect(layer.queryClient.getQueryData(file)).toBeUndefined();
    expect(layer.queryClient.getQueryData(status)).toBeDefined();
  });

  it("shows a picture's preview kept on disk without asking the hub, keeps a new one, and never a file itself", async () => {
    const fake = fakeHub();
    const { disk, rows } = mapDisk();
    const layer = createDataLayer({ ...fake.hub, previews: createPreviews(disk) });
    layer.start();
    fake.send(live());
    fake.send(snapshot(1));
    layer.store.setState({ me: "p1" });
    const projectRef = { machineId: "devbox", projectId: "p1" };
    const preview = { attachmentId: "F1", name: "shot.png", mime: "image/jpeg", bytes: 900_000, dataB64: "AAAA", preview: true };
    const first = layer.queryClient.query(layer.toolQuery("attachment_get", { projectRef, attachmentId: "F1", maxSide: 720 }));
    await vi.waitFor(() => expect(fake.answers).toHaveLength(1));
    fake.answers[0]?.(preview);
    await first;
    await vi.waitFor(() => expect(rows.size).toBe(1));
    // The file itself, whole or in pieces, stays off the disk.
    const whole = layer.queryClient.query(layer.toolQuery("attachment_get", { projectRef, attachmentId: "F1" }));
    await vi.waitFor(() => expect(fake.answers).toHaveLength(2));
    fake.answers[1]?.({ attachmentId: "F1", name: "shot.png", mime: "image/png", bytes: 3, dataB64: "AAAA" });
    await whole;
    expect(rows.size).toBe(1);
    // The app opened again: the same preview comes from the disk, with no call.
    const next = fakeHub();
    const reopened = createDataLayer({ ...next.hub, previews: createPreviews(disk) });
    reopened.start();
    next.send(live());
    next.send(snapshot(1));
    reopened.store.setState({ me: "p1" });
    expect(await reopened.queryClient.query(reopened.toolQuery("attachment_get", { projectRef, attachmentId: "F1", maxSide: 720 }))).toEqual(preview);
    expect(next.calls).toEqual([]);
    // Another person on the same hub reads their own.
    reopened.store.setState({ me: "p2" });
    void reopened.queryClient.query(reopened.toolQuery("attachment_get", { projectRef, attachmentId: "F1", maxSide: 1024 }));
    await vi.waitFor(() => expect(next.calls).toEqual(["attachment_get"]));
    // Forget: every kept preview goes.
    next.send({ t: "state", state: { phase: "unpaired" } });
    await vi.waitFor(() => expect(rows.size).toBe(0));
  });

  it("keeps a preview in memory long after it leaves the screen, while the file itself goes soon", async () => {
    vi.useFakeTimers();
    const fake = fakeHub();
    const layer = createDataLayer(fake.hub);
    layer.start();
    fake.send(live());
    fake.send(snapshot(1));
    const projectRef = { machineId: "devbox", projectId: "p1" };
    const shown = [
      new QueryObserver(layer.queryClient, layer.toolQuery("attachment_get", { projectRef, attachmentId: "F1", maxSide: 720 })),
      new QueryObserver(layer.queryClient, layer.toolQuery("attachment_get", { projectRef, attachmentId: "F1" })),
    ];
    const stop = shown.map((o) => o.subscribe(() => undefined));
    await vi.advanceTimersByTimeAsync(0);
    fake.answers[0]?.({ dataB64: "AAAA", preview: true });
    fake.answers[1]?.({ dataB64: "AAAAAAAA" });
    await vi.advanceTimersByTimeAsync(0);
    for (const s of stop) s();
    await vi.advanceTimersByTimeAsync(ATTACHMENT_GC_MS + 1);
    expect(layer.queryClient.getQueryData(["call", "attachment_get", { projectRef, attachmentId: "F1", maxSide: 720 }])).toBeDefined();
    expect(layer.queryClient.getQueryData(["call", "attachment_get", { projectRef, attachmentId: "F1" }])).toBeUndefined();
    await vi.advanceTimersByTimeAsync(PREVIEW_GC_MS);
    expect(layer.queryClient.getQueryData(["call", "attachment_get", { projectRef, attachmentId: "F1", maxSide: 720 }])).toBeUndefined();
  });

  it("shows Usage's and the Factory's last answer when their screen opens again, Usage read again behind it", async () => {
    vi.useFakeTimers();
    const fake = fakeHub();
    const layer = createDataLayer(fake.hub);
    layer.start();
    fake.send(live());
    fake.send(snapshot(1));
    const usage = { days: 30, tz: "UTC" } as const;
    const factory = { since: "2026-11-04T00:00:00.000Z", tz: "UTC" };
    const open = () => [
      new QueryObserver(layer.queryClient, layer.toolQuery("workspace_usage", usage)),
      new QueryObserver(layer.queryClient, layer.toolQuery("metrics_get", factory)),
    ];
    const first = open();
    const stop = first.map((o) => o.subscribe(() => undefined));
    await vi.advanceTimersByTimeAsync(0);
    fake.answers[0]?.({ total: 1 });
    fake.answers[1]?.({ tiles: 1 });
    await vi.advanceTimersByTimeAsync(0);
    for (const s of stop) s();
    // Past the browser's default five minutes, which sent a screen's answer back to the hub; within SCREEN_GC_MS.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const again = open();
    expect(again.map((o) => o.getCurrentResult().data)).toEqual([{ total: 1 }, { tiles: 1 }]);
    const stopAgain = again.map((o) => o.subscribe(() => undefined));
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.calls).toEqual(["workspace_usage", "metrics_get", "workspace_usage"]);
    fake.answers[2]?.({ total: 2 });
    await vi.advanceTimersByTimeAsync(0);
    expect(again[0]?.getCurrentResult().data).toEqual({ total: 2 });
    for (const s of stopAgain) s();
    // Not kept for ever either (Node's default, as tests run): gone SCREEN_GC_MS after the screen closed.
    await vi.advanceTimersByTimeAsync(SCREEN_GC_MS + 1);
    expect(layer.queryClient.getQueryData(["call", "workspace_usage", usage])).toBeUndefined();
    expect(layer.queryClient.getQueryData(["call", "metrics_get", factory])).toBeUndefined();
  });

  it("coalesces a burst of events into one refetch, and refetches nothing for a repeat", async () => {
    vi.useFakeTimers();
    const fake = fakeHub();
    const layer = createDataLayer(fake.hub);
    layer.start();
    fake.send(live());
    fake.send(snapshot(1));
    // A mounted screen's query.
    const stop = new QueryObserver(layer.queryClient, layer.toolQuery("orders_board", {})).subscribe(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    fake.answers[0]?.(board);
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.calls).toEqual(["orders_board"]);

    fake.send(event(2, "task.started", { workstreamId: "W1" }));
    fake.send(event(3, "task.completed", { workstreamId: "W1" }));
    await vi.advanceTimersByTimeAsync(150);
    expect(fake.calls).toEqual(["orders_board", "orders_board"]);
    fake.answers[1]?.(board);
    fake.send(event(3, "task.completed", { workstreamId: "W1" }));
    await vi.advanceTimersByTimeAsync(150);
    expect(fake.calls).toHaveLength(2);

    fake.send(event(4, "project.added"));
    expect(fake.resyncs).toHaveBeenCalledTimes(1);
    stop();
  });

  it("reads the work elsewhere once for a run of task and change events, two seconds after the first", async () => {
    vi.useFakeTimers();
    const fake = fakeHub();
    const layer = createDataLayer(fake.hub);
    layer.start();
    fake.send(live());
    fake.send(snapshot(1));
    const input = { projectRef: { machineId: "devbox", projectId: "storefront" }, paths: false };
    const stop = new QueryObserver(layer.queryClient, layer.toolQuery("work_list", input)).subscribe(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    fake.answers[0]?.({ scope: { repoKey: "github.com/acme/storefront", base: "main" }, items: [], recentLandings: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.calls).toEqual(["work_list"]);

    for (let n = 2; n < 12; n++) {
      fake.send(event(n, n % 2 === 0 ? "task.started" : "change.state", { workstreamId: "W1" }));
      await vi.advanceTimersByTimeAsync(150);
    }
    expect(fake.calls.filter((t) => t === "work_list")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(600);
    expect(fake.calls.filter((t) => t === "work_list")).toHaveLength(2);
    expect(fake.inputs.at(-1)).toEqual(input);
    stop();
  });
});

// The open chat's first page ahead of every other read of a cold start: fleetd cloud answers a person's calls first
// come first served on a few connections, so a chat read asked a frame after the screens' reads waited for them all
// (190 ms of a cold start on app.fleetd.dev, perf/cloud-start.ts).
describe("the first connect's reads", () => {
  const KEY = `${project.machineId}/${project.projectId}`;
  const cold = () => {
    const fake = fakeHub();
    const layer = createDataLayer(fake.hub, Date.now, FIRST_HUB, atOnce, true);
    layer.start();
    return { fake, layer };
  };

  it("go after the open chat's first page: asked at the snapshot, sent once the screen opens its chat, in order", async () => {
    const { fake, layer } = cold();
    fake.send(live());
    fake.send(snapshot(1));
    // What a cold start's screens ask the moment the snapshot lands, a frame before the chat opens.
    const read = layer.queryClient.query(layer.toolQuery("orders_board", {}));
    const people = layer.call("people_list", {});
    await Promise.resolve();
    expect(fake.calls).toEqual([]);
    layer.chat.open(KEY);
    expect(fake.calls).toEqual(["chat_history"]);
    await vi.waitFor(() => expect(fake.calls).toEqual(["chat_history", "orders_board", "people_list"]));
    fake.answers[1]?.(board);
    fake.answers[2]?.({ people: [] });
    await Promise.all([read, people]);
  });

  it("go at the next task on a screen with no chat: its render has committed by then without opening one", async () => {
    vi.useFakeTimers();
    const { fake, layer } = cold();
    fake.send(live());
    fake.send(snapshot(1));
    void layer.call("people_list", {});
    await Promise.resolve();
    expect(fake.calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.calls).toEqual(["people_list"]);
    // Only the first connect's: a later snapshot holds nothing.
    fake.send(snapshot(2));
    void layer.call("hub_info", {});
    await Promise.resolve();
    expect(fake.calls).toEqual(["people_list", "hub_info"]);
  });

  it("never wait with a chat already open at the snapshot (a start from the cache): its read goes first by itself", async () => {
    const { fake, layer } = cold();
    fake.send(live());
    layer.chat.open(KEY);
    fake.send(snapshot(1));
    expect(fake.calls).toEqual(["chat_history"]);
    void layer.call("people_list", {});
    await Promise.resolve();
    expect(fake.calls).toEqual(["chat_history", "people_list"]);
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

describe("writes", () => {
  const connected = () => {
    const fake = fakeHub();
    const layer = createDataLayer(fake.hub);
    layer.start();
    fake.send(live());
    fake.send(snapshot(1));
    return { fake, layer };
  };

  it("shows a saved max agents at once, over the last live frame's slots", async () => {
    const { fake, layer } = connected();
    const ref = { machineId: "devbox", projectId: "storefront" };
    const before = { cap: 16, used: 6, queued: 0, perProject: [{ projectRef: ref, maxAgents: 12, running: 6, queued: 0 }] };
    fake.send({ t: "live", frame: { at: "2026-10-19T10:00:00.000Z", full: true, lanes: [], slots: before } });
    const out = layer.call("cap_set", { project: { projectRef: ref, maxAgents: 4 } });
    const after = { ...before, perProject: [{ ...before.perProject[0], maxAgents: 4 }] };
    fake.answers.at(-1)?.({ slots: after });
    await out;
    expect(layer.store.getState().live.slots?.perProject[0]?.maxAgents).toBe(4);
    expect(layer.store.getState().slots?.perProject[0]?.maxAgents).toBe(4);
  });
});
