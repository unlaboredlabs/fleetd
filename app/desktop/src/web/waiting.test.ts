// A person's messages waiting to go, from the workspace's cache in the browser (cache.ts) through the data layer to the
// call that sends them: through a company sign-in that is due and a session that ran out, none is lost, none goes
// twice, and none is ever another account's.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HubFrame } from "../shared/hub";
import { project, snapshot } from "../renderer/src/data/fixtures.test-util";
import { createDataLayer } from "../renderer/src/data/queries";
import { claim, clearSignedOut, keepSession, keptSession, webCache, type CacheStorage, type WebCache } from "./cache";
import { earlySocketUrl, type EarlySocket } from "./first";
import { browserTransport, WebHub } from "./hub";
import { fakeIdb, fill, memory, released } from "./storage.test-util";

const LEA = "lea@example.com";
const SAM = "sam@example.com";
const KEY = `${project.machineId}/${project.projectId}`;
/** In a cache kept of a page that was live (the fixture's project). */
const CHATS = "/srv/storefront";
const DRAFTS = "fleetd.drafts.v1";
const hubOf = (team: string) => `https://${team}.example.com`;
const settle = () => new Promise((done) => setTimeout(done, 5));
const team = (id: string) => ({ id, name: id, url: hubOf(id) });

let storage: CacheStorage;
let idb: ReturnType<typeof fakeIdb>;
let factory: IDBFactory | undefined;
let stops: (() => void)[];

/** The session just read: these workspaces to reach, those whose company sign-in is due. */
const read = (teams: readonly string[], renew: readonly string[] = [], email = LEA) => claim(storage, { email, teams: teams.map(team), renew: renew.map(team) }, factory);
/** The page that session starts. */
const page = (teams: readonly string[], renew: readonly string[] = [], email = LEA): WebCache => webCache(storage, email, teams, factory, renew);

type Sent = { readonly id: string; readonly again: boolean };
/** That page's `team` opened. `early`: its hub was heard with the page (first.ts), before the browser's database. */
const opened = (cache: WebCache, id: string, early = false) => {
  let hear: (frame: HubFrame) => void = () => undefined;
  let subscribe = (listener: (frame: HubFrame) => void): (() => void) => ((hear = listener), () => undefined);
  if (early) {
    const heard = [{ t: "ready", protocol: 1 }, { t: "snapshot", ...(snapshot(1) as Extract<HubFrame, { t: "snapshot" }>).snapshot }].map((f) => JSON.stringify(f));
    const socket = { url: earlySocketUrl("https://app.example.com", id), opened: true, closed: null, heard, socket: { readyState: 1, send: () => undefined, close: () => undefined } };
    (window as unknown as { fleetdSocket: EarlySocket }).fleetdSocket = socket as unknown as EarlySocket;
    const link = new WebHub(hubOf(id), `wss://app.example.com/t/${id}/app`, browserTransport(), () => undefined);
    subscribe = (listener) => link.subscribe(listener);
  }
  const sent: Sent[] = [];
  const answers: (() => void)[] = [];
  const call = (tool: string, input: { readonly clientRequestId: string; readonly text: string; readonly again?: boolean }) =>
    new Promise((resolve) => {
      if (tool !== "chat_send") return;
      sent.push({ id: input.clientRequestId, again: input.again === true });
      const seq = sent.length;
      answers.push(() => resolve({ ok: true, output: { message: { messageId: `m${String(seq)}`, seq, author: "human", text: input.text, clientRequestId: input.clientRequestId, attachments: [], createdAt: new Date(0).toISOString() } } }));
    });
  const layer = createDataLayer({
    subscribe,
    call,
    chat: () => undefined,
    focus: () => undefined,
    resync: () => undefined,
    cache: { read: () => cache.read(id), write: (text: string) => cache.write(id, text) },
  } as unknown as Parameters<typeof createDataLayer>[0]);
  stops.push(layer.start());
  return {
    sent,
    live: () => {
      hear({ t: "state", state: { phase: "live", hub: hubOf(id) } } as HubFrame);
      hear(snapshot(1));
    },
    drop: () => hear({ t: "state", state: { phase: "retrying", hub: hubOf(id), reason: "closed", retryAt: 1 } }),
    /** Written with no connection. */
    queue: (text: string) => layer.chat.send(KEY, { text }, `id of ${text.slice(0, 40)}`),
    takeBack: (text: string) => layer.chat.discard(KEY, `id of ${text}`),
    /** The hub answers the oldest call out. */
    answer: async () => {
      answers.shift()?.();
      await settle();
    },
    waiting: () => Object.values(layer.store.getState().chatSends).flatMap((rows) => rows.map((r) => r.text)),
  };
};
/** A page of `teams`' that was live in `id`, lost its connection, and has these messages waiting. */
const queued = async (id: string, texts: readonly string[], teams: readonly string[] = ["due", "other"]) => {
  const at = opened(page(teams), id);
  at.live();
  await settle();
  at.drop();
  for (const text of texts) await at.queue(text);
  await settle();
  return at;
};
/** Every page still open goes away, each writing what it has on its way out. */
const leave = async () => {
  window.dispatchEvent(new Event("pagehide"));
  await settle();
  for (const stop of stops.splice(0)) stop();
  await settle();
};
/** What the next page of `email`'s finds waiting in `id`, and leaves so. */
const found = async (id: string, teams: readonly string[] = ["due", "other"], renew: readonly string[] = [], email = LEA) => {
  await read(teams, renew, email);
  const at = opened(page(teams, renew, email), id);
  await settle();
  const waiting = at.waiting();
  await leave();
  return waiting;
};
/** Everything both kinds of storage hold. */
const all = () => JSON.stringify([Array.from({ length: storage.length }, (_, i) => storage.getItem(storage.key(i) ?? "")), [...idb.dbs.values()].map((db) => [...db.values()])]);
const kept = (id: string) => (factory === undefined ? storage.getItem(`fleetd.web.cache.${id}`) : (idb.dbs.get("fleetd-web-cache")?.get(id) ?? null));
const again = (text: string): Sent => ({ id: `id of ${text}`, again: true });
const first = (text: string): Sent => ({ id: `id of ${text}`, again: false });

const start = (place: string) => {
  storage = memory();
  idb = fakeIdb();
  factory = place === "IndexedDB" ? idb.factory : undefined;
};
beforeEach(() => {
  stops = [];
  vi.stubGlobal("window", new EventTarget());
});
afterEach(() => {
  for (const stop of stops) stop();
  vi.unstubAllGlobals();
});

describe.each([{ place: "IndexedDB" }, { place: "localStorage" }])("messages waiting to go, the cache in $place", ({ place }) => {
  beforeEach(() => start(place));

  it("are there again on the next page, in their order, and gone from the browser once sent", async () => {
    const before = await queued("other", ["one", "two"]);
    before.live();
    await settle();
    expect(before.sent).toEqual([first("one")]);
    await before.answer();
    expect(before.sent).toEqual([first("one"), first("two")]);
    await leave();
    expect(await found("other")).toEqual(["two"]);
    expect(await found("due")).toEqual([]);
  });

  it("wait while a workspace's company sign-in is due, with no chat of it kept, and are there once it is renewed", async () => {
    for (const id of ["due", "other"]) {
      await queued(id, [`unsent in ${id}`]);
      await leave();
    }
    storage.setItem(DRAFTS, "lea's drafts");
    storage.setItem("fleetd.sidebarLatest", "the last line of a chat");
    // Read again by every page while it is due.
    for (let i = 0; i < 2; i++) {
      expect(await found("other", ["other"], ["due"])).toEqual(["unsent in other"]);
      expect(await page(["other"], ["due"]).read("other")).toContain(CHATS);
      expect(kept("due")).toContain("unsent in due");
      expect(kept("due")).not.toContain(CHATS);
    }
    expect(storage.getItem("fleetd.sidebarLatest")).toBeNull();
    expect(storage.getItem(DRAFTS)).toBe("lea's drafts");
    // Signed in again: there, and the workspace is kept as before.
    await read(["due", "other"]);
    const due = opened(page(["due", "other"]), "due", true);
    await settle();
    expect(due.sent).toEqual([first("unsent in due")]);
    await due.answer();
    await leave();
    expect(kept("due")).toContain(CHATS);
    expect(kept("due")).not.toContain("unsent");
  });

  it("go in their order after a renewal though the hub is heard before the browser's database answers", async () => {
    const long = `the instruction ${"x".repeat(90_000)}`;
    // Beside a database the storage has too little room for the first of them; alone it needs that room.
    fill(storage, place === "IndexedDB" ? 40_000 : 200_000);
    await queued("due", [long, "now do that"]);
    await leave();
    await read([], ["due"]);
    await read(["due"]);
    const due = opened(page(["due"]), "due", true);
    await settle();
    expect(due.sent.map((s) => s.id)).toEqual([`id of ${long.slice(0, 40)}`]);
    await due.answer();
    expect(due.sent.at(-1)).toEqual(first("now do that"));
  });

  it("stay when the page goes away before it has read them, though its hub was heard", async () => {
    await queued("due", ["unsent"]);
    await leave();
    opened(page(["due", "other"]), "due").live();
    window.dispatchEvent(new Event("pagehide"));
    for (const stop of stops.splice(0)) stop();
    await settle();
    expect(await found("due")).toEqual(["unsent"]);
  });

  it("say they go again only when an earlier call may have been delivered, with the storage full too", async () => {
    const before = await queued("due", ["cut off", "never went"]);
    fill(storage);
    before.live();
    await settle();
    expect(before.sent).toEqual([first("cut off")]);
    await leave();
    await read([], ["due"]);
    await read(["due", "other"]);
    const due = opened(page(["due", "other"]), "due", true);
    await settle();
    await due.answer();
    expect(due.sent).toEqual([again("cut off"), first("never went")]);
  });

  it("taken back while the storage is full are not there again", async () => {
    const before = await queued("due", ["taken back"]);
    fill(storage);
    before.takeBack("taken back");
    await settle();
    await leave();
    expect(await found("due")).toEqual([]);
  });

  it.each([{ written: true }, { written: false }])("are out of reach of a tab open since before the sign-in was due (it had written: $written)", async ({ written }) => {
    await queued("other", ["unsent in other"]);
    await leave();
    const tab = opened(page(["due", "other"]), "due");
    if (written) {
      tab.live();
      await settle();
      tab.drop();
      await tab.queue("unsent in due");
      await settle();
    }
    // Another tab finds it due, and goes on with the other workspace.
    await read(["other"], ["due"]);
    page(["other"], ["due"]);
    keepSession(storage, { email: LEA, teams: [team("other")] });
    if (!written) {
      tab.live();
      await settle();
      tab.drop();
      await tab.queue("unsent in due");
      await settle();
    }
    await leave();
    expect(kept("due")).toContain("unsent in due");
    expect(kept("due")).not.toContain(CHATS);
    // The next page starts from that workspace alone: its chats are there, and nothing waiting is gone.
    expect(keptSession(storage)?.teams.map((t) => t.id)).toEqual(["other"]);
    expect(await webCache(storage, LEA, ["other"], factory).read("other")).toContain(CHATS);
    expect(await found("other")).toEqual(["unsent in other"]);
    expect(await found("due")).toEqual(["unsent in due"]);
  });

  it("outlast \"Not now\" and a browser session that then runs out, for the same account", async () => {
    await queued("due", ["unsent"]);
    await leave();
    await read(["other"], ["due"]);
    page(["other"], ["due"]);
    // Again on the signed-out page.
    for (let i = 0; i < 2; i++) await clearSignedOut(storage, factory);
    expect(all()).not.toContain(CHATS);
    expect(keptSession(storage)).toBeNull();
    expect(await found("other")).toEqual([]);
    expect(await found("due")).toEqual(["unsent"]);
  });

  it("written in a tab still open after the session ran out stay, and no chat does", async () => {
    const tab = await queued("due", ["one"]);
    await clearSignedOut(storage, factory);
    await tab.queue("two");
    await leave();
    expect(all()).not.toContain(CHATS);
    expect(await found("due")).toEqual(["one", "two"]);
  });

  it("go at a sign-out and when another account signs in, even with a tab still open", async () => {
    for (const ends of [() => Promise.resolve(page(["due", "other"]).clear()), () => read(["due", "other"], [], SAM)]) {
      const tab = await queued("due", ["lea's"]);
      await ends();
      if (storage.getItem("fleetd.web.cache") === null) page(["due", "other"], [], SAM);
      await tab.queue("lea's, after");
      await leave();
      expect(all()).not.toContain("lea's");
      expect(await found("due", ["due", "other"], [], SAM)).toEqual([]);
      expect(await found("due")).toEqual([]);
    }
  });

  it("another account's page finds none after a session of the first ran out", async () => {
    await queued("due", ["lea's"]);
    await leave();
    await clearSignedOut(storage, factory);
    expect(await found("due", ["due"], [], SAM)).toEqual([]);
    expect(all()).not.toContain("lea's");
    expect(await found("due", ["due"])).toEqual([]);
  });

  it("go with everything of an account that lost a workspace, also when another's sign-in is due", async () => {
    await queued("other", ["unsent"], ["gone", "other"]);
    await leave();
    await queued("gone", ["unsent"], ["gone", "other"]);
    await leave();
    storage.setItem(DRAFTS, "lea's drafts");
    await read(["other"], ["due"]);
    expect(storage.getItem(DRAFTS)).toBeNull();
    expect(all()).not.toContain("unsent");
  });

  it.each([{ spare: 0 }, { spare: 5 }, { spare: 40 }])("with $spare characters free: a due workspace is not one the account lost, and nothing waiting goes", async ({ spare }) => {
    for (const id of ["due", "other"]) {
      await queued(id, [`unsent in ${id}`]);
      await leave();
    }
    storage.setItem(DRAFTS, "x".repeat(10_000));
    fill(storage, spare);
    for (let i = 0; i < 2; i++) {
      await read(["other"], ["due"]);
      expect(await page(["other"], ["due"]).read("other")).toContain(CHATS);
      expect(kept("due")).not.toContain(CHATS);
      expect(storage.getItem(DRAFTS)).not.toBeNull();
      // No page starts without asking whose sign-in is due.
      expect(keptSession(storage)).toBeNull();
    }
    for (let i = 0; i < 2; i++) await clearSignedOut(storage, factory);
    expect(all()).not.toContain(CHATS);
    expect(storage.getItem(DRAFTS)).not.toBeNull();
    expect(await found("other")).toEqual(["unsent in other"]);
    expect(await found("due")).toEqual(["unsent in due"]);
  });

  it.each([{ spare: 0 }, { spare: 5 }, { spare: 40 }])("an older build left are kept by the first page of this one, with $spare characters free", async ({ spare }) => {
    for (const ends of [() => read(["other"], ["due"]), () => clearSignedOut(storage, factory)]) {
      start(place);
      for (const id of ["due", "other"]) released(storage, factory === undefined ? null : idb.dbs, id, `unsent in ${id}`, ["due", "other"]);
      storage.setItem(DRAFTS, "x".repeat(10_000));
      fill(storage, spare);
      await ends();
      expect(kept("due")).not.toContain(CHATS);
      // That build never said whether a call was cut off.
      for (const id of ["due", "other"]) {
        await read(["due", "other"]);
        const at = opened(page(["due", "other"]), id, true);
        await settle();
        expect(at.sent).toEqual([again(`unsent in ${id}`)]);
        await at.answer();
        await leave();
        expect(await found(id)).toEqual([]);
      }
      expect(storage.getItem(DRAFTS)).not.toBeNull();
    }
  });

  it("an older build left go at once in a workspace that stays, on a connection already up", async () => {
    for (const id of ["due", "other"]) released(storage, factory === undefined ? null : idb.dbs, id, `unsent in ${id}`, ["due", "other"]);
    await read(["other"], ["due"]);
    const other = opened(page(["other"], ["due"]), "other", true);
    await settle();
    expect(other.sent).toEqual([again("unsent in other")]);
  });

  it("a long one stays beside drafts that leave no room for it twice, through a renewal and a session that runs out", async () => {
    const long = "x".repeat(90_000);
    released(storage, factory === undefined ? null : idb.dbs, "due", long);
    storage.setItem(DRAFTS, JSON.stringify(Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`devbox/chat${String(i)}`, "x".repeat(100_000)]))));
    fill(storage, 51_355);
    await read([], ["due"]);
    await read([], ["due"]);
    await clearSignedOut(storage, factory);
    expect(await found("due", ["due"])).toEqual([long]);
  });
});

describe("one entry, however it is written", () => {
  it("the storage's stands before the database's, which goes: nothing older comes back", async () => {
    start("IndexedDB");
    const before = await queued("due", ["one"]);
    idb.setFailPut(true);
    before.takeBack("one");
    await before.queue("two");
    await leave();
    expect(storage.getItem("fleetd.web.cache.due")).toContain("two");
    idb.setFailPut(false);
    await read(["other"], ["due"]);
    expect(kept("due")).toBeNull();
    expect(await found("due")).toEqual(["two"]);
  });

  it("goes when the browser won't write it shorter", async () => {
    start("IndexedDB");
    await queued("due", ["unsent"]);
    await leave();
    idb.setFailPut(true);
    await read(["other"], ["due"]);
    expect(kept("due")).toBeNull();

    start("localStorage");
    await queued("due", ["unsent"]);
    await leave();
    const set = storage.setItem;
    storage.setItem = (k, v) => {
      if (k === "fleetd.web.cache.due") throw new Error("quota");
      set(k, v);
    };
    await read(["other"], ["due"]);
    expect(kept("due")).toBeNull();
  });

  it("a database that never answers holds up no page", async () => {
    start("IndexedDB");
    await queued("due", ["unsent"]);
    await leave();
    factory = { open: () => ({}), deleteDatabase: () => ({}) } as unknown as IDBFactory;
    await read(["other"], ["due"]);
    await clearSignedOut(storage, factory);
    factory = idb.factory;
    expect(await found("due")).toEqual(["unsent"]);
  });

  it("a page asks whose sign-in is due when a full storage took no word of it, also once there is room", async () => {
    start("IndexedDB");
    for (const id of ["due", "other"]) {
      await queued(id, [`unsent in ${id}`]);
      await leave();
    }
    storage.setItem(DRAFTS, "x".repeat(1_000));
    fill(storage);
    await read(["other"], ["due"]);
    page(["other"], ["due"]);
    storage.setItem(DRAFTS, "less");
    keepSession(storage, { email: LEA, teams: [team("other")] });
    expect(keptSession(storage)).toBeNull();
    // Said by then: the page starts at once again.
    await read(["other"], ["due"]);
    keepSession(storage, { email: LEA, teams: [team("other")] });
    expect(keptSession(storage)).not.toBeNull();
    expect(await found("due")).toEqual(["unsent in due"]);
  });

  it("holds none that went, when the browser is too full for what came with that", async () => {
    start("localStorage");
    const cache = page(["due"]);
    const text = (sends: object, me = "") => JSON.stringify({ version: 1, hub: hubOf("due"), asOf: new Date(0).toISOString(), projects: [], chatStates: [], chats: [], sends, me });
    await cache.write("due", text({ [KEY]: [{ clientRequestId: "c1", text: "went", attachments: [], at: new Date(0).toISOString(), state: { t: "queued" } }] }));
    fill(storage);
    await cache.write("due", text({}, "x".repeat(1_000)));
    expect(kept("due")).toBeNull();
  });

  it("with no room for the chats and a message, the message is kept", async () => {
    start("localStorage");
    await queued("due", []);
    await leave();
    const chats = [{ key: KEY, messages: [{ messageId: "m1", seq: 1, author: "lead", text: "a chat ".repeat(200), attachments: [], createdAt: new Date(0).toISOString() }], hasOlder: false }];
    storage.setItem("fleetd.web.cache.due", JSON.stringify({ ...(JSON.parse(kept("due") ?? "") as object), chats }));
    storage.setItem(DRAFTS, "x".repeat(1_000));
    fill(storage);
    const at = opened(page(["due", "other"]), "due");
    await settle();
    at.drop();
    await at.queue("unsent, with the browser full");
    await leave();
    expect(await found("due")).toEqual(["unsent, with the browser full"]);
  });
});
