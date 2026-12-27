// The phone's copy on a fake disk: signing out of a team deletes that team's previews and no other hub's, and someone
// else signing in leaves only the messages waiting there.
import { beforeEach, describe, expect, it, vi } from "vitest";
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

const { diskCache, diskPreviews, forgetCache, forgetPreviews, forgetWaiting } = await import("./cacheStore");

const preview = { mime: "image/png", data: "", bytes: 0 } as never;

beforeEach(() => {
  disk.clear();
  forgetCache();
});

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
  /** `hub` shown to `me`, on the one disk: `write`, with the link gone, waits there. */
  const show = async (url: string, me: string, write?: string) => {
    const hub = fakeHub();
    const session = new Session({ hub: url, key: `key_${me}`, transport: hub.transport, cache: diskCache, newId: () => `c${String(++n)}` });
    session.start();
    hub.ready(undefined, me);
    hub.link.frame({ t: "snapshot", cursor: 1, attention: [], machines: [], projects: [project], chats: [] });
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
    forgetWaiting([ACME]);
    expect(disk.get("hub.json")).not.toContain("to acme");
    await show(ACME, "sam", "to acme");
    await show(OWN, "sam2", "to my own");
    forgetWaiting([ACME]);
    expect(disk.get("hub.json")).not.toContain("to acme");
    expect((await show(OWN, "sam2")).sent).toEqual([["to my own", "sam2"]]);
    expect(disk.get("hub.json")).not.toContain("to acme");
    expect((await show(ACME, "sam")).sent).toEqual([]);
  });
});
