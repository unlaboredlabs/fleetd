// A message goes only as the member who wrote it: what waits in the app when someone else signs in, or the same member
// again with a new key, and what a copy brings back (chat.ts mineOf, underKey).
import { afterEach, describe, expect, it, vi } from "vitest";
import { HubClient } from "../../../main/hub/client";
import type { ChatMessage } from "../../../shared/contracts";
import type { HubError, HubFrame, HubState, PairedState } from "../../../shared/hub";
import { createDrafts, emptyDraft } from "../../screens/chat/drafts";
import { ASK_AGAIN_MS, emptyChat, settleSends, UNSURE, UPLOAD_CUT, type ChatSend } from "./chat";
import { decodeCache, restoreCache, type HubCache } from "./cache";
import { AT, snapshot } from "./fixtures.test-util";
import { createDataLayer } from "./queries";
import { selectChat } from "./selectors";
import { initialState } from "./store";

const HUB = "devbox:4710";
const KEY = "devbox/storefront";
type Answer = { ok: true; output: unknown } | { ok: false; error: HubError };
const no = (code: string, reason?: string): Answer => ({ ok: false, error: { code, message: "x", ...(reason === undefined ? {} : { reason }) } });
const row = (id: string, patch: Partial<ChatSend> = {}): ChatSend => ({ clientRequestId: id, text: `words ${id}`, attachments: [], at: AT, state: { t: "queued" }, ...patch });
const projects = (snapshot(1) as Extract<HubFrame, { t: "snapshot" }>).snapshot.projects;
const copy = (me: string | undefined, rows: readonly ChatSend[], chats: HubCache["chats"] = [], key?: string): string =>
  JSON.stringify({ version: 1, hub: HUB, asOf: AT, projects, chatStates: [], chats, sends: { [KEY]: rows }, ...(me === undefined ? {} : { me }), key } satisfies HubCache);
const settled = () => new Promise((r) => setTimeout(r, 5));

/** An app on `disk`; `late`: its copy is read only when `read` is called. */
const app = (disk: { text: string | null }, late = false) => {
  let listener: (frame: HubFrame) => void = () => undefined;
  let open: () => void = () => undefined;
  const opened = new Promise<void>((r) => (open = r));
  const sent: { input: Record<string, unknown>; answer: (a: Answer) => void }[] = [];
  const asked: ((a: Answer) => void)[] = [];
  const uploads: { input: Record<string, unknown>; answer: (a: Answer) => void }[] = [];
  const layer = createDataLayer(
    {
      call: (tool, input) =>
        new Promise((answer) => {
          if (tool === "chat_send") sent.push({ input: input as Record<string, unknown>, answer });
          if (tool === "hub_info") asked.push(answer);
          if (tool === "attachment_put") uploads.push({ input: input as Record<string, unknown>, answer });
        }),
      subscribe: (l) => ((listener = l), () => undefined),
      resync: () => Promise.resolve(),
      focus: () => Promise.resolve(),
      chat: () => Promise.resolve(),
      cache: { read: async () => (late && (await opened), disk.text), write: (text) => ((disk.text = text), Promise.resolve()) },
    },
    () => Date.parse(AT),
  );
  const stop = layer.start();
  let n = 0;
  let key = 1;
  const state = (s: PairedState) => listener({ t: "state", state: { ...s, key: `k${String(key)}` } });
  return {
    layer,
    sent,
    asked,
    uploads,
    stop,
    /** The link is up as `me` (null can't be: the workspace named them, or says nothing). */
    up: async (me?: string) => (state({ phase: "live", hub: HUB, protocol: 1, ...(me === undefined ? {} : { me }) }), listener(snapshot(++n)), settled()),
    away: (me?: string) => state({ phase: "retrying", hub: HUB, reason: "closed", retryAt: 1, ...(me === undefined ? {} : { me }) }),
    refused: (me: string) => state({ phase: "refused", hub: HUB, message: "x", me }),
    /** A new key given to the app: whose it is isn't known. */
    newKey: () => (key++, state({ phase: "connecting", hub: HUB, attempt: 0 })),
    read: async () => (open(), settled()),
    ids: () => sent.map((c) => c.input["clientRequestId"]),
    kept: () => decodeCache(disk.text ?? "")?.sends[KEY] ?? [],
    shown: () => (selectChat(KEY)({ ...layer.store.getState(), chats: { [KEY]: { ...emptyChat, cached: true } } })?.items ?? []).map((i) => [i.clientRequestId, i.state]),
  };
};
describe("a waiting message and who is signed in", () => {
  afterEach(() => void vi.useRealTimers());

  it("is neither shown nor sent as another member, and goes once its writer is back", async () => {
    const t = app({ text: null });
    await t.read();
    await t.up("sam");
    t.away("sam");
    void t.layer.chat.send(KEY, { text: "from sam" }, "c1");
    expect(t.shown()).toEqual([["c1", "queued"]]);
    t.refused("sam");
    t.newKey();
    expect(t.shown()).toEqual([]);
    await t.up("kim");
    expect(t.shown()).toEqual([]);
    void t.layer.chat.send(KEY, { text: "from kim" }, "c2");
    await settled();
    expect(t.sent.map((c) => c.input)).toEqual([expect.objectContaining({ clientRequestId: "c2", by: "kim" })]);
    expect(t.kept().map((r) => [r.clientRequestId, r.by])).toEqual([["c1", "sam"], ["c2", "kim"]]);
    // A change of key ends every call on its way.
    t.sent[0]?.answer(no("disconnected"));
    t.newKey();
    await t.up("sam");
    expect(t.sent.at(-1)?.input).toMatchObject({ clientRequestId: "c1", text: "from sam", by: "sam" });
    expect(t.sent).toHaveLength(2);
  });

  it("goes under its own id after the same member signs in again; one written before the new key is named is theirs too", async () => {
    const t = app({ text: null });
    await t.read();
    await t.up("sam");
    void t.layer.chat.send(KEY, { text: "answer lost" }, "c1");
    t.refused("sam");
    t.sent[0]?.answer(no("disconnected"));
    t.newKey();
    void t.layer.chat.send(KEY, { text: "written meanwhile" }, "c2");
    await settled();
    await t.up("sam");
    expect(t.sent.at(-1)?.input).toMatchObject({ clientRequestId: "c1", again: true, by: "sam" });
    t.sent.at(-1)?.answer(no("invalid"));
    await settled();
    expect(t.sent.at(-1)?.input).toMatchObject({ clientRequestId: "c2", by: "sam" });
  });

  it("cut off as someone else signs in, isn't tried again as them; and one the workspace refuses as another's waits", async () => {
    const t = app({ text: null });
    await t.read();
    await t.up("sam");
    void t.layer.chat.send(KEY, { text: "from sam" }, "c1");
    t.newKey();
    await t.up("kim");
    t.sent[0]?.answer(no("disconnected"));
    await settled();
    expect(t.ids()).toEqual(["c1"]);
    t.newKey();
    await t.up("sam");
    expect(t.ids()).toEqual(["c1", "c1"]);
    t.sent[1]?.answer(no("forbidden", "other_member"));
    await settled();
    expect(t.shown()).toEqual([["c1", "queued"]]);
  });

  it("on an older workspace, which names nobody on connecting: goes as before, and as another member once their own read says so", async () => {
    const t = app({ text: copy("sam", [], [], "k1") });
    await t.read();
    await t.up();
    void t.layer.chat.send(KEY, { text: "from sam" }, "c1");
    expect(t.ids()).toEqual(["c1"]);
    t.sent[0]?.answer(no("disconnected"));
    t.newKey();
    await t.up();
    await settled();
    expect(t.ids()).toEqual(["c1"]);
    const hubInfo = t.layer.queryClient.query(t.layer.toolQuery("hub_info", {}));
    await settled();
    t.asked.at(-1)?.({ ok: true, output: { me: { personId: "sam" } } });
    await hubInfo;
    await settled();
    expect(t.ids()).toEqual(["c1", "c1"]);
  });

  // Two wait, the first Sam's and the second written since on a new key, which an older workspace names only when asked.
  it.each<[string, Answer, string[]]>([
    ["Sam: both, in the order written", { ok: true, output: { me: { personId: "sam" } } }, ["c1", "c2"]],
    ["Kim: Sam's holds up nothing of hers", { ok: true, output: { me: { personId: "kim" } } }, ["c2", "c3"]],
    ["nobody: Sam's stays, unsent", { ok: true, output: {} }, ["c2", "c3"]],
  ])("one behind another member's, until the workspace says who is signed in; it says %s", async (_, answer, order) => {
    const t = app({ text: copy("sam", [row("c1", { by: "sam" })], [], "k1") });
    await t.read();
    t.newKey();
    void t.layer.chat.send(KEY, { text: "since" }, "c2");
    await t.up();
    expect([t.ids(), t.asked.length]).toEqual([[], 1]);
    // The link goes before the answer: asked again on the next.
    t.away();
    t.asked[0]?.(no("disconnected"));
    await t.up();
    expect([t.ids(), t.asked.length]).toEqual([[], 2]);
    t.asked[1]?.(answer);
    await settled();
    if (!order.includes("c1")) void t.layer.chat.send(KEY, { text: "and more" }, "c3");
    await settled();
    expect(t.ids()).toEqual(order.slice(0, 1));
    t.sent[0]?.answer(no("invalid"));
    await settled();
    expect(t.ids()).toEqual(order);
    expect(t.kept().filter((r) => r.clientRequestId === "c1").map((r) => [r.by, r.state.t])).toEqual([["sam", order.includes("c1") ? "failed" : "queued"]]);
  });

  /** Sam's c1 waits, and c2 written since on a new key; the workspace is up and was asked once who that is. */
  const behind = async () => {
    const t = app({ text: copy("sam", [row("c1", { by: "sam" })], [], "k1") });
    await t.read();
    t.newKey();
    void t.layer.chat.send(KEY, { text: "since" }, "c2");
    await t.up();
    expect([t.ids(), t.asked.length]).toEqual([[], 1]);
    return t;
  };
  const SAM: Answer = { ok: true, output: { me: { personId: "sam" } } };
  /** Both go, once each, in the order written. */
  const inOrder = async (t: ReturnType<typeof app>, before: number) => {
    await settled();
    expect(t.ids().slice(before)).toEqual(["c1"]);
    t.sent[before]?.answer(no("invalid"));
    await settled();
    expect(t.ids().slice(before)).toEqual(["c1", "c2"]);
  };

  it.each(["internal", "timeout"])("a failure to say who it is (%s) sends nothing: asked again after a while, then both go in order", async (code) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const t = await behind();
    for (const again of [2, 3]) {
      t.asked[again - 2]?.(no(code));
      await settled();
      expect([t.ids(), t.asked.length]).toEqual([[], again - 1]);
      await vi.advanceTimersByTimeAsync(ASK_AGAIN_MS);
      expect([t.ids(), t.asked.length]).toEqual([[], again]);
    }
    t.asked[2]?.(SAM);
    await inOrder(t, 0);
  });

  it("asked twice at once, one failing: nothing goes until the other says it, then both in order", async () => {
    const t = await behind();
    void t.layer.queryClient.query(t.layer.toolQuery("hub_info", {})).catch(() => undefined);
    await settled();
    expect(t.asked).toHaveLength(2);
    t.asked[0]?.(no("internal"));
    await settled();
    expect(t.ids()).toEqual([]);
    t.asked[1]?.(SAM);
    await inOrder(t, 0);
  });

  it("another snapshot before the answer: asked again, also for one that was cut off", async () => {
    const t = await behind();
    t.asked[0]?.({ ok: true, output: {} });
    await settled();
    t.away();
    t.sent[0]?.answer(no("disconnected"));
    await settled();
    await t.up();
    expect([t.ids(), t.asked.length]).toEqual([["c2"], 2]);
    await t.up();
    t.asked[1]?.(SAM);
    await settled();
    t.asked[2]?.(SAM);
    await inOrder(t, 1);
  });

  it("written under a key the workspace never named, isn't the next key's: not in this run, nor after a quit", async () => {
    const disk = { text: null as string | null };
    const t = app(disk);
    await t.read();
    await t.up("sam");
    t.newKey();
    void t.layer.chat.send(KEY, { text: "from sam" }, "c1");
    // Refused before it ever connected: a second new key.
    t.newKey();
    expect(t.shown()).toEqual([]);
    await t.up("lee");
    expect([t.ids(), t.shown()]).toEqual([[], []]);
    expect(t.kept().map((r) => r.clientRequestId)).toEqual(["c1"]);

    // The app quits before the key is named: the same key's start sends it as its member, another key's never.
    const quit = app({ text: null });
    await quit.read();
    await quit.up("sam");
    quit.newKey();
    void quit.layer.chat.send(KEY, { text: "from sam" }, "c2");
    const kept = { ...(JSON.parse(copy(undefined, [])) as HubCache), sends: { [KEY]: quit.kept() }, key: "k2" };
    for (const late of [false, true]) {
      const same = app({ text: JSON.stringify(kept) }, late);
      same.newKey();
      if (!late) await same.read();
      await same.up("sam");
      await same.read();
      expect(same.sent.map((c) => c.input)).toEqual([expect.objectContaining({ clientRequestId: "c2", by: "sam" })]);
      const other = app({ text: JSON.stringify(kept) }, late);
      if (!late) await other.read();
      for (let i = 0; i < 2; i++) other.newKey();
      await other.read();
      await other.up("lee");
      expect([other.ids(), other.shown()]).toEqual([[], []]);
    }
  });

  it("two of them, the key refused before the first answer: both go once the same member is back, in order", async () => {
    let listener: (frame: HubFrame) => void = () => undefined;
    type Transport = ConstructorParameters<typeof HubClient>[0]["transport"];
    type Link = { events: Parameters<Transport>[1]; calls: { id: string; input: Record<string, unknown> }[] };
    const links: Link[] = [];
    const transport: Transport = (_url, events) => {
      const link: Link = { events, calls: [] };
      links.push(link);
      return {
        send: (text) => {
          const frame = JSON.parse(text) as { t: string; id: string; tool: string; input: Record<string, unknown> };
          if (frame.t === "call" && frame.tool === "chat_send") link.calls.push(frame);
        },
        ping: () => undefined,
        close: () => undefined,
      };
    };
    let client: HubClient | undefined;
    const layer = createDataLayer({
      call: (tool, input) => client?.call({ tool, input: input as never }) ?? Promise.resolve(no("offline")),
      subscribe: (l) => ((listener = l), () => undefined),
      resync: () => Promise.resolve(),
      focus: () => Promise.resolve(),
      chat: () => Promise.resolve(),
    });
    const stop = layer.start();
    const signIn = async (key: string): Promise<Link> => {
      client = new HubClient({ hub: "http://devbox:4710", key, keyId: key, transport, emit: (f) => listener(f) });
      client.start();
      const link = links.at(-1);
      if (link === undefined) throw new Error("not dialled");
      link.events.onOpen();
      link.events.onText(JSON.stringify({ t: "ready", protocol: 1, me: "sam" }));
      link.events.onText(JSON.stringify({ t: "snapshot", ...(snapshot(1) as Extract<HubFrame, { t: "snapshot" }>).snapshot }));
      await settled();
      return link;
    };
    const first = await signIn("k1");
    void layer.chat.send(KEY, { text: "one" }, "c1");
    void layer.chat.send(KEY, { text: "two" }, "c2");
    await settled();
    expect(first.calls.map((c) => c.input["clientRequestId"])).toEqual(["c1"]);
    first.events.onClose(4401, "");
    await settled();
    expect(layer.store.getState().chatSends[KEY]?.map((r) => r.state.t)).toEqual(["reconnecting", "queued"]);
    const second = await signIn("k2");
    expect(second.calls.map((c) => c.input)).toEqual([expect.objectContaining({ clientRequestId: "c1", again: true, by: "sam" })]);
    second.events.onText(JSON.stringify({ t: "error", id: second.calls[0]?.id, code: "invalid", message: "x" }));
    await settled();
    expect(second.calls.map((c) => c.input["clientRequestId"])).toEqual(["c1", "c2"]);
    client?.stop();
    stop();
  });
});

describe("who a message written before its key was named goes out as", () => {
  /** Main's connection, and windows that open and close over it, on one disk. */
  const setup = () => {
    const sent: unknown[] = [];
    const disk: { text: string | null } = { text: null };
    let window: ((frame: HubFrame) => void) | undefined;
    let last: HubFrame | undefined;
    let events: Parameters<ConstructorParameters<typeof HubClient>[0]["transport"]>[1] | undefined;
    const signIn = (key: string) => {
      const c = new HubClient({
        hub: "http://devbox:4710",
        key,
        keyId: key,
        transport: (_url, e) => {
          events = e;
          return {
            send: (text) => {
              const call = JSON.parse(text) as { tool?: string; input: Record<string, unknown> };
              if (call.tool === "chat_send") sent.push([call.input["text"], call.input["by"]]);
            },
            ping: () => undefined,
            close: () => undefined,
          };
        },
        emit: (f) => {
          if (f.t === "snapshot") last = f;
          window?.(f);
        },
      });
      last = undefined;
      c.start();
      return c;
    };
    let client = signIn("first");
    return {
      sent,
      give: (key: string) => (client.stop(), (client = signIn(key))),
      ready: (me: string) => {
        events?.onOpen();
        events?.onText(JSON.stringify({ t: "ready", protocol: 1, me }));
        events?.onText(JSON.stringify({ t: "snapshot", ...(snapshot(1) as Extract<HubFrame, { t: "snapshot" }>).snapshot }));
      },
      end: () => client.stop(),
      open: () => {
        const layer = createDataLayer({
          subscribe: (l) => {
            window = l;
            l({ t: "state", state: client.state });
            if (last !== undefined) l(last);
            return () => (window = undefined);
          },
          cache: { read: () => Promise.resolve(disk.text), write: (text) => ((disk.text = text), Promise.resolve()) },
          call: (tool, input) => client.call({ tool, input: input as never }),
          resync: () => Promise.resolve(),
          focus: () => Promise.resolve(),
          chat: () => Promise.resolve(),
        });
        return { layer, stop: layer.start() };
      },
    };
  };

  // Sam is signed in, a second key is given, and words are written before the workspace has said whose it is. With a
  // third key given after that, `member` is who the third is; without, who the second is.
  const table = [
    // the window, the second key is replaced, signed in at the end, they go as
    ["stays open", "never", "sam", "sam"],
    ["stays open", "never", "lee", "lee"],
    ["stays open", "before it is named", "sam", undefined],
    ["stays open", "before it is named", "lee", undefined],
    ["stays open", "after it is named Sam's", "sam", "sam"],
    ["stays open", "after it is named Sam's", "lee", undefined],
    ["is closed meanwhile", "never", "sam", "sam"],
    ["is closed meanwhile", "never", "lee", "lee"],
    ["is closed meanwhile", "before it is named", "sam", undefined],
    ["is closed meanwhile", "before it is named", "lee", undefined],
    ["is closed meanwhile", "after it is named Sam's", "sam", undefined],
    ["is closed meanwhile", "after it is named Sam's", "lee", undefined],
  ] as const;
  it.each(table)("the window %s, the key is replaced %s, %s signs in: as %s", async (window, replaced, member, as) => {
    const t = setup();
    let w = t.open();
    t.ready("sam");
    await settled();
    t.give("second");
    void w.layer.chat.send(KEY, { text: "words" }, "c1");
    await settled();
    if (window !== "stays open") w.stop();
    if (replaced === "after it is named Sam's") t.ready("sam");
    await settled();
    // Sent just then or not, the answer never came.
    t.sent.length = 0;
    if (replaced !== "never") t.give("third");
    t.ready(member);
    if (window !== "stays open") w = t.open();
    await settled();
    expect(t.sent).toEqual(as === undefined ? [] : [["words", as]]);
    const s = w.layer.store.getState();
    expect(selectChat(KEY)({ ...s, chats: { [KEY]: { ...emptyChat, cached: true } } })?.items ?? []).toHaveLength(as === undefined ? 0 : 1);
    w.stop();
    t.end();
  });
});

describe("a copy from before messages said who wrote them", () => {
  it("never goes by itself: whose copy it was sees it as not sent, and sends it with a press", async () => {
    const t = app({ text: copy("sam", [row("c1")]) });
    await t.read();
    await t.up("sam");
    expect(t.ids()).toEqual([]);
    expect(t.layer.store.getState().chatSends[KEY]?.[0]?.state).toMatchObject({ t: "failed", error: { code: UNSURE } });
    expect(t.shown()).toEqual([["c1", "failed"]]);
    void t.layer.chat.retry(KEY, "c1");
    expect(t.sent[0]?.input).toMatchObject({ clientRequestId: "c1", again: true, by: "sam" });
  });

  it("nor on a workspace that names nobody on connecting", async () => {
    const t = app({ text: copy("sam", [row("c1")]) });
    await t.read();
    await t.up();
    expect([t.ids(), t.shown()]).toEqual([[], []]);
    const hubInfo = t.layer.queryClient.query(t.layer.toolQuery("hub_info", {}));
    await settled();
    t.asked.at(-1)?.({ ok: true, output: { me: { personId: "sam" } } });
    await hubInfo;
    expect([t.ids(), t.shown()]).toEqual([[], [["c1", "failed"]]]);
  });

  it("is done when the workspace has it already, read before the copy or after", () => {
    const has = { messageId: "M1", projectRef: { machineId: "devbox", projectId: "storefront" }, seq: 1, author: "human", state: "final", text: "words c1", createdAt: AT, clientRequestId: "key_old:c1" } as const;
    const kept = (rows: readonly ChatSend[], messages: readonly ChatMessage[] = []): HubCache => JSON.parse(copy("sam", rows, [{ key: KEY, messages, hasOlder: false }])) as HubCache;
    const s = restoreCache(initialState(), kept([row("c1"), row("c2")], [has]));
    expect(s.chatSends[KEY]?.map((r) => r.clientRequestId)).toEqual(["c2"]);
    const read = { ...initialState(), hub: { phase: "live", hub: HUB, protocol: 1, me: "sam" } as const, me: "sam", fresh: true, chats: { [KEY]: { ...emptyChat, messages: [has] } } };
    expect(restoreCache(read, kept([row("c1")])).chatSends[KEY]).toEqual([]);
    const unsure = restoreCache(initialState(), kept([row("c1")])).chatSends[KEY] ?? [];
    expect([unsure.length, settleSends(unsure, [has])]).toEqual([1, []]);
  });

  it("isn't shown to another member, nor to anyone when the copy names nobody; and stays in the copy", async () => {
    for (const me of ["sam", undefined]) {
      const t = app({ text: copy(me, [row("c1")]) });
      await t.read();
      await t.up("kim");
      expect([t.ids(), t.shown()]).toEqual([[], []]);
      t.away("kim");
      expect(t.kept().map((r) => r.clientRequestId)).toEqual(["c1"]);
    }
  });
});

describe("a copy read only after the first snapshot", () => {
  it("brings back what waited, ahead of what was written since, each once", async () => {
    const t = app({ text: copy("sam", [row("c1", { by: "sam" }), row("c3", { by: "kim" })]) }, true);
    await t.up("sam");
    t.away("sam");
    void t.layer.chat.send(KEY, { text: "written since" }, "c2");
    await t.up("sam");
    await t.read();
    // c2 was on its way before the copy was read.
    expect(t.ids()).toEqual(["c2"]);
    t.sent[0]?.answer(no("invalid"));
    await settled();
    expect(t.sent.at(-1)?.input).toMatchObject({ clientRequestId: "c1", again: true });
    expect(t.shown().map(([id]) => id)).toEqual(["c1", "c2"]);
    expect(t.kept().map((r) => r.clientRequestId)).toEqual(["c1", "c3", "c2"]);
  });

  it("in order: the first is out before one written after the copy was read", async () => {
    const t = app({ text: copy("sam", [row("c1", { by: "sam" })]) }, true);
    await t.up("sam");
    await t.read();
    void t.layer.chat.send(KEY, { text: "second" }, "c2");
    await settled();
    expect(t.ids()).toEqual(["c1"]);
    t.sent[0]?.answer(no("invalid"));
    await settled();
    expect(t.ids()).toEqual(["c1", "c2"]);
  });

  it("survives a drop, a page closed before or after the read, and a second start: it goes in the end, under its own id", async () => {
    const disk = { text: copy("sam", [row("c1", { by: "sam" })]) as string | null };
    // Closed before the copy was read: nothing is written over it.
    const first = app(disk, true);
    await first.up("sam");
    first.away("sam");
    first.stop();
    await settled();
    expect(decodeCache(disk.text ?? "")?.sends[KEY]).toHaveLength(1);
    // Read, on its way, and the link drops before the answer.
    const second = app(disk, true);
    await second.up("sam");
    await second.read();
    expect(second.ids()).toEqual(["c1"]);
    second.away("sam");
    second.sent[0]?.answer(no("disconnected"));
    await settled();
    second.stop();
    expect(decodeCache(disk.text ?? "")).toMatchObject({ me: "sam", sends: { [KEY]: [{ clientRequestId: "c1", by: "sam" }] } });
    const third = app(disk, true);
    await third.up("sam");
    await third.read();
    expect(third.sent.map((c) => c.input)).toEqual([expect.objectContaining({ clientRequestId: "c1", by: "sam", again: true })]);
  });

  it("another member's stay in the copy, unseen; on an older workspace what came first wins, as before", async () => {
    const t = app({ text: copy("sam", [row("c1", { by: "sam" })]) }, true);
    await t.up("kim");
    await t.read();
    expect([t.ids(), t.shown(), t.kept().map((r) => r.by)]).toEqual([[], [], ["sam"]]);
    const old = app({ text: copy("sam", [row("c1")]) }, true);
    await old.up();
    await old.read();
    expect(old.layer.store.getState().chatSends).toEqual({});
  });

  it("a copy that can't be read stops no later one", async () => {
    const written: string[] = [];
    let listener: (frame: HubFrame) => void = () => undefined;
    const layer = createDataLayer(
      {
        call: () => new Promise(() => undefined),
        subscribe: (l) => ((listener = l), () => undefined),
        resync: () => Promise.resolve(),
        focus: () => Promise.resolve(),
        chat: () => Promise.resolve(),
        cache: { read: () => Promise.reject(new Error("no storage")), write: (text) => (written.push(text), Promise.resolve()) },
      },
      () => Date.parse(AT),
    );
    layer.start();
    listener({ t: "state", state: { phase: "live", hub: HUB, protocol: 1, me: "sam" } satisfies HubState });
    listener(snapshot(1));
    void layer.chat.send(KEY, { text: "hi" }, "c1");
    await settled();
    expect(decodeCache(written.at(-1) ?? "")?.sends[KEY]).toHaveLength(1);
  });
});

describe("a file and who picked it", () => {
  const held = async () => {
    const t = app({ text: null });
    await t.read();
    await t.up("sam");
    const drafts = createDrafts(t.layer);
    drafts.attach(KEY, [new File(["notes"], "notes.txt", { type: "text/plain" })]);
    const files = drafts.get(KEY).attached;
    drafts.set(KEY, () => emptyDraft);
    t.layer.chat.hold(KEY, { text: "read this" }, "c1");
    const done = drafts.whenUploaded(KEY, "read this", files);
    await settled();
    expect(t.uploads[0]?.input).toMatchObject({ name: "notes.txt", by: "sam" });
    return { t, drafts, done };
  };

  it("its message stays its writer's when the upload fails after their sign-in ended: never in another member's box", async () => {
    const { t, drafts, done } = await held();
    t.refused("sam");
    t.uploads[0]?.answer(no("forbidden"));
    expect(await done).toBe("left");
    t.layer.chat.cut(KEY, "c1");
    t.newKey();
    await t.up("kim");
    expect(drafts.get(KEY)).toMatchObject({ text: "", attached: [] });
    expect(drafts.get(KEY).error).toBeUndefined();
    expect([t.shown(), t.ids()]).toEqual([[], []]);
    t.newKey();
    await t.up("sam");
    expect(t.shown()).toEqual([["c1", "failed"]]);
    expect(t.layer.store.getState().chatSends[KEY]?.[0]?.state).toMatchObject({ error: { code: UPLOAD_CUT, message: expect.stringMatching(/^the sign-in ended before/) as string } });
  });

  it("is back in the box when it fails while its writer is signed in, and goes up again as theirs", async () => {
    const { t, drafts, done } = await held();
    t.uploads[0]?.answer(no("too_large"));
    expect(await done).toBeUndefined();
    const back = drafts.get(KEY);
    expect(back.text).toBe("read this");
    t.newKey();
    await t.up("kim");
    drafts.retry(KEY, back.attached[0]?.local ?? -1);
    await settled();
    expect(t.uploads[1]?.input["by"]).toBe("sam");
  });
});
