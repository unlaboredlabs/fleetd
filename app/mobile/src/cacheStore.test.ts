// The phone's copy on a fake disk: signing out of a team deletes that team's previews and no other hub's, and someone
// else signing in leaves only the messages waiting there.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ASK_AGAIN_MS } from "./desktop";
import { fakeHub } from "./hub/fake";
import { Session } from "./session";

const disk = new Map<string, string>();
vi.mock("expo-file-system", () => {
  class File {
    readonly name: string;
    constructor(_dir: unknown, name: string) {
      this.name = name;
    }
    get exists() {
      return disk.has(this.name);
    }
    delete() {
      disk.delete(this.name);
    }
    writeSync = (text: string) => void disk.set(this.name, text);
    write = (text: string) => {
      this.writeSync(text);
      return Promise.resolve();
    };
    textSync = () => disk.get(this.name) ?? "{}";
  }
  class Directory {
    readonly name: string;
    constructor(_root: string, name: string) {
      this.name = name;
    }
    get exists() {
      return disk.size > 0;
    }
    create() {}
    list() {
      return [...disk.keys()].map((name) => new File(this, name));
    }
    delete() {
      disk.clear();
    }
  }
  return { Paths: { cache: "/cache" }, File, Directory };
});

const { diskCache, diskPreviews, forgetCache, forgetHubs, forgetPreviews } = await import("./cacheStore");

const preview = { mime: "image/png", data: "", bytes: 0 } as never;

beforeEach(() => {
  disk.clear();
  forgetCache();
});
afterEach(() => void vi.useRealTimers());

describe("the pictures' previews", () => {
  it("go for the hubs signed out of, and stay for the hub still kept", () => {
    diskPreviews.save("https://acme.fleetd.dev", "a1", preview);
    diskPreviews.save("https://acme.fleetd.dev", "a2", preview);
    diskPreviews.save("https://side.fleetd.dev", "b1", preview);
    diskPreviews.save("http://devbox:4790", "c1", preview);
    expect(disk.size).toBe(4);
    forgetPreviews(["https://acme.fleetd.dev", "https://side.fleetd.dev"]);
    expect(disk.size).toBe(1);
    expect([...disk.keys()][0]).toMatch(/-c1\.json$/u);
  });
});

describe("the copy when someone else signs in", () => {
  const row = (id: string, by?: string) => ({ clientRequestId: id, text: "words " + id, attachments: [], at: "2026-10-28T10:00:00Z", state: { t: "queued" }, ...(by === undefined ? {} : { by }) });
  const copy = (rows: readonly unknown[]) => ({ hub: "https://acme.fleetd.dev", projects: { "m1/inbox": {} }, chatStates: {}, latest: { "m1/inbox": [] }, sends: { "m1/inbox": rows }, requests: [], me: "p_sam", meName: "Sam" });

  it("keeps the messages waiting that say who wrote them, for that member's return, and nothing else", () => {
    diskPreviews.save("https://acme.fleetd.dev", "a1", preview);
    diskCache.save(copy([row("c1", "p_sam"), row("c2"), row("c3", "")]) as never);
    forgetCache(true);
    expect([...disk.keys()]).toEqual(["hub.json"]);
    const left = diskCache.load();
    expect(JSON.parse(disk.get("hub.json") ?? "")).toEqual({ hub: "https://acme.fleetd.dev", chatStates: {}, latest: {}, sends: { "m1/inbox": [row("c1", "p_sam")] }, others: [] });
    const open = (me: string) => {
      const hub = fakeHub();
      const session = new Session({ hub: "https://acme.fleetd.dev", key: "key_abc", transport: hub.transport, cache: { load: () => left, save: () => undefined } });
      session.start();
      expect(session.state.projects).toBeUndefined();
      hub.ready(undefined, me);
      hub.link.frame({ t: "snapshot", cursor: 1, attention: [], machines: [], projects: [], chats: [] });
      return hub.sentOf("call").filter((c) => c.tool === "chat_send");
    };
    expect(open("p_lee")).toEqual([]);
    expect(open("p_sam")).toMatchObject([{ input: { clientRequestId: "c1", by: "p_sam" } }]);
  });

  it("goes whole when none wait, and at a sign-out", () => {
    diskCache.save(copy([]) as never);
    forgetCache(true);
    expect(disk.size).toBe(0);
    diskCache.save(copy([row("c1", "p_sam")]) as never);
    forgetCache();
    expect(disk.size).toBe(0);
  });
});

describe("what waits in one workspace while another is shown", () => {
  const ACME = "https://acme.fleetd.dev";
  const OWN = "http://devbox:4790";
  const KEY = "m1/inbox";
  const project = { machineId: "m1", projectId: "inbox", title: "Inbox", lastActivityAt: "2026-10-28T10:00:00Z", threads: { running: 0, waiting: 0, failed: 0, idle: 0 } };
  let n = 0;
  /**
   * `hub` shown to `me`, on the one disk: `write`, with the link gone, waits there. `info`: an older workspace, which
   * names the member only when asked, after its snapshot.
   */
  const show = async (url: string, me: string, write?: string, { key = `key_${me}`, info = false } = {}) => {
    const hub = fakeHub();
    const session = new Session({ hub: url, key, transport: hub.transport, cache: diskCache, newId: () => `c${String(++n)}` });
    session.start();
    hub.ready(undefined, info ? undefined : me);
    hub.link.frame({ t: "snapshot", cursor: 1, attention: [], machines: [], projects: [project], chats: [] });
    if (info) {
      hub.answer("hub_info", { me: { personId: me, name: me }, tools: [] });
      await new Promise((r) => setTimeout(r, 1));
    }
    const sent = hub.sentOf("call").filter((c) => c.tool === "chat_send").map((c) => { const { text, by } = c.input as Record<string, unknown>; return [text, by]; });
    if (write !== undefined) {
      hub.link.close(1006);
      session.send(KEY, write);
      await new Promise((r) => setTimeout(r, 1));
    }
    const kept = JSON.stringify(session.state.sends);
    session.sleep();
    session.stop();
    return { sent, kept };
  };

  it("stays through a switch there and back", async () => {
    await show(ACME, "sam", "to acme");
    expect(await show(OWN, "sam2", "to my own")).toMatchObject({ sent: [] });
    expect((await show(ACME, "sam")).sent).toEqual([["to acme", "sam"]]);
    expect((await show(OWN, "sam2")).sent).toEqual([["to my own", "sam2"]]);
  });

  it("stays its writer's when someone else signs in and picks another workspace first", async () => {
    await show(ACME, "sam", "from sam");
    forgetCache(true);
    const own = await show(OWN, "lee");
    expect(own).toEqual({ sent: [], kept: "{}" });
    // Of the other workspace, nothing but the words waiting.
    expect(JSON.parse(disk.get("hub.json") ?? "")).toMatchObject({ hub: OWN, others: [{ hub: ACME, sends: { [KEY]: [{ text: "from sam", by: "sam" }] } }] });
    expect((await show(ACME, "lee")).sent).toEqual([]);
    forgetCache(true);
    expect((await show(ACME, "sam")).sent).toEqual([["from sam", "sam"]]);
  });

  it("goes when that workspace is signed out of, whichever is shown, and the one that stays keeps its own", async () => {
    await show(ACME, "sam", "to acme");
    forgetHubs([ACME], 1);
    expect(disk.get("hub.json")).not.toContain("to acme");
    await show(ACME, "sam", "to acme");
    await show(OWN, "sam2", "to my own");
    forgetHubs([ACME], 1);
    expect(disk.get("hub.json")).not.toContain("to acme");
    expect((await show(OWN, "sam2")).sent).toEqual([["to my own", "sam2"]]);
    expect(disk.get("hub.json")).not.toContain("to acme");
    expect((await show(ACME, "sam")).sent).toEqual([]);
  });

  it("stays when the workspace shown is removed, and only that one's goes", async () => {
    await show(ACME, "sam", "to acme");
    await show(OWN, "sam2", "to my own");
    diskPreviews.save(ACME, "a1", preview);
    diskPreviews.save(OWN, "b1", preview);
    forgetHubs([OWN], 1);
    expect(disk.get("hub.json")).not.toContain("to my own");
    expect([...disk.keys()].filter((name) => name.endsWith("1.json"))).toEqual([expect.stringMatching(/-a1\.json$/u)]);
    expect((await show(ACME, "sam")).sent).toEqual([["to acme", "sam"]]);
    // The last one: nothing is left.
    forgetHubs([ACME], 0);
    expect(disk.size).toBe(0);
  });

  it("stays when it was written before a new key was named, for that key alone", async () => {
    /** Written on a key the workspace hasn't named yet. */
    const early = async (key: string) => {
      await show(ACME, "sam");
      const hub = fakeHub();
      const session = new Session({ hub: ACME, key, transport: hub.transport, cache: diskCache, newId: () => `c${String(++n)}` });
      session.start();
      hub.link.close(1006);
      session.send(KEY, "from sam");
      await new Promise((r) => setTimeout(r, 1));
      session.sleep();
      session.stop();
      await show(OWN, "sam2");
    };
    await early("renewed");
    expect((await show(ACME, "sam", undefined, { key: "renewed" })).sent).toEqual([["from sam", "sam"]]);
    disk.clear();
    forgetCache();
    await early("renewed");
    expect(await show(ACME, "lee", undefined, { key: "lees" })).toMatchObject({ sent: [] });
  });

  it.each(["the same key", "another workspace between", "a new key"])("goes once an older workspace says who it is, after its snapshot: %s", async (way) => {
    await show(ACME, "sam", "to acme", { info: true });
    if (way === "another workspace between") await show(OWN, "sam2", undefined, { info: true });
    const key = way === "a new key" ? "renewed" : undefined;
    expect((await show(ACME, "lee", undefined, { info: true })).sent).toEqual([]);
    expect((await show(ACME, "sam", undefined, { info: true, ...(key === undefined ? {} : { key }) })).sent).toEqual([["to acme", "sam"]]);
  });

  const later = () => new Promise((r) => setTimeout(r, 1));
  /** Sam's "first" waits, and "second" written since on a new key; the workspace is up and was asked once who that is. */
  const behind = async () => {
    const open = () => {
      const hub = fakeHub();
      const session = new Session({ hub: ACME, key: "renewed", transport: hub.transport, cache: diskCache, newId: () => `c${String(++n)}` });
      session.start();
      return { hub, session };
    };
    await show(ACME, "sam", "first", { info: true });
    const since = open();
    since.hub.link.close(1006);
    since.session.send(KEY, "second");
    await later();
    since.session.sleep();
    since.session.stop();
    const { hub, session } = open();
    const calls = (tool: string) => hub.sentOf("call").filter((c) => c.tool === tool);
    const texts = () => calls("chat_send").map((c) => (c.input as { text: string }).text);
    /** The workspace is up; it doesn't say who it is. */
    const up = async () => {
      hub.ready();
      hub.link.frame({ t: "snapshot", cursor: 1, attention: [], machines: [], projects: [project], chats: [] });
      await later();
    };
    await up();
    expect([texts(), calls("hub_info").length]).toEqual([[], 1]);
    return { hub, session, texts, up, infos: () => calls("hub_info") };
  };

  // Two wait, the first Sam's and the second written since on a new key, which an older workspace names only when asked.
  it.each<[string, (hub: ReturnType<typeof fakeHub>) => void, string[]]>([
    ["Sam: both, in the order written", (hub) => hub.answer("hub_info", { me: { personId: "sam", name: "Sam" }, tools: [] }), ["first", "second"]],
    ["Kim: Sam's holds up nothing of hers", (hub) => hub.answer("hub_info", { me: { personId: "kim", name: "Kim" }, tools: [] }), ["second", "third"]],
    ["nobody: Sam's stays, unsent", (hub) => hub.answer("hub_info", { tools: [] }), ["second", "third"]],
  ])("one behind another member's, until the workspace says who is signed in; it says %s", async (_, say, order) => {
    const { hub, session, texts } = await behind();
    say(hub);
    await later();
    if (!order.includes("first")) session.send(KEY, "third");
    expect(texts()).toEqual(order.slice(0, 1));
    hub.fail("chat_send", "invalid", "x");
    await later();
    expect(texts()).toEqual(order);
    expect(session.state.sends[KEY]?.find((r) => r.text === "first")).toMatchObject({ by: "sam", state: { t: order.includes("first") ? "failed" : "queued" } });
    session.stop();
  });

  const SAM = { me: { personId: "sam", name: "Sam" }, tools: [] };
  /** Both go, once each, in the order written. */
  const inOrder = async ({ hub, session, texts }: Awaited<ReturnType<typeof behind>>) => {
    await later();
    expect(texts()).toEqual(["first"]);
    hub.fail("chat_send", "invalid", "x");
    await later();
    expect(texts()).toEqual(["first", "second"]);
    session.stop();
  };

  it("a failure to say who it is sends nothing: asked again after a while, then both go in order", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const t = await behind();
    for (const again of [2, 3]) {
      t.hub.fail("hub_info", "internal", "x");
      await later();
      expect([t.texts(), t.infos().length]).toEqual([[], again - 1]);
      await vi.advanceTimersByTimeAsync(ASK_AGAIN_MS);
      expect([t.texts(), t.infos().length]).toEqual([[], again]);
    }
    t.hub.answer("hub_info", SAM);
    await inOrder(t);
  });

  it("asked twice at once, as the people changed, one failing: nothing goes until the other says it, then both in order", async () => {
    const t = await behind();
    t.hub.link.frame({ t: "event", seq: 2, type: "people.changed", data: {}, at: "2026-01-01T00:00:00Z" });
    expect(t.infos()).toHaveLength(2);
    t.hub.link.frame({ t: "error", id: t.infos()[0]!.id, code: "internal", message: "x" });
    await later();
    expect(t.texts()).toEqual([]);
    t.hub.answer("hub_info", SAM);
    await inOrder(t);
  });

  it("signed out while it is asked again: nothing more is asked or sent", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const t = await behind();
    t.hub.fail("hub_info", "internal", "x");
    await later();
    t.session.stop();
    await vi.advanceTimersByTimeAsync(ASK_AGAIN_MS);
    expect([t.texts(), t.infos().length]).toEqual([[], 1]);
  });
});
