import { afterEach, describe, expect, it, vi } from "vitest";
import { type HubError, type HubFrame } from "../../../shared/hub";
import { decodeCache, restoreCache, toCache, type HubCache } from "./cache";
import { UPLOAD_CUT, type ChatSend } from "./chat";
import type { ChatMessage } from "./chat-contract";
import { AT, snapshot } from "./fixtures.test-util";
import { createDataLayer, type HubApi } from "./queries";
import { selectChat, selectShownProjects } from "./selectors";
import { initialState, type DataState } from "./store";

const HUB = "devbox:4710";
const KEY = "devbox/storefront";
const ref = { machineId: "devbox", projectId: "storefront" };
const msg = (seq: number, patch: Partial<ChatMessage> = {}): ChatMessage => ({
  messageId: `m${seq}`,
  projectRef: ref,
  seq,
  author: "lead",
  state: "final",
  text: `message ${seq}`,
  createdAt: AT,
  ...patch,
});
const send = (id: string, state: ChatSend["state"]): ChatSend => ({ clientRequestId: id, text: `words ${id}`, attachments: [], at: AT, state });
const project = (projectId: string) => ({
  machineId: "devbox",
  projectId,
  title: projectId,
  workspaceRoot: `/srv/${projectId}`,
  lastActivityAt: AT,
  threads: { running: 0, waiting: 0, idle: 0, failed: 0 },
});
const AS_OF = "2026-10-19T09:02:00.000Z";
const cache = (patch: Partial<HubCache> = {}): HubCache => ({
  version: 1,
  hub: HUB,
  asOf: AS_OF,
  projects: [project("storefront")],
  chatStates: [{ projectRef: ref, lastSeq: 2, leadWorking: true, needsYou: true }],
  chats: [{ key: KEY, messages: [msg(1), msg(2)], hasOlder: true }],
  sends: { [KEY]: [send("c1", { t: "reconnecting" }), send("c2", { t: "failed", error: { code: "invalid", message: "x" } })] },
  ...patch,
});

describe("the disk cache", () => {

  it("writes a queue it read back as it was, to the byte: that its messages go as sent again is known in memory alone", () => {
    const sends = { [KEY]: [send("c1", { t: "queued" }), send("c2", { t: "failed", error: { code: "invalid", message: "x" } }), { ...send("c3", { t: "queued" }), reached: true }].map((r) => ({ ...r, by: "sam" })) };
    const s = restoreCache(initialState(), cache({ sends }));
    expect(s.chatSends[KEY]?.map((r) => r.restored)).toEqual([true, undefined, true]);
    expect(JSON.stringify(toCache(s, HUB, 0, null)?.sends)).toBe(JSON.stringify(sends));
  });

  it("keeps a message still waiting on its files as not sent, its words and the files up: the uploads end with the app", () => {
    const s: DataState = {
      ...initialState(),
      projects: { "devbox/p0": project("p0") },
      chatSends: { "devbox/p0": [send("c1", { t: "sending" }), { ...send("c2", { t: "sending" }), uploading: true }], "devbox/p1": [{ ...send("c3", { t: "sending" }), uploading: true }] },
    };
    const cut = { t: "failed", error: { code: UPLOAD_CUT, message: expect.stringMatching(/^the app closed before its files finished uploading/) as unknown as string } } as const;
    expect(toCache(s, HUB, 0, null)?.sends).toEqual({ "devbox/p0": [send("c1", { t: "queued" }), send("c2", cut)], "devbox/p1": [send("c3", cut)] });
  });
});

type Answer = { ok: true; output: unknown } | { ok: false; error: HubError };

describe("the layer and the cache", () => {
  afterEach(() => vi.useRealTimers());

  it("a launch with no hub shows the cache; the first connection sends the queued message and writes the cache back", async () => {
    vi.useFakeTimers();
    let listener: (frame: HubFrame) => void = () => undefined;
    const calls: { tool: string; input: Record<string, unknown>; answer: (a: Answer) => void }[] = [];
    const written: string[] = [];
    const hub: HubApi = {
      call: (tool, input) => new Promise((resolve) => calls.push({ tool, input: input as Record<string, unknown>, answer: resolve })),
      subscribe: (l) => ((listener = l), () => undefined),
      resync: () => Promise.resolve(),
      focus: () => Promise.resolve(),
      chat: () => Promise.resolve(),
      cache: {
        read: () => Promise.resolve(JSON.stringify(cache({ sends: { [KEY]: [{ ...send("c1", { t: "queued" }), unnamed: "k1" }] } }))),
        write: (text) => {
          written.push(text);
          return Promise.resolve();
        },
      },
    };
    const layer = createDataLayer(hub, () => Date.parse(AT));
    layer.start();
    listener({ t: "state", state: { phase: "retrying", hub: HUB, reason: "closed", retryAt: 1, key: "k1" } });
    await vi.waitFor(() => expect(selectChat(KEY)(layer.store.getState())?.held).toBe(true));
    expect(calls).toHaveLength(0);
    listener({ t: "state", state: { phase: "live", hub: HUB, protocol: 1, key: "k1" } });
    listener(snapshot(1));
    await vi.waitFor(() => expect(calls.filter((c) => c.tool === "chat_send")).toHaveLength(1));
    expect(calls.find((c) => c.tool === "chat_send")?.input).toMatchObject({ clientRequestId: "c1", text: "words c1", again: true });
    vi.advanceTimersByTime(3_000);
    const last = decodeCache(written.at(-1) ?? "");
    expect(last?.hub).toBe(HUB);
    expect(last?.asOf).toBe(AT);
  });

  it("read back, a message acts as any other: refused, its Resend before the first connection goes with it; one behind a cut-off one is queued", async () => {
    let listener: (frame: HubFrame) => void = () => undefined;
    const calls: { input: Record<string, unknown>; answer: (a: Answer) => void }[] = [];
    const refused = { ...send("c1", { t: "failed", error: { code: "invalid", message: "Message refused" } }), unnamed: "k1" };
    const hub: HubApi = {
      call: (tool, input) => new Promise((resolve) => tool === "chat_send" && calls.push({ input: input as Record<string, unknown>, answer: resolve })),
      subscribe: (l) => ((listener = l), () => undefined),
      resync: () => Promise.resolve(),
      focus: () => Promise.resolve(),
      chat: () => Promise.resolve(),
      cache: { read: () => Promise.resolve(JSON.stringify(cache({ sends: { [KEY]: [refused, { ...send("c2", { t: "queued" }), unnamed: "k1" }] } }))), write: () => Promise.resolve() },
    };
    const layer = createDataLayer(hub, () => Date.parse(AT));
    const states = () => layer.store.getState().chatSends[KEY]?.map((r) => r.state.t);
    layer.start();
    listener({ t: "state", state: { phase: "connecting", hub: HUB, attempt: 0, key: "k1" } });
    await vi.waitFor(() => expect(states()).toEqual(["failed", "queued"]));
    await layer.chat.retry(KEY, "c1");
    expect(states()).toEqual(["queued", "queued"]);
    listener({ t: "state", state: { phase: "live", hub: HUB, protocol: 1, key: "k1" } });
    listener(snapshot(1));
    await vi.waitFor(() => expect(calls.map((c) => c.input["clientRequestId"])).toEqual(["c1"]));
    calls[0]?.answer({ ok: false, error: { code: "disconnected", message: "x" } });
    await vi.waitFor(() => expect(states()).toEqual(["reconnecting", "queued"]));
  });

  it("Forget drops what the window holds, queued messages included: none shows, goes or is written for the next hub", async () => {
    vi.useFakeTimers();
    let listener: (frame: HubFrame) => void = () => undefined;
    const calls: { tool: string; input: Record<string, unknown>; answer: (a: Answer) => void }[] = [];
    const written: string[] = [];
    const hub: HubApi = {
      call: (tool, input) => new Promise((resolve) => calls.push({ tool, input: input as Record<string, unknown>, answer: resolve })),
      subscribe: (l) => ((listener = l), () => undefined),
      resync: () => Promise.resolve(),
      focus: () => Promise.resolve(),
      chat: () => Promise.resolve(),
      cache: {
        read: () => Promise.resolve(JSON.stringify(cache({ sends: { [KEY]: [send("c1", { t: "queued" })] }, openRequests: [{ projectRef: ref, kind: "approval", state: "open" }] }))),
        write: (text) => {
          written.push(text);
          return Promise.resolve();
        },
      },
    };
    const layer = createDataLayer(hub, () => Date.parse(AT));
    layer.start();
    listener({ t: "state", state: { phase: "retrying", hub: HUB, reason: "closed", retryAt: 1 } });
    await vi.waitFor(() => expect(selectShownProjects(layer.store.getState())).toHaveLength(1));
    expect(layer.store.getState().openRequests).toHaveLength(1);
    layer.chat.open(KEY);
    void layer.chat.send(KEY, { text: "typed offline" }, "c2");
    expect(layer.store.getState().chatSends[KEY]).toHaveLength(2);

    listener({ t: "state", state: { phase: "unpaired" } });
    const forgot = layer.store.getState();
    expect(selectShownProjects(forgot)).toBeUndefined();
    expect(selectChat(KEY)(forgot)).toBeUndefined();
    expect(forgot).toMatchObject({ projects: {}, chats: {}, chatStates: {}, chatSends: {} });
    expect(forgot.asOf).toBeUndefined();
    expect(forgot.openRequests).toBeUndefined();

    // Another hub paired: its first snapshot sends nothing of the old hub's, and its cache holds none of it.
    const other = "other:4790";
    listener({ t: "state", state: { phase: "connecting", hub: other, attempt: 0 } });
    listener({ t: "state", state: { phase: "live", hub: other, protocol: 1 } });
    listener(snapshot(1));
    await Promise.resolve();
    expect(calls.filter((c) => c.tool === "chat_send")).toHaveLength(0);
    vi.advanceTimersByTime(3_000);
    const last = decodeCache(written.at(-1) ?? "");
    expect(last?.hub).toBe(other);
    expect(last?.sends).toEqual({});
    expect(written.every((t) => decodeCache(t)?.hub !== other || Object.keys(decodeCache(t)?.sends ?? {}).length === 0)).toBe(true);
  });

  it("pairing another hub without Forget drops the old hub's held data too", () => {
    let listener: (frame: HubFrame) => void = () => undefined;
    const fake: HubApi = { call: () => new Promise(() => undefined), subscribe: (l) => ((listener = l), () => undefined), resync: () => Promise.resolve(), focus: () => Promise.resolve(), chat: () => Promise.resolve() };
    const second = createDataLayer(fake);
    second.start();
    listener({ t: "state", state: { phase: "retrying", hub: HUB, reason: "closed", retryAt: 1 } });
    second.store.setState((s) => restoreCache(s, cache()), true);
    expect(selectShownProjects(second.store.getState())).toHaveLength(1);
    listener({ t: "state", state: { phase: "connecting", hub: "other:4790", attempt: 0 } });
    expect(second.store.getState()).toMatchObject({ projects: {}, chats: {}, chatSends: {} });
    // The same hub retrying keeps it.
    listener({ t: "state", state: { phase: "retrying", hub: "other:4790", reason: "closed", retryAt: 2 } });
    second.store.setState((s) => restoreCache(s, cache()), true);
    listener({ t: "state", state: { phase: "connecting", hub: "other:4790", attempt: 1 } });
    expect(selectShownProjects(second.store.getState())).toHaveLength(1);
  });
});
