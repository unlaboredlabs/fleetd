// A person's messages waiting to go (unsent.ts), from the browser's storage through the data layer to the call that
// sends them: none is lost, none goes twice, and none is ever another account's.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HubFrame } from "../shared/hub";
import { project, snapshot } from "../renderer/src/data/fixtures.test-util";
import type { ChatSend } from "../renderer/src/data/chat";
import { createDataLayer } from "../renderer/src/data/queries";
import { clearSignedOut, keepSession, keptSession, webCache, type CacheStorage, type WebCache } from "./cache";
import { moveSends, setAside } from "./aside";
import { earlySocketUrl, type EarlySocket } from "./first";
import { browserTransport, WebHub } from "./hub";
import { fakeIdb, fill, memory, released } from "./storage.test-util";

const LEA = "lea@example.com";
const KEY = `${project.machineId}/${project.projectId}`;
/** In a cache kept of a page that was live (the fixture's project). */
const CHATS = "/srv/storefront";
const hubOf = (team: string) => `https://${team}.example.com`;
const row = (text: string): ChatSend => ({ clientRequestId: `id of ${text}`, text, attachments: [], at: new Date(0).toISOString(), state: { t: "queued" } });
const settle = () => new Promise((done) => setTimeout(done, 20));

let storage: CacheStorage;
let idb: ReturnType<typeof fakeIdb>;
let stops: (() => void)[];

/** A page of `email`'s with these workspaces to reach. */
const page = (teams: readonly string[], email = LEA): WebCache => webCache(storage, email, teams, idb.factory);
/** That page's data for `team`, hearing `subscribe` and calling `call`. */
const layerOf = (cache: WebCache, team: string, subscribe: (listener: (frame: HubFrame) => void) => () => void, call: (tool: string, input: unknown) => Promise<never>) => {
  const layer = createDataLayer({
    subscribe,
    call,
    chat: () => undefined,
    focus: () => undefined,
    resync: () => undefined,
    cache: { read: () => cache.read(team), write: (text: string) => cache.write(team, text), unsent: cache.unsent(team) },
  } as unknown as Parameters<typeof createDataLayer>[0]);
  stops.push(layer.start());
  return layer;
};
/** That page's `team` opened; `live` brings its connection up, with what the hub says first. */
const opened = (cache: WebCache, team: string) => {
  let hear: (frame: HubFrame) => void = () => undefined;
  const { store } = layerOf(cache, team, (listener) => ((hear = listener), () => undefined), () => new Promise(() => undefined));
  const set = (rows: (had: readonly ChatSend[]) => readonly ChatSend[]) => store.setState((s) => ({ ...s, chatSends: { ...s.chatSends, [KEY]: rows(s.chatSends[KEY] ?? []) } }));
  return {
    live: () => {
      hear({ t: "state", state: { phase: "live", hub: hubOf(team) } } as HubFrame);
      hear(snapshot(1));
    },
    queue: (text: string) => set((had) => [...had, row(text)]),
    sent: (text: string) => set((had) => had.filter((r) => r.text !== text)),
    waiting: () => Object.values(store.getState().chatSends).flatMap((rows) => rows.map((r) => r.text)),
  };
};
/** Every page still open goes away, each writing what it has on its way out. */
const leave = async () => {
  window.dispatchEvent(new Event("pagehide"));
  await settle();
  for (const stop of stops.splice(0)) stop();
};
/** `team` opened by a page whose hub first.ts already heard, and the ids of the messages it sends: `again` for one an earlier call may have delivered. */
const openedLive = async (cache: WebCache, team: string) => {
  const heard = [{ t: "ready", protocol: 1 }, { t: "snapshot", ...(snapshot(1) as Extract<HubFrame, { t: "snapshot" }>).snapshot }].map((f) => JSON.stringify(f));
  const early = { url: earlySocketUrl("https://app.example.com", team), opened: true, closed: null, heard, socket: { readyState: 1, send: () => undefined, close: () => undefined } };
  (window as unknown as { fleetdSocket: EarlySocket }).fleetdSocket = early as unknown as EarlySocket;
  const link = new WebHub(hubOf(team), `wss://app.example.com/t/${team}/app`, browserTransport(), () => undefined);
  const call = vi.fn((_tool: string, _input: unknown) => new Promise<never>(() => undefined));
  const layer = layerOf(cache, team, (listener) => link.subscribe(listener), call);
  await settle();
  expect(layer.store.getState().fresh).toBe(true);
  return call.mock.calls.filter(([tool]) => tool === "chat_send").map(([, input]) => {
    const { clientRequestId, again } = input as { clientRequestId: string; again?: boolean };
    return again === true ? `${clientRequestId}, again` : clientRequestId;
  });
};
/** What the next page of `email`'s finds waiting in `team`. */
const found = (team: string, teams: readonly string[] = ["due", "other"], email = LEA) => opened(page(teams, email), team).waiting();

beforeEach(() => {
  storage = memory();
  idb = fakeIdb();
  stops = [];
  vi.stubGlobal("window", new EventTarget());
});
afterEach(() => {
  for (const stop of stops) stop();
  vi.unstubAllGlobals();
});

describe("messages waiting to go", () => {
  it("are there again on the next page, and gone from the browser once sent", () => {
    const first = opened(page(["other"]), "other");
    first.live();
    first.queue("one");
    first.queue("two");
    // Not a write later, nor on the way out: the browser may never give the page that long.
    expect(found("other")).toEqual(["one", "two"]);
    first.sent("one");
    expect(found("other")).toEqual(["two"]);
    expect(found("due")).toEqual([]);
  });

  it("wait while a workspace's company sign-in is due, with no chat of it kept, and are there once it is renewed", async () => {
    for (const team of ["due", "other"]) {
      const before = opened(page(["due", "other"]), team);
      before.live();
      before.queue(`unsent in ${team}`);
    }
    await leave();
    storage.setItem("fleetd.sidebarLatest", "the last line of a chat");
    // Read again by every page while it is due.
    for (let i = 0; i < 2; i++) {
      await setAside(storage, LEA, ["due"], idb.factory);
      expect(found("other", ["other"])).toEqual(["unsent in other"]);
      expect(await page(["other"]).read("other")).toContain(CHATS);
    }
    expect(idb.dbs.get("fleetd-web-cache")?.has("due")).toBe(false);
    expect(storage.getItem("fleetd.sidebarLatest")).toBeNull();
    expect(keptSession(storage)).toBeNull();
    // Signed in again: there, and the workspace is kept as before.
    const renewed = page(["due", "other"]);
    const due = opened(renewed, "due");
    expect(due.waiting()).toEqual(["unsent in due"]);
    due.live();
    await leave();
    expect(await page(["due", "other"]).read("due")).toContain(CHATS);
  });

  it("are sent after a renewal though the hub is heard before the browser's database answers", async () => {
    const before = opened(page(["due"]), "due");
    before.live();
    before.queue("unsent");
    await leave();
    await setAside(storage, LEA, ["due"], idb.factory);

    // first.ts opened the socket with the page, and it has said everything already. The page before was live, so its
    // call may have arrived though it heard no answer: sent under its own id and saying so, the hub knows it.
    expect(await openedLive(page(["due"]), "due")).toEqual(["id of unsent, again"]);
    // Not answered yet: it still waits after this page.
    await leave();
    expect(found("due")).toEqual(["unsent"]);
  });

  it("are out of reach of a tab open since before the sign-in was due, whether it had kept anything yet or not", async () => {
    for (const kept of [true, false]) {
      storage = memory();
      idb = fakeIdb();
      const other = opened(page(["due", "other"]), "other");
      other.live();
      other.queue("unsent in other");
      await leave();
      const tab = opened(page(["due", "other"]), "due");
      tab.live();
      tab.queue("unsent in due");
      if (kept) {
        window.dispatchEvent(new Event("pagehide"));
        await settle();
      }
      // Another tab finds it due, and goes on with the other workspace.
      await setAside(storage, LEA, ["due"], idb.factory);
      page(["other"]);
      keepSession(storage, { email: LEA, teams: [{ id: "other", name: "Other", url: hubOf("other") }] });
      await leave();
      // The next page starts from that workspace alone: its chats are there, and nothing waiting is gone.
      const next = (keptSession(storage)?.teams ?? []).map((t) => t.id);
      expect(next).toEqual(["other"]);
      expect(await page(next).read("other")).toContain(CHATS);
      expect(await page(["due", "other"]).read("due")).toBeNull();
      for (const team of next.concat("due")) expect(found(team)).toEqual([`unsent in ${team}`]);
    }
  });

  it("outlast \"Not now\" and a browser session that then runs out, for the same account", async () => {
    const before = opened(page(["due", "other"]), "due");
    before.live();
    before.queue("unsent");
    await leave();
    await setAside(storage, LEA, ["due"], idb.factory);
    page(["other"]);
    // Again on the signed-out page, where nothing says whose the browser was but what waits.
    for (let i = 0; i < 2; i++) clearSignedOut(storage, idb.factory);
    expect(found("other")).toEqual([]);
    expect(found("due")).toEqual(["unsent"]);
  });

  it("outlast an account losing another of its workspaces", () => {
    opened(page(["gone", "other"]), "other").queue("unsent");
    storage.setItem("fleetd.web.cache", JSON.stringify({ owner: LEA, teams: ["gone", "other"] }));
    expect(found("other", ["other"])).toEqual(["unsent"]);
  });

  it("go at a sign-out and when another account signs in, even with a tab still open", async () => {
    for (const ends of [() => page(["due", "other"]).clear(), () => void page(["due", "other"], "sam@example.com")]) {
      const tab = opened(page(["due", "other"]), "due");
      tab.live();
      tab.queue("lea's");
      ends();
      tab.queue("lea's, after");
      await leave();
      expect(JSON.stringify(Array.from({ length: storage.length }, (_, i) => storage.getItem(storage.key(i) ?? "")))).not.toContain("lea's");
      expect(found("due", ["due", "other"], "sam@example.com")).toEqual([]);
      expect(found("due")).toEqual([]);
    }
  });

  it("another account's page finds none after a session of the first ran out", () => {
    opened(page(["due"]), "due").queue("lea's");
    clearSignedOut(storage, idb.factory);
    expect(found("due", ["due"], "sam@example.com")).toEqual([]);
    expect(found("due", ["due"])).toEqual([]);
  });

  it("are kept when the browser's storage is full: chats kept there make room", async () => {
    const cache = webCache(storage, LEA, ["due", "other"], undefined);
    await cache.write("other", JSON.stringify({ chats: ["x".repeat(1_000)], sends: {} }));
    fill(storage);
    opened(cache, "due").queue("unsent, with the browser full");
    expect(opened(cache, "due").waiting()).toEqual(["unsent, with the browser full"]);
  });

  it("go to the browser's database when its storage is full of what the person wrote, and wait there the same", async () => {
    storage.setItem("fleetd.drafts.v1", "x".repeat(1_000));
    const cache = page(["due", "other"]);
    const before = opened(cache, "due");
    before.live();
    await settle();
    fill(storage);
    before.queue("unsent");
    before.queue("sent before long");
    await settle();
    before.sent("sent before long");
    await leave();
    const again = async (teams: readonly string[], email = LEA) => {
      const next = opened(page(teams, email), "due");
      await settle();
      return next.waiting();
    };
    expect(await again(["due", "other"])).toEqual(["unsent"]);
    await leave();
    // Due, not now, and the session runs out: there once signed in again, and sent though the hub was heard first.
    await setAside(storage, LEA, ["due"], idb.factory);
    page(["other"]);
    clearSignedOut(storage, idb.factory);
    expect(await again(["due", "other"])).toEqual(["unsent"]);
    await leave();
    expect(await openedLive(page(["due", "other"]), "due")).toEqual(["id of unsent, again"]);
    await leave();
    // Another account's page has none of it, and nothing is left of it.
    expect(await again(["due"], "sam@example.com")).toEqual([]);
    expect(await again(["due"])).toEqual([]);
  });

  it("stay in the cache while no place of their own takes them", async () => {
    released(storage, null, "due", "from an older build");
    fill(storage, 40);
    // No database, and no room for a second copy: the cache that holds it stays, out of reach, for the next page.
    for (let i = 0; i < 2; i++) {
      await setAside(storage, LEA, ["due"], undefined);
      webCache(storage, LEA, ["other"], undefined);
    }
    const next = opened(webCache(storage, LEA, ["due", "other"], undefined), "due");
    next.live();
    await settle();
    expect(next.waiting()).toEqual(["from an older build"]);
    await leave();
    const after = opened(webCache(storage, LEA, ["due", "other"], undefined), "due");
    await settle();
    expect(after.waiting()).toEqual(["from an older build"]);
  });
});

describe("messages a released build left waiting in its cache", () => {
  const places = [{ place: "IndexedDB" }, { place: "localStorage" }];
  let factory: IDBFactory | undefined;
  const seed = (place: string, team: string, teams?: readonly string[]) => {
    released(storage, place === "IndexedDB" ? idb.dbs : null, team, `unsent in ${team}`, teams);
    factory = place === "IndexedDB" ? idb.factory : undefined;
    expect(storage.getItem("fleetd.web.unsent")).toBeNull();
  };
  const next = (teams: readonly string[]) => webCache(storage, LEA, teams, factory);
  /** What waits in `team` as its page opens, read at once. */
  const waits = (team: string, teams: readonly string[]) => opened(next(teams), team).waiting();

  it.each(places)("move as the page opens, and go at once though the hub was heard first ($place)", async ({ place }) => {
    seed(place, "other");
    expect(await openedLive(next(["other"]), "other")).toEqual(["id of unsent in other, again"]);
    await leave();
    expect(await next(["other"]).read("other")).toContain('"sends":{}');
    expect(waits("other", ["other"])).toEqual(["unsent in other"]);
  });

  it.each(places)("move before a workspace whose company sign-in is due is set aside, by the first page of this build ($place)", async ({ place }) => {
    for (const team of ["due", "other"]) seed(place, team, ["due", "other"]);
    await setAside(storage, LEA, ["due"], factory);
    // Not now: the other workspace's go at once.
    expect(await openedLive(next(["other"]), "other")).toEqual(["id of unsent in other, again"]);
    await leave();
    // Renewed: there, its chats gone meanwhile.
    expect(await next(["due", "other"]).read("due")).toBeNull();
    expect(waits("due", ["due", "other"])).toEqual(["unsent in due"]);
  });

  it.each(places)("move before a session that ran out, or a workspace the account lost, clears the caches ($place)", async ({ place }) => {
    for (const clears of [() => clearSignedOut(storage, factory), () => void next(["other"])]) {
      storage = memory();
      idb = fakeIdb();
      for (const team of ["due", "other"]) seed(place, team, ["due", "other"]);
      expect(await moveSends(storage, LEA, ["due", "other"], factory)).toEqual(["due", "other"]);
      clears();
      expect(waits("other", ["other"])).toEqual(["unsent in other"]);
    }
  });

  it("say an earlier call may have delivered them, moved as the page sends them too: that build never said whether one was cut off", async () => {
    seed("IndexedDB", "other");
    expect(await openedLive(next(["other"]), "other")).toEqual(["id of unsent in other, again"]);
    await leave();
    // The session ran out before the cache was written again.
    released(storage, idb.dbs, "other", "unsent in other");
    await moveSends(storage, LEA, ["other"], factory);
    clearSignedOut(storage, factory);
    expect(await openedLive(next(["other"]), "other")).toEqual(["id of unsent in other, again"]);
  });

  it("move to the database when the storage is full, and the cache goes only then", async () => {
    seed("IndexedDB", "due");
    storage.setItem("fleetd.drafts.v1", "x".repeat(1_000));
    // Room for whose they are, not for the message.
    fill(storage, 60);
    await setAside(storage, LEA, ["due"], factory);
    expect(idb.dbs.get("fleetd-web-cache")?.has("due")).toBe(false);
    const due = opened(next(["due"]), "due");
    await settle();
    expect(due.waiting()).toEqual(["unsent in due"]);
  });
});
