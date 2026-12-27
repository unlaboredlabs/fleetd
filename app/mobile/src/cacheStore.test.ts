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

const { diskCache, diskPreviews, forgetCache, forgetPreviews } = await import("./cacheStore");

const preview = { mime: "image/png", data: "", bytes: 0 } as never;

beforeEach(() => disk.clear());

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
    expect(left).toEqual({ hub: "https://acme.fleetd.dev", chatStates: {}, latest: {}, sends: { "m1/inbox": [row("c1", "p_sam")] } });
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
